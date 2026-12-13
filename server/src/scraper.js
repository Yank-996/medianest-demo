'use strict';
/**
 * 在线刮削：豆瓣（默认）/ TMDB（配置 API Key 后启用）/ laoshi.ink（日本演员文字资料）。
 * - 只有用户显式触发才执行，不自动改媒体目录
 * - 海报/背景/生成的 NFO 全部写入程序 cache 目录
 * - 全部匹配失败时可截取视频随机一帧作为封面
 */
const path = require('node:path');
const fsp = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { cleanTitle, yearFromName } = require('./util');
const { Net } = require('./net');
const sourcesLib = require('./sources');
const { saveConfig } = require('./config');
const siteAdapters = require('./site-adapters');

const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

class Scraper {
  constructor(cfg, log, cache, store, actorProfiles) {
    this.cfg = cfg;
    this.log = log;
    this.cache = cache;
    this.store = store;
    this.actorProfiles = actorProfiles || null;
    this.net = new Net(cfg, log);
    this.running = new Map();
    this.actorRunning = new Map();
    this.actorQueued = new Set();
    this.itemBatch = this._newBatch('items');
    this.actorBatch = this._newBatch('actors');
    this.itemQueue = [];
    this.actorQueue = [];
    this.tasks = [];
    this.autoQueuedLibs = new Set();
    this.laoshiIndex = null;
    this.laoshiPending = null;
    this.gfriendsIndex = null;
    this.gfriendsPending = null;
    this.actorBlockedUntil = new Map();
    this.probes = new Map();      // 每个刮削源最近一次连通性检测结果
    this.probeJob = null;
    this.sourceStats = new Map(); // 每个源的命中/失败统计
    // 单源熔断：某个源在同一批刮削里连续失败后，本轮直接跳过，避免 19 个源 × 每条都白等超时
    this.itemSourceFail = new Map();
    this.itemBlockedUntil = new Map();
  }

  get opts() {
    return (this.cfg && this.cfg.scrape) || {};
  }

  _newBatch(kind) {
    return {
      id: 'task_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      kind, status: 'idle', libId: '', libName: '', auto: false, mode: '',
      total: 0, done: 0, ok: 0, failed: 0, skipped: 0, frame: 0,
      current: '', startedAt: 0, finishedAt: 0, cancelRequested: false, errors: [],
      stopReason: '', consecutiveFail: 0, deep: false,
    };
  }

  _batchPublic(batch) {
    return {
      ...batch,
      queued: batch.kind === 'items' ? this.itemQueue.length : this.actorQueue.length,
      errors: (batch.errors || []).slice(-20),
    };
  }

  getBatchStatus() {
    return {
      items: this._batchPublic(this.itemBatch),
      actors: this._batchPublic(this.actorBatch),
      tasks: this.listTasks(),
      network: this.net.status(),
    };
  }

  /** 任务历史（新的在前），供设置页「刮削任务」面板使用 */
  listTasks() {
    return this.tasks.slice(0, Math.max(5, Number(this.opts.maxTasks) || 30)).map((b) => this._batchPublic(b));
  }

  getTask(id) {
    const b = this.tasks.find((t) => t.id === id);
    return b ? this._batchPublic(b) : null;
  }

  _pushTask(batch) {
    if (!this.tasks.includes(batch)) this.tasks.unshift(batch);
    const max = Math.max(5, Number(this.opts.maxTasks) || 30);
    if (this.tasks.length > max) this.tasks.length = max;
  }

