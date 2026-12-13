'use strict';
/**
 * 在线影视聚合（借鉴 LibreTV 的点播源 / 聚合搜索 / HLS 播放思路）。
 *
 * 这里只做「通用 Apple CMS 点播源客户端」：不内置任何片源，用户自行添加
 * 自己有权访问的 api.php/provide/vod 接口。核心能力：
 *   - 多源并行搜索，同名影片跨源合并
 *   - 详情与剧集解析（vod_play_from / vod_play_url）
 *   - HLS(m3u8) / MP4 代理，播放列表与分片重写，避免 CORS 与防盗链
 *   - 源探活与最近状态
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const dns = require('node:dns').promises;
const { Readable } = require('node:stream');
const { parseLooseJson, extractSites, extractConfigUrls, absHttpUrl, normalizeConfigUrl } = require('./tvbox');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_PLAYLIST_BYTES = 3 * 1024 * 1024;
const SOURCE_DATA_VERSION = 4;
const SEARCH_TIMEOUT_MS = 4200;
const SEARCH_BUDGET_MS = 7000;
const SEARCH_CONCURRENCY = 16;

/** 越快越靠前；没测过的源排在最后 */
function sourceLatency(source) {
  const n = Number(source && source.latencyMs);
  if (Number.isFinite(n) && n > 0) return n;
  const t = source && (source.lastStatus || source.lastTest);
  const m = Number(t && t.ms);
  return Number.isFinite(m) && m > 0 ? m : Infinity;
}

function sortSourcesByLatency(list) {
  return (list || []).slice().sort((a, b) => {
    if ((a.enabled !== false) !== (b.enabled !== false)) return a.enabled === false ? 1 : -1;
    const la = sourceLatency(a);
    const lb = sourceLatency(b);
    if (la !== lb) return la - lb;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
  });
}

function normalizeTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\-_:：·,，.。!！?？'"“”‘’()（）\[\]【】《》〈〉]/g, '')
    .replace(/\(?\d{4}\)?$/g, '')
    .trim();
}

function cleanText(s, max = 4000) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\r/g, '')
    .trim()
    .slice(0, max);
}

function absUrl(raw, base) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return 'https:' + s;
  if (/^(data|blob|javascript):/i.test(s)) return '';
  try { return new URL(s, base).href; } catch { return ''; }
}

/** 只填域名时自动补全为标准苹果 CMS 路径 */
function normalizeApiUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw Object.assign(new Error('请填写接口地址'), { statusCode: 400 });
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { throw Object.assign(new Error('接口地址格式不正确'), { statusCode: 400 }); }
  if (!u.hostname) throw Object.assign(new Error('接口地址缺少域名'), { statusCode: 400 });
  if (u.pathname === '/' || u.pathname === '') u.pathname = '/api.php/provide/vod';
  u.hash = '';
  let out = u.toString();
  out = out.replace(/\/+$/, '');
  return out;
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function splitPlayGroups(raw, base = '') {
  const from = String(raw.vod_play_from || raw.vod_play_from_ || '').split('$$$').map((x) => x.trim());
  const urls = String(raw.vod_play_url || raw.vod_play_url_ || '').split('$$$');
  const groups = [];
  for (let i = 0; i < urls.length; i++) {
    const sourceName = from[i] || (urls.length > 1 ? `线路 ${i + 1}` : '默认线路');
    const episodes = [];
    for (const part of String(urls[i] || '').split('#')) {
      const s = part.trim();
      if (!s) continue;
      const idx = s.indexOf('$');
      let name = '';
      let url = '';
      if (idx >= 0) { name = s.slice(0, idx).trim(); url = s.slice(idx + 1).trim(); }
      else { url = s; }
      if (!url) continue;
      const abs = absUrl(url, base);
      if (!abs) continue;
      episodes.push({ name: name || `第 ${episodes.length + 1} 集`, url: abs });
    }
    if (episodes.length) groups.push({ name: sourceName, episodes });
  }
  return groups;
}

