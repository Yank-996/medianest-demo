'use strict';
/**
 * 媒体库扫描器。
 *
 * 支持 Emby / Jellyfin / tinyMediaManager 生成的目录约定：
 *   电影：  影片目录/xxx.nfo + poster.jpg + fanart.jpg + 视频文件
 *   剧集：  tvshow.nfo + Season 01/ + S01E01.mkv + S01E01.nfo + 同名 -thumb.jpg
 *   音乐：  album.nfo + cover.jpg + 音轨文件
 *
 * 云盘优化（关键）：
 *   - 每个目录只 readdir 一次，不为每个文件额外 stat；
 *   - 云盘库在目录结构签名未变时直接复用上次索引，不重读 NFO（TTL 由 cacheVerifyHours 控制）；
 *   - 扫描完成后把 NFO/图片交给缓存队列后台抓取，扫描本身不被网盘拖慢；
 *   - 目录结构变化才重读，且单目录失败不会清空整个库。
 */
const path = require('node:path');
const { isVideo, isAudio, isImage, isSubtitle, shortHash, cleanTitle, sortTitle, parseEpisodeTag, basenameNoExt, extOf, yearFromName } = require('./util');
const { parseNfoText, kindFromFilename } = require('./nfo');
const { decodeText } = require('./fsx');
const { MediaCache } = require('./cache');

const SEASON_DIR_RE = /^(season|s)[\s._-]*(\d{1,3})$/i;
const SEASON_CN_RE = /^第\s*(\d{1,3})\s*季$/;
const SPECIALS_RE = /^(specials?|sp|season\s*0)$/i;
const ARTWORK_RE = /^(poster|fanart|folder|backdrop|banner|logo|thumb|landscape|clearart|discart)\.(jpe?g|png|webp|gif|bmp)$/i;

function isArtworkName(name) {
  return ARTWORK_RE.test(String(name || ''));
}

/** ffprobe 标签键大小写不统一（ID3 小写、FLAC 大写），统一按小写取值。 */
function tagValue(tags, ...keys) {
  if (!tags) return '';
  for (const key of keys) {
    const v = tags[String(key).toLowerCase()];
    if (v !== undefined && v !== null && String(v).trim()) return String(v).trim();
  }
  return '';
}

function tagInt(tags, ...keys) {
  const v = tagValue(tags, ...keys);
  const m = /^-?\d+/.exec(v);
  return m ? Number(m[0]) : null;
}