  cancelTask(id) {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) return false;
    if (t.status !== 'running' && t.status !== 'stopping' && t.status !== 'queued') return false;
    return this.cancelBatch(t.kind, t.id);
  }

  /** 删除一条已结束的任务记录；进行中的任务必须先取消并等待停止 */
  deleteTask(id) {
    const i = this.tasks.findIndex((x) => x.id === id);
    if (i < 0) return false;
    const t = this.tasks[i];
    if (['running', 'stopping', 'queued'].includes(t.status)) return false;
    this.tasks.splice(i, 1);
    return true;
  }


  hasActorProfile(profile) {
    return !!(profile && (profile.biography || profile.birthday || profile.placeOfBirth || profile.sourceUrl || profile.image));
  }

  /** 批量刮削整个媒体库的未刮削条目；force=true 时重刮该库全部电影/剧集 */
  async startItemBatch(lib, opts = {}) {
    if (!this.opts.enabled) throw Object.assign(new Error('在线刮削未启用'), { statusCode: 400 });
    if (!lib || !lib.id) throw Object.assign(new Error('媒体库不存在'), { statusCode: 404 });
    const auto = !!opts.auto;
    if (this.itemBatch.status === 'running' || this.itemBatch.status === 'stopping') {
      if (auto) {
        if (this.itemBatch.libId === lib.id || this.autoQueuedLibs.has(lib.id)) {
          return { ok: true, skipped: 'already-queued', status: this.getBatchStatus() };
        }
        this.autoQueuedLibs.add(lib.id);
        this.itemQueue.push({ lib, opts: { ...opts, auto: true } });
        return { ok: true, queued: true, status: this.getBatchStatus() };
      }
      return { ok: false, busy: true, status: this.getBatchStatus() };
    }
    if (!auto) this.itemQueue = [];
    // 每轮批处理重置熔断计数：上一轮的失败不该影响这一轮刚换过网络的尝试
    this.itemSourceFail.clear();
    this.itemBlockedUntil.clear();
    const batch = this._newBatch('items');
    batch.status = 'running';
    batch.libId = lib.id;
    batch.libName = lib.name;
    batch.auto = auto;
    batch.mode = opts.force ? 'overwrite' : 'missing';
    batch.startedAt = Date.now();
    this.itemBatch = batch;
    this._pushTask(batch);
    if (auto) this.autoQueuedLibs.add(lib.id);
    const all = this.store.listItems({ libId: lib.id, type: ['movie', 'series'], limit: 100000 }).items;
    const candidates = all.filter((it) => opts.force || this.needsScrape(it));
    batch.total = candidates.length;
    if (!candidates.length) {
      batch.status = 'done';
      batch.finishedAt = Date.now();
      this.autoQueuedLibs.delete(lib.id);
      return { ok: true, status: this.getBatchStatus(), total: 0 };
    }
    this._runItemBatch(candidates, opts, batch).catch((e) => {
      batch.status = 'error';
      batch.finishedAt = Date.now();
      batch.errors.push({ name: 'batch', error: e.message });
      this.autoQueuedLibs.delete(lib.id);
      this.log.warn('批量条目刮削异常', lib.name, e.message);
      this._drainItemQueue();
    });
    return { ok: true, status: this.getBatchStatus(), total: candidates.length };
  }

  async _runItemBatch(candidates, opts, batch) {
    const concurrency = Math.max(1, Math.min(4, Number(this.opts.batchConcurrency) || 2));
    const delay = Math.max(0, Number(this.opts.batchDelayMs) || 0);
    const failLimit = Math.max(1, Number(this.opts.itemBatchFailLimit) || 20);
    let next = 0;
    let failLimitHit = false;
    const workers = Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
      while (!batch.cancelRequested) {
        const i = next++;
        if (i >= candidates.length) break;
        const item = candidates[i];
        batch.current = item.title || item.id;
        try {
          const r = await this.scrape(item, { force: !!opts.force });
          batch.ok++;
          batch.consecutiveFail = 0;
          if (r && r.mode === 'frame') batch.frame++;
        } catch (e) {
          batch.failed++;
          batch.consecutiveFail = (batch.consecutiveFail || 0) + 1;
          if (batch.errors.length < 200) batch.errors.push({ name: item.title || item.id, error: e.message });
          if (batch.consecutiveFail >= failLimit) {
            failLimitHit = true;
            batch.stopReason = '连续 ' + batch.consecutiveFail + ' 个条目刮削失败，已自动暂停（多为站点限流、代理不通或未匹配）';
            batch.cancelRequested = true;
          }
        }
        batch.done++;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      }
    });
    await Promise.all(workers);
    batch.current = '';
    batch.status = batch.cancelRequested ? (failLimitHit ? 'paused' : 'stopped') : 'done';
    batch.finishedAt = Date.now();
    this.store.setSetting('scrape:library:' + batch.libId + ':last', {
      at: batch.finishedAt, total: batch.total, ok: batch.ok, failed: batch.failed, frame: batch.frame, auto: batch.auto, mode: batch.mode,
    });
    this.log.info('批量条目刮削完成', batch.libName, `${batch.ok}/${batch.total}`, 'frame=' + batch.frame, '失败=' + batch.failed, (batch.finishedAt - batch.startedAt) + 'ms');
    this.autoQueuedLibs.delete(batch.libId);
    this._drainItemQueue();
  }

  _drainItemQueue() {
    if (this.itemBatch.status === 'running' || this.itemBatch.status === 'stopping' || !this.itemQueue.length) return;
    const job = this.itemQueue.shift();
    this.startItemBatch(job.lib, job.opts).catch((e) => {
      this.autoQueuedLibs.delete(job.lib.id);
      this.log.warn('自动刮削队列启动失败', job.lib.name, e.message);
      this._drainItemQueue();
    });
  }

  /** 扫描完成后的自动刮削入口：只处理尚未刮削的电影/剧集，已有 NFO 或 --scrape 的不重复请求 */
  async autoScrapeLibrary(lib) {
    if (this.opts.scanAuto === false || this.opts.enabled === false) return { ok: false, skipped: 'disabled' };
    const all = this.store.listItems({ libId: lib.id, type: ['movie', 'series'], limit: 100000 }).items;
    const needs = all.filter((it) => this.needsScrape(it));
    if (!needs.length) return { ok: true, skipped: 'nothing' };
    const delay = Math.max(0, Number(this.opts.scanAutoDelayMs) || 300);
    return new Promise((resolve) => {
      setTimeout(() => {
        this.startItemBatch(lib, { auto: true, force: false }).then(resolve).catch((e) => {
          this.log.warn('扫描后自动刮削启动失败', lib.name, e.message);
          resolve({ ok: false, error: e.message });
        });
      }, delay);
    });
  }

  /** 整个媒体库/全部库的演员批量刮削；overwrite=false 时跳过已有资料 */
  async startActorBatch(lib, opts = {}) {
    if (!this.actorProfiles) throw Object.assign(new Error('演员资料缓存未加载'), { statusCode: 501 });
    if (this.actorBatch.status === 'running' || this.actorBatch.status === 'stopping') {
      if (this.actorQueue.length >= 5) {
        return { ok: false, busy: true, status: this.getBatchStatus() };
      }
      const queued = { id: 'task_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), lib, opts: { ...opts } };
      this.actorQueue.push(queued);
      return { ok: true, queued: true, queueId: queued.id, status: this.getBatchStatus() };
    }
    const batch = this._newBatch('actors');
    batch.status = 'running';
    batch.libId = lib && lib.id ? lib.id : '';
    batch.libName = lib && lib.name ? lib.name : '全部媒体库';
    batch.mode = opts.overwrite ? 'overwrite' : 'skip';
    batch.deep = !!opts.deep;
    batch.startedAt = Date.now();
    this.actorBatch = batch;
    this._pushTask(batch);
    const all = this.store.listItems({ libId: lib && lib.id ? lib.id : null, type: ['movie', 'series', 'episode'], limit: 100000 }).items;
    const byName = new Map();
    for (const item of all) {
      for (const actor of (item.actors || [])) {
        const name = String((actor && actor.name) || '').replace(/\s+/g, ' ').trim();
        if (!name) continue;
        const key = name.toLowerCase();
        const existing = byName.get(key);
        if (!existing || (!existing.doubanId && actor.doubanId)) {
          byName.set(key, { name, doubanId: actor.doubanId ? String(actor.doubanId) : '', tmdbId: actor.tmdbId ? String(actor.tmdbId) : '' });
        }
      }
    }
    const candidates = [];
    for (const actor of byName.values()) {
      if (!opts.overwrite) {
        const cached = await this.actorProfiles.get(actor.name);
        if (this.hasActorProfile(cached)) { batch.skipped++; continue; }
      }
      candidates.push(actor);
    }
    batch.total = candidates.length;
    if (!candidates.length) {
      batch.status = 'done';
      batch.finishedAt = Date.now();
      this._drainActorQueue();
      return { ok: true, status: this.getBatchStatus(), total: 0, skipped: batch.skipped };
    }
    this._runActorBatch(candidates, opts, batch).catch((e) => {
      batch.status = 'error';
      batch.finishedAt = Date.now();
      batch.errors.push({ name: 'batch', error: e.message });
      this.log.warn('批量演员刮削异常', e.message);
      this._drainActorQueue();
    });
    return { ok: true, status: this.getBatchStatus(), total: candidates.length, skipped: batch.skipped };
  }

  async _runActorBatch(candidates, opts, batch) {
    const concurrency = Math.max(1, Math.min(4, Number(this.opts.actorBatchConcurrency) || 2));
    const delay = Math.max(0, Number(this.opts.actorBatchDelayMs) || 120);
    const failLimit = Math.max(1, Number(this.opts.actorBatchFailLimit) || 12);
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
      while (!batch.cancelRequested && batch.consecutiveFail < failLimit) {
        const i = next++;
        if (i >= candidates.length) break;
        const actor = candidates[i];
        batch.current = actor.name;
        try {
          await this.scrapeActor(actor.name, actor, {
            force: !!opts.overwrite,
            batch: true,
            deep: !!opts.deep,
            libId: batch.libId || '',
          });
          batch.ok++;
          batch.consecutiveFail = 0;
        } catch (e) {
          batch.failed++;
          batch.consecutiveFail = (batch.consecutiveFail || 0) + 1;
          if (batch.errors.length < 200) batch.errors.push({ name: actor.name, error: e.message });
        }
        batch.done++;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      }
    });
    await Promise.all(workers);
    batch.current = '';
    if (batch.consecutiveFail >= failLimit) {
      batch.stopReason = `连续 ${batch.consecutiveFail} 位演员失败，已自动暂停（多为站点限流或代理不通）`;
      batch.status = 'paused';
    } else {
      batch.status = batch.cancelRequested ? 'stopped' : 'done';
    }
    batch.finishedAt = Date.now();
    this.log.info('批量演员刮削完成', batch.libName, `${batch.ok}/${batch.total}`, '跳过=' + batch.skipped, '失败=' + batch.failed, (batch.finishedAt - batch.startedAt) + 'ms');
    this._drainActorQueue();
  }

  _drainActorQueue() {
    if (this.actorBatch.status === 'running' || this.actorBatch.status === 'stopping' || !this.actorQueue.length) return;
    const job = this.actorQueue.shift();
    this.startActorBatch(job.lib, job.opts).catch((e) => {
      this.log.warn('演员刮削队列启动失败', e.message);
      this._drainActorQueue();
    });
  }

  cancelBatch(kind, taskId) {
    if (kind === 'actors') {
      const batches = [this.actorBatch, ...this.tasks.filter((t) => t.kind === 'actors')];
      const target = taskId ? batches.find((b) => b && b.id === taskId) : this.actorBatch;
      if (target && (target.status === 'running' || target.status === 'stopping')) {
        target.cancelRequested = true;
        target.status = 'stopping';
        return true;
      }
      const before = this.actorQueue.length;
      this.actorQueue = this.actorQueue.filter((j) => j.id !== taskId);
      return this.actorQueue.length !== before;
    }
    const hadQueue = this.itemQueue.length > 0;
    if (this.itemBatch.status === 'running' || this.itemBatch.status === 'stopping') {
      if (taskId && this.itemBatch.id !== taskId) return false;
      this.itemBatch.cancelRequested = true;
      this.itemBatch.status = 'stopping';
    }
    if (!taskId) {
      this.itemQueue = [];
      this.autoQueuedLibs.clear();
    }
    return this.itemBatch.status === 'stopping' || hadQueue;
  }


  /** 供前端判断某个条目是否值得提示刮削 */
  needsScrape(item) {
    if (!item || !['movie', 'series'].includes(item.type)) return false;
    if (item.scraped) return false;
    if (item.nfoName) return false;
    return true;
  }

  async scrape(item, opts = {}) {
    if (!item) throw Object.assign(new Error('条目不存在'), { statusCode: 404 });
    if (!['movie', 'series'].includes(item.type)) throw Object.assign(new Error('只有电影和剧集支持在线刮削'), { statusCode: 400 });
    if (!this.opts.enabled) throw Object.assign(new Error('在线刮削未启用'), { statusCode: 400 });
    if (!item.path && !item.sourceDir) throw Object.assign(new Error('条目没有可读取的媒体路径'), { statusCode: 400 });

    const key = item.libId + '|' + item.id;
    if (this.running.has(key)) return this.running.get(key);
    const task = this._run(item, opts).finally(() => this.running.delete(key));
    this.running.set(key, task);
    return task;
  }

  async _run(item, opts) {
    const started = Date.now();
    const force = !!opts.force;
    if (item.scraped && !force) {
      return { ok: true, mode: 'cached', item };
    }

    let queries = this.buildQueries(item);
    // 手动指定的名称优先，用于修正文件名识别错误；指定后不再回退到自动猜测，避免又匹配错
    const rawCustom = String(opts.query || '').trim().slice(0, 200);
    // 只有用户真正填写了自定义名称才算自定义；空字符串经 cleanTitle 会变成「未知」，
    // 若直接当自定义处理，未命中时就会抛 404，跳过随机帧兜底。
    const custom = rawCustom ? this.normalizeQuery(rawCustom) : '';
    if (rawCustom) queries = Array.from(new Set([rawCustom, custom].filter(Boolean)));
    this.log.info('开始刮削', item.id, 'queries=' + queries.join(' / '));
    const lib = (this.cfg.libraries || []).find((l) => l.id === item.libId) || null;
    let sources = sourcesLib.resolveSources(this.cfg, lib, 'item');
    // 国内影视优先豆瓣：没有番号、且标题是中文时，把豆瓣提到最前
    if (this._isDomesticItem(item, queries)) {
      sources = [...sources].sort((a, b) => (b.id === 'douban') - (a.id === 'douban'));
    }
    // 兼容旧的 provider 配置：显式指定时只走该来源
    const legacyProvider = String(this.opts.provider || 'auto').toLowerCase();
    if (legacyProvider === 'douban' || legacyProvider === 'tmdb') {
      sources = sources.filter((s) => s.id === legacyProvider);
    }
    if (!sources.length) {
      throw Object.assign(new Error('没有启用的影片刮削源，请到「设置 → 刮削接口」开启'), { statusCode: 400 });
    }

    const attempts = [];
    let match = null;
    for (const src of sources) {
      if (match) break;
      // 本轮熔断：同一批次里已经连续失败的源直接跳过，不再为每条影片白等一轮超时
      const blocked = this.itemBlockedUntil.get(src.id);
      if (blocked && blocked.until > Date.now()) {
        attempts.push({ source: src.id, ok: false, error: '本轮熔断中（' + (blocked.reason || '连续失败') + '）' });
        continue;
      }
      // 自定义名称必须真实命中站点；本地随机帧只在普通刮削里兜底，不能把 404 变成“随便截一帧”
      if (custom && src.adapter === 'localframe') continue;
      if (src.adapter === 'tmdb' && !this.opts.tmdbApiKey) {
        attempts.push({ source: src.id, ok: false, error: '未配置 API Key' });
        continue;
      }
      if (src.adapter === 'douban' && this.opts.douban === false) {
        attempts.push({ source: src.id, ok: false, error: '已停用豆瓣' });
        continue;
      }
      let srcTried = 0;
      let srcFailed = 0;
      let srcFound = false;
      for (const q of queries) {
        srcTried++;
        try {
          const found = await this._searchSource(item, src, q);
          const foundTitle = found && ((found.meta && found.meta.title) || found.title);
          if (found && this._isBadMatch({ title: foundTitle })) {
            srcFailed++;
            attempts.push({ source: src.id, ok: false, error: '疑似跳转/错误页：' + String(foundTitle || '').slice(0, 40) });
            continue;
          }
          if (found) {
            match = found;
            srcFound = true;
            attempts.push({ source: src.id, ok: true, query: q });
            break;
          }
        } catch (e) {
          srcFailed++;
          attempts.push({ source: src.id, ok: false, error: e.message });
          this.log.warn('刮削源搜索失败', src.id, q, e.message);
          if (this._isFatalSourceError(e)) break; // 站点已熔断/限流，换下一个源
        }
      }
      // 连续失败计数：同一源连续 2 条影片都拿不到结果（多为被年龄页/风控挡住或一直超时），
      // 本轮 10 分钟内不再尝试，避免整批刮削被一个坏源拖死。
      if (srcFound) {
        this.itemSourceFail.delete(src.id);
      } else if (srcTried && srcFailed >= srcTried) {
        const streak = (this.itemSourceFail.get(src.id) || 0) + 1;
        this.itemSourceFail.set(src.id, streak);
        if (streak >= 2) {
          this.itemBlockedUntil.set(src.id, { until: Date.now() + 10 * 60 * 1000, reason: '连续 ' + streak + ' 条无结果/超时' });
          this.log.warn('刮削源已熔断', src.id, '连续 ' + streak + ' 条无结果，10 分钟内跳过该源');
        }
      }
    }
    if (!match) {
      const msg = attempts.filter((a) => !a.ok && a.error).slice(-3).map((a) => `${a.source}: ${a.error}`).join('；');
      this.log.info('所有刮削源均未命中', item.id, msg || '无结果');
    }

    // 显式启用的「本地随机帧」源：不请求网络，直接截取本地视频帧作为封面/背景
    if (match && match.adapter === 'localframe') {
      const out = await this._fallbackFrame(item);
      this._bumpSource('localframe', true);
      this.log.info('使用本地随机帧封面', item.id, Date.now() - started + 'ms');
      return { ok: true, ...out, attempts, elapsedMs: Date.now() - started };
    }

    if (!match) {
      if (custom) {
        const msg = attempts.filter((a) => !a.ok && a.error).slice(-3).map((a) => `${a.source}: ${a.error}`).join('；');
        throw Object.assign(new Error('自定义名称「' + (rawCustom || custom) + '」未匹配到在线资料' + (msg ? '（' + msg + '）' : '')), { statusCode: 404 });
      }
      if (this.opts.fallbackFrame === false) {
        throw Object.assign(new Error('没有匹配到条目，且已关闭随机帧封面兜底'), { statusCode: 404 });
      }
      this.log.info('未匹配到在线条目，使用视频随机帧', item.id);
      const out = await this._fallbackFrame(item);
      return { ok: true, ...out, attempts, elapsedMs: Date.now() - started };
    }

    try {
      let out;
      if (match.adapter === 'douban') out = await this._applyDouban(item, match);
      else if (match.adapter === 'tmdb') out = await this._applyTmdb(item, match);
      else out = await this._applyHtmlSource(item, match);
      this._bumpSource(match.provider, true);
      this.log.info('刮削完成', item.id, match.provider, out.mode, Date.now() - started + 'ms');
      return { ok: true, ...out, attempts, elapsedMs: Date.now() - started };
    } catch (e) {
      this._bumpSource(match.provider, false);
      this.log.warn('刮削详情失败，尝试随机帧兜底', item.id, e.message);
      if (custom) throw Object.assign(new Error('自定义名称匹配到的资料无效：' + e.message), { statusCode: 502 });
      if (this.opts.fallbackFrame === false) throw Object.assign(new Error('刮削失败：' + e.message), { statusCode: 502 });
      const out = await this._fallbackFrame(item).catch(() => null);
      if (!out) throw Object.assign(new Error(e.message), { statusCode: 502 });
      return { ok: true, ...out, attempts, warning: '在线详情获取失败，已用视频随机帧', elapsedMs: Date.now() - started };
    }
  }

  _bumpSource(id, ok) {
    if (!id) return;
    const s = this.sourceStats.get(id) || { ok: 0, fail: 0, lastAt: 0, lastError: '' };
    if (ok) s.ok++;
    else s.fail++;
    s.lastAt = Date.now();
    this.sourceStats.set(id, s);
  }

  _isFatalSourceError(e) {
    const code = e && e.code;
    const msg = String((e && e.message) || '');
    return code === 'ECIRCUIT' || code === 'ERATELIMIT' || /HTTP 403|HTTP 429|临时暂停/.test(msg);
  }

  /** 通用 HTML 解析可能把跳转页/拦截页当成条目，标题明显是错误页时丢弃 */
  _isBadMatch(m) {
    const t = String((m && m.title) || '').replace(/\s+/g, ' ').trim();
    if (!t) return false; // 搜索阶段可能只返回详情 URL，标题要等详情页解析
    if (t.length < 2) return true;
    if (/^(?:30[1-8]|40[0-9]|50[0-9]) (?:moved|found|temporary|permanent|forbidden|unauthorized|not found|bad gateway|service unavailable)/i.test(t)) return true;
    if (/^(?:just a moment|access denied|forbidden|not found|too many requests|captcha|attention required|ddos-guard|cloudflare|error)\b/i.test(t)) return true;
    // 成人站点的年龄确认页常被当成详情页抓回来，标题就是「年齢認証/Age Verification」，绝不能写进条目
    if (/^(?:年齢認証|年齢確認|age\s*verification|over\s*18|adult\s*content|18\s*歳未満)/i.test(t)) return true;
    return false;
  }

  _isDomesticItem(item, queries) {
    const text = [item.title, item.baseName, item.path, ...(queries || [])].filter(Boolean).join(' ');
    if (this._extractCode(item, queries[0] || '')) return false;
    if (/fc2|fc2-ppv/i.test(text)) return false;
    if (!/\p{Script=Han}/u.test(text)) return false;
    return !/[\u3040-\u30ff]/.test(text); // 含假名的按日系处理
  }

  /** 从条目/查询里提取番号（JAV / FC2），提取不到返回空 */
  _extractCode(item, query) {
    const sourcesText = [query, item && item.title, item && item.baseName, item && item.path].filter(Boolean).join(' ');
    const fc2 = sourcesText.match(/FC2[-_\s]*(?:PPV[-_\s]*)?(\d{5,})/i);
    if (fc2) return 'FC2-PPV-' + fc2[1];
    const m = sourcesText.match(/(?:^|[^A-Za-z0-9])([A-Za-z]{2,6})[-_\s]?(\d{2,6})(?![0-9])/);
    if (!m) return '';
    return `${m[1].toUpperCase()}-${m[2]}`;
  }

  /** 单源刮削自测：用示例番号真正跑一次解析，确认「能连上」之外「能刮出字段」 */
  async selfTestSource(id, number) {
    const src = sourcesLib.listSources(this.cfg).find((s) => s.id === id);
    if (!src) throw Object.assign(new Error('接口不存在'), { statusCode: 404 });
    if (!siteAdapters.hasAdapter(src.adapter)) {
      return { ok: false, skipped: true, reason: src.adapter === 'douban' || src.adapter === 'tmdb' ? '该源使用专用接口，请用条目刮削验证' : '该源暂无专用解析器' };
    }
    const sample = String(number || (this.opts && this.opts.selftestNumber) || 'SSIS-001').trim();
    const started = Date.now();
    try {
      const hit = await this._searchSiteSource(null, src, sample);
      if (!hit) return { ok: false, number: sample, elapsedMs: Date.now() - started, reason: '能访问但没有解析到条目（番号不存在或被站点拦截）' };
      return {
        ok: true,
        number: sample,
        title: hit.meta.title,
        sourceUrl: hit.sourceUrl,
        elapsedMs: Date.now() - started,
        fields: {
          date: hit.meta.premiered || '',
          actors: (hit.meta.actors || []).map((a) => a.name),
          genres: hit.meta.genres || [],
        },
      };
    } catch (e) {
      return { ok: false, number: sample, elapsedMs: Date.now() - started, reason: e.message };
    }
  }

  /** 站点适配器：按 amane 的逻辑解析各站详情页 */
  async _searchSiteSource(item, src, query) {
    const number = this._extractCode(item, query);
    if (!number) return null;
    // 单源超时默认 12 秒：javbus 这类被年龄页/风控挡住的站点，超时越长越拖垮整批刮削
    const timeoutMs = Math.max(2000, Number(this.opts.sourceTimeoutMs) || 12000);
    const headersFor = (extra) => ({
      'User-Agent': UA_DESKTOP,
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8',
      ...(extra || {}),
    });
    const ctx = {
      base: src.base,
      number,
      query,
      log: this.log,
      // 用户在设置里填的站点 Cookie（登录态/成人验证），适配器优先使用
      cookie: String(src.cookie || '').trim(),
      text: async (url, opts = {}) => {
        let current = url;
        for (let hop = 0; hop < 4; hop++) {
          const res = await this.net.request(current, {
            headers: headersFor({ Referer: opts.referer || src.base + '/', ...(opts.headers || {}) }),
            timeoutMs,
          });
          if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
            current = this._absUrl(res.headers.location, current);
            continue;
          }
          if (res.status >= 400) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, code: 'EHTTP' });
          return res.body.toString('utf8');
        }
        throw new Error('重定向次数过多');
      },
      json: async (url, opts = {}) => {
        const res = await this.net.request(url, {
          headers: headersFor({ Accept: 'application/json', Referer: opts.referer || src.base + '/', ...(opts.headers || {}) }),
          timeoutMs,
        });
        if (res.status >= 400) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, code: 'EHTTP' });
        return JSON.parse(res.body.toString('utf8'));
      },
      request: (url, opts = {}) => this.net.request(url, {
        ...opts,
        headers: headersFor({ Referer: opts.referer || src.base + '/', ...(opts.headers || {}) }),
        timeoutMs,
      }),
    };
    const hit = await siteAdapters.searchItem(src.adapter, ctx);
    if (!hit || !hit.meta || !hit.meta.title) return null;
    return { provider: src.id, adapter: 'html', sourceUrl: hit.sourceUrl, meta: hit.meta };
  }

  /** 按源类型分派搜索 */
  async _searchSource(item, src, query) {
    switch (src.adapter) {
      case 'douban': return this.searchDouban(item, query);
      case 'tmdb': return this.searchTmdb(item, query);
      case 'theporndb': return this._searchThePornDb(item, src, query);
      case 'localframe': return { provider: 'localframe', adapter: 'localframe' };
      case 'html': return this._searchHtmlSource(item, src, query);
      default:
        if (siteAdapters.hasAdapter(src.adapter)) return this._searchSiteSource(item, src, query);
        // 仅登记/检测的源不参与刮削
        return null;
    }
  }

  /** 演员资料：优先 TMDB（配置 Key 且有 person id），回退维基百科；有豆瓣 id 时也可用豆瓣 */
  async scrapeActor(name, context = {}, opts = {}) {
    const clean = String(name || '').replace(/\s+/g, ' ').trim();
    if (!clean) throw Object.assign(new Error('演员名不能为空'), { statusCode: 400 });
    if (!this.actorProfiles) throw Object.assign(new Error('演员资料缓存未加载'), { statusCode: 501 });
    const key = clean.toLowerCase();
    if (this.actorRunning.has(key)) return this.actorRunning.get(key);
    const task = this._runActor(clean, context, opts).finally(() => this.actorRunning.delete(key));
    this.actorRunning.set(key, task);
    return task;
  }

  async _runActor(name, context, opts) {
    const started = Date.now();
    const force = !!opts.force;
    const cached = await this.actorProfiles.get(name);
    // 普通刮削命中已有文字资料即可；演员页主动补资料时要求“足够丰富”，否则继续找老师图鉴等长资料源
    if (cached && !force && (opts.enrich ? this.actorProfiles.isRich(cached) : this.actorProfiles.hasDetails(cached))) {
      return { ok: true, mode: 'cached', actor: cached };
    }

    const lib = (this.cfg.libraries || []).find((l) => l.id === opts.libId) || null;
    let list = sourcesLib.resolveSources(this.cfg, lib, 'actor');
    const explicit = String(opts.provider || '').toLowerCase();
    const cfgProvider = String(this.opts.actorProvider || 'auto').toLowerCase();
    const wantExplicit = explicit || (cfgProvider !== 'auto' ? cfgProvider : '');
    if (wantExplicit && wantExplicit !== 'auto') {
      const only = list.filter((s) => s.id === wantExplicit);
      list = only.length ? only : sourcesLib.listSources(this.cfg).filter((s) => s.id === wantExplicit);
    }
    const errors = [];
    let found = null;
    let imageOnly = null;
    let imageUrl = '';
    // 批量任务默认不抓人物详情页，只吃索引；手动打开演员页时才深刮
    const allowDetail = opts.deep === true || (!opts.batch && opts.deep !== false);
    for (const src of list) {
      if (found) break;
      const blocked = this.actorBlockedUntil.get(src.id);
      if (blocked && blocked.until > Date.now()) {
        errors.push(src.id + ': 暂时跳过（' + (blocked.reason || '站点限流') + '）');
        continue;
      }
      if (src.adapter === 'tmdb' && !this.opts.tmdbApiKey) {
        errors.push('tmdb: 未配置 API Key');
        continue;
      }
      if (src.adapter === 'none' && !src.actorAdapter) continue;
      try {
        let r = null;
        const adapter = src.actorAdapter || src.adapter;
        if (adapter === 'laoshi') r = await this._laoshiActor(name, { allowLatinSingle: wantExplicit === 'laoshi', detail: allowDetail });
        else if (adapter === 'wikipedia') r = await this._wikiActor(name);
        else if (adapter === 'tmdb') r = await this._tmdbActor(name, context);
        else if (adapter === 'douban') r = await this._doubanActor(name, context);
        else if (adapter === 'minnano') r = await this._minnanoActor(name);
        else if (adapter === 'javbus') r = await this._javbusActor(name);
        else if (adapter === 'gfriends') r = await this._gfriendsActor(name);
        if (r) {
          // gfriends 只有头像没有文字：先当头像候选，继续找 javbus/laoshi/minnano 的文字资料
          if (!this.actorProfiles.hasDetails(r)) {
            if (!imageOnly && r.imageUrl) imageOnly = r;
            errors.push(src.id + ': 仅头像');
          } else {
            found = r;
          }
        } else errors.push(src.id + ': 未匹配');
      } catch (e) {
        errors.push(src.id + ': ' + e.message);
        this.log.warn('演员刮削失败', name, src.id, e.message);
        // 站点限流/拦截后本批次不再反复撞同一个源
        if (this._isFatalSourceError(e)) {
          this.actorBlockedUntil.set(src.id, { until: Date.now() + 10 * 60 * 1000, reason: e.message });
        }
      }
    }
    if (!found && imageOnly) found = imageOnly;
    if (!found) {
      throw Object.assign(new Error(errors.length ? '没有找到演员资料：' + errors.join('；') : '没有找到演员资料'), { statusCode: 404 });
    }

    // 文字资料源命中但没头像时，用 gfriends 头像索引补一张；头像允许下载
    if (!found.imageUrl) {
      try {
        const portrait = await this._gfriendsActor(name);
        if (portrait && portrait.imageUrl) {
          found.imageUrl = portrait.imageUrl;
          found.imageProvider = 'gfriends';
          if (!found.sourceUrl) found.sourceUrl = portrait.sourceUrl;
        }
      } catch (e) {
        this.log.debug('gfriends 头像补充失败', name, e.message);
      }
    }

    // 成人行业文字站只取文字资料；gfriends 头像索引的图片可以下载
    const adultSource = ['laoshi', 'minnano'].includes(found.provider) && found.imageProvider !== 'gfriends';
    if (!adultSource && found.imageUrl) {
      const img = await this.downloadImage(found.imageUrl).catch((e) => {
        this.log.debug('演员照片下载失败', name, e.message);
        return null;
      });
      if (img) {
        imageUrl = found.imageUrl;
        found._image = img;
      }
    }
    const actor = await this.actorProfiles.save(name, found, found._image || null);
    this.log.info('演员资料刮削完成', name, found.provider, Date.now() - started + 'ms');
    return { ok: true, mode: 'matched', provider: found.provider, actor, attempts: errors, elapsedMs: Date.now() - started };
  }

  /** minnano：日文演员资料站，只解析文字字段 */
  async _minnanoActor(name) {
    const searchUrl = `https://www.minnano-av.com/search_result.php?search_scope=actress&search_word=${encodeURIComponent(name)}`;
    const html = await this.fetchText(searchUrl, { Accept: 'text/html' }, 20000);
    const links = [];
    const re = /<a[^>]+href=["']([^"']*\/actress[^"']*)["'][^>]*>([\s\S]{1,80}?)<\/a>/gi;
    let m;
    while ((m = re.exec(html))) {
      const text = this._laoshiPlain(m[2]);
      if (text && text.length <= 30) links.push({ href: this._absUrl(m[1], 'https://www.minnano-av.com'), text });
    }
    if (!links.length) return null;
    const want = this.normTitle(name);
    const best = links.find((l) => this.normTitle(l.text) === want) || links[0];
    const page = await this.fetchText(best.href, { Accept: 'text/html', Referer: searchUrl }, 20000);
    const text = this._laoshiPlain(page);
    const bd = text.match(/(\d{4})\s*[年\/.-]\s*(\d{1,2})\s*[月\/.-]\s*(\d{1,2})/);
    const placeM = text.match(/(?:出身地|出生地)[:：\s]*([^\s|/]{2,16})/);
    const bloodM = text.match(/血液型[:：\s]*([ABO]{1,2}型)/);
    const heightM = text.match(/身長[:：\s]*(\d{2,3}\s*cm)/);
    const bustM = text.match(/(?:スリーサイズ|三圍|三围)[:：\s]*B?(\d{2,3})/i);
    const waistM = text.match(/(?:スリーサイズ|三圍|三围)[^W]{0,20}W(\d{2,3})/i);
    const hipM = text.match(/(?:スリーサイズ|三圍|三围)[^H]{0,30}H(\d{2,3})/i);
    const hobbyM = text.match(/(?:趣味|愛好|爱好)[:：\s]*([^\s|/]{1,40})/);
    const facts = {};
    if (placeM) facts['出生地'] = placeM[1];
    if (bloodM) facts['血型'] = bloodM[1];
    if (heightM) facts['身高'] = heightM[1];
    if (bustM) facts['胸围'] = bustM[1] + 'cm';
    if (waistM) facts['腰围'] = waistM[1] + 'cm';
    if (hipM) facts['臀围'] = hipM[1] + 'cm';
    if (hobbyM) facts['爱好'] = hobbyM[1];
    return {
      provider: 'minnano',
      sourceUrl: best.href,
      name: best.text || name,
      biography: [heightM && `身高 ${heightM[1]}`, bustM && `胸围 ${bustM[1]}cm`, waistM && `腰围 ${waistM[1]}cm`, hipM && `臀围 ${hipM[1]}cm`, hobbyM && `爱好 ${hobbyM[1]}`].filter(Boolean).join('；'),
      birthday: bd ? `${bd[1]}-${String(bd[2]).padStart(2, '0')}-${String(bd[3]).padStart(2, '0')}` : '',
      deathday: '',
      placeOfBirth: placeM ? placeM[1] : '',
      knownFor: bloodM ? bloodM[1] : '',
      homepage: '',
      facts,
      imageUrl: '',
    };
  }

  /** javbus：演员检索页 → 演员资料页，只取文字字段（不下载人物图） */
  async _javbusActor(name) {
    const base = 'https://www.javbus.com';
    const searchUrl = `${base}/searchstar/${encodeURIComponent(name)}`;
    let html;
    try {
      html = await this.fetchText(searchUrl, { Accept: 'text/html' }, 20000);
    } catch (e) {
      if (/HTTP 404/.test(e.message)) return null;
      throw e;
    }
    // 检索页会直接给出演员页链接（/star/xxxx）；同时保留链接文字，页面 title 偶尔会串到别的演员
    const links = [];
    const linkRe = /<a[^>]+href=["']([^"']*\/star\/[^"']+)["'][^>]*>([\s\S]{1,120}?)<\/a>/gi;
    let lm;
    while ((lm = linkRe.exec(html))) {
      const href = this._absUrl(lm[1], base);
      const text = this._laoshiPlain(lm[2]).replace(/(?:無碼|有碼|無码|有码)$/u, '').trim();
      if (!href || !text) continue;
      if (!links.some((x) => x.href === href)) links.push({ href, text });
    }
    if (!links.length) return null;
    const want = this.normTitle(name);
    const chosen = links.find((x) => this.normTitle(x.text) === want)
      || (links.length === 1 ? links[0] : null)
      || links.find((x) => this.normTitle(x.text).includes(want));
    if (!chosen) return null;
    const starUrl = chosen.href;
    const page = await this.fetchText(starUrl, { Accept: 'text/html', Referer: searchUrl }, 20000);
    const text = this._laoshiPlain(page);
    const pick = (r) => {
      const mm = text.match(r);
      return mm ? String(mm[1]).trim() : '';
    };
    const birthday = pick(/生日[:：]\s*(\d{4}-\d{2}-\d{2})/);
    const age = pick(/年齡[:：]\s*(\d{1,2})/);
    const height = pick(/身高[:：]\s*(\d{2,3}\s*cm)/);
    const cup = pick(/罩杯[:：]\s*([A-Z]{1,2})/);
    const bust = pick(/胸圍[:：]\s*(\d{2,3}\s*cm)/);
    const waist = pick(/腰圍[:：]\s*(\d{2,3}\s*cm)/);
    const hip = pick(/臀圍[:：]\s*(\d{2,3}\s*cm)/);
    const birthplace = pick(/(?:出身地|出生地)[:：]\s*([^\s|]{2,16})/);
    const debut = pick(/出道[:：]\s*(\d{4}-\d{2}-\d{2})/);
    const hobbiesM = page.match(/<p[^>]*>\s*(?:愛好|爱好)[:：]\s*([\s\S]*?)<\/p>/i);
    const hobbies = hobbiesM ? this._laoshiPlain(hobbiesM[1]).slice(0, 80) : '';
    if (!birthday && !height && !cup && !bust) return null; // 没有可用字段时不占位
    const titleM = page.match(/<title>([\s\S]{1,120}?)<\/title>/i);
    const pageTitle = titleM ? this._laoshiPlain(titleM[1]).split(/\s+-\s+/)[0] : '';
    const shown = chosen.text || pageTitle || name;
    const facts = {};
    if (birthday) facts['生日'] = birthday;
    if (age) facts['年龄'] = age + ' 岁';
    if (height) facts['身高'] = height;
    if (cup) facts['罩杯'] = cup;
    if (bust) facts['胸围'] = bust;
    if (waist) facts['腰围'] = waist;
    if (hip) facts['臀围'] = hip;
    if (birthplace) facts['出生地'] = birthplace;
    if (debut) facts['出道'] = debut;
    if (hobbies) facts['爱好'] = hobbies;
    const bioParts = [];
    if (birthplace) bioParts.push(`出生于${birthplace}`);
    const body = [];
    if (height) body.push(`身高 ${height}`);
    if (cup) body.push(`${cup} 罩杯`);
    if (bust || waist || hip) body.push(`三围 ${[bust, waist, hip].filter(Boolean).join(' / ')}`);
    if (age) body.push(`${age} 岁`);
    if (body.length) bioParts.push(body.join('，'));
    if (hobbies) bioParts.push(`爱好 ${hobbies}`);
    return {
      provider: 'javbus',
      sourceUrl: starUrl,
      name: shown || name,
      biography: bioParts.length ? bioParts.join('；') + '。' : '',
      birthday,
      deathday: '',
      placeOfBirth: birthplace,
      knownFor: cup ? `罩杯 ${cup}` : '',
      homepage: '',
      debutYear: debut ? debut.slice(0, 4) : '',
      facts,
      imageUrl: '',
    };
  }

  async _tmdbActor(name, context) {
    const key = this.opts.tmdbApiKey;
    if (!key) return null;
    let personId = context.tmdbId ? String(context.tmdbId) : '';
    if (!personId) {
      const url = `https://api.themoviedb.org/3/search/person?api_key=${encodeURIComponent(key)}&language=zh-CN&query=${encodeURIComponent(name)}`;
      const j = await this.fetchJson(url, { Accept: 'application/json' });
      const list = (j && j.results) || [];
      const want = this.normTitle(name);
      const exact = list.find((p) => this.normTitle(p.name) === want);
      personId = String((exact || list[0] || {}).id || '');
      if (!personId) return null;
    }
    const j = await this.fetchJson(
      `https://api.themoviedb.org/3/person/${encodeURIComponent(personId)}?api_key=${encodeURIComponent(key)}&language=zh-CN`,
      { Accept: 'application/json' },
    );
    return {
      provider: 'tmdb',
      sourceUrl: `https://www.themoviedb.org/person/${personId}`,
      name: j.name || name,
      biography: j.biography || '',
      birthday: j.birthday || '',
      deathday: j.deathday || '',
      placeOfBirth: j.place_of_birth || '',
      knownFor: j.known_for_department || '',
      homepage: j.homepage || '',
      tmdbId: String(personId),
      imageUrl: j.profile_path ? 'https://image.tmdb.org/t/p/w300' + j.profile_path : '',
    };
  }

  async _doubanActor(name, context) {
    let id = context && context.doubanId ? String(context.doubanId) : '';
    if (!id) {
      // 豆瓣人物联想接口可按姓名返回 /celebrity/ 结果；取标题完全匹配的第一条，避免同名误配
      const suggest = await this.fetchJson(
        `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(name)}`,
        { 'User-Agent': UA_DESKTOP, Accept: 'application/json' },
      );
      const list = Array.isArray(suggest) ? suggest : [];
      const want = this.normTitle(name);
      const hit = list.find((x) => {
        const url = String((x && x.url) || '');
        return /\/celebrity\//.test(url) && this.normTitle(x.title) === want;
      }) || list.find((x) => /\/celebrity\//.test(String((x && x.url) || '')));
      if (hit) {
        id = String(hit.id || '');
        if (!id) {
          const m = String(hit.url || '').match(/\/celebrity\/(\d+)/);
          id = m ? m[1] : '';
        }
      }
    }
    if (!id) return null;
    const j = await this.fetchJson(
      `https://m.douban.com/rexxar/api/v2/celebrity/${encodeURIComponent(id)}`,
      { 'User-Agent': UA_MOBILE, Referer: `https://m.douban.com/celebrity/${id}/` },
    );
    const avatar = j.avatar || j.cover || j.cover_img || {};
    const info = (j.extra && Array.isArray(j.extra.info)) ? j.extra.info : [];
    const pick = (label) => {
      const row = info.find((s) => Array.isArray(s) ? String(s[0]).startsWith(label) : String(s).startsWith(label));
      if (!row) return '';
      if (Array.isArray(row)) return String(row[1] || '').trim();
      return String(row).slice(label.length).trim();
    };
    const avatarUrl = (avatar.large && avatar.large.url) || (avatar.normal && avatar.normal.url)
      || (j.cover_img && j.cover_img.url) || '';
    const shortInfo = (j.extra && j.extra.short_info) || '';
    return {
      provider: 'douban',
      sourceUrl: j.url || `https://movie.douban.com/celebrity/${id}/`,
      name: j.name || j.title || j.latin_title || name,
      biography: j.intro || j.biography || shortInfo || '',
      birthday: j.birthday || pick('出生日期'),
      deathday: j.deathday || pick('去世日期'),
      placeOfBirth: j.place_of_birth || pick('出生地'),
      knownFor: j.known_for || String(shortInfo).split('/')[0].trim(),
      homepage: j.homepage || '',
      doubanId: String(j.id || id),
      imageUrl: avatarUrl,
    };
  }

  /**
   * laoshi.ink 的文字资料。
   * 站点自称只整理公开人物履历；这里只取姓名、简介、生日、出生地、标签与来源页，
   * 不下载该站人物图片，避免把成人行业站点图片带进本地媒体库。
   */
  _laoshiSection(html, heading) {
    const text = String(html || '');
    const safe = String(heading || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = text.match(new RegExp(`<h2[^>]*>\\s*${safe}\\s*</h2>[\\s\\S]*?</section>`, 'i'));
    return m ? m[0] : '';
  }

  async _laoshiActor(name, options = {}) {
    // auto 模式只接管“看起来是日文名”的演员：含日文假名/日文汉字，或两段以上的罗马音。
    // 单独的拉丁词（如 JULIA）容易和欧美演员重名，只有显式 provider=laoshi 时才匹配。
    const text = String(name || '').trim();
    const japaneseScript = /[\u3040-\u30ff\u3400-\u9fff]/u.test(text);
    const romanizedShape = /[A-Za-z].*\s+.*[A-Za-z]/.test(text);
    if (!japaneseScript && !romanizedShape && !options.allowLatinSingle) return null;
    const actors = await this._laoshiIndex();
    const wanted = this._laoshiNormName(name);
    if (!wanted) return null;
    let best = null;
    let bestRank = 99;
    for (const a of actors) {
      const keys = [[a.author, 0], [a.native_name, 1], [a.romanized_name, 2]];
      for (const [value, rank] of keys) {
        if (!value) continue;
        if (this._laoshiNormName(value) === wanted && rank < bestRank) {
          best = a;
          bestRank = rank;
        }
      }
    }
    if (!best) return null;
    const rank = Number(best.actor_rank);
    const pageUrl = Number.isFinite(rank) && rank > 0
      ? `https://laoshi.ink/actresses/actor-${String(rank).padStart(3, '0')}.html`
      : '';
    // 批量任务默认只吃索引（一次请求覆盖全站），避免逐人抓详情页触发限流
    const wantDetail = options.detail !== false;
    let html = '';
    if (pageUrl && wantDetail) {
      try {
        html = await this.fetchText(pageUrl, { 'User-Agent': UA_DESKTOP, Accept: 'text/html' }, this.opts.timeoutMs || 15000);
      } catch (e) {
        this.log.debug('老师图鉴人物页读取失败', name, e.message);
      }
    }
    const fields = html ? this._laoshiFields(html) : {};
    const field = (label) => {
      const v = this._laoshiPlain(fields[label] || '');
      return v && v !== '待补充' ? v : '';
    };
    let lead = '';
    if (html) {
      const m = html.match(/<p[^>]*class="[^"]*profile-lead[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
      if (m) lead = this._laoshiPlain(m[1]);
    }
    const biography = lead || this._laoshiPlain(best.description || '') || '';
    const indexedDate = (bd) => {
      if (!bd) return '';
      const m = String(bd).match(/(\d{4})\D{0,2}(\d{1,2})\D{0,2}(\d{1,2})/);
      return m ? `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` : '';
    };

    const factLabels = ['中文名', '日文名', '罗马音', '别名', '国家 / 地区', '职业', '出道年份', '出生日期', '出生地', '代表身份', '公开主页'];
    const facts = {};
    for (const label of factLabels) {
      const value = field(label);
      if (value) facts[label] = value;
    }
    const aliases = field('别名')
      ? field('别名').split(/[、,，/|]/).map((s) => s.trim()).filter(Boolean)
      : [];
    const tags = [];
    const tagBlock = html.match(/<div[^>]*class="[^"]*spot-tag-cloud[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (tagBlock) {
      const tagRe = /<span[^>]*>([\s\S]*?)<\/span>/gi;
      let tm;
      while ((tm = tagRe.exec(tagBlock[1]))) {
        const tag = this._laoshiPlain(tm[1]);
        if (tag && !tags.includes(tag)) tags.push(tag);
      }
    }
    const timeline = [];
    const timelineBlock = html.match(/<ul[^>]*class="[^"]*profile-timeline[^"]*"[^>]*>([\s\S]*?)<\/ul>/i);
    if (timelineBlock) {
      const liRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
      let lm;
      while ((lm = liRe.exec(timelineBlock[1]))) {
        const yearM = lm[1].match(/<strong[^>]*>([\s\S]*?)<\/strong>/i);
        const textM = lm[1].match(/<span[^>]*>([\s\S]*?)<\/span>/i);
        const year = this._laoshiPlain(yearM ? yearM[1] : '');
        const desc = this._laoshiPlain(textM ? textM[1] : '');
        if (year || desc) timeline.push({ year, title: '', text: desc });
      }
    }
    const awards = [];
    const awardSection = this._laoshiSection(html, '荣誉奖项');
    if (awardSection) {
      const articleRe = /<article[^>]*>([\s\S]*?)<\/article>/gi;
      let am;
      while ((am = articleRe.exec(awardSection))) {
        const yearM = am[1].match(/<span[^>]*>([\s\S]*?)<\/span>/i);
        const titleM = am[1].match(/<strong[^>]*>([\s\S]*?)<\/strong>/i);
        const descM = am[1].match(/<p[^>]*>([\s\S]*?)<\/p>/i);
        const year = this._laoshiPlain(yearM ? yearM[1] : '');
        const title = this._laoshiPlain(titleM ? titleM[1] : '');
        const desc = this._laoshiPlain(descM ? descM[1] : '');
        if (!/待补充/.test(year + title + desc)) awards.push({ year, title, text: desc });
      }
    }
    const socialLinks = [];
    const socialSection = this._laoshiSection(html, '社交媒体与公开主页');
    if (socialSection) {
      const linkRe = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let lm;
      while ((lm = linkRe.exec(socialSection))) {
        const url = String(lm[1] || '').trim();
        if (!/^https?:\/\//i.test(url)) continue;
        const strongM = lm[2].match(/<strong[^>]*>([\s\S]*?)<\/strong>/i);
        const label = this._laoshiPlain(strongM ? strongM[1] : lm[2]) || url;
        if (!socialLinks.some((x) => x.url === url)) socialLinks.push({ label, url });
      }
    }
    const debutYear = field('出道年份').replace(/\s*年$/, '');
    const role = field('职业');
    const country = field('国家 / 地区');
    const knownFor = field('代表身份') || tags.join(' / ') || (best.profile_tags || []).join(' / ');
    return {
      provider: 'laoshi',
      sourceUrl: pageUrl,
      name: best.author || name,
      biography,
      birthday: field('出生日期') || indexedDate(best.birthday || best.birth_date || best.birth),
      deathday: '',
      placeOfBirth: field('出生地') || this._laoshiPlain(best.birthplace || best.place_of_birth || best.prefecture || ''),
      knownFor,
      homepage: (socialLinks[0] && socialLinks[0].url) || best.link || '',
      aliases,
      country,
      debutYear,
      role,
      tags,
      facts,
      timeline,
      awards,
      socialLinks,
      tmdbId: '',
      doubanId: '',
    };
  }

  _laoshiNormName(name) {
    return String(name || '')
      .normalize('NFKC')
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/[\s\u3000·・.,，。:：、'"“”‘’\-—_/\\()[\]【】]/g, '')
      .toLowerCase();
  }

  _laoshiPlain(value) {
    return String(value || '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, '')
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
  }

  _laoshiFields(html) {
    const out = {};
    const re = /<span>([^<]{1,24})<\/span><strong>([\s\S]*?)<\/strong>/g;
    let m;
    while ((m = re.exec(html))) {
      const label = this._laoshiPlain(m[1]);
      if (!out[label]) out[label] = m[2];
    }
    return out;
  }

  async _laoshiIndex() {
    const now = Date.now();
    const ttl = 24 * 60 * 60 * 1000;
    if (this.laoshiIndex && now - this.laoshiIndex.at < ttl) return this.laoshiIndex.actors;
    if (this.laoshiPending) return this.laoshiPending;
    this.laoshiPending = this.fetchJson(
      'https://laoshi.ink/assets/data/light/jav.json',
      { 'User-Agent': UA_DESKTOP, Accept: 'application/json' },
      20000,
    ).then((j) => {
      const actors = Array.isArray(j && j.rankingActors) ? j.rankingActors : [];
      this.laoshiIndex = { at: Date.now(), actors };
      this.log.info('老师图鉴索引已加载', actors.length + ' 位');
      return actors;
    }).finally(() => {
      this.laoshiPending = null;
    });
    return this.laoshiPending;
  }

  async _wikiActor(name) {
    const text = String(name || '').trim();
    const hasKana = /[\u3040-\u30ff]/u.test(text);
    const latinOnly = /[A-Za-z]/.test(text) && !/[\u3040-\u30ff\u3400-\u9fff]/u.test(text);
    const languages = latinOnly ? ['en', 'zh', 'ja'] : (hasKana ? ['ja', 'zh', 'en'] : ['ja', 'zh', 'en']);
    const want = this._personNorm(name);
    for (let i = 0; i < languages.length; i++) {
      const lang = languages[i];
      // Wikimedia 对短时间连续请求很敏感；不同语言子域也共享出口限流
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1200));
      try {
        const api = `https://${lang}.wikipedia.org/w/api.php`;
        const params = [
          'action=query', 'generator=search', `gsrsearch=${encodeURIComponent(name)}`, 'gsrlimit=6',
          'prop=extracts%7Cpageimages%7Cinfo', 'explaintext=1', 'exchars=4000', 'inprop=url',
          'pithumbsize=400', 'format=json',
        ].join('&');
        const detail = await this.fetchJson(`${api}?${params}`, {
          'User-Agent': 'MediaNest/1.0 (local media server)',
          'Api-User-Agent': 'MediaNest/1.0 (local media server)',
          Accept: 'application/json',
        }, 20000);
        const pages = Object.values((detail && detail.query && detail.query.pages) || {});
        const page = pages.find((p) => p && p.extract && this._personNorm(p.title) === want) || null;
        if (!page) continue;
        // 同名条目可能是姓氏/地名，必须有演员、艺人或人物类关键词才算命中
        if (!/(?:男優|女優|俳優|演员|演員|タレント|モデル|声優|歌手|成人|AV|監督|人物|艺人|藝人)/u.test(String(page.extract || ''))) continue;
        const bio = String(page.extract || '')
          .replace(/\r/g, '')
          .replace(/\n?={2,}\s*([^=\n]+?)\s*={2,}\n?/g, '\n$1\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
          .slice(0, 4000);
        return {
          provider: 'wikipedia',
          sourceUrl: page.fullurl || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(page.title || name)}`,
          name: page.title || name,
          biography: bio,
          birthday: '',
          placeOfBirth: '',
          knownFor: '',
          imageUrl: (page.thumbnail && page.thumbnail.source) || '',
        };
      } catch (e) {
        this.log.debug('维基演员搜索失败', lang, name, e.message);
      }
    }
    return null;
  }

  /** gfriends：GitHub 上的演员头像索引，按姓名/罗马音别名查头像；索引缓存 24 小时 */
  async _gfriendsActor(name) {
    const index = await this._gfriendsIndex();
    const key = this._personNorm(name);
    if (!key) return null;
    const hit = index.get(key);
    if (!hit) return null;
    const raw = String(hit.value || '').replace(/\?.*$/, '');
    const url = 'https://raw.githubusercontent.com/gfriends/gfriends/master/Content/'
      + String(hit.group || '').split('/').map(encodeURIComponent).join('/') + '/'
      + raw.split('/').map(encodeURIComponent).join('/');
    return {
      provider: 'gfriends',
      sourceUrl: 'https://github.com/gfriends/gfriends/tree/master/Content/' + encodeURIComponent(hit.group || ''),
      name: String(hit.file || name).replace(/\.[^.]+$/, '') || name,
      biography: '',
      birthday: '',
      deathday: '',
      placeOfBirth: '',
      knownFor: '',
      homepage: '',
      imageUrl: url,
    };
  }

  async _gfriendsIndex() {
    const now = Date.now();
    const ttl = 24 * 60 * 60 * 1000;
    if (this.gfriendsIndex && now - this.gfriendsIndex.at < ttl) return this.gfriendsIndex.map;
    if (this.gfriendsPending) return this.gfriendsPending;
    this.gfriendsPending = this.fetchJson(
      'https://raw.githubusercontent.com/gfriends/gfriends/master/Filetree.json',
      { 'User-Agent': 'MediaNest/1.0 (local media server)', Accept: 'application/json' },
      40000,
    ).then((j) => {
      const map = new Map();
      const content = (j && j.Content) || {};
      for (const [group, files] of Object.entries(content)) {
        if (!files || typeof files !== 'object') continue;
        for (const [file, value] of Object.entries(files)) {
          const key = this._personNorm(String(file || '').replace(/\.[^.]+$/, ''));
          if (key && !map.has(key)) map.set(key, { group, file, value: String(value || file) });
        }
      }
      this.gfriendsIndex = { at: Date.now(), map };
      this.log.info('gfriends 头像索引已加载', map.size + ' 个姓名');
      return map;
    }).finally(() => {
      this.gfriendsPending = null;
    });
    return this.gfriendsPending;
  }

  _personNorm(s) {
    return String(s || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/\([^)]*\)|（[^）]*）/g, '')
      .replace(/[^\p{L}\p{N}]/gu, '');
  }

  /** 手动刮削条目后，后台补充该条目前几名演员的资料；不阻塞条目刮削结果 */
  scheduleActors(actors, opts = {}) {
    if (!this.actorProfiles || this.opts.actorAuto === false) return 0;
    const limit = Math.max(0, Math.min(30, Number(this.opts.actorMaxPerItem) || 8));
    const list = (actors || []).map((a) => (typeof a === 'string' ? { name: a } : a)).filter((a) => a && a.name).slice(0, limit);
    let n = 0;
    for (const actor of list) {
      const key = String(actor.name).toLowerCase();
      if (this.actorQueued.has(key)) continue;
      this.actorQueued.add(key);
      n++;
      setTimeout(() => {
        this.scrapeActor(actor.name, actor, { auto: true, batch: true }).catch(() => {}).finally(() => this.actorQueued.delete(key));
      }, n * 80);
    }
    return n;
  }

  buildQueries(item) {
    const out = [];
    const add = (s) => {
      const v = this.normalizeQuery(s);
      if (v && !out.includes(v)) out.push(v);
    };
    const base = item.baseName || (item.path ? path.basename(item.path, path.extname(item.path)) : '');
    add(item.title);
    add(cleanTitle(base));
    add(cleanTitle(item.sourceDir ? path.basename(item.sourceDir) : ''));
    // 去掉开头单个字母+空格（如「G 功-夫女足」→「功夫女足」）
    for (const q of out.slice()) {
      const fixed = q.replace(/^[A-Za-z]\s+(?=\p{Script=Han})/u, '').replace(/[-–—]/g, '');
      add(fixed);
    }
    return out.slice(0, 4);
  }

  normalizeQuery(s) {
    let v = cleanTitle(String(s || ''));
    v = v.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}]/gu, '');
    v = v.replace(/\b(G\.?F\.?N\.?Z\.?|SDR|HDR|HQ|DOVI|DV|WEB|DL|60fps|30fps|120fps|CHS|CHT|ENG)\b/gi, ' ');
    v = v.replace(/^[A-Za-z]\s+(?=\p{Script=Han})/u, '');
    v = v.replace(/[._\-–—]+/g, ' ');
    v = v.replace(/\s{2,}/g, ' ').trim();
    return v;
  }

  async fetchJson(url, headers, timeoutMs) {
    return this.net.json(url, { headers, timeoutMs: timeoutMs || this.opts.timeoutMs || 15000 });
  }

  async fetchText(url, headers, timeoutMs) {
    let current = url;
    for (let redirects = 0; redirects <= 5; redirects++) {
      const res = await this.net.request(current, {
        headers,
        timeoutMs: timeoutMs || this.opts.timeoutMs || 15000,
        retries: 0,
      });
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        const next = new URL(String(res.headers.location), current).href;
        if (next === current) break;
        current = next;
        continue;
      }
      if (res.status >= 400) {
        throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, code: 'EHTTP' });
      }
      return res.body.toString('utf8');
    }
    throw new Error('重定向次数过多');
  }

  /** 刮削源清单 + 最近一次检测结果 + 命中统计 */
  sourcesWithHealth() {
    const tmdbKey = (this.opts && this.opts.tmdbApiKey) || '';
    return sourcesLib.listSources(this.cfg).map((s) => {
      const key = s.apiKey || (s.id === 'tmdb' ? tmdbKey : '');
      return {
        ...s,
        health: this.probes.get(s.id) || null,
        stats: this.sourceStats.get(s.id) || null,
        apiKey: key ? '••••' + String(key).slice(-4) : '',
        hasKey: !!key,
      };
    });
  }

  getProbeStatus() {
    if (this.probeJob && this.probeJob.status === 'running') {
      return { ...this.probeJob, results: { ...this.probeJob.results } };
    }
    const results = {};
    for (const [id, r] of this.probes) results[id] = r;
    const summary = this._probeSummary(Object.values(results));
    return {
      id: this.probeJob && this.probeJob.id,
      status: this.probeJob ? this.probeJob.status : 'idle',
      startedAt: this.probeJob ? this.probeJob.startedAt : 0,
      finishedAt: this.probeJob ? this.probeJob.finishedAt : 0,
      total: Object.keys(results).length,
      done: Object.keys(results).length,
      results,
      summary,
      autoDisabled: (this.probeJob && this.probeJob.autoDisabled) || [],
    };
  }

  _probeSummary(list) {
    const s = { ok: 0, blocked: 0, unknown: 0, error: 0, total: list.length };
    for (const r of list) {
      if (!r) continue;
      if (r.status === 'ok') s.ok++;
      else if (r.status === 'blocked') s.blocked++;
      else if (r.status === 'unknown' || r.status === 'key') s.unknown++;
      else s.error++;
    }
    const probeable = s.total - s.unknown;
    s.percent = probeable > 0 ? Math.round((s.ok / s.total) * 100) : 0;
    return s;
  }

  /**
   * 批量检测完成后关闭不可用接口，避免后续刮削反复等待。
   * 限流 429 视为临时状态；整批都没有可访问结果时，纯网络错误不自动关闭，防止代理/断网时误伤全部接口。
   */
  async _disableUnavailable(results) {
    const all = sourcesLib.listSources(this.cfg);
    const okCount = Object.values(results).filter((r) => r && r.status === 'ok').length;
    const targets = [];
    for (const src of all) {
      const r = results[src.id];
      if (!r || r.status === 'ok' || src.enabled === false) continue;
      const httpStatus = Number(r.httpStatus) || 0;
      if (r.status === 'blocked' && httpStatus === 429) continue;
      if (r.status === 'error' && !httpStatus && okCount === 0) continue;
      targets.push(src);
    }
    if (!targets.length) return [];

    const before = new Map(targets.map((src) => [src.id, src.enabled !== false]));
    for (const src of targets) sourcesLib.updateSource(this.cfg, src.id, { enabled: false });
    try {
      await saveConfig(this.cfg);
    } catch (e) {
      for (const src of targets) sourcesLib.updateSource(this.cfg, src.id, { enabled: before.get(src.id) });
      throw e;
    }
    const out = targets.map((src) => {
      const r = results[src.id] || {};
      return { id: src.id, name: src.name, status: r.status || '', reason: r.reason || '', httpStatus: Number(r.httpStatus) || 0 };
    });
    this.log.info('自动关闭不可用刮削源', out.map((x) => x.id).join(','));
    return out;
  }

  async probeOne(srcId, opts = {}) {
    const src = sourcesLib.getSource(this.cfg, srcId);
    if (!src) throw Object.assign(new Error('刮削源不存在'), { statusCode: 404 });
    const started = Date.now();
    const key = src.apiKey || (src.id === 'tmdb' ? this.opts.tmdbApiKey : '');
    let result;
    if (src.adapter === 'localframe') {
      result = {
        status: 'ok',
        ok: true,
        httpStatus: 0,
        elapsedMs: 0,
        reason: '本地功能，无需联网',
      };
    } else if (src.needKey && !key) {
      result = {
        status: 'unknown',
        ok: false,
        httpStatus: 0,
        elapsedMs: 0,
        reason: '缺少凭据 ' + (src.id === 'theporndb' ? 'api_token' : 'API Key'),
      };
    } else {
      const url = src.probe || src.base;
      const headers = {};
      if (src.id === 'theporndb' && key) headers.Authorization = 'Bearer ' + key;
      result = await this.net.probe(url, {
        timeoutMs: Math.max(2000, Number(opts.timeoutMs) || 8000),
        headers,
        proxy: src.proxy || undefined,
      });
    }
    const out = { ...result, id: src.id, name: src.name, kind: src.kind, at: Date.now(), elapsedMs: result.elapsedMs || (Date.now() - started) };
    this.probes.set(src.id, out);
    return out;
  }

  /** 批量检测；正在跑时直接返回当前任务，避免重复打站点 */
  async startProbe(ids) {
    if (this.probeJob && this.probeJob.status === 'running') return this.getProbeStatus();
    const want = Array.isArray(ids) && ids.length ? new Set(ids) : null;
    const list = sourcesLib.listSources(this.cfg).filter((s) => !want || want.has(s.id));
    const job = {
      id: 'probe_' + Date.now().toString(36),
      status: 'running',
      startedAt: Date.now(),
      finishedAt: 0,
      total: list.length,
      done: 0,
      current: '',
      results: {},
    };
    this.probeJob = job;
    this._runProbe(job, list).catch((e) => {
      job.status = 'error';
      job.finishedAt = Date.now();
      this.log.warn('刮削源批量检测失败', e.message);
    });
    return this.getProbeStatus();
  }

  async _runProbe(job, list) {
    const concurrency = 5;
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        const src = list[i];
        job.current = src.name;
        try {
          const r = await this.probeOne(src.id);
          job.results[src.id] = r;
        } catch (e) {
          job.results[src.id] = { id: src.id, name: src.name, status: 'error', reason: e.message, elapsedMs: 0, at: Date.now() };
        }
        job.done++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
    job.current = '';
    try {
      job.autoDisabled = await this._disableUnavailable(job.results);
    } catch (e) {
      job.autoDisabled = [];
      this.log.warn('自动关闭不可用刮削源失败', e.message);
    }
    job.status = 'done';
    job.finishedAt = Date.now();
    this.log.info('刮削源检测完成', `${job.done}/${job.total}`, JSON.stringify(this._probeSummary(Object.values(job.results))));
  }

  async searchDouban(item, query) {
    if (this.opts.douban === false) return null;
    const url = 'https://movie.douban.com/j/subject_suggest?q=' + encodeURIComponent(query);
    const list = await this.fetchJson(url, { 'User-Agent': UA_DESKTOP, Referer: 'https://movie.douban.com/' });
    if (!Array.isArray(list) || !list.length) return null;
    const wantType = item.type === 'series' ? 'tv' : 'movie';
    const year = Number(item.year) || yearFromName(item.title) || yearFromName(item.sourceDir);
    let best = null;
    let bestScore = -1;
    for (const c of list) {
      if (!c || !c.id) continue;
      const ct = String(c.type || '').toLowerCase();
      // 豆瓣 suggest 对剧集也常返回 type=movie，用 episode 字段识别剧集
      const candidateTv = ct === 'tv' || /^\d+$/.test(String(c.episode || ''));
      if (wantType === 'tv' && !candidateTv) continue;
      if (wantType === 'movie' && candidateTv) continue;
      let score = 0;
      const a = this.normTitle(c.title);
      const b = this.normTitle(query);
      if (a === b) score += 100;
      else if (a.includes(b) || b.includes(a)) score += 55;
      if (year && Number(c.year) === year) score += 40;
      else if (year && Math.abs(Number(c.year) - year) <= 1) score += 10;
      score += 15;
      if (score > bestScore) { best = c; bestScore = score; }
    }
    if (!best || bestScore < 25) return null;
    return { provider: 'douban', adapter: 'douban', id: String(best.id), type: wantType, query, candidate: best };
  }

  async searchTmdb(item, query) {
    const key = this.opts.tmdbApiKey;
    if (!key) return null;
    const kind = item.type === 'series' ? 'tv' : 'movie';
    const year = Number(item.year) || yearFromName(item.title) || 0;
    const url = `https://api.themoviedb.org/3/search/${kind}?api_key=${encodeURIComponent(key)}&language=zh-CN&query=${encodeURIComponent(query)}${year ? `&year=${year}` : ''}`;
    const j = await this.fetchJson(url, { Accept: 'application/json' });
    const list = (j && j.results) || [];
    if (!list.length) return null;
    let best = null;
    let score = -1;
    for (const c of list) {
      let s = 0;
      if (this.normTitle(c.title || c.name) === this.normTitle(query)) s += 100;
      if (year && String(c.release_date || c.first_air_date || '').slice(0, 4) === String(year)) s += 40;
      if ((c.vote_count || 0) > 50) s += 5;
      if (s > score) { score = s; best = c; }
    }
    if (!best || score < 25) return null;
    return { provider: 'tmdb', adapter: 'tmdb', id: String(best.id), type: kind, query, candidate: best };
  }

  /**
   * 通用 HTML 站点检索：先抓搜索结果页，选出最像目标条目的链接，再抓详情页解析字段。
   * 只取文字，不下载这些站点的海报/截图（内容安全 + 很多站点禁止外链）。
   */
  async _searchHtmlSource(item, src, query) {
    const url = sourcesLib.parseSearchUrl(src, query);
    if (!url) throw new Error('该接口未配置检索地址');
    const html = await this.fetchText(url, { Accept: 'text/html,application/xhtml+xml', Referer: src.base + '/' }, this.opts.timeoutMs || 15000);
    const links = this._htmlCandidates(html, src);
    if (!links.length) return null;
    const want = this.normTitle(query);
    const code = (query.match(/[A-Za-z]{2,6}-?\d{3,6}/) || [''])[0].toUpperCase();
    let best = links.find((l) => (code && this.normTitle(l.text).includes(this.normTitle(code))) || this.normTitle(l.text) === want);
    if (!best) best = links.find((l) => want && this.normTitle(l.text).includes(want));
    if (!best) best = links[0];
    let detailHtml = html;
    const detailUrl = best.href || url;
    if (detailUrl !== url) {
      detailHtml = await this.fetchText(detailUrl, { Accept: 'text/html', Referer: url }, this.opts.timeoutMs || 15000);
    }
    const meta = this._parseHtmlMeta(detailHtml, src, { query, fallbackTitle: best.text });
    if (!meta.title) return null;
    return { provider: src.id, adapter: 'html', sourceUrl: detailUrl, meta };
  }

  _absUrl(href, base) {
    try {
      if (/^https?:\/\//i.test(href)) return href;
      return new URL(href, base || 'https://example.com').href;
    } catch {
      return href;
    }
  }

  _htmlCandidates(html, src) {
    const out = [];
    const seen = new Set();
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html))) {
      const hrefM = m[1].match(/href\s*=\s*["']([^"']+)["']/i);
      if (!hrefM) continue;
      const href = this._absUrl(hrefM[1], src.base);
      if (!/^https?:\/\//i.test(href)) continue;
      if (/(login|register|signup|cart|javascript:|mailto:|#|\/tag\/|\/genre\/|\/label\/|\/maker\/|\/series\/|\/actress|\/star|\/actor)/i.test(href)) continue;
      const text = this._laoshiPlain(m[2]);
      if (text.length < 4 || seen.has(href)) continue;
      seen.add(href);
      out.push({ href, text });
    }
    return out.slice(0, 40);
  }

  _parseHtmlMeta(html, src, ctx = {}) {
    const head = String(html || '');
    const text = this._laoshiPlain(head);
    const pick = (re) => {
      const m = head.match(re);
      return m ? this._laoshiPlain(m[1]) : '';
    };
    const stripSite = (s) => String(s || '')
      .replace(/\s*[|｜\-–—]\s*[^|｜\-–—]{2,30}$/u, '')
      .trim();
    const title = stripSite(
      pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
      || pick(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)
      || pick(/<h1[^>]*>([\s\S]{1,200}?)<\/h1>/i)
      || pick(/<title[^>]*>([\s\S]{1,200}?)<\/title>/i)
      || ctx.fallbackTitle || '',
    );
    const desc = pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i)
      || pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i);
    const dateM = text.match(/(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
    const premiered = dateM ? `${dateM[1]}-${String(dateM[2]).padStart(2, '0')}-${String(dateM[3]).padStart(2, '0')}` : '';
    const codeM = text.match(/\b([A-Z]{2,6})-?(\d{2,6})\b/);
    const code = codeM ? `${codeM[1]}-${codeM[2]}` : '';
    const actress = [];
    const starRe = /<a\b[^>]+href=["'][^"']*\/(?:star|actress|actor|performer)\/[^"']*["'][^>]*>([\s\S]{1,60}?)<\/a>/gi;
    let sm;
    while ((sm = starRe.exec(head))) {
      const n = this._laoshiPlain(sm[1]);
      if (n && n.length <= 20 && !actress.includes(n)) actress.push(n);
    }
    const tags = [];
    const tagRe = /<a\b[^>]+href=["'][^"']*\/(?:genre|tag|theme|category)\/[^"']*["'][^>]*>([\s\S]{1,40}?)<\/a>/gi;
    let tm;
    while ((tm = tagRe.exec(head))) {
      const n = this._laoshiPlain(tm[1]);
      if (n && n.length <= 20 && !tags.includes(n)) tags.push(n);
    }
    const label = (names) => {
      for (const n of names) {
        const re = new RegExp(n + '[^\\n]{0,6}[:：]?\\s*([^\\n]{2,40})');
        const m = text.match(re);
        if (m) return String(m[1]).trim();
      }
      return '';
    };
    const studio = label(['メーカー', '製作', '制作', 'スタジオ', '厂牌', '片商', 'Studio', 'Maker']);
    const runtimeM = text.match(/(\d{2,3})\s*(?:分钟|分|min)/);
    const ratingM = text.match(/(\d(?:\.\d)?)\s*(?:\/\s*10|分|点)/);

    const out = {
      title: title || ctx.fallbackTitle || ctx.query || '',
      originalTitle: '',
      year: premiered ? Number(premiered.slice(0, 4)) : (Number((ctx.query || '').match(/20\d{2}/)) || null),
      plot: String(desc || '').slice(0, 2000),
      genres: tags.slice(0, 8),
      countries: /日本|Japan|東京|Tokyo/.test(text) ? ['日本'] : [],
      languages: [],
      directors: [],
      actors: actress.slice(0, 20).map((n, i) => ({ name: n, role: '', order: i, thumb: '' })),
      rating: ratingM ? Number(ratingM[1]) : 0,
      votes: 0,
      runtimeMin: runtimeM ? Number(runtimeM[1]) : 0,
      premiered,
      mpaa: '',
      studios: studio ? [studio] : [],
      tags: (code ? [code] : []).concat(tags).slice(0, 10),
    };
    return out;
  }

  /** ThePornDB：官方 JSON API，需要 api_token */
  async _searchThePornDb(item, src, query) {
    const key = src.apiKey || '';
    if (!key) throw Object.assign(new Error('缺少 api_token'), { code: 'ENOKEY' });
    const url = sourcesLib.parseSearchUrl(src, query) || `https://api.theporndb.net/movies?q=${encodeURIComponent(query)}`;
    const j = await this.fetchJson(url, { Authorization: 'Bearer ' + key, Accept: 'application/json' });
    const list = (j && (j.data || j.movies)) || [];
    if (!Array.isArray(list) || !list.length) return null;
    const first = list[0];
    const date = String(first.date || first.release_date || '');
    const meta = {
      title: first.title || query,
      originalTitle: '',
      year: date ? Number(date.slice(0, 4)) : null,
      plot: String(first.description || first.details || '').slice(0, 2000),
      genres: (first.tags || []).map((t) => (typeof t === 'string' ? t : t.name)).filter(Boolean),
      countries: [],
      languages: [],
      directors: [],
      actors: (first.performers || []).map((p, i) => ({ name: (p && (p.name || p.full_name)) || '', role: '', order: i, thumb: '' })).filter((a) => a.name),
      rating: 0,
      votes: 0,
      runtimeMin: 0,
      premiered: date,
      mpaa: '',
      studios: (first.site && first.site.name) ? [first.site.name] : [],
      tags: [],
    };
    return { provider: src.id, adapter: 'html', sourceUrl: `https://www.theporndb.net/movies/${first.id || ''}`, meta };
  }

  /** 用文字元数据落盘；封面只从本地视频截帧，不下载站点图片 */
  async _applyHtmlSource(item, match) {
    const parsedTitle = String((match.meta && match.meta.title) || match.title || '').trim();
    if (this._isBadMatch({ title: parsedTitle })) {
      throw new Error('刮削结果疑似跳转/错误页：' + parsedTitle.slice(0, 60));
    }
    const dir = this.cache.itemDir(item.libId, item.id);
    await fsp.mkdir(dir, { recursive: true });
    const meta = {
      ...match.meta,
      scraped: true,
      scrapeSource: match.provider,
      scrapeUrl: match.sourceUrl || '',
    };
    const files = {};
    const frame = await this._frameToFile(item, 'scraped-backdrop.jpg').catch(() => null);
    if (frame) {
      files.backdrop = frame;
      files.poster = 'scraped-poster.jpg';
      await fsp.copyFile(path.join(dir, frame), path.join(dir, files.poster)).catch(() => {});
    }
    const xml = this.buildNfo({ ...item, ...meta });
    await this.cache.saveScraped(item, { meta, provider: match.provider, sourceUrl: match.sourceUrl || '' }, files);
    await this.cache.saveGeneratedNfo(item, xml, match.provider);
    Object.assign(item, meta);
    item.updatedAt = Date.now();
    await this.store.putItem(item);
    return { mode: 'matched', provider: match.provider, item, metadata: meta, files };
  }

  async _applyDouban(item, match) {
    const kind = match.type === 'tv' ? 'tv' : 'movie';
    const id = match.id;
    await fsp.mkdir(this.cache.itemDir(item.libId, item.id), { recursive: true });
    const detail = await this.fetchJson(
      `https://m.douban.com/rexxar/api/v2/${kind}/${id}`,
      { 'User-Agent': UA_MOBILE, Referer: `https://m.douban.com/${kind}/subject/${id}/` },
      this.opts.timeoutMs || 15000,
    );
    const d = this.mapDouban(detail, item);
    const posterUrl = (detail.pic && (detail.pic.large || detail.pic.normal)) || detail.cover_url || '';
    const files = {};
    if (posterUrl) {
      const img = await this.downloadImage(posterUrl);
      if (img) {
        const ext = img.ext || '.jpg';
        files.poster = 'scraped-poster' + ext;
        await fsp.writeFile(path.join(this.cache.itemDir(item.libId, item.id), files.poster), img.buf);
      }
    }
    const frame = await this._frameToFile(item, 'scraped-backdrop.jpg');
    if (frame) files.backdrop = frame;
    if (!files.poster && files.backdrop) {
      files.poster = 'scraped-poster.jpg';
      await fsp.copyFile(path.join(this.cache.itemDir(item.libId, item.id), files.backdrop), path.join(this.cache.itemDir(item.libId, item.id), files.poster));
    }
    if (!files.poster) throw new Error('豆瓣没有可用海报，且视频帧截取失败');

    const meta = { ...d, scraped: true, scrapeSource: 'douban', scrapeId: id, scrapeUrl: `https://movie.douban.com/subject/${id}/` };
    const xml = this.buildNfo({ ...item, ...meta });
    await this.cache.saveScraped(item, { meta, provider: 'douban', subjectId: id }, files);
    await this.cache.saveGeneratedNfo(item, xml, 'douban:' + id);
    Object.assign(item, meta);
    item.updatedAt = Date.now();
    await this.store.putItem(item);
    return { mode: 'matched', provider: 'douban', item, metadata: d, files };
  }

  mapDouban(j, item) {
    const years = String(j.year || '').match(/[12]\d{3}/);
    const runtime = (j.durations && j.durations[0] && String(j.durations[0]).match(/\d+/) || [])[0];
    const pub = (j.pubdate && j.pubdate[0]) || j.release_date || '';
    const date = String(pub).match(/[12]\d{3}-\d{2}-\d{2}/);
    const actors = (j.actors || []).map((a, i) => ({ name: a.name, role: a.role || '', order: i, thumb: '', doubanId: a.id ? String(a.id) : null })).filter((a) => a.name);
    const out = {
      title: j.title || item.title,
      originalTitle: j.original_title || item.originalTitle || '',
      year: years ? Number(years[0]) : (item.year || null),
      plot: String(j.intro || '').trim(),
      genres: j.genres || [],
      countries: j.countries || [],
      languages: j.languages || [],
      directors: (j.directors || []).map((x) => x.name).filter(Boolean),
      actors,
      rating: (j.rating && j.rating.value) || item.rating || 0,
      votes: (j.rating && j.rating.count) || item.votes || 0,
      runtimeMin: runtime ? Number(runtime) : (item.runtimeMin || 0),
      premiered: date ? date[0] : (item.premiered || ''),
      mpaa: item.mpaa || '',
      studios: item.studios || [],
      tags: (j.tags || []).map((t) => (typeof t === 'string' ? t : t.name)).filter(Boolean),
    };
    return out;
  }

  async _applyTmdb(item, match) {
    const key = this.opts.tmdbApiKey;
    const kind = match.type === 'tv' ? 'tv' : 'movie';
    const id = match.id;
    await fsp.mkdir(this.cache.itemDir(item.libId, item.id), { recursive: true });
    const j = await this.fetchJson(
      `https://api.themoviedb.org/3/${kind}/${id}?api_key=${encodeURIComponent(key)}&language=zh-CN&append_to_response=credits`,
      { Accept: 'application/json' },
      this.opts.timeoutMs || 15000,
    );
    const date = j.release_date || j.first_air_date || '';
    const meta = {
      title: j.title || j.name || item.title,
      originalTitle: j.original_title || j.original_name || '',
      year: date ? Number(String(date).slice(0, 4)) : null,
      plot: j.overview || '',
      genres: (j.genres || []).map((g) => g.name).filter(Boolean),
      countries: (j.production_countries || []).map((c) => c.name).filter(Boolean),
      languages: (j.spoken_languages || []).map((x) => x.name).filter(Boolean),
      directors: ((j.credits && j.credits.crew) || []).filter((c) => c.job === 'Director').map((c) => c.name),
      actors: ((j.credits && j.credits.cast) || []).slice(0, 20).map((a, i) => ({ name: a.name, role: a.character || '', order: i, thumb: '', tmdbId: a.id ? String(a.id) : null })),
      rating: Number(j.vote_average) || 0,
      votes: Number(j.vote_count) || 0,
      runtimeMin: Number(j.runtime) || (j.episode_run_time && j.episode_run_time[0]) || item.runtimeMin || 0,
      premiered: date,
      studios: (j.production_companies || []).map((c) => c.name).filter(Boolean),
      tags: (j.keywords && j.keywords.keywords || []).map((k) => k.name).filter(Boolean),
      scraped: true,
      scrapeSource: 'tmdb',
      scrapeId: id,
      scrapeUrl: `https://www.themoviedb.org/${kind}/${id}`,
    };
    const files = {};
    if (j.poster_path) {
      const img = await this.downloadImage('https://image.tmdb.org/t/p/w500' + j.poster_path);
      if (img) {
        const ext = img.ext || '.jpg';
        files.poster = 'scraped-poster' + ext;
        await fsp.writeFile(path.join(this.cache.itemDir(item.libId, item.id), files.poster), img.buf);
      }
    }
    if (j.backdrop_path) {
      const img = await this.downloadImage('https://image.tmdb.org/t/p/w1280' + j.backdrop_path);
      if (img) {
        const ext = img.ext || '.jpg';
        files.backdrop = 'scraped-backdrop' + ext;
        await fsp.writeFile(path.join(this.cache.itemDir(item.libId, item.id), files.backdrop), img.buf);
      }
    }
    if (!files.backdrop) files.backdrop = await this._frameToFile(item, 'scraped-backdrop.jpg');
    if (!files.poster && files.backdrop) {
      files.poster = 'scraped-poster.jpg';
      await fsp.copyFile(path.join(this.cache.itemDir(item.libId, item.id), files.backdrop), path.join(this.cache.itemDir(item.libId, item.id), files.poster));
    }
    if (!files.poster) throw new Error('TMDB 没有可用海报，且视频帧截取失败');

    const xml = this.buildNfo({ ...item, ...meta });
    await this.cache.saveScraped(item, { meta, provider: 'tmdb', subjectId: id }, files);
    await this.cache.saveGeneratedNfo(item, xml, 'tmdb:' + id);
    Object.assign(item, meta);
    item.updatedAt = Date.now();
    await this.store.putItem(item);
    return { mode: 'matched', provider: 'tmdb', item, metadata: meta, files };
  }

  async _fallbackFrame(item) {
    const frame = await this._frameToFile(item, 'scraped-backdrop.jpg');
    if (!frame) throw Object.assign(new Error('随机帧封面生成失败'), { statusCode: 502 });
    await fsp.copyFile(
      path.join(this.cache.itemDir(item.libId, item.id), frame),
      path.join(this.cache.itemDir(item.libId, item.id), 'scraped-poster.jpg'),
    );
    const folderTitle = item.sourceDir ? this.normalizeQuery(path.basename(item.sourceDir)) : '';
    // 本地随机帧是用户明确选择的兜底来源：标题也以文件名/目录名重新生成，
    // 避免之前在线源写错的标题被“只换封面”保留下来。
    const fileBase = item.baseName || (item.path ? path.basename(item.path, path.extname(item.path)) : '');
    const fileTitle = this.normalizeQuery(fileBase);
    const meta = {
      scraped: true,
      scrapeSource: 'frame',
      title: fileTitle || folderTitle || this.normalizeQuery(item.title) || item.title,
      year: item.year || yearFromName(item.sourceDir || '') || null,
      runtimeMin: item.runtimeMin || Math.round((item.tech && item.tech.durationSeconds || 0) / 60) || 0,
    };
    const xml = this.buildNfo({ ...item, ...meta });
    await this.cache.saveScraped(item, {
      meta,
      provider: 'frame',
    }, { poster: 'scraped-poster.jpg', backdrop: frame });
    await this.cache.saveGeneratedNfo(item, xml, 'frame');
    Object.assign(item, meta);
    item.updatedAt = Date.now();
    await this.store.putItem(item);
    return { mode: 'frame', provider: 'none', item, files: { poster: 'scraped-poster.jpg', backdrop: frame } };
  }

  async downloadImage(url) {
    if (!url) return null;
    const img = await this.net.image(url, {
      headers: { Referer: 'https://movie.douban.com/' },
      timeoutMs: this.opts.timeoutMs || 15000,
    });
    if (img.buf.length > 20 * 1024 * 1024) throw new Error('图片过大');
    return img;
  }

  /** 找到可用于截图的视频文件；剧集顶层通常只有目录，取该剧第一集视频 */
  _framePath(item) {
    if (item.type === 'series' && this.store) {
      const eps = this.store.listItems({ libId: item.libId, type: 'episode', limit: 100000 }).items
        .filter((ep) => ep.seriesId === item.id && ep.path);
      if (eps[0] && eps[0].path) return eps[0].path;
    }
    return item.path || '';
  }

  /** 截取视频随机一帧写入缓存目录，返回文件名 */
  async _frameToFile(item, outName) {
    const ffmpeg = this.cfg && this.cfg.ffmpeg;
    const videoPath = this._framePath(item);
    if (!ffmpeg || !videoPath) return null;
    const dir = this.cache.itemDir(item.libId, item.id);
    await fsp.mkdir(dir, { recursive: true });
    const out = path.join(dir, outName);
    const duration = Number(item.tech && item.tech.durationSeconds) || Number(item.runtimeMin) * 60 || 0;
    const times = duration > 20
      ? [duration * (0.18 + Math.random() * 0.5), duration * (0.55 + Math.random() * 0.2)]
      : [2, 5];
    for (const t of times) {
      try {
        await this.runFfmpeg(ffmpeg, [
          '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-ss', String(Math.max(1, Math.floor(t))),
          '-i', videoPath,
          '-frames:v', '1',
          '-vf', 'scale=1280:-2',
          '-q:v', '3', '-y', out,
        ], 60000);
        const st = await fsp.stat(out);
        if (st.size > 1024) return outName;
      } catch (e) {
        this.log.debug('截图失败', item.id, Math.floor(t), e.message);
      }
    }
    return null;
  }

  runFfmpeg(bin, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      const p = spawn(bin, args, { windowsHide: true });
      let err = '';
      const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } reject(new Error('ffmpeg 超时')); }, timeoutMs || 60000);
      p.stderr.on('data', (d) => { if (err.length < 2000) err += d.toString(); });
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('ffmpeg ' + code + ' ' + err.split('\n').slice(-2).join(' '))); });
    });
  }

  normTitle(s) {
    return String(s || '').toLowerCase().replace(/[^\p{Script=Han}a-z0-9]/gu, '');
  }

  buildNfo(it) {
    const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const root = it.type === 'series' ? 'tvshow' : 'movie';
    const plot = it.plot || '';
    const genres = (it.genres || []).map((g) => `  <genre>${esc(g)}</genre>`).join('\n');
    const countries = (it.countries || []).map((c) => `  <country>${esc(c)}</country>`).join('\n');
    const directors = (it.directors || []).map((d) => `  <director>${esc(d)}</director>`).join('\n');
    const actors = (it.actors || []).slice(0, 30).map((a) => `  <actor>\n    <name>${esc(a.name)}</name>\n    <role>${esc(a.role || '')}</role>\n    <order>${Number(a.order) || 0}</order>\n  </actor>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<${root}>
  <title>${esc(it.title)}</title>
  <originaltitle>${esc(it.originalTitle || '')}</originaltitle>
  <year>${esc(it.year || '')}</year>
  <premiered>${esc(it.premiered || '')}</premiered>
  <runtime>${Number(it.runtimeMin) || 0}</runtime>
  <rating>${Number(it.rating) || 0}</rating>
  <votes>${Number(it.votes) || 0}</votes>
  <plot>${esc(plot)}</plot>
${genres}
${countries}
${directors}
${actors}
  <source>${esc(it.scrapeSource || '')}</source>
</${root}>
`;
  }
}

module.exports = { Scraper };