function parseItem(raw, source) {
  const id = String(raw.vod_id ?? raw.id ?? raw.vid ?? '').trim();
  const title = decodeHtmlEntities(String(raw.vod_name ?? raw.name ?? raw.title ?? '').trim());
  const poster = absUrl(raw.vod_pic ?? raw.pic ?? raw.poster ?? '', source && source.url);
  const year = String(raw.vod_year ?? raw.year ?? '').trim().slice(0, 4);
  const remarks = cleanText(raw.vod_remarks ?? raw.remarks ?? raw.note ?? '', 80);
  const typeName = cleanText(raw.type_name ?? raw.typeName ?? raw.class ?? '', 60);
  return {
    id,
    title,
    poster,
    year,
    remarks,
    typeName,
    area: cleanText(raw.vod_area ?? '', 40),
    lang: cleanText(raw.vod_lang ?? '', 40),
    actor: cleanText(raw.vod_actor ?? '', 240),
    director: cleanText(raw.vod_director ?? '', 120),
    score: String(raw.vod_score ?? raw.score ?? '').trim(),
    plot: cleanText(raw.vod_content ?? raw.vod_blurb ?? raw.content ?? raw.desc ?? '', 3000),
    playGroups: splitPlayGroups(raw, source ? source.url : ''),
    sourceId: source ? source.id : '',
    sourceName: source ? source.name : '',
  };
}

function extractList(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.list)) return data.list;
  if (Array.isArray(data.data)) return data.data;
  if (data.data && Array.isArray(data.data.list)) return data.data.list;
  return [];
}

function isPrivateIp(ip) {
  const s = String(ip || '').replace(/^\[|\]$/g, '').toLowerCase();
  const v = net.isIP(s);
  if (v === 4) {
    const p = s.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true;
    if (p[0] === 198 && p[1] === 51 && p[2] === 100) return true;
    if (p[0] === 203 && p[1] === 0 && p[2] === 113) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (v === 6) {
    if (s === '::' || s === '::1') return true;
    if (s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')) return true;
    if (s.startsWith('fc') || s.startsWith('fd')) return true;
    if (s.startsWith('ff')) return true;
    if (s.startsWith('2001:db8')) return true;
    if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7));
    return false;
  }
  return true;
}