/** 内嵌歌词在不同容器里的标签名：ID3 USLT→lyrics-eng，FLAC→lyrics，部分工具写 syncedlyrics。 */
function tagLyrics(tags) {
  if (!tags) return '';
  for (const key of Object.keys(tags)) {
    if (/^(lyrics|syncedlyrics|unsyncedlyrics|lyrics-.*|.*-lyrics)$/i.test(key)) {
      const text = String(tags[key] || '').trim();
      // 逐行 LRC 优先；没有时间轴的纯文本歌词也保留，由播放器按普通文本展示。
      if (text.length > 20 && (/\[\d{1,2}:\d{1,2}/.test(text) || text.includes('\n'))) return text;
    }
  }
  return '';
}

function tagYear(tags) {
  const v = tagValue(tags, 'date', 'year', 'tdor', 'originaldate');
  const m = /(19|20)\d{2}/.exec(v);
  return m ? Number(m[0]) : null;
}

function splitGenres(value) {
  return String(value || '').split(/[;/,、]/).map((s) => s.trim()).filter(Boolean).slice(0, 6);
}

const ALBUM_PLACEHOLDER_RE = /^(未分类专辑|未知专辑|未知|unknown(\s*album)?|<unknown>|various artists)$/i;
function realAlbumName(value) {
  const v = String(value || '').trim();
  return v && !ALBUM_PLACEHOLDER_RE.test(v) ? v : '';
}

/** 标签标题里常见的「01、歌名」前缀：仅当数字与音轨号一致时去掉，避免误伤 “7 rings”。 */
function stripTrackPrefix(title, trackNumber) {
  const m = /^(\d{1,3})\s*[、.．\-_]\s*(.+)$/.exec(String(title || '').trim());
  if (m && Number(m[1]) === Number(trackNumber)) return m[2].trim();
  return String(title || '').trim();
}

/** 少数压制工具会把时长写进标题（如“无双 3:51”），去掉尾部时长但保留正常歌名。 */
function stripTitleDuration(title) {
  const raw = String(title || '').trim();
  const cleaned = raw.replace(/\s*[（(\[]?\s*\d{1,2}[:：]\d{2}(?:[.．]\d{1,3})?\s*[)）\]]?\s*$/, '').trim();
  return cleaned || raw;
}

/**
 * Emby 的文件堆叠（Split video files / file stacking）后缀。
 * 官方支持 part# / cd# / dvd# / pt# / disk# / disc#，其中 # 为 1-9 或 A-D；
 * 也支持 moviename#.ext 的 A-D 写法。这里统一大小写不敏感。
 */
const STACK_SUFFIX_RE = /^(.*?)(?:[\s._-]*(part|cd|dvd|pt|disk|disc)[\s._-]*([1-9A-D]))$/i;
const STACK_LETTER_RE = /^(.*?)([A-D])$/i;
// 扫描布局版本：文件名堆叠等解析规则变化时递增，令云盘库旧目录签名失效并重新解析一次
const SCAN_LAYOUT_VERSION = 2;

function stackOrder(index) {
  const v = String(index || '').toUpperCase();
  if (/^[1-9]$/.test(v)) return Number(v);
  if (/^[A-D]$/.test(v)) return 10 + (v.charCodeAt(0) - 65);
  return 99;
}

function parseStackSuffix(base) {
  const name = String(base || '').trim();
  if (!name) return null;
  let m = name.match(STACK_SUFFIX_RE);
  if (m && m[1].trim()) {
    const tag = m[2].toUpperCase();
    const index = m[3].toUpperCase();
    return {
      stem: m[1].replace(/[\s._-]+$/, '').trim(),
      tag, index, order: stackOrder(index), label: tag + index, loose: false,
    };
  }
  // Emby 也接受 AvatarA.mkv / AvatarB.mkv，只有同目录至少两个不同字母才视为堆叠
  m = name.match(STACK_LETTER_RE);
  if (m && m[1].trim()) {
    const index = m[2].toUpperCase();
    return {
      stem: m[1].trim(), tag: '', index, order: stackOrder(index), label: index, loose: true,
    };
  }
  return null;
}

function stackStemKey(stem) {
  return String(stem || '')
    .toLowerCase()
    .replace(/\b(2160p|1080p|720p|480p|4k|8k|uhd|hq|sd|bluray|brrip|web-?dl|webrip|hdtv|dvdrip|remux|hevc|h\.?264|h\.?265|x264|x265|aac|dts|ddp?5\.1|truehd|atmos|hdr10?|10bit|proper|repack|sdr|hdr|dovi|dv|60fps|30fps)\b/gi, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 旧索引里的标题可能还带着 CD1 / Part2，主条目和额外部分统一去掉尾部堆叠标签 */
function cleanStackTitle(title, stack) {
  const text = String(title || '').trim();
  const m = text.match(STACK_SUFFIX_RE);
  if (m && m[1].trim()) return m[1].trim();
  return text;
}

/** 扫描被用户主动停止时抛出，用来区别于真正的目录/文件错误 */
class ScanStoppedError extends Error {
  constructor(message = '扫描已停止') {
    super(message);
    this.name = 'ScanStoppedError';
    this.code = 'SCAN_STOPPED';
  }
}

function seasonNumberOfDir(name) {
  const n = String(name || '').trim();
  let m = SEASON_DIR_RE.exec(n);
  if (m) return Number(m[2]);
  m = SEASON_CN_RE.exec(n);
  if (m) return Number(m[1]);
  if (SPECIALS_RE.test(n)) return 0;
  m = /^season\s*(\d{1,3})\b/i.exec(n);
  if (m) return Number(m[1]);
  return null;
}

class Scanner {
  constructor(cfg, log, fsx, store, cache, prober, lyrics = null) {
    this.cfg = cfg;
    this.log = log;
    this.fsx = fsx;
    this.store = store;
    this.cache = cache;
    this.prober = prober;
    this.lyrics = lyrics;
    this.states = new Map();
    this.ctxs = new Map();
    this.onScanDone = null;
  }

  /**
   * 整理旧版扫描结果：同目录的 CD1/CD2、Part1/Part2 等曾经被写成独立条目，
   * 这里按当前堆叠规则合并成「一个主条目 + hidden 额外部分」，保留主条目 id、
   * 收藏和播放进度；重复执行是幂等的。
   */
  repairStackedItems() {
    let groups = 0;
    let merged = 0;
    let cleaned = 0;
    for (const lib of this.cfg.libraries) {
      const listed = this.store.listItems({ libId: lib.id, includeHidden: true });
      const items = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.items) ? listed.items : []);
      const buckets = new Map();
      for (const it of items) {
        if (!it.path || !['movie', 'episode'].includes(it.type)) continue;
        const stack = parseStackSuffix(basenameNoExt(it.path));
        if (!stack) continue;
        const dir = path.dirname(it.path).toLowerCase();
        const tagKey = stack.loose ? 'letter' : stack.tag;
        const key = [it.type, it.parentId || '', dir, stackStemKey(stack.stem), tagKey].join('|');
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push({ item: it, stack });
      }

      const updates = [];
      for (const units of buckets.values()) {
        // 同一分段号只保留一个（通常就是唯一文件），不同分段号才构成堆叠
        const byOrder = new Map();
        for (const u of units) {
          const prev = byOrder.get(u.stack.order);
          if (!prev || (prev.item.hidden && !u.item.hidden)) byOrder.set(u.stack.order, u);
        }
        const list = [...byOrder.values()].sort((a, b) => a.stack.order - b.stack.order);
        if (list.length < 2) continue;
        const primaryUnit = list[0];
        const primary = primaryUnit.item;
        let primaryChanged = false;

        if (primary.hidden || primary.partOf) {
          primary.hidden = false;
          primary.partOf = null;
          primaryChanged = true;
        }
        const mainTitle = cleanStackTitle(primary.title, primaryUnit.stack);
        if (mainTitle && mainTitle !== primary.title) {
          primary.title = mainTitle;
          primary.sortTitle = sortTitle(mainTitle);
          primaryChanged = true;
          cleaned++;
        }
        const mainBase = primaryUnit.stack.stem || primary.baseName;
        if (mainBase && primary.baseName !== mainBase) {
          primary.baseName = mainBase;
          primaryChanged = true;
        }
        const labelChanged = !primary.stacked || primary.partCount !== list.length || primary.stackLabel !== primaryUnit.stack.label;
        primary.stacked = true;
        primary.partCount = list.length;
        primary.stackLabel = primaryUnit.stack.label;
        if (primaryChanged || labelChanged) {
          primary.updatedAt = Date.now();
          updates.push(primary);
        }

        for (const u of list.slice(1)) {
          const extra = u.item;
          const before = JSON.stringify([extra.hidden, extra.partOf, extra.partNumber, extra.partLabel, extra.partTag, extra.title, extra.baseName, extra.parentId, extra.stacked]);
          extra.hidden = true;
          extra.partOf = primary.id;
          extra.partNumber = u.stack.order;
          extra.partLabel = u.stack.label;
          extra.partTag = u.stack.tag;
          extra.title = primary.title;
          extra.sortTitle = primary.sortTitle;
          extra.baseName = u.stack.stem || extra.baseName;
          extra.sourceDir = primary.sourceDir || path.dirname(extra.path);
          extra.images = primary.images || extra.images;
          extra.nfoName = primary.nfoName || extra.nfoName;
          extra.dirSignature = primary.dirSignature || extra.dirSignature;
          extra.parentId = primary.parentId || null;
          extra.season = primary.season;
          extra.episode = primary.episode;
          extra.seasonNumber = primary.seasonNumber;
          extra.episodeNumber = primary.episodeNumber;
          extra.seriesId = primary.seriesId || null;
          extra.seriesTitle = primary.seriesTitle || '';
          extra.stacked = true;
          const after = JSON.stringify([extra.hidden, extra.partOf, extra.partNumber, extra.partLabel, extra.partTag, extra.title, extra.baseName, extra.parentId, extra.stacked]);
          if (before !== after) {
            extra.updatedAt = Date.now();
            updates.push(extra);
            merged++;
          }
        }
        groups++;
      }
      if (updates.length) this.store.putItems(updates);
    }
    if (groups || cleaned) this.log.info(`文件堆叠旧索引整理：合并 ${groups} 组，隐藏额外部分 ${merged} 个，清理标题 ${cleaned} 个`);
    return { groups, merged, cleaned };
  }

  getState(libId) {
    return this.states.get(libId) || { libId, status: 'idle' };
  }

  getAllStates() {
    return this.cfg.libraries.map((l) => ({ ...this.getState(l.id), name: l.name }));
  }

  /** 暂停：保留当前调用栈、已扫描 items 和目录进度，恢复后从原位置继续 */
  pause(libId) {
    const c = this.ctxs.get(libId);
    if (!c || c.stop) return false;
    if (c.state.status !== 'paused') {
      c.paused = true;
      c.state.status = 'paused';
      c.state.pausedAt = Date.now();
      this.log.info('扫描已暂停', c.lib.name, `已扫描 ${c.state.progress.items} 项`);
    }
    return true;
  }

  /** 继续：唤醒暂停中的扫描任务，不重新遍历已经完成的目录 */
  resume(libId) {
    const c = this.ctxs.get(libId);
    if (!c || c.stop) return false;
    if (!c.paused) return c.state.status === 'running';
    c.paused = false;
    c.state.status = 'running';
    c.state.resumedAt = Date.now();
    c.state.pausedAt = 0;
    if (c.pauseResolve) {
      const wake = c.pauseResolve;
      c.pauseResolve = null;
      c.pausePromise = null;
      wake();
    }
    this.log.info('扫描继续', c.lib.name, `已扫描 ${c.state.progress.items} 项`);
    return true;
  }

  /** 停止：不再继续遍历，丢弃本次未完成的索引，不会把部分结果当成完整扫描 */
  stop(libId) {
    const c = this.ctxs.get(libId);
    if (!c) return false;
    if (c.stop) return true;
    c.stop = true;
    c.paused = false;
    c.state.status = 'stopping';
    c.state.stopRequestedAt = Date.now();
    c.state.pausedAt = 0;
    if (c.pauseResolve) {
      const wake = c.pauseResolve;
      c.pauseResolve = null;
      c.pausePromise = null;
      wake();
    }
    this.log.info('请求停止扫描', c.lib.name, `已扫描 ${c.state.progress.items} 项`);
    return true;
  }

  /** 兼容旧接口：cancel 等价于停止 */
  cancel(libId) {
    return this.stop(libId);
  }

  /** 等待某个扫描任务真正退出（删除媒体库前使用，避免后台任务回写已删除的库） */
  async wait(libId, timeoutMs = 3000) {
    const c = this.ctxs.get(libId);
    if (!c) return true;
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
    });
    const result = await Promise.race([c.done, timeout]);
    if (timer) clearTimeout(timer);
    return result !== false;
  }

  /**
   * 扫描暂停/停止检查点。所有耗时的目录、文件、NFO、ffprobe 操作前后都会经过这里，
   * 暂停时只挂起当前异步调用，不销毁 ctx，所以恢复不会从头扫描。
   */
  async checkpoint(ctx) {
    if (ctx.stop) throw new ScanStoppedError();
    // 扫描到条目后立即分批落盘，媒体库页面不必等整库扫完才出现内容
    await this.flushPending(ctx);
    if (ctx.stop) throw new ScanStoppedError();
    while (ctx.paused && !ctx.stop) {
      if (!ctx.pausePromise) {
        ctx.pausePromise = new Promise((resolve) => { ctx.pauseResolve = resolve; });
      }
      await ctx.pausePromise;
      ctx.pausePromise = null;
      if (ctx.stop) throw new ScanStoppedError();
    }
    if (ctx.stop) throw new ScanStoppedError();
  }

  /** 把本轮新扫描出的条目立即写入索引；停止/失败时只回滚本次新增条目 */
  async flushPending(ctx) {
    if (!ctx.pending || !ctx.pending.size) return 0;
    const batch = [...ctx.pending.values()];
    ctx.pending.clear();
    for (const it of batch) {
      const old = this.store.getItem(it.id);
      if (old && old.addedAt) it.addedAt = old.addedAt;
      else if (!old) ctx.newWrittenIds.add(it.id);
    }
    this.store.putItems(batch);
    for (const it of batch) ctx.writtenIds.add(it.id);
    ctx.state.progress.indexed = ctx.writtenIds.size;
    return batch.length;
  }

  rollbackIncremental(ctx) {
    if (!ctx.newWrittenIds.size) return 0;
    let removed = 0;
    for (const id of ctx.newWrittenIds) {
      try { this.store.deleteItem(id); removed++; } catch { /* ignore */ }
    }
    ctx.newWrittenIds.clear();
    ctx.writtenIds.clear();
    ctx.state.progress.indexed = 0;
    return removed;
  }

  /** 扫描单个库 */
  async scanLibrary(lib, opts = {}) {
    const running = this.states.get(lib.id);
    if (running && ['running', 'paused', 'stopping'].includes(running.status)) {
      return { ok: false, skipped: true, reason: '该库正在扫描中' };
    }
    const state = {
      libId: lib.id,
      name: lib.name,
      libKind: lib.kind,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: 0,
      pausedAt: 0,
      resumedAt: 0,
      stopRequestedAt: 0,
      error: null,
      progress: { phase: 'starting', dirs: 0, items: 0, indexed: 0, currentDir: '', reused: 0 },
      errors: [],
      added: 0,
      removed: 0,
      cacheQueued: 0,
    };
    this.states.set(lib.id, state);
    const started = Date.now();
    let doneResolve = null;
    const done = new Promise((resolve) => { doneResolve = resolve; });
    const ctx = {
      lib, items: [], seen: new Set(), state, force: !!opts.force,
      paused: false, stop: false, pausePromise: null, pauseResolve: null,
      pending: new Map(), writtenIds: new Set(), newWrittenIds: new Set(),
      done, doneResolve, startedAt: started,
    };
    this.ctxs.set(lib.id, ctx);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    try {
      await this.checkpoint(ctx);
      const roots = Array.isArray(lib.paths) && lib.paths.length ? lib.paths : [lib.path];
      this.fsx.clearStatCache();
      let okRoots = 0;
      for (let i = 0; i < roots.length; i++) {
        await this.checkpoint(ctx);
        const root = String(roots[i] || '').trim();
        if (!root) continue;
        ctx.rootLib = { ...lib, path: root, _relPrefix: roots.length > 1 ? `r${i + 1}/` : '' };
        ctx.state.progress.currentDir = root;
        let st = null;
        try {
          st = await this.fsx.stat(root, { cache: false });
        } catch (e) {
          ctx.state.errors.push({ dir: root, err: e.message });
          this.log.warn('媒体库目录不可访问（跳过）', lib.name, root, e.message);
          continue;
        }
        if (!st.isDir) {
          ctx.state.errors.push({ dir: root, err: '不是目录' });
          continue;
        }
        okRoots++;
        if (lib.type === 'movies') await this.walkMovies(ctx, root, 0);
        else if (lib.type === 'tvshows') await this.walkSeries(ctx, root, 0);
        else if (lib.type === 'music') await this.walkMusic(ctx, root, 0);
        else if (lib.type === 'homevideos') await this.walkHome(ctx, root, 0);
        else await this.walkMixed(ctx, root, 0);
      }
      if (!okRoots) {
        const first = ctx.state.errors[0];
        throw Object.assign(new Error('媒体库目录全部不可访问：' + (first ? first.err : '路径不存在')), { code: 'ENOTDIR' });
      }
      ctx.state.progress.currentDir = '';

      await this.checkpoint(ctx);
      this.finalizeCounts(ctx);
      state.progress.phase = 'indexing';
      if (onProgress) onProgress(state);

      // 批量写索引；保留首次入库时间（按顺序聚合很关键）
      // 先恢复用户此前确认过的在线刮削结果（元数据存在程序缓存目录，不依赖媒体目录）
      for (const it of ctx.items) {
        await this.checkpoint(ctx);
        if (!['movie', 'series'].includes(it.type)) continue;
        try {
          const sc = await this.cache.readScraped(it);
          if (sc && sc.meta) Object.assign(it, sc.meta);
        } catch (e) { this.log.debug('恢复刮削元数据失败', it.id, e.message); }
        if (!it.runtimeMin && it.tech && Number(it.tech.durationSeconds) > 0) {
          it.runtimeMin = Math.max(1, Math.round(Number(it.tech.durationSeconds) / 60));
        }
      }
      const existing = new Map();
      for (const it of ctx.items) {
        await this.checkpoint(ctx);
        if (existing.has(it.id)) continue;
        const old = this.store.getItem(it.id);
        if (old && old.addedAt) it.addedAt = old.addedAt;
        existing.set(it.id, it);
      }
      await this.checkpoint(ctx);
      if (!this.cfg.libraries.some((x) => x.id === lib.id)) throw new ScanStoppedError('媒体库已被删除');
      this.store.putItems([...existing.values()]);

      // 只在不完全失败的情况下清理已消失条目，避免网盘抖动误删
      let removed = 0;
      await this.checkpoint(ctx);
      if (state.errors.length === 0) removed = this.store.pruneMissing(lib.id, [...ctx.seen]);
      state.removed = removed;
      state.added = existing.size;

      await this.checkpoint(ctx);
      state.status = 'done';
      state.finishedAt = Date.now();
      state.durationMs = state.finishedAt - started;
      state.progress.phase = 'done';
      this.store.setSetting('scan:last:' + lib.id, { at: state.finishedAt, durationMs: state.durationMs, items: existing.size, errors: state.errors.slice(0, 5) });
      if (state.errors.length && state.errors.length >= 3 && existing.size === 0) {
        state.status = 'error';
        state.error = '目录读取全部失败：' + state.errors[0].err;
      }
      this.log.info(`扫描完成 ${lib.name}: ${existing.size} 项, 复用 ${state.progress.reused}, 删除 ${removed}, 用时 ${state.durationMs}ms, 错误 ${state.errors.length}`);
      const result = { ok: true, ...state, items: existing.size };
      this._notifyScanDone(lib, result);
      return result;
    } catch (e) {
      if (ctx.stop || (e && e.code === 'SCAN_STOPPED')) {
        const rolled = this.rollbackIncremental(ctx);
        state.status = 'stopped';
        state.finishedAt = Date.now();
        state.error = null;
        state.progress.phase = 'stopped';
        this.log.info(`扫描已停止 ${lib.name}: 已扫描 ${state.progress.items} 项，回滚本次新增 ${rolled} 项`);
        return { ok: false, stopped: true, ...state };
      }
      const rolled = this.rollbackIncremental(ctx);
      state.status = 'error';
      state.finishedAt = Date.now();
      state.error = e.message;
      state.progress.phase = 'error';
      this.log.warn(`扫描失败 ${lib.name}: ${e.message}，回滚本次新增 ${rolled} 项`);
      return { ok: false, error: e.message, ...state };
    } finally {
      if (ctx.doneResolve) ctx.doneResolve(true);
      this.ctxs.delete(lib.id);
    }
  }

  _notifyScanDone(lib, result) {
    if (!this.onScanDone) return;
    setTimeout(() => {
      Promise.resolve(this.onScanDone(lib, result)).catch((e) => {
        this.log.warn('扫描完成回调失败', lib.name, e.message);
      });
    }, 0);
  }

  async scanAll(opts = {}) {
    const results = [];
    for (const lib of this.cfg.libraries) {
      if (lib.enabled === false) continue;
      results.push(await this.scanLibrary(lib, opts));
    }
    return results;
  }

  // ---------- 内部工具 ----------

  async listDir(ctx, dir) {
    await this.checkpoint(ctx);
    ctx.state.progress.currentDir = dir;
    try {
      const entries = await this.fsx.readdir(dir);
      await this.checkpoint(ctx);
      ctx.state.progress.dirs++;
      return entries;
    } catch (e) {
      if (ctx.stop) throw new ScanStoppedError();
      ctx.state.errors.push({ dir, err: e.message, code: e.code || '' });
      this.log.warn('读取目录失败（跳过，不影响其它目录）:', dir, e.message);
      return null;
    }
  }

  async readNfo(ctx, dir, name) {
    await this.checkpoint(ctx);
    try {
      const buf = await this.fsx.readBuffer(path.join(dir, name));
      await this.checkpoint(ctx);
      const text = decodeText(buf);
      const meta = parseNfoText(text, kindFromFilename(name));
      return { meta, buf, text };
    } catch (e) {
      if (ctx.stop) throw new ScanStoppedError();
      ctx.state.errors.push({ dir, err: 'NFO 读取失败: ' + e.message, file: name });
      return null;
    }
  }

  idOf(lib, rel, type) {
    // 多目录媒体库：同一相对路径出现在不同根目录时不能用同一个 id
    return shortHash(`${lib.id}|${(lib._relPrefix || '') + rel.replace(/\\/g, '/')}|${type}`, 20);
  }

  /** 只为真正要展示的媒体文件取一次 stat（大小/时间），目录图片等仍走按需策略 */
  async statEntry(ctx, entry) {
    if (entry.size && entry.mtimeMs) return entry;
    if (this.cfg.scan.statMediaFiles === false) return entry;
    await this.checkpoint(ctx);
    try {
      const st = await this.fsx.stat(entry.path);
      await this.checkpoint(ctx);
      return { ...entry, size: st.size, mtimeMs: st.mtimeMs };
    } catch (e) {
      if (ctx.stop) throw new ScanStoppedError();
      ctx.state.errors.push({ dir: entry.path, err: 'stat 失败: ' + e.message });
      return entry;
    }
  }

  dirSignature(entries) {
    return shortHash(`v${SCAN_LAYOUT_VERSION}|` + entries.map((e) => (e.isDir ? 'd:' : 'f:') + e.name.toLowerCase()).sort().join('|'), 16);
  }

  mayReuse(ctx, id, sig, type) {
    if (ctx.force || ctx.rootLib.kind !== 'cloud') return null;
    const old = this.store.getItem(id);
    if (!old || old.dirSignature !== sig) return null;
    const ttl = (this.cfg.scan.cacheVerifyHours || 0) * 3600 * 1000;
    if (ttl > 0 && old.parsedAt && Date.now() - old.parsedAt < ttl) return old;
    if (ttl === 0) return null;
    return null;
  }

  pushItem(ctx, item) {
    ctx.items.push(item);
    ctx.seen.add(item.id);
    ctx.pending.set(item.id, item);
    ctx.state.progress.items = ctx.items.length;
    return item;
  }

  baseItem({ lib, type, dir, file, baseName, meta, images, title, parentId = null, season = null, episode = null, extra = {} }) {
    const rel = path.relative(lib.path, ['episode', 'movie', 'track', 'photo', 'homevideo'].includes(type) ? (file || dir) : dir).replace(/\\/g, '/');
    const id = this.idOf(lib, rel, type);
    const t = title || (meta && meta.title) || cleanTitle(baseName || path.basename(dir));
    return {
      id,
      libId: lib.id,
      type,
      parentId,
      title: String(t).trim(),
      sortTitle: sortTitle((meta && meta.sortTitle) || t),
      year: (meta && meta.year) || yearFromName(baseName) || yearFromName(path.basename(dir)) || null,
      season,
      episode,
      path: file || dir,
      sourceDir: dir,
      baseName: baseName || '',
      libKind: lib.kind,
      images: images || {},
      dirSignature: extra.dirSignature || '',
      nfoName: extra.nfoName || '',
      parsedAt: Date.now(),
      addedAt: extra.addedAt || Date.now(),
      updatedAt: Date.now(),
      // NFO 元数据
      originalTitle: (meta && meta.originalTitle) || '',
      plot: (meta && meta.plot) || '',
      outline: (meta && meta.outline) || '',
      tagline: (meta && meta.tagline) || '',
      runtimeMin: (meta && meta.runtimeMin) || null,
      rating: (meta && meta.rating) || null,
      votes: (meta && meta.votes) || null,
      mpaa: (meta && meta.mpaa) || '',
      genres: (meta && meta.genres) || [],
      countries: (meta && meta.countries) || [],
      studios: (meta && meta.studios) || [],
      directors: (meta && meta.directors) || [],
      writers: (meta && meta.writers) || [],
      tags: (meta && meta.tags) || [],
      actors: (meta && meta.actors) || [],
      ids: (meta && meta.ids) || {},
      premiered: (meta && meta.premiered) || '',
      status: (meta && meta.status) || '',
      trailer: (meta && meta.trailer) || '',
      album: (meta && meta.album) || '',
      artist: (meta && meta.artist) || '',
      ...extra,
    };
  }

  /**
   * 把同一目录里按 Emby 命名拆分的视频聚合成一个主条目 + 若干额外部分。
   * 返回顺序与原始文件顺序一致，非拆分文件保持独立。
   */
  stackUnits(items, baseOf) {
    const indexed = items.map((item, index) => ({ item, index, base: baseOf(item) }));
    const groups = new Map();
    for (const rec of indexed) {
      const stack = parseStackSuffix(rec.base);
      if (!stack) continue;
      const key = stackStemKey(stack.stem);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ ...rec, stack });
    }
    const used = new Set();
    const units = [];
    for (const list of groups.values()) {
      const byIndex = new Map();
      for (const rec of list) if (!byIndex.has(rec.stack.index)) byIndex.set(rec.stack.index, rec);
      if (byIndex.size < 2) continue;
      const sorted = [...byIndex.values()].sort((a, b) => a.stack.order - b.stack.order || a.index - b.index);
      sorted.forEach((rec) => used.add(rec.item));
      units.push({ primary: sorted[0].item, extras: sorted.slice(1).map((r) => r.item), stack: true });
    }
    for (const item of items) if (!used.has(item)) units.push({ primary: item, extras: [], stack: false });
    const order = new Map(items.map((item, index) => [item, index]));
    units.sort((a, b) => order.get(a.primary) - order.get(b.primary));
    return units;
  }

  /** 额外部分作为 hidden 子条目持久化，播放、进度、字幕和直链接口全部复用主条目链路 */
  async makeStackPart(ctx, main, candidate, opts = {}) {
    const stack = parseStackSuffix(candidate.base);
    if (!stack) return null;
    const vst = candidate.vst || await this.statEntry(ctx, candidate.v);
    let tech = candidate.meta && candidate.meta.tech ? candidate.meta.tech : null;
    if (!tech) tech = await this.probeTech(ctx, candidate.v.path, vst || {});
    const rel = path.relative(ctx.rootLib.path, candidate.v.path);
    return {
      id: this.idOf(ctx.rootLib, rel, main.type),
      libId: main.libId,
      type: main.type,
      parentId: main.type === 'episode' ? main.parentId : main.id,
      title: main.title,
      sortTitle: main.sortTitle,
      year: main.year,
      season: main.season,
      episode: main.episode,
      path: candidate.v.path,
      sourceDir: opts.dir || main.sourceDir,
      baseName: stack.stem,
      libKind: main.libKind,
      images: main.images || {},
      dirSignature: opts.sig || main.dirSignature || '',
      nfoName: main.nfoName || '',
      parsedAt: Date.now(),
      addedAt: (vst && vst.mtimeMs) || Date.now(),
      updatedAt: Date.now(),
      size: (vst && vst.size) || 0,
      mtimeMs: (vst && vst.mtimeMs) || 0,
      tech,
      seriesId: main.seriesId || null,
      seasonNumber: main.seasonNumber ?? main.season ?? null,
      episodeNumber: main.episodeNumber ?? main.episode ?? null,
      seriesTitle: main.seriesTitle || '',
      hidden: true,
      partOf: main.id,
      partNumber: stack.order,
      partLabel: stack.label,
      partTag: stack.tag,
      stacked: true,
    };
  }

  async pushStackParts(ctx, main, candidates, opts = {}) {
    for (const candidate of candidates) {
      await this.checkpoint(ctx);
      const part = await this.makeStackPart(ctx, main, candidate, opts);
      if (part) this.pushItem(ctx, part);
    }
  }

  /** 云盘：NFO 原文落缓存目录，断网也能重建元数据 */
  async keepNfo(ctx, item, nfoName, buf, entries) {
    if (ctx.rootLib.kind !== 'cloud' || !this.cfg.scan.prefetchNfo || !nfoName || !buf) return;
    await this.checkpoint(ctx);
    try {
      await this.cache.saveNfo(item, nfoName, buf, entries);
      await this.checkpoint(ctx);
      ctx.state.cacheQueued++;
    } catch (e) {
      if (ctx.stop) throw new ScanStoppedError();
      this.log.debug('NFO 缓存失败', e.message);
    }
  }

  enqueueImages(ctx, item, opts = {}) {
    if (!this.cfg.scan.prefetchImages) return;
    if (ctx.rootLib.kind !== 'cloud' && !opts.force) {
      // 本地库不需要复制原图，只生成缩略图，按需进行
      return;
    }
    this.cache.enqueue(item, { libKind: ctx.rootLib.kind, ...opts });
    ctx.state.cacheQueued++;
  }

  /** 无 NFO 时用 ffprobe 补齐片长与视频参数（只探测主版本，避免云盘扫全量版本） */
  async probeTech(ctx, file, st) {
    if (!file || !this.prober || !this.cfg.ffprobe) return null;
    await this.checkpoint(ctx);
    try {
      const p = await this.prober.probe(file, st ? { size: st.size, mtimeMs: st.mtimeMs } : undefined);
      await this.checkpoint(ctx);
      if (!p || !p.ok) return null;
      return {
        durationSeconds: p.duration || null,
        width: p.video ? p.video.width : null,
        height: p.video ? p.video.height : null,
        videoCodec: p.video ? p.video.codec : '',
        audioCodec: p.audio && p.audio[0] ? p.audio[0].codec : '',
        audioChannels: p.audio && p.audio[0] ? p.audio[0].channels : null,
        audioTracks: Array.isArray(p.audio) ? p.audio : [],
        fps: p.video ? p.video.fps : null,
        bitrate: p.bitrate || null,
        hdr: !!(p.video && p.video.hdr),
        container: p.container || '',
      };
    } catch (e) {
      if (ctx.stop) throw new ScanStoppedError();
      this.log.debug('ffprobe 失败', file, e.message);
      return null;
    }
  }

  // ---------- 电影 ----------

  async walkMovies(ctx, dir, depth) {
    if (depth > this.cfg.scan.maxDepth) return;
    await this.checkpoint(ctx);
    const entries = await this.listDir(ctx, dir);
    if (!entries) return;
    await this.checkpoint(ctx);

    const videos = entries.filter((e) => e.isFile && isVideo(e.name));
    if (videos.length) await this.handleMovieDir(ctx, dir, entries, videos);

    for (const e of entries) {
      if (!e.isDir || this.shouldSkipDir(e.name)) continue;
      await this.checkpoint(ctx);
      await this.walkMovies(ctx, e.path, depth + 1);
    }
  }

  async handleMovieDir(ctx, dir, entries, videos) {
    await this.checkpoint(ctx);
    const nfoEntry = entries.find((e) => e.isFile && e.name.toLowerCase() === 'movie.nfo');
    const sig = this.dirSignature(entries);

    // 云盘库单文件保留逐文件缓存复用；多文件目录与本地库一样按片名合并清晰度版本
    if (ctx.rootLib.kind === 'cloud' && videos.length === 1) {
      for (const v of videos) {
        await this.checkpoint(ctx);
        const base = basenameNoExt(v.name);
        const perFileNfo = entries.find((e) => e.isFile && e.name.toLowerCase() === (base + '.nfo').toLowerCase());
        const chosenNfo = perFileNfo || nfoEntry;
        const vst = await this.statEntry(ctx, v);
        const id = this.idOf(ctx.rootLib, path.relative(ctx.rootLib.path, v.path), 'movie');
        const reused = this.mayReuse(ctx, id, sig, 'movie');
        if (reused) {
          ctx.state.progress.reused++;
          this.pushItem(ctx, { ...reused, path: v.path, size: vst.size || 0, mtimeMs: vst.mtimeMs || 0, updatedAt: Date.now() });
          continue;
        }
        let meta = null;
        let buf = null;
        if (chosenNfo) {
          const r = await this.readNfo(ctx, dir, chosenNfo.name);
          if (r) { meta = r.meta; buf = r.buf; }
        }
        const images = MediaCache.resolveImages(entries, base, meta, 'movie');
        const item = this.baseItem({
          lib: ctx.rootLib, type: 'movie', dir, file: v.path, baseName: base, meta, images,
          title: (meta && meta.title) || cleanTitle(base),
          extra: { dirSignature: sig, nfoName: chosenNfo ? chosenNfo.name : '', addedAt: vst.mtimeMs || Date.now() },
        });
        item.size = vst.size || 0;
        item.mtimeMs = vst.mtimeMs || 0;
        item.tech = meta && meta.tech ? meta.tech : null;
        if (!item.tech) item.tech = await this.probeTech(ctx, v.path, vst);
        this.pushItem(ctx, item);
        await this.keepNfo(ctx, item, item.nfoName, buf, entries);
        this.enqueueImages(ctx, item);
      }
      return;
    }

    const candidates = [];
    for (const v of videos) {
      await this.checkpoint(ctx);
      const base = basenameNoExt(v.name);
      const perFileNfo = entries.find((e) => e.isFile && e.name.toLowerCase() === (base + '.nfo').toLowerCase());
      const chosenNfo = perFileNfo || nfoEntry;
      const vst = await this.statEntry(ctx, v);
      let meta = null;
      let buf = null;
      if (chosenNfo) {
        const r = await this.readNfo(ctx, dir, chosenNfo.name);
        if (r) { meta = r.meta; buf = r.buf; }
      }
      candidates.push({ v, base, perFileNfo, chosenNfo, vst, meta, buf });
    }

    const heightOf = (c) => {
      const h = c.meta && c.meta.tech && Number(c.meta.tech.height);
      if (h) return h;
      const m = String(c.base).match(/\b(2160p|1080p|720p|480p|4k|8k)\b/i);
      if (!m) return 0;
      const t = m[1].toLowerCase();
      if (t === '4k' || t === '2160p') return 2160;
      if (t === '8k') return 4320;
      return Number(t.replace('p', '')) || 0;
    };
    const labelOf = (c) => {
      const h = heightOf(c);
      const quality = h >= 2000 ? '4K' : (h ? h + 'p' : '');
      const audio = c.meta && c.meta.tech && c.meta.tech.audioCodec ? String(c.meta.tech.audioCodec).toUpperCase() : '';
      const ext = extOf(c.v.path).replace('.', '').toUpperCase();
      const name = String(c.base || path.basename(c.v.path));
      const tags = [];
      if (/\b(dovi|dv)\b/i.test(name)) tags.push('Dolby Vision');
      else if (/\bhdr(?:10)?\b/i.test(name)) tags.push('HDR');
      else if (/\bsdr\b/i.test(name)) tags.push('SDR');
      if (/\b60fps\b/i.test(name)) tags.push('60fps');
      if (audio) tags.push(audio);
      else if (/\baac\b/i.test(name)) tags.push('AAC');
      const gb = (Number(c.vst && c.vst.size) || 0) / 1e9;
      if (gb > 0) tags.push(gb.toFixed(1) + 'GB');
      return [quality, ...tags, ext].filter(Boolean).join(' · ') || basenameNoExt(c.v.name);
    };

    // 同一目录、同一个 NFO 标题/年份，或没有独立 NFO 但文件名主干相同（如 1080p/2160p 多版本），
    // 视为同一部电影的多版本，合并成一条条目。
    // 先处理 Emby 文件堆叠（cd1/cd2、CD1/CD2 等），它们不是清晰度版本，而是同一影片的多个分段。
    const stackUnits = this.stackUnits(candidates, (c) => c.base);
    const stackBatches = [];
    const stacked = new Set();
    for (const unit of stackUnits) {
      if (!unit.stack) continue;
      const list = [unit.primary, ...unit.extras];
      list.forEach((c) => stacked.add(c));
      stackBatches.push({ list, stack: true });
    }
    const normal = candidates.filter((c) => !stacked.has(c));

    const groups = new Map();
    const singles = [];
    const stemOf = (base) => String(base || '')
      .toLowerCase()
      .replace(/\b(2160p|1080p|720p|480p|4k|8k|uhd|hq|sd|bluray|brrip|web-?dl|webrip|hdtv|dvdrip|remux|hevc|h\.?264|h\.?265|x264|x265|aac|dts|ddp?5\.1|truehd|atmos|hdr10?|10bit|proper|repack|sdr|hdr|dovi|dv|60fps|30fps)\b/gi, '')
      .replace(/[^\p{L}\p{N}]+/gu, '');
    for (const c of normal) {
      let key = null;
      if (c.meta && c.meta.title) {
        key = String(c.meta.title).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') + '|' + (c.meta.year || yearFromName(dir) || '');
      } else if (normal.length > 1) {
        key = 'stem:' + stemOf(c.base) + '|' + (yearFromName(c.base) || yearFromName(dir) || '');
      }
      if (key) {
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(c);
      } else {
        singles.push(c);
      }
    }
    const batches = [];
    for (const [, list] of groups) {
      if (list.length > 1) batches.push({ list, stack: false });
      else singles.push(list[0]);
    }
    for (const c of singles) batches.push({ list: [c], stack: false });
    batches.push(...stackBatches);

    for (const batch of batches) {
      await this.checkpoint(ctx);
      const list = batch.list;
      const primary = batch.stack ? list[0] : list.slice().sort((a, b) => heightOf(b) - heightOf(a) || (b.vst.size || 0) - (a.vst.size || 0))[0];
      const primaryStack = batch.stack ? parseStackSuffix(primary.base) : null;
      const baseName = primaryStack ? primaryStack.stem : primary.base;
      const images = MediaCache.resolveImages(entries, baseName, primary.meta, 'movie');
      const folderTitle = cleanTitle(path.basename(dir)).replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}]/gu, '').trim();
      const fallbackTitle = (list.length > 1 && folderTitle) ? folderTitle : cleanTitle(baseName);
      const item = this.baseItem({
        lib: ctx.rootLib, type: 'movie', dir, file: primary.v.path, baseName, meta: primary.meta, images,
        title: (primary.meta && primary.meta.title) || fallbackTitle,
        extra: { dirSignature: sig, nfoName: primary.chosenNfo ? primary.chosenNfo.name : '', addedAt: primary.vst.mtimeMs || Date.now() },
      });
      item.size = primary.vst.size || 0;
      item.mtimeMs = primary.vst.mtimeMs || 0;
      item.tech = primary.meta && primary.meta.tech ? primary.meta.tech : null;
      if (!item.tech) item.tech = await this.probeTech(ctx, primary.v.path, primary.vst);
      if (batch.stack) {
        item.stacked = true;
        item.partCount = list.length;
        item.stackLabel = primaryStack.label;
      } else if (list.length > 1) {
        item.versions = list.map((c) => ({
          id: this.idOf(ctx.rootLib, path.relative(ctx.rootLib.path, c.v.path), 'movie'),
          path: c.v.path,
          size: c.vst.size || 0,
          mtimeMs: c.vst.mtimeMs || 0,
          label: labelOf(c),
          ext: extOf(c.v.path),
          tech: c.meta && c.meta.tech ? c.meta.tech : null,
        })).sort((a, b) => heightOf({ base: path.basename(b.path), meta: { tech: b.tech } }) - heightOf({ base: path.basename(a.path), meta: { tech: a.tech } }));
        item.versionLabel = labelOf(primary);
      }
      this.pushItem(ctx, item);
      await this.keepNfo(ctx, item, item.nfoName, primary.buf, entries);
      this.enqueueImages(ctx, item);
      if (batch.stack) await this.pushStackParts(ctx, item, list.slice(1), { dir, sig });
    }
  }

  // ---------- 剧集 ----------

  looksLikeSeries(entries) {
    if (entries.some((e) => e.isFile && e.name.toLowerCase() === 'tvshow.nfo')) return true;
    if (entries.some((e) => e.isDir && seasonNumberOfDir(e.name) !== null)) return true;
    const tagged = entries.filter((e) => e.isFile && isVideo(e.name) && parseEpisodeTag(e.name));
    return tagged.length >= 2;
  }

  async walkSeries(ctx, dir, depth) {
    if (depth > this.cfg.scan.maxDepth) return;
    await this.checkpoint(ctx);
    const entries = await this.listDir(ctx, dir);
    if (!entries) return;
    await this.checkpoint(ctx);
    if (this.looksLikeSeries(entries)) {
      await this.handleSeries(ctx, dir, entries);
      return; // 不再向下当作独立剧集扫描
    }
    for (const e of entries) {
      if (!e.isDir || this.shouldSkipDir(e.name)) continue;
      await this.checkpoint(ctx);
      await this.walkSeries(ctx, e.path, depth + 1);
    }
  }

  async handleSeries(ctx, dir, entries) {
    await this.checkpoint(ctx);
    const nfoEntry = entries.find((e) => e.isFile && e.name.toLowerCase() === 'tvshow.nfo');
    const sig = this.dirSignature(entries);
    const id = this.idOf(ctx.rootLib, path.relative(ctx.rootLib.path, dir), 'series');
    let meta = null;
    let buf = null;
    const reused = this.mayReuse(ctx, id, sig, 'series');
    if (reused) {
      meta = { title: reused.title, year: reused.year };
      ctx.state.progress.reused++;
    } else if (nfoEntry) {
      const r = await this.readNfo(ctx, dir, nfoEntry.name);
      if (r) { meta = r.meta; buf = r.buf; }
    }
    const seriesTitle = (meta && meta.title) || cleanTitle(path.basename(dir));
    const seriesYear = (meta && meta.year) || yearFromName(path.basename(dir)) || null;
    const images = MediaCache.resolveImages(entries, path.basename(dir), meta, 'series');
    const seriesItem = reused ? { ...reused, dirSignature: sig, year: reused.year || seriesYear } : this.baseItem({
      lib: ctx.rootLib, type: 'series', dir, file: null, baseName: path.basename(dir), meta, images,
      title: seriesTitle,
      extra: { dirSignature: sig, nfoName: nfoEntry ? nfoEntry.name : '', seasonCount: 0, episodeCount: 0 },
    });
    if (!seriesItem.images) seriesItem.images = images;
    this.pushItem(ctx, seriesItem);
    if (!reused) {
      await this.keepNfo(ctx, seriesItem, seriesItem.nfoName, buf, entries);
      this.enqueueImages(ctx, seriesItem);
    }

    const seasonDirs = entries.filter((e) => e.isDir && seasonNumberOfDir(e.name) !== null && !this.shouldSkipDir(e.name));
    const rootVideos = entries.filter((e) => e.isFile && isVideo(e.name));
    const seasonMap = new Map(); // season -> season item

    for (const sd of seasonDirs) {
      await this.checkpoint(ctx);
      const num = seasonNumberOfDir(sd.name);
      const seasonItem = await this.handleSeason(ctx, seriesItem, sd.path, num, entries);
      if (seasonItem) seasonMap.set(num, seasonItem);
    }

    if (rootVideos.length) {
      // 平铺剧集：文件直接放在剧集根目录，按 SxxExx 分季
      const groups = new Map();
      for (const v of rootVideos) {
        await this.checkpoint(ctx);
        const tag = parseEpisodeTag(v.name);
        const num = tag && tag.season !== null ? tag.season : 1;
        if (!groups.has(num)) groups.set(num, []);
        groups.get(num).push(v);
      }
      for (const [num, vids] of groups) {
        await this.checkpoint(ctx);
        let seasonItem = seasonMap.get(num);
        if (!seasonItem) {
          const sid = this.idOf(ctx.rootLib, path.relative(ctx.rootLib.path, dir) + `|s${num}`, 'season');
          seasonItem = this.baseItem({
            lib: ctx.rootLib, type: 'season', dir, file: null, baseName: '', meta: null,
            images: MediaCache.resolveImages(entries, path.basename(dir), meta, 'season'),
            title: num === 0 ? '特别篇' : `第 ${num} 季`, season: num, parentId: seriesItem.id,
            extra: { dirSignature: sig, virtual: true, seasonNumber: num, episodeCount: 0 },
          });
          seasonItem.posterFromParent = true;
          this.pushItem(ctx, seasonItem);
          seasonMap.set(num, seasonItem);
          this.enqueueImages(ctx, seasonItem);
        }
        let idx = 0;
        const units = this.stackUnits(vids, (v) => basenameNoExt(v.name));
        for (const unit of units) {
          await this.checkpoint(ctx);
          idx++;
          await this.handleEpisode(ctx, seriesItem, seasonItem, dir, entries, unit.primary, num, null, idx, unit.extras);
        }
      }
    }

    // 计数
    seriesItem.seasonCount = seasonDirs.length + (rootVideos.length ? new Set(rootVideos.map((v) => (parseEpisodeTag(v.name) || {}).season ?? 1)).size : 0);
    seriesItem.episodeCount = ctx.items.filter((i) => i.type === 'episode' && i.seriesId === seriesItem.id && !i.hidden).length;
    for (const [, s] of seasonMap) {
      s.episodeCount = ctx.items.filter((i) => i.type === 'episode' && i.parentId === s.id && !i.hidden).length;
    }
    seriesItem.seasonCount = seasonMap.size;
  }

  async handleSeason(ctx, seriesItem, dir, seasonNumber, seriesEntries) {
    await this.checkpoint(ctx);
    const entries = await this.listDir(ctx, dir);
    if (!entries) return null;
    const nfoEntry = entries.find((e) => e.isFile && e.name.toLowerCase() === 'season.nfo');
    let meta = null;
    let buf = null;
    if (nfoEntry) {
      const r = await this.readNfo(ctx, dir, nfoEntry.name);
      if (r) { meta = r.meta; buf = r.buf; }
    }
    const num = meta && meta.season !== null && meta.season !== undefined ? meta.season : seasonNumber;
    const sig = this.dirSignature(entries);
    const id = this.idOf(ctx.rootLib, path.relative(ctx.rootLib.path, dir), 'season');
    const reused = this.mayReuse(ctx, id, sig, 'season');
    const seasonPoster = MediaCache.resolveSeasonPoster(entries, num) || MediaCache.resolveSeasonPoster(seriesEntries, num);
    const images = reused ? reused.images : { poster: seasonPoster, backdrops: MediaCache.resolveImages(entries, '', meta, 'season').backdrops, thumb: seasonPoster };
    const title = (meta && meta.title) || (num === 0 ? '特别篇' : `第 ${num} 季`);
    const seasonItem = reused ? { ...reused, dirSignature: sig } : this.baseItem({
      lib: ctx.rootLib, type: 'season', dir, file: null, baseName: '', meta, images,
      title, season: num, parentId: seriesItem.id,
      extra: { dirSignature: sig, nfoName: nfoEntry ? nfoEntry.name : '', seasonNumber: num, episodeCount: 0, seriesId: seriesItem.id },
    });
    seasonItem.seriesId = seriesItem.id;
    seasonItem.seasonNumber = num;
    seasonItem.posterFromParent = !seasonPoster;
    if (!seasonItem.year) seasonItem.year = seriesItem.year || null;
    this.pushItem(ctx, seasonItem);
    if (!reused) {
      await this.keepNfo(ctx, seasonItem, seasonItem.nfoName, buf, entries);
      this.enqueueImages(ctx, seasonItem);
    }

    const videos = entries.filter((e) => e.isFile && isVideo(e.name));
    // 按 SxxExx 排序，保证集号顺序稳定
    videos.sort((a, b) => {
      const ta = parseEpisodeTag(a.name) || {}; const tb = parseEpisodeTag(b.name) || {};
      return (ta.episode || 0) - (tb.episode || 0) || a.name.localeCompare(b.name, 'zh-CN');
    });
    let idx = 0;
    const units = this.stackUnits(videos, (v) => basenameNoExt(v.name));
    for (const unit of units) {
      await this.checkpoint(ctx);
      idx++;
      await this.handleEpisode(ctx, seriesItem, seasonItem, dir, entries, unit.primary, num, null, idx, unit.extras);
    }
    return seasonItem;
  }

  async handleEpisode(ctx, seriesItem, seasonItem, dir, entries, video, seasonNum, epNum, fallbackIndex, extras = []) {
    await this.checkpoint(ctx);
    const rawBase = basenameNoExt(video.name);
    const videoStack = parseStackSuffix(rawBase);
    const base = videoStack ? videoStack.stem : rawBase;
    const nfoEntry = entries.find((e) => e.isFile && e.name.toLowerCase() === (base + '.nfo').toLowerCase());
    const tag = parseEpisodeTag(video.name) || {};
    const vst = await this.statEntry(ctx, video);
    const id = this.idOf(ctx.rootLib, path.relative(ctx.rootLib.path, video.path), 'episode');
    const sig = this.dirSignature(entries);
    // 拆分集首次扫描需要重建，避免复用旧版本而漏掉额外部分
    const reused = extras.length ? null : this.mayReuse(ctx, id, sig, 'episode');
    if (reused) {
      ctx.state.progress.reused++;
      this.pushItem(ctx, { ...reused, path: video.path, size: vst.size || 0, mtimeMs: vst.mtimeMs || 0, parentId: seasonItem.id, season: seasonNum, episode: reused.episode, seriesId: seriesItem.id, updatedAt: Date.now() });
      return;
    }
    let meta = null;
    let buf = null;
    if (nfoEntry) {
      const r = await this.readNfo(ctx, dir, nfoEntry.name);
      if (r) { meta = r.meta; buf = r.buf; }
    }
    const season = meta && meta.season !== null && meta.season !== undefined ? meta.season : (tag.season !== null && tag.season !== undefined ? tag.season : seasonNum);
    const episode = meta && meta.episode !== null && meta.episode !== undefined ? meta.episode : (tag.episode !== undefined ? tag.episode : fallbackIndex);
    const images = MediaCache.resolveImages(entries, base, meta, 'episode');
    const item = this.baseItem({
      lib: ctx.rootLib, type: 'episode', dir, file: video.path, baseName: base, meta, images,
      title: (meta && meta.title) || cleanTitle(base),
      season, episode, parentId: seasonItem.id,
      extra: {
        dirSignature: sig, nfoName: nfoEntry ? nfoEntry.name : '', seriesId: seriesItem.id,
        seasonNumber: season, episodeNumber: episode, addedAt: vst.mtimeMs || Date.now(),
        aired: (meta && meta.aired) || '', seriesTitle: seriesItem.title,
      },
    });
    item.size = vst.size || 0;
    item.mtimeMs = vst.mtimeMs || 0;
    item.tech = meta && meta.tech ? meta.tech : null;
    item.seriesId = seriesItem.id;
    item.episodeNumber = episode;
    if (extras.length) {
      item.stacked = true;
      item.partCount = extras.length + 1;
      item.stackLabel = videoStack ? videoStack.label : '';
    }
    if (!item.year) item.year = seriesItem.year || null;
    this.pushItem(ctx, item);
    await this.keepNfo(ctx, item, item.nfoName, buf, entries);
    if (extras.length) {
      const candidates = extras.map((v) => ({ v, base: basenameNoExt(v.name) }));
      await this.pushStackParts(ctx, item, candidates, { dir, sig });
    }
    // 剧集缩略图默认懒加载，避免云盘首扫抓上千张图
    if (this.cfg.scan.prefetchEpisodeThumbs) this.enqueueImages(ctx, item);
  }

  // ---------- 音乐 ----------

  async walkMusic(ctx, dir, depth) {
    if (depth > this.cfg.scan.maxDepth) return;
    await this.checkpoint(ctx);
    const entries = await this.listDir(ctx, dir);
    if (!entries) return;
    await this.checkpoint(ctx);
    const audios = entries.filter((e) => e.isFile && isAudio(e.name));
    if (audios.length) {
      await this.handleAlbum(ctx, dir, entries, audios);
      // 专辑目录里若还有子目录，继续扫（少见的 Disc1/Disc2 结构）
      for (const e of entries) {
        if (e.isDir && !this.shouldSkipDir(e.name)) { await this.checkpoint(ctx); await this.walkMusic(ctx, e.path, depth + 1); }
      }
      return;
    }
    for (const e of entries) {
      if (e.isDir && !this.shouldSkipDir(e.name)) { await this.checkpoint(ctx); await this.walkMusic(ctx, e.path, depth + 1); }
    }
  }

  async handleAlbum(ctx, dir, entries, audios) {
    await this.checkpoint(ctx);
    const nfoEntry = entries.find((e) => e.isFile && e.name.toLowerCase() === 'album.nfo');
    let meta = null;
    let buf = null;
    if (nfoEntry) {
      const r = await this.readNfo(ctx, dir, nfoEntry.name);
      if (r) { meta = r.meta; buf = r.buf; }
    }
    const sig = this.dirSignature(entries);
    const id = this.idOf(ctx.rootLib, path.relative(ctx.rootLib.path, dir), 'album');
    const reused = this.mayReuse(ctx, id, sig, 'album');
    const base = path.basename(dir);
    const relParts = path.relative(ctx.rootLib.path, dir).split(/[\\/]/).filter(Boolean);
    // 音乐目录采用「艺术家\专辑\音轨」布局，标签缺失时用上级目录补艺术家
    const dirArtist = relParts.length >= 2 ? relParts[0] : '';
    const images = MediaCache.resolveImages(entries, base, meta, 'album');

    const sorted = audios.slice().sort((a, b) => {
      const na = Number((a.name.match(/^(\d{1,3})[ ._-]/) || [])[1] || 0);
      const nb = Number((b.name.match(/^(\d{1,3})[ ._-]/) || [])[1] || 0);
      return na - nb || a.name.localeCompare(b.name, 'zh-CN');
    });

    // 先探测首曲，专辑名/艺术家优先取音频标签，其次 NFO、目录名
    let albumTags = null;
    if (sorted[0]) {
      try {
        const st = await this.statEntry(ctx, sorted[0]);
        const p = await this.prober.probe(sorted[0].path, st);
        if (p && p.ok) albumTags = p.tags;
      } catch (e) { this.log && this.log.debug && this.log.debug('读取音乐标签失败', sorted[0].path, e.message); }
    }
    const albumTitle = (meta && meta.title) || realAlbumName(tagValue(albumTags, 'album')) || cleanTitle(base);
    const albumArtist = (meta && (meta.albumArtist || meta.artist)) || tagValue(albumTags, 'albumartist', 'album_artist', 'artist') || dirArtist;

    const albumItem = reused ? { ...reused, dirSignature: sig } : this.baseItem({
      lib: ctx.rootLib, type: 'album', dir, file: null, baseName: base, meta, images,
      title: albumTitle,
      extra: {
        dirSignature: sig, nfoName: nfoEntry ? nfoEntry.name : '', artist: albumArtist,
        albumArtist, trackCount: 0, year: (meta && meta.year) || tagYear(albumTags) || null,
      },
    });
    // 目录签名未变而复用时，补齐旧版本没有的音乐字段
    albumItem.title = albumTitle || albumItem.title;
    albumItem.sortTitle = sortTitle(albumItem.title);
    albumItem.artist = albumItem.artist || albumArtist;
    albumItem.albumArtist = albumItem.albumArtist || albumArtist;
    albumItem.images = albumItem.images && Object.keys(albumItem.images).length ? albumItem.images : images;
    this.pushItem(ctx, albumItem);
    if (!reused) {
      await this.keepNfo(ctx, albumItem, albumItem.nfoName, buf, entries);
      this.enqueueImages(ctx, albumItem, { withColor: true });
    }

    let idx = 0;
    for (const a of sorted) {
      await this.checkpoint(ctx);
      idx++;
      const trackBase = basenameNoExt(a.name);
      const ast = await this.statEntry(ctx, a);
      const trackNfo = entries.find((e) => e.isFile && e.name.toLowerCase() === (trackBase + '.nfo').toLowerCase());
      const localLrc = entries.find((e) => e.isFile && e.name.toLowerCase() === (trackBase + '.lrc').toLowerCase());
      let tMeta = null;
      let tBuf = null;
      if (trackNfo) {
        const r = await this.readNfo(ctx, dir, trackNfo.name);
        if (r) { tMeta = r.meta; tBuf = r.buf; }
      }
      let probe = null;
      try { probe = await this.prober.probe(a.path, ast); } catch (e) { probe = null; }
      const tags = (probe && probe.tags) || null;

      const numMatch = trackBase.match(/^(\d{1,3})[ ._-]+(.*)$/);
      const tagTrack = tagInt(tags, 'track');
      const trackNum = (tMeta && tMeta.track) || (tagTrack != null ? tagTrack : null) || (numMatch ? Number(numMatch[1]) : idx);
      const trackTitle = stripTitleDuration((tMeta && tMeta.title) || stripTrackPrefix(tagValue(tags, 'title'), trackNum) || (numMatch && numMatch[2] ? cleanTitle(numMatch[2]) : cleanTitle(trackBase)));
      const artist = (tMeta && tMeta.artist) || tagValue(tags, 'artist', 'albumartist', 'album_artist') || albumArtist;
      const albumArtistOfTrack = (tMeta && tMeta.albumArtist) || tagValue(tags, 'albumartist', 'album_artist') || albumArtist;
      const duration = probe && probe.ok && Number(probe.duration) ? Math.round(Number(probe.duration)) : null;
      const lyricText = tagLyrics(tags);
      const tid = this.idOf(ctx.rootLib, path.relative(ctx.rootLib.path, a.path), 'track');
      if (lyricText && this.lyrics) {
        try { this.lyrics.saveEmbedded(tid, lyricText); } catch (e) { this.log && this.log.warn && this.log.warn('缓存内嵌歌词失败', a.path, e.message); }
      }
      const lyricSource = lyricText ? 'embedded' : localLrc ? 'local' : '';
      const tReuse = this.mayReuse(ctx, tid, sig, 'track');
      if (tReuse) {
        ctx.state.progress.reused++;
        const patch = { path: a.path, parentId: albumItem.id, updatedAt: Date.now() };
        // 旧版本扫描可能留下「01、歌名」前缀或缺失音轨号；重扫时以标签/文件名为准修正。
        if (trackTitle && tReuse.title !== trackTitle) patch.title = trackTitle;
        if (trackTitle) patch.sortTitle = sortTitle(trackTitle);
        if (trackNum && tReuse.trackNumber !== trackNum) patch.trackNumber = trackNum;
        if (!tReuse.discNumber) patch.discNumber = (tMeta && tMeta.disc) || tagInt(tags, 'disc') || 1;
        if (!tReuse.durationSeconds && duration) {
          patch.durationSeconds = duration;
          patch.runtimeMin = Math.max(1, Math.round(duration / 60));
        }
        if (!tReuse.artist && artist) patch.artist = artist;
        if (!tReuse.albumArtist && albumArtistOfTrack) patch.albumArtist = albumArtistOfTrack;
        if (!tReuse.year) patch.year = (tMeta && tMeta.year) || tagYear(tags) || null;
        if (!tReuse.trackNumber && trackNum) patch.trackNumber = trackNum;
        if (!tReuse.hasLyrics && lyricSource) { patch.hasLyrics = true; patch.lyricSource = lyricSource; }
        this.pushItem(ctx, { ...tReuse, ...patch });
        continue;
      }
      const trackItem = this.baseItem({
        lib: ctx.rootLib, type: 'track', dir, file: a.path, baseName: trackBase, meta: tMeta, images: { poster: images.poster },
        title: trackTitle, parentId: albumItem.id,
        extra: {
          dirSignature: sig, nfoName: trackNfo ? trackNfo.name : '', album: (tMeta && tMeta.album) || realAlbumName(tagValue(tags, 'album')) || albumTitle,
          artist, albumArtist: albumArtistOfTrack,
          trackNumber: trackNum, discNumber: (tMeta && tMeta.disc) || tagInt(tags, 'disc') || 1,
          year: (tMeta && tMeta.year) || tagYear(tags) || null,
          genres: (tMeta && tMeta.genres && tMeta.genres.length ? tMeta.genres : splitGenres(tagValue(tags, 'genre'))),
          addedAt: ast.mtimeMs || Date.now(),
          durationSeconds: duration,
          runtimeMin: duration ? Math.max(1, Math.round(duration / 60)) : (tMeta && tMeta.runtimeMin) || null,
          hasLyrics: !!lyricSource,
          lyricSource,
          tech: probe && probe.ok ? {
            container: probe.container || '',
            audioCodec: (probe.audio && probe.audio[0] && probe.audio[0].codec) || '',
            audioChannels: probe.channels || 0,
            sampleRate: probe.sampleRate || 0,
            bitrate: probe.bitrate || 0,
          } : null,
          trackGain: tagValue(tags, 'replaygain_track_gain', 'rg_track_gain'),
        },
      });
      trackItem.size = ast.size || 0;
      trackItem.mtimeMs = ast.mtimeMs || 0;
      this.pushItem(ctx, trackItem);
      await this.keepNfo(ctx, trackItem, trackItem.nfoName, tBuf, entries);
    }
    albumItem.trackCount = sorted.length;
  }

  // ---------- 混合库 ----------

  /**
   * 家庭视频与照片库：递归把每个照片/视频当一个条目，不读 NFO、不刮削、不合并清晰度版本。
   * 拍摄时间优先取文件修改时间；目录名保留下来，前端按日期分组并可按文件夹筛选。
   */
  async walkHome(ctx, dir, depth) {
    if (depth > this.cfg.scan.maxDepth) return;
    await this.checkpoint(ctx);
    const entries = await this.listDir(ctx, dir);
    if (!entries) return;
    const mediaFiles = entries.filter((e) => e.isFile && (isImage(e.name) || isVideo(e.name)));
    const sig = this.dirSignature(entries);
    const relDir = path.relative(ctx.rootLib.path, dir).replace(/\\/g, '/');
    const rootName = path.basename(ctx.rootLib.path) || '根目录';
    const folder = relDir || rootName;
    const folderName = relDir ? path.basename(dir) : rootName;

    for (const f of mediaFiles) {
      await this.checkpoint(ctx);
      const st = await this.statEntry(ctx, f);
      const video = isVideo(f.name);
      const type = video ? 'homevideo' : 'photo';
      const base = basenameNoExt(f.name);
      const takenAt = Number(st.mtimeMs) || Date.now();
      const tech = video ? await this.probeTech(ctx, f.path, st) : null;
      const year = new Date(takenAt).getFullYear();
      const item = this.baseItem({
        lib: ctx.rootLib,
        type,
        dir,
        file: f.path,
        baseName: base,
        meta: null,
        images: {},
        title: cleanTitle(base) || f.name,
        extra: {
          dirSignature: sig,
          nfoName: '',
          addedAt: takenAt,
          takenAt,
          folder,
          folderName,
          originalName: f.name,
          mediaExt: extOf(f.name),
          mediaKind: video ? 'video' : 'photo',
          ...(video ? { tech: tech || null, runtimeMin: tech && tech.durationSeconds ? Math.max(1, Math.round(tech.durationSeconds / 60)) : null } : {}),
        },
      });
      item.size = Number(st.size) || 0;
      item.mtimeMs = Number(st.mtimeMs) || 0;
      item.year = Number.isFinite(year) ? year : null;
      this.pushItem(ctx, item);
    }

    for (const e of entries) {
      if (e.isDir && !this.shouldSkipDir(e.name)) {
        await this.checkpoint(ctx);
        await this.walkHome(ctx, e.path, depth + 1);
      }
    }
  }

  async addMixedPhotos(ctx, dir, images, entries) {
    if (!images || !images.length) return;
    const sig = entries ? this.dirSignature(entries) : '';
    const relDir = path.relative(ctx.rootLib.path, dir).replace(/\\/g, '/');
    const rootName = path.basename(ctx.rootLib.path) || '根目录';
    const folder = relDir || rootName;
    const folderName = relDir ? path.basename(dir) : rootName;
    for (const f of images) {
      await this.checkpoint(ctx);
      const st = await this.statEntry(ctx, f);
      const base = basenameNoExt(f.name);
      const takenAt = Number(st.mtimeMs) || Date.now();
      const year = new Date(takenAt).getFullYear();
      const item = this.baseItem({
        lib: ctx.rootLib,
        type: 'photo',
        dir,
        file: f.path,
        baseName: base,
        meta: null,
        images: {},
        title: cleanTitle(base) || f.name,
        extra: {
          dirSignature: sig,
          nfoName: '',
          addedAt: takenAt,
          takenAt,
          folder,
          folderName,
          originalName: f.name,
          mediaExt: extOf(f.name),
          mediaKind: 'photo',
        },
      });
      item.size = Number(st.size) || 0;
      item.mtimeMs = Number(st.mtimeMs) || 0;
      item.year = Number.isFinite(year) ? year : null;
      this.pushItem(ctx, item);
    }
  }

  async walkMixed(ctx, dir, depth) {
    if (depth > this.cfg.scan.maxDepth) return;
    await this.checkpoint(ctx);
    const entries = await this.listDir(ctx, dir);
    if (!entries) return;
    await this.checkpoint(ctx);
    const videos = entries.filter((e) => e.isFile && isVideo(e.name));
    const audios = entries.filter((e) => e.isFile && isAudio(e.name));
    const images = entries.filter((e) => e.isFile && isImage(e.name) && !isArtworkName(e.name));

    if (this.looksLikeSeries(entries)) {
      await this.handleSeries(ctx, dir, entries);
      return;
    }
    if (videos.length) await this.handleMovieDir(ctx, dir, entries, videos);
    if (audios.length && !videos.length) await this.handleAlbum(ctx, dir, entries, audios);
    // 混合库的“自动识别”也包含家庭照片；影视目录里的 poster/fanart 等封面已在上方排除。
    if (images.length) await this.addMixedPhotos(ctx, dir, images, entries);

    for (const e of entries) {
      if (e.isDir && !this.shouldSkipDir(e.name)) { await this.checkpoint(ctx); await this.walkMixed(ctx, e.path, depth + 1); }
    }
  }

  shouldSkipDir(name) {
    const n = String(name || '').toLowerCase();
    if (!n) return true;
    const skip = (this.cfg.scan.skipDirs || []).map((s) => s.toLowerCase());
    if (skip.includes(n)) return true;
    if (n === 'bdmv' || n === 'video_ts' || n === 'certificate' || n === 'extras' || n === 'featurettes' || n === 'sample') return true;
    if (n.startsWith('.')) return true;
    return false;
  }

  finalizeCounts(ctx) {
    const byId = new Map(ctx.items.map((i) => [i.id, i]));
    const seriesEpisodes = new Map();
    for (const it of ctx.items) {
      if (it.type === 'episode' && it.seriesId && !it.hidden) {
        seriesEpisodes.set(it.seriesId, (seriesEpisodes.get(it.seriesId) || 0) + 1);
      }
    }
    for (const it of ctx.items) {
      if (it.type === 'series') it.episodeCount = seriesEpisodes.get(it.id) || 0;
    }
    ctx.state.progress.phase = 'indexing';
  }
}

module.exports = { Scanner, seasonNumberOfDir };