class Aggregator {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.file = path.join(cfg.dataDir, 'aggregator-sources.json');
    this.defaultFile = path.join(__dirname, '..', 'defaults', 'aggregator-sources.json');
    this.sources = [];
    this.secret = crypto.randomBytes(32);
    this.hostCache = new Map();
    this.allowPrivate = process.env.MN_AGG_ALLOW_PRIVATE === '1';
  }

  _hydrate(list) {
    return Array.isArray(list) ? list.filter((s) => s && s.id && s.url).map((s) => ({
      id: String(s.id),
      name: String(s.name || '未命名源'),
      url: String(s.url),
      enabled: s.enabled !== false,
      adult: s.adult === true,
      createdAt: Number(s.createdAt) || Date.now(),
      latencyMs: Number(s.latencyMs) || 0,
      quality: String(s.quality || ''),
      origin: String(s.origin || 'manual'),
      lastTest: s.lastTest || null,
      lastStatus: null,
    })) : [];
  }

  _smoothLatency(source, ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return;
    const prev = Number(source.latencyMs) || 0;
    source.latencyMs = Math.round(prev > 0 ? prev * 0.6 + n * 0.4 : n);
  }

  async _readDefaults() {
    try {
      const raw = await fsp.readFile(this.defaultFile, 'utf8');
      const data = JSON.parse(raw);
      return this._hydrate(data.sources);
    } catch (e) {
      if (e.code !== 'ENOENT') this.log.warn('默认点播源读取失败', e.message);
      return [];
    }
  }

  async init() {
    let loaded = false;
    let loadedVersion = 0;
    try {
      const raw = await fsp.readFile(this.file, 'utf8');
      const data = JSON.parse(raw);
      this.sources = this._hydrate(data.sources);
      loadedVersion = Number(data.version) || 1;
      loaded = true;
    } catch (e) {
      if (e.code !== 'ENOENT') {
        this.log.warn('点播源配置读取失败，将从空列表开始', e.message);
        try { await fsp.rename(this.file, this.file + '.bad-' + Date.now()); } catch { /* ignore */ }
      }
    }
    if (!loaded && !this.sources.length) {
      const defaults = await this._readDefaults();
      if (defaults.length) {
        this.sources = defaults;
        await this.save().catch((err) => this.log.warn('默认点播源写入失败', err.message));
        this.log.info(`已写入默认点播源 ${this.sources.length} 个`);
      }
    } else if (loaded && loadedVersion < SOURCE_DATA_VERSION) {
      // 只在数据结构升级时补入新增的默认源；用户之后删除的源不会反复出现。
      const defaults = await this._readDefaults();
      const known = new Set(this.sources.map((s) => s.url));
      let added = 0;
      for (const d of defaults) {
        if (known.has(d.url)) continue;
        this.sources.push({ ...d, id: 'src_' + crypto.randomBytes(6).toString('hex') });
        known.add(d.url);
        added++;
      }
      if (added) {
        await this.save().catch((err) => this.log.warn('新增默认点播源写入失败', err.message));
        this.log.info(`点播源数据结构升级，补充 ${added} 个默认源`);
      }
    }
    this.log.info(`在线影视点播源 ${this.sources.length} 个`);
  }

  save() {
    const payload = {
      version: SOURCE_DATA_VERSION,
      updatedAt: Date.now(),
      sources: this.sources.map((s) => ({
        id: s.id, name: s.name, url: s.url, enabled: s.enabled, adult: s.adult,
        createdAt: s.createdAt, latencyMs: s.latencyMs || 0, quality: s.quality || '',
        origin: s.origin || 'manual', lastTest: s.lastTest || null,
      })),
    };
    const tmp = this.file + '.tmp';
    return fsp.mkdir(path.dirname(this.file), { recursive: true })
      .then(() => fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8'))
      .then(() => fsp.rename(tmp, this.file))
      .catch(async (e) => {
        this.log.warn('点播源配置保存失败', e.message);
        throw e;
      });
  }

  list() {
    return sortSourcesByLatency(this.sources).map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      enabled: s.enabled !== false,
      adult: s.adult === true,
      createdAt: s.createdAt,
      latencyMs: s.latencyMs || 0,
      quality: s.quality || '',
      origin: s.origin || 'manual',
      lastTest: s.lastTest || null,
      lastStatus: s.lastStatus || null,
    }));
  }

  get(id) {
    return this.sources.find((s) => s.id === id) || null;
  }

  async add({ name, url, enabled = true }) {
    const apiUrl = normalizeApiUrl(url);
    if (this.sources.some((s) => s.url === apiUrl)) {
      throw Object.assign(new Error('这个点播源已经添加过了'), { statusCode: 409 });
    }
    let host = '';
    try { host = new URL(apiUrl).hostname; } catch { /* ignore */ }
    const source = {
      id: 'src_' + crypto.randomBytes(6).toString('hex'),
      name: String(name || host || '未命名源').trim().slice(0, 60) || '未命名源',
      url: apiUrl,
      enabled: enabled !== false,
      adult: false,
      createdAt: Date.now(),
      latencyMs: 0,
      quality: '',
      origin: 'manual',
      lastTest: null,
      lastStatus: null,
    };
    this.sources.push(source);
    await this.save();
    return this.list().find((s) => s.id === source.id);
  }

  async importTvbox(options = {}) {
    const timeout = Math.max(4000, Math.min(20000, Number(options.timeout) || 12000));
    const autoTest = options.autoTest !== false;
    const enabled = options.enabled !== false;
    const errors = [];
    const stats = { skippedSites: [] };
    const roots = [];

    if (options.text) {
      roots.push({ root: parseLooseJson(options.text), base: absHttpUrl(options.url || '') });
    } else {
      const configUrl = normalizeConfigUrl(options.url || '');
      if (!configUrl) throw Object.assign(new Error('请填写 TVBox 配置地址或粘贴配置内容'), { statusCode: 400 });
      await this.assertPublicUrl(configUrl);
      const raw = await this.fetchTvboxConfig(configUrl, timeout);
      const root = parseLooseJson(raw);
      roots.push({ root, base: configUrl });
      const children = extractConfigUrls(root, configUrl);
      if (children.length) {
        const fetched = await Promise.all(children.map(async (child) => {
          try {
            const childUrl = normalizeConfigUrl(child.url);
            const text = await this.fetchTvboxConfig(childUrl, Math.min(timeout, 9000));
            return { root: parseLooseJson(text), base: childUrl, name: child.name };
          } catch (e) {
            errors.push({ url: child.url, name: child.name || '', error: e.message || String(e) });
            return null;
          }
        }));
        for (const item of fetched) if (item) roots.push(item);
      }
    }

    const candidates = [];
    const seen = new Set();
    for (const item of roots) {
      const list = Array.isArray(item.root)
        ? []
        : extractSites(item.root, item.base, stats);
      if (Array.isArray(item.root)) {
        for (const sub of item.root) {
          if (sub && typeof sub === 'object') candidates.push(...extractSites(sub, item.base, stats));
        }
      }
      for (const site of list) {
        if (seen.has(site.url)) continue;
        seen.add(site.url);
        candidates.push(site);
      }
    }

    const skippedByReason = {};
    for (const item of stats.skippedSites) {
      const reason = item.reason || '其他';
      skippedByReason[reason] = (skippedByReason[reason] || 0) + 1;
    }

    const existing = new Set(this.sources.map((s) => s.url));
    const added = [];
    let duplicates = 0;
    for (const site of candidates) {
      if (existing.has(site.url)) { duplicates++; continue; }
      if (added.length >= 300) break;
      const source = {
        id: 'src_' + crypto.randomBytes(6).toString('hex'),
        name: String(site.name || '').trim().slice(0, 60) || 'TVBox 点播源',
        url: site.url,
        enabled,
        adult: false,
        createdAt: Date.now(),
        latencyMs: 0,
        quality: site.quality || '',
        origin: 'tvbox',
        lastTest: null,
        lastStatus: null,
      };
      this.sources.push(source);
      existing.add(source.url);
      added.push(source);
    }

    let tested = 0;
    let available = 0;
    if (added.length && autoTest) {
      const results = await this.test('', {
        ids: added.map((s) => s.id),
        autoToggle: true,
        timeout: Math.min(5000, timeout),
        attempts: 1,
        concurrency: 8,
      });
      tested = results.length;
      available = results.filter((r) => r.ok).length;
    } else if (added.length) {
      await this.save();
    }

    return {
      ok: true,
      configs: roots.length,
      candidates: candidates.length,
      added: added.length,
      duplicates,
      skipped: stats.skippedSites.length,
      skippedByReason,
      skippedSites: stats.skippedSites.slice(0, 50),
      tested,
      available,
      errors: errors.slice(0, 10),
      sources: this.list().filter((s) => added.some((x) => x.id === s.id)),
    };
  }

  async update(id, patch) {
    const source = this.get(id);
    if (!source) throw Object.assign(new Error('点播源不存在'), { statusCode: 404 });
    if (patch.url !== undefined) {
      const apiUrl = normalizeApiUrl(patch.url);
      if (this.sources.some((s) => s.id !== id && s.url === apiUrl)) {
        throw Object.assign(new Error('这个点播源已经添加过了'), { statusCode: 409 });
      }
      source.url = apiUrl;
    }
    if (patch.name !== undefined) source.name = String(patch.name || '').trim().slice(0, 60) || source.name;
    if (patch.enabled !== undefined) source.enabled = patch.enabled !== false;
    if (patch.adult !== undefined) source.adult = patch.adult === true;
    await this.save();
    return this.list().find((s) => s.id === id);
  }

  async remove(id) {
    const idx = this.sources.findIndex((s) => s.id === id);
    if (idx < 0) throw Object.assign(new Error('点播源不存在'), { statusCode: 404 });
    this.sources.splice(idx, 1);
    await this.save();
  }

  async fetchText(url, opts = {}) {
    const timeout = Math.max(1500, Number(opts.timeout) || 8000);
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/json,text/plain,*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
        ...(opts.headers || {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeout),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_JSON_BYTES) throw new Error('接口返回内容过大');
    let charset = '';
    const ct = res.headers.get('content-type') || '';
    const m = ct.match(/charset=([\w-]+)/i);
    if (m) charset = m[1].toLowerCase();
    let text;
    if (charset && !/^utf-?8$/.test(charset)) {
      try { text = new TextDecoder(charset).decode(buf); } catch { text = buf.toString('utf8'); }
    } else {
      text = buf.toString('utf8');
    }
    text = text.replace(/^\uFEFF/, '').trim();
    if (!res.ok) throw new Error(`接口返回 HTTP ${res.status}`);
    return text;
  }

  async fetchJson(url, opts) {
    const text = await this.fetchText(url, opts);
    let body = text;
    const cb = body.match(/^[\w$.]+\(([\s\S]*)\)\s*;?$/);
    if (cb) body = cb[1];
    try { return JSON.parse(body); } catch {
      throw new Error('接口返回的不是 JSON，请确认填写的是苹果 CMS 接口');
    }
  }

  /** GitHub raw 在部分网络下直连会超时，TVBox 配置导入时走一个只读镜像兜底。 */
  async fetchTvboxConfig(url, timeout) {
    try {
      return await this.fetchText(url, { timeout });
    } catch (first) {
      let host = '';
      try { host = new URL(url).hostname.toLowerCase(); } catch { /* ignore */ }
      if (host === 'raw.githubusercontent.com' || host === 'github.com') {
        try {
          return await this.fetchText('https://gh-proxy.com/' + url, { timeout });
        } catch (second) {
          throw new Error(`${first.message || first}（GitHub 镜像也失败：${second.message || second}）`);
        }
      }
      throw first;
    }
  }

  buildUrl(source, params) {
    const u = new URL(source.url);
    for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, String(v));
    return u.toString();
  }

  normalizeRawItem(raw, source) {
    const item = parseItem(raw, source);
    if (!item.id) item.id = String(raw.vod_id ?? raw.id ?? '');
    return item;
  }

  async searchSource(source, keyword, opts = {}) {
    const started = Date.now();
    const baseParams = { ac: 'videolist', wd: keyword, pg: 1 };
    let data = await this.fetchJson(this.buildUrl(source, baseParams), { timeout: opts.timeout || 8000 });
    let list = extractList(data);
    // 少数源只接受 ac=detail&wd=，videolist 为空时回退一次。
    if (!list.length) {
      try {
        data = await this.fetchJson(this.buildUrl(source, { ac: 'detail', wd: keyword, pg: 1 }), { timeout: opts.timeout || 8000 });
        list = extractList(data);
      } catch { /* 保留第一次的结果 */ }
    }
    const items = list.map((raw) => this.normalizeRawItem(raw, source)).filter((x) => x.title && x.id);
    return { items, ms: Date.now() - started, total: Number(data && (data.total || (data.page && data.page.total))) || items.length };
  }

  async detailSource(source, id, opts = {}) {
    const data = await this.fetchJson(this.buildUrl(source, { ac: 'detail', ids: id }), { timeout: opts.timeout || 8000 });
    const list = extractList(data);
    if (!list.length) throw new Error('该源没有返回影片详情');
    return this.normalizeRawItem(list[0], source);
  }

  async search(keyword, sourceIds, opts = {}) {
    const wd = String(keyword || '').trim().slice(0, 80);
    if (!wd) throw Object.assign(new Error('请输入片名'), { statusCode: 400 });
    const wanted = Array.isArray(sourceIds) && sourceIds.length ? new Set(sourceIds) : null;
    // 快源优先：已测过延迟的源按 ms 升序，未测过的排最后。
    const sources = sortSourcesByLatency(this.sources.filter((s) => s.enabled !== false && (!wanted || wanted.has(s.id))));
    const started = Date.now();
    const budgetMs = Math.max(3000, Number(opts.budgetMs) || SEARCH_BUDGET_MS);
    const deadline = started + budgetMs;
    const timeout = Math.max(1200, Number(opts.timeout) || SEARCH_TIMEOUT_MS);
    const concurrency = Math.max(1, Math.min(SEARCH_CONCURRENCY, Number(opts.concurrency) || SEARCH_CONCURRENCY, sources.length || 1));
    const statuses = {};
    const rows = [];
    const processed = new Set();
    let cursor = 0;

    const runOne = async (source) => {
      const t0 = Date.now();
      try {
        const remain = Math.max(1000, deadline - Date.now());
        const r = await this.searchSource(source, wd, { timeout: Math.min(timeout, remain) });
        this._smoothLatency(source, r.ms);
        source.lastStatus = { ok: true, at: Date.now(), ms: r.ms, count: r.items.length, message: '' };
        for (const item of r.items) {
          item.latencyMs = sourceLatency(source);
          item.sourceQuality = source.quality || '';
        }
        statuses[source.id] = { ok: true, ms: r.ms, count: r.items.length, name: source.name, latencyMs: source.latencyMs || r.ms };
        rows.push(...r.items);
      } catch (e) {
        const msg = e && e.name === 'TimeoutError' ? '请求超时' : (e.message || String(e));
        source.lastStatus = { ok: false, at: Date.now(), ms: Date.now() - t0, count: 0, message: msg };
        statuses[source.id] = { ok: false, ms: Date.now() - t0, count: 0, name: source.name, error: msg, latencyMs: source.latencyMs || 0 };
        this.log.warn('点播源搜索失败', source.name, msg);
      } finally {
        processed.add(source.id);
      }
    };

    const workers = Array.from({ length: concurrency }, async () => {
      while (Date.now() < deadline - 800) {
        const idx = cursor++;
        if (idx >= sources.length) return;
        await runOne(sources[idx]);
      }
    });
    await Promise.all(workers);

    const pendingSources = [];
    for (const source of sources) {
      if (processed.has(source.id)) continue;
      pendingSources.push(source.id);
      statuses[source.id] = { ok: false, pending: true, ms: 0, count: 0, name: source.name, error: '本轮未查询，可继续补查' };
    }

    const groups = [];
    const map = new Map();
    for (const item of rows) {
      const key = normalizeTitle(item.title) || item.id;
      let g = map.get(key);
      if (!g) {
        g = {
          key,
          title: item.title,
          year: item.year || '',
          poster: item.poster || '',
          remarks: item.remarks || '',
          typeName: item.typeName || '',
          items: [],
        };
        map.set(key, g);
        groups.push(g);
      }
      if (!g.poster && item.poster) g.poster = item.poster;
      if (!g.remarks && item.remarks) g.remarks = item.remarks;
      if (!g.typeName && item.typeName) g.typeName = item.typeName;
      if (!g.year && item.year) g.year = item.year;
      if (!g.items.some((x) => x.sourceId === item.sourceId && x.id === item.id)) g.items.push(item);
    }
    const qn = normalizeTitle(wd);
    for (const g of groups) {
      // 详情页默认播最快源，所以每个聚合结果内部也按延迟升序。
      g.items.sort((a, b) => (Number(a.latencyMs) || Infinity) - (Number(b.latencyMs) || Infinity));
      const gn = normalizeTitle(g.title);
      let score = 0;
      if (gn === qn) score += 100;
      else if (gn.startsWith(qn)) score += 60;
      else if (gn.includes(qn) || qn.includes(gn)) score += 30;
      score += new Set(g.items.map((x) => x.sourceId)).size * 4;
      if (g.poster) score += 2;
      g._score = score;
      g.sourceCount = new Set(g.items.map((x) => x.sourceId)).size;
      g.bestLatencyMs = Math.min(...g.items.map((x) => Number(x.latencyMs) || Infinity));
      if (!Number.isFinite(g.bestLatencyMs)) g.bestLatencyMs = 0;
    }
    groups.sort((a, b) => b._score - a._score || a.bestLatencyMs - b.bestLatencyMs || a.title.localeCompare(b.title, 'zh-CN'));
    for (const g of groups) delete g._score;
    return {
      query: wd,
      groups: groups.slice(0, 120),
      statuses,
      sourceCount: sources.length,
      pendingSources,
      partial: pendingSources.length > 0,
      budgetMs,
      elapsedMs: Date.now() - started,
    };
  }

  async detail(sourceId, id, token) {
    const source = this.get(sourceId);
    if (!source) throw Object.assign(new Error('点播源不存在或已删除'), { statusCode: 404 });
    if (source.enabled === false) throw Object.assign(new Error('该点播源已停用'), { statusCode: 409 });
    const item = await this.detailSource(source, id);
    const playGroups = item.playGroups.map((g) => ({
      name: g.name,
      episodes: g.episodes.map((ep) => ({
        name: ep.name,
        url: ep.url,
        proxyUrl: this.proxyPath(ep.url, token),
      })),
    }));
    return {
      source: { id: source.id, name: source.name },
      item: { ...item, playGroups: undefined },
      playGroups,
    };
  }

  async test(id, opts = {}) {
    const wanted = Array.isArray(opts.ids) && opts.ids.length ? new Set(opts.ids.map(String)) : null;
    const targets = wanted
      ? this.sources.filter((s) => wanted.has(s.id))
      : (id ? this.sources.filter((s) => s.id === id) : this.sources.slice());
    if (id && !targets.length) throw Object.assign(new Error('点播源不存在'), { statusCode: 404 });
    const autoToggle = opts && opts.autoToggle === true;
    const timeout = Math.max(1500, Number(opts.timeout) || 7000);
    const attempts = Math.max(1, Math.min(3, Number(opts.attempts) || 2));
    const results = new Array(targets.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, Number(opts.concurrency) || 5), Math.max(1, targets.length)) }, async () => {
      while (cursor < targets.length) {
        const idx = cursor++;
        const source = targets[idx];
        const t0 = Date.now();
        let lastTest = null;
        let lastErr = null;
        for (let attempt = 0; attempt < attempts && !lastTest; attempt++) {
          try {
            const r = await this.searchSource(source, '测试', { timeout });
            lastTest = { ok: true, count: r.items.length, ms: Date.now() - t0, at: Date.now(), message: `连接正常，返回 ${r.items.length} 条` };
          } catch (e) {
            lastErr = e;
            if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 400));
          }
        }
        if (!lastTest) {
          const msg = lastErr && lastErr.name === 'TimeoutError' ? '请求超时' : ((lastErr && lastErr.message) || String(lastErr || '检测失败'));
          lastTest = { ok: false, count: 0, ms: Date.now() - t0, at: Date.now(), message: msg };
        }
        if (lastTest.ok) this._smoothLatency(source, lastTest.ms);
        source.lastTest = lastTest;
        source.lastStatus = { ok: lastTest.ok, at: lastTest.at, ms: lastTest.ms, count: lastTest.count, message: lastTest.message };
        if (autoToggle) source.enabled = lastTest.ok === true;
        results[idx] = { id: source.id, name: source.name, ...lastTest, latencyMs: source.latencyMs || 0, enabled: source.enabled !== false };
      }
    });
    await Promise.all(workers);
    if (targets.length) await this.save().catch(() => {});
    return results;
  }

  sign(url) {
    return crypto.createHmac('sha256', this.secret).update(String(url)).digest('hex').slice(0, 40);
  }

  proxyPath(url, token) {
    const q = new URLSearchParams({ url: String(url), sig: this.sign(url) });
    if (token) q.set('token', String(token));
    return '/api/aggregator/proxy?' + q.toString();
  }

  async assertPublicUrl(raw) {
    let u;
    try { u = new URL(String(raw)); } catch { throw Object.assign(new Error('播放地址格式不正确'), { statusCode: 400 }); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Object.assign(new Error('只支持 http/https 播放地址'), { statusCode: 400 });
    if (u.username || u.password) throw Object.assign(new Error('播放地址不能包含账号密码'), { statusCode: 400 });
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) throw Object.assign(new Error('播放地址缺少域名'), { statusCode: 400 });
    if (this.allowPrivate) return u;
    if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0') {
      throw Object.assign(new Error('出于安全考虑，代理不访问本机或内网地址'), { statusCode: 403 });
    }
    if (net.isIP(host)) {
      if (isPrivateIp(host)) throw Object.assign(new Error('出于安全考虑，代理不访问内网地址'), { statusCode: 403 });
      return u;
    }
    const hit = this.hostCache.get(host);
    if (hit && Date.now() - hit.at < 120000) {
      if (!hit.ok) throw Object.assign(new Error('播放域名解析到内网地址，已阻止代理'), { statusCode: 403 });
      return u;
    }
    let addrs;
    try { addrs = await dns.lookup(host, { all: true, verbatim: true }); } catch {
      throw Object.assign(new Error(`播放域名解析失败：${host}`), { statusCode: 502 });
    }
    const usable = (addrs || []).filter((a) => a && a.address);
    if (!usable.length) throw Object.assign(new Error(`播放域名解析失败：${host}`), { statusCode: 502 });
    if (usable.some((a) => isPrivateIp(a.address))) {
      this.hostCache.set(host, { at: Date.now(), ok: false });
      throw Object.assign(new Error('播放域名解析到内网地址，已阻止代理'), { statusCode: 403 });
    }
    this.hostCache.set(host, { at: Date.now(), ok: true });
    return u;
  }

  verify(url, sig) {
    const a = Buffer.from(String(sig || ''));
    const b = Buffer.from(this.sign(url));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  rewritePlaylist(text, baseUrl, token) {
    const out = [];
    const lines = String(text || '').split(/\r?\n/);
    for (const line of lines) {
      const s = line.trim();
      if (!s) { out.push(line); continue; }
      if (s.startsWith('#')) {
        out.push(line.replace(/URI="([^"]+)"/g, (m, uri) => {
          const abs = absUrl(uri, baseUrl);
          return abs ? `URI="${this.proxyPath(abs, token)}"` : m;
        }));
        continue;
      }
      const abs = absUrl(s, baseUrl);
      out.push(abs ? this.proxyPath(abs, token) : line);
    }
    return out.join('\n');
  }

  /** 拉取上游响应，手动跟随重定向并逐跳做公网校验 */
  async fetchUpstream(url, req) {
    let current = String(url);
    const ac = new AbortController();
    if (req && req.res) {
      req.res.once('close', () => {
        if (!req.res.writableEnded) { try { ac.abort(); } catch { /* ignore */ } }
      });
    }
    const headers = {
      'User-Agent': UA,
      Accept: '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    };
    if (req.headers && req.headers.range) headers.Range = String(req.headers.range);
    try {
      const origin = new URL(current).origin;
      headers.Referer = origin + '/';
    } catch { /* ignore */ }
    for (let hop = 0; hop < 5; hop++) {
      await this.assertPublicUrl(current);
      const timer = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, 18000);
      let r;
      try {
        r = await fetch(current, { headers, redirect: 'manual', signal: ac.signal });
      } finally {
        clearTimeout(timer);
      }
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        const loc = r.headers.get('location');
        if (!loc) throw Object.assign(new Error('上游返回了空重定向'), { statusCode: 502 });
        current = new URL(loc, current).href;
        try { if (r.body) await r.body.cancel(); } catch { /* ignore */ }
        continue;
      }
      return { response: r, finalUrl: current, abort: ac };
    }
    throw Object.assign(new Error('上游重定向次数过多'), { statusCode: 502 });
  }

  async handleProxy(req, res, url, sig, token) {
    const target = String(url || '');
    if (!target || !this.verify(target, sig)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('代理地址校验失败');
      return;
    }
    let upstream = null;
    try {
      upstream = await this.fetchUpstream(target, req);
      const r = upstream.response;
      const ct = String(r.headers.get('content-type') || '').toLowerCase();
      let isPlaylist = /mpegurl|vnd\.apple/.test(ct) || /\.m3u8(\?|$)/i.test(target);
      if (!/mpegurl/.test(ct) && /\.m3u8(\?|$)/i.test(upstream.finalUrl)) isPlaylist = true;

      if (isPlaylist) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > MAX_PLAYLIST_BYTES) throw Object.assign(new Error('播放列表过大'), { statusCode: 502 });
        let text = buf.toString('utf8').replace(/^\uFEFF/, '');
        if (!/^#EXTM3U/m.test(text.trim())) {
          // 有些 CDN 的 m3u8 不带 Content-Type，用内容判断；不是 m3u8 就原样返回
          isPlaylist = false;
          res.statusCode = r.status;
          res.setHeader('Content-Type', ct || 'application/octet-stream');
          res.setHeader('Cache-Control', 'no-store');
          res.end(buf);
          return;
        }
        const rewritten = this.rewritePlaylist(text, upstream.finalUrl, token);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(rewritten);
        return;
      }

      res.statusCode = r.status;
      const passthrough = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
      for (const h of passthrough) {
        const v = r.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      if (!r.headers.get('content-type')) res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'HEAD' || !r.body) { res.end(); return; }
      const body = Readable.fromWeb(r.body);
      body.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
      res.on('close', () => { if (!res.writableEnded) { try { body.destroy(); } catch { /* ignore */ } try { upstream.abort.abort(); } catch { /* ignore */ } } });
      body.pipe(res);
    } catch (e) {
      const code = e && e.name === 'AbortError' ? 499 : (e.statusCode || 502);
      if (!res.headersSent) {
        res.statusCode = code;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('代理失败：' + (e.message || String(e)));
      } else {
        try { res.destroy(); } catch { /* ignore */ }
      }
    }
  }
}

module.exports = {
  Aggregator,
  normalizeApiUrl,
  normalizeTitle,
  splitPlayGroups,
  parseItem,
  extractList,
  isPrivateIp,
  cleanText,
  sourceLatency,
  sortSourcesByLatency,
};
