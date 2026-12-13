'use strict';
/**
 * 字幕库与在线字幕源。
 *
 * 设计目标：
 * - 在线搜索与下载只写「字幕库」目录，不动媒体目录；
 * - 下载后给播放器一个可直接播放的站内 URL；
 * - 本地字幕库按文件名模糊匹配，作为播放器「相似字幕」候选；
 * - 所有候选先登记在短时内存表里，下载时只接受登记过的候选，避免 SSRF/任意 URL 下载。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Net } = require('./net');
const { decodeText } = require('./fsx');
const { ensureDir, sha1 } = require('./util');

const SUB_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt']);
const ZH_RE = /(^|[.\-_ ])(zh|chs|cht|chi|zho|cn|sc|tc|gb|big5|简|繁|中)([.\-_ ]|$)/i;
const CN_NAME_RE = /中文|简体|繁体|中字|简中|繁中|chs|cht|zh-cn|zh-tw/i;
const MAX_LIBRARY_FILES = 80000;

function cleanText(v, max = 300) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function safeName(v, max = 110) {
  return cleanText(v, max)
    .replace(/[\\/:*?"|]/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim() || 'subtitle';
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s._\-()[\]{}【】「」·,，:：;；'’"!?！？]+/g, '')
    .replace(/第(\d+)集/g, 'e$1')
    .replace(/s(\d{1,2})e(\d{1,3})/g, 's$1e$2');
}

function tokens(s) {
  return String(s || '')
    .toLowerCase()
    .split(/[\s._\-()[\]{}【】「」·,，:：;；/\\'’"!?！？]+/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 2 && !/^(the|and|a|an|of|to|in|on|for|with|season|episode|complete|bluray|webrip|web|dl|hdrip|1080p|720p|2160p|4k|x264|x265|h264|h265|hevc|aac|dts|remux)$/i.test(x));
}

const MAX_SUBTITLE_QUERIES = 5;
const CODE_NOISE = new Set([
  'S', 'E', 'EP', 'SEASON', 'PART', 'CD', 'DISC', 'VOL', 'H', 'X', 'H264', 'H265', 'X264', 'X265',
  'HDR', 'HEVC', 'AVC', 'WEB', 'WEBRIP', 'BLURAY', 'BDRIP', 'HDTV', 'REMUX', 'AAC', 'DTS', 'AC3',
  'NF', 'AMZN', 'DSNP', 'HMAX', 'ATVP', 'UHD', 'FHD', 'HD', 'SD', 'MP4', 'MKV', 'AVI',
]);

// 只剥媒体容器后缀，不碰片名里的点号。补上相机/网盘常见的 MTS、M2TS、3GP 等，
// 避免文件名查询把 ".mp4" / ".MTS" 当成关键词带进字幕站。
const MEDIA_EXTS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m2ts', '.mts', '.m2t',
  '.ts', '.m4v', '.rmvb', '.rm', '.iso', '.strm', '.mpg', '.mpeg', '.mpe', '.vob',
  '.3gp', '.3g2', '.f4v', '.ogv', '.ogm', '.divx', '.asf', '.dat', '.vro', '.mod',
  '.tod', '.mxf', '.dv', '.wtv', '.dvr-ms', '.nut', '.m1v', '.m2v', '.amv', '.svi',
]);

function stripMediaExt(name) {
  const s = String(name || '').replace(/\\/g, '/').split('?')[0].split('#')[0];
  let base = s.split('/').pop() || '';
  try { base = decodeURIComponent(base); } catch { /* 保留原文件名 */ }
  // 兼容 "Movie.mp4.mkv" 这种下载工具留下的双后缀。
  for (;;) {
    const ext = path.extname(base).toLowerCase();
    if (!MEDIA_EXTS.has(ext)) break;
    base = base.slice(0, -ext.length);
  }
  return base.trim();
}

function fileStem(item) {
  const fromPath = item && item.path ? path.basename(String(item.path)) : '';
  const raw = fromPath || (item && (item.fileName || item.baseName)) || '';
  return stripMediaExt(raw).trim();
}

/**
 * 从文件名/标题里提取常见视频番号。
 * 覆盖 ABP-968、ABP968、092112-136、FC2-PPV-1234567、259LUXU-1234 等写法。
 */
function extractVideoCodes(...values) {
  const out = [];
  const seen = new Set();
  const add = (code) => {
    const v = String(code || '').trim().toUpperCase();
    if (!v || v.length < 4 || v.length > 32) return;
    if (CODE_NOISE.has(v.replace(/[-_\s]/g, ''))) return;
    if (seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  for (const value of values) {
    const text = String(value || '').normalize('NFKC').replace(/[—–－]/g, '-').toUpperCase();
    if (!text) continue;
    const patterns = [
      { re: /\b(FC2)[._\- ]?PPV[._\- ]?(\d{5,8})\b/g, build: (m) => `${m[1]}-PPV-${m[2]}` },
      { re: /\b(\d{1,4})([A-Z]{2,5})[._\- ]?(\d{3,5})\b/g, build: (m) => `${m[1]}${m[2]}-${m[3]}` },
      { re: /\b([A-Z]{2,6})[._\- ]?(\d{2,5})\b/g, build: (m) => (CODE_NOISE.has(m[1]) || /^(?:19|20)\d{2}$/.test(m[2]) ? '' : `${m[1]}-${m[2]}`) },
      { re: /\b(\d{6})[._\- ](\d{2,3})\b/g, build: (m) => `${m[1]}-${m[2]}` },
    ];
    for (const pattern of patterns) {
      let m;
      pattern.re.lastIndex = 0;
      while ((m = pattern.re.exec(text))) add(pattern.build(m));
    }
  }
  return out;
}

/** 去掉画质、编码、压制组等噪声，得到更适合搜索的片名。 */
function cleanReleaseName(name) {
  let s = stripMediaExt(name);
  if (!s) return '';
  s = s
    .replace(/\[[^\]]*\]|【[^】]*】/g, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\b(?:2160p|1080p|720p|480p|4k|uhd|hdr10?|dolby\s*vision|dv|x264|x265|h264|h265|hevc|avc|10bit|8bit|aac|ac3|eac3|dts(?:[-_ ]?hd)?(?:[-_ ]?ma)?|truehd|atmos|ddp?|flac|opus|remux|bluray|bdrip|webrip|web-dl|webdl|hdtv|hdrip|dvdrip|repack|proper|extended|uncut|complete)\b/gi, ' ')
    .replace(/\b[257][._ ][01]\b/g, ' ')
    .replace(/\b(?:chs|cht|chi|zho|eng|zh-cn|zh-tw|简中|繁中|简繁|中字|国语|粤语|双语)\b/gi, ' ')
    .replace(/\b\d+(?:\.\d+)?(?:gb|mb)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—]+|[\s\-–—]+$/g, '')
    .trim();
  return s;
}

function uniqueQueryText(q) {
  const v = cleanText(q, 160);
  if (!v || v.length < 2) return '';
  if (/^(?:1080p|720p|2160p|4k|x264|x265|h264|h265|hevc|web|webrip|bluray|remux|mp4|mkv)$/i.test(v)) return '';
  return v;
}

/**
 * 构造在线字幕查询计划：
 * 自定义关键词 > 番号/编号 > 剧名 + 季集（剧集） > 文件名（无媒体后缀） > 精简文件名 > 标题 > 原标题。
 * 返回 [{ q, label, rank }]，最多 5 条，按优先级排序。
 */
function buildSubtitleQueries(item, custom) {
  const it = item || {};
  const plan = [];
  const seen = new Set();
  const push = (raw, label, rank) => {
    const q = uniqueQueryText(raw);
    if (!q) return;
    const key = norm(q);
    if (!key || seen.has(key)) return;
    seen.add(key);
    plan.push({ q, label, rank: plan.length });
  };

  const customQ = uniqueQueryText(custom);
  if (customQ) push(customQ, '自定义关键词', 0);

  const stem = fileStem(it);
  const title = cleanText(it.title || '', 160);
  const originalTitle = cleanText(it.originalTitle || '', 160);
  const seriesTitle = cleanText(it.seriesTitle || '', 160);
  const codes = extractVideoCodes(stem, it.baseName, seriesTitle, title, originalTitle, it.sourceDir ? path.basename(String(it.sourceDir)) : '');
  for (const code of codes.slice(0, 2)) push(code, '番号/编号', 1);

  if (it.type === 'episode' && seriesTitle) {
    const season = it.season != null ? it.season : it.seasonNumber;
    const episode = it.episode != null ? it.episode : it.episodeNumber;
    const epTag = season != null && episode != null
      ? `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
      : '';
    push(epTag ? `${seriesTitle} ${epTag}` : seriesTitle, epTag ? '剧名 + 季集' : '剧名', 2);
  }
  if (stem) push(stem, '文件名（不含后缀）', 2);
  const cleanStem = cleanReleaseName(stem);
  if (cleanStem && norm(cleanStem) !== norm(stem)) push(cleanStem, '精简文件名', 3);
  if (title) push(title, '视频标题', 4);
  if (originalTitle) push(originalTitle, '原标题', 5);

  return plan.slice(0, MAX_SUBTITLE_QUERIES);
}

async function mapLimit(items, limit, fn) {
  const list = Array.from(items || []);
  const out = new Array(list.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    while (cursor < list.length) {
      const i = cursor++;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function rankOf(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 99;
}

function langLabel(lang) {
  const v = String(lang || '').toLowerCase();
  if (/tw|hk|繁|cht|big5/.test(v)) return '繁体中文';
  if (/en|eng/.test(v)) return '英文';
  return '简体中文';
}

function langCode(lang) {
  const s = String(lang || '').toLowerCase();
  if (/tw|hk|繁|cht|big5/.test(s)) return 'zh-TW';
  if (/(^|[._\-\s])(en|eng|english)([._\-\s]|$)|英文/.test(s)) return 'en';
  return 'zh-CN';
}

function looksChinese(...values) {
  return values.some((v) => /^(zh|chi|zho|chs|cht)([-_]|$)/i.test(String(v || '').trim()) || CN_NAME_RE.test(String(v || '')));
}

function chooseExt(name, format) {
  const fromName = path.extname(String(name || '')).toLowerCase();
  if (SUB_EXTS.has(fromName)) return fromName;
  const f = String(format || '').toLowerCase().replace(/^\./, '');
  if (SUB_EXTS.has('.' + f)) return '.' + f;
  return '.srt';
}

function decodeSubtitle(buf) {
  return decodeText(buf).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * 只支持 ZIP 中第一个字幕文件。SubDL 的非 unpack 下载是 zip，
 * 这里用 Node 自带 zlib 解析 central directory，避免引入第三方依赖。
 */
function unzipFirstSubtitle(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('字幕压缩包为空');
  let eocd = -1;
  const min = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 字幕包');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  let p = cdOffset;
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (!SUB_EXTS.has(path.extname(name).toLowerCase())) continue;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lName = buf.readUInt16LE(localOff + 26);
    const lExtra = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lName + lExtra;
    const data = buf.subarray(start, start + compSize);
    if (data.length !== compSize) continue;
    let out;
    if (method === 0) out = data;
    else if (method === 8) out = zlib.inflateRawSync(data);
    else continue;
    return { name, buf: out };
  }
  throw new Error('压缩包里没有可识别的字幕文件');
}

class SubtitleLibrary {
  constructor(cfg, log, fsx, cache) {
    this.cfg = cfg;
    this.log = log;
    this.fsx = fsx;
    this.cache = cache;
    this.net = new Net(cfg, log);
    this._libraryIndex = null;
    this._libraryIndexAt = 0;
    this._candidates = new Map();
    this._searchCache = new Map();
    this._itemLibraryCache = new Map();
  }

  get conf() {
    if (!this.cfg.subtitles || typeof this.cfg.subtitles !== 'object') this.cfg.subtitles = {};
    const s = this.cfg.subtitles;
    if (!s.sources || typeof s.sources !== 'object') s.sources = {};
    for (const id of ['subdl', 'subtitlecat']) {
      if (!s.sources[id] || typeof s.sources[id] !== 'object') s.sources[id] = {};
    }
    if (s.enabled === undefined) s.enabled = true;
    if (s.autoSearch === undefined) s.autoSearch = true;
    if (!s.language) s.language = 'zh-CN';
    if (!Number.isFinite(Number(s.maxResults))) s.maxResults = 20;
    return s;
  }

  libraryDir() {
    const raw = String(this.conf.libraryDir || '').trim();
    if (raw) return path.resolve(raw);
    return path.join(this.cfg.dataDir, 'subtitles');
  }

  async ensureLibrary() {
    const dir = this.libraryDir();
    await ensureDir(dir);
    return dir;
  }

  clearCache() {
    this._libraryIndex = null;
    this._libraryIndexAt = 0;
    this._candidates.clear();
    this._searchCache.clear();
    this._itemLibraryCache.clear();
  }

  publicSettings() {
    const s = this.conf;
    return {
      enabled: s.enabled !== false,
      autoSearch: s.autoSearch !== false,
      language: s.language || 'zh-CN',
      libraryDir: this.libraryDir(),
      maxResults: Math.max(5, Math.min(50, Number(s.maxResults) || 20)),
      sources: {
        subdl: {
          enabled: s.sources.subdl.enabled !== false,
          hasKey: !!s.sources.subdl.apiKey,
          apiKeyHint: s.sources.subdl.apiKey ? '已保存，留空表示不修改' : '在 subdl.com 免费注册后获取',
        },
        subtitlecat: {
          enabled: s.sources.subtitlecat.enabled !== false,
          hasKey: false,
        },
      },
    };
  }

  async status() {
    const dir = this.libraryDir();
    let writable = false;
    let count = 0;
    let error = '';
    try {
      await this.ensureLibrary();
      const probe = path.join(dir, '.medianest-write-test-' + process.pid + '-' + Date.now());
      await fsp.writeFile(probe, 'ok', 'utf8');
      await fsp.unlink(probe).catch(() => {});
      writable = true;
      const idx = await this.libraryIndex(false);
      count = idx.files.length;
    } catch (e) {
      error = e.message || String(e);
    }
    return {
      libraryDir: dir,
      writable,
      count,
      error,
      sources: [
        { id: 'library', name: '本地字幕库', configured: writable, note: '按文件名模糊匹配，无需联网' },
        { id: 'subdl', name: 'SubDL', configured: !!this.conf.sources.subdl.apiKey, note: '免费 API Key，支持中文字幕筛选与下载' },
        { id: 'subtitlecat', name: 'SubtitleCat', configured: true, note: '免 Key，HTML 搜索；只收录站内已有中文文件' },
      ],
    };
  }

  async libraryIndex(force) {
    const now = Date.now();
    if (!force && this._libraryIndex && now - this._libraryIndexAt < 5 * 60 * 1000) return this._libraryIndex;
    const root = this.libraryDir();
    const files = [];
    const walk = async (dir, depth) => {
      if (depth > 4 || files.length >= MAX_LIBRARY_FILES) return;
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (files.length >= MAX_LIBRARY_FILES) return;
        if (ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) { await walk(full, depth + 1); continue; }
        if (!ent.isFile() || !SUB_EXTS.has(path.extname(ent.name).toLowerCase())) continue;
        files.push({ rel: path.relative(root, full), name: ent.name, lang: guessLang(ent.name) });
      }
    };
    await walk(root, 0);
    this._libraryIndex = { files, at: now };
    this._libraryIndexAt = now;
    return this._libraryIndex;
  }

  async searchLibrary(item, queryPlan) {
    const idx = await this.libraryIndex(false);
    const plan = Array.isArray(queryPlan) ? queryPlan : buildSubtitleQueries(item, queryPlan || '');
    const base = norm(item.baseName || fileStem(item) || '');
    const epTag = item.type === 'episode' && item.season != null && item.episode != null
      ? `s${String(item.season).padStart(2, '0')}e${String(item.episode).padStart(2, '0')}` : '';
    const out = [];
    for (const f of idx.files) {
      const nn = norm(f.name);
      let score = 0;
      let matchedLabel = '';
      if (base && nn.includes(base)) { score += 12; matchedLabel = '文件名'; }
      if (epTag && nn.includes(epTag)) { score += 10; matchedLabel = matchedLabel || '季集'; }
      let bestQueryScore = 0;
      let bestQueryLabel = '';
      let bestQueryText = '';
      for (const p of plan) {
        const qn = norm(p.q);
        if (!qn) continue;
        let s = 0;
        if (nn.includes(qn)) s += p.rank === 0 ? 10 : 8;
        const qt = tokens(p.q);
        const matched = qt.filter((t) => nn.includes(norm(t))).length;
        if (qt.length) s += (matched / qt.length) * 6;
        if (s > bestQueryScore) {
          bestQueryScore = s;
          bestQueryLabel = p.label;
          bestQueryText = p.q;
        }
      }
      score += bestQueryScore;
      if (bestQueryLabel) matchedLabel = bestQueryLabel;
      if (score < 5) continue;
      out.push({
        id: 'local:' + sha1(f.rel).slice(0, 16),
        provider: 'library',
        providerName: '本地字幕库',
        title: f.name.replace(/\.[^.]+$/, ''),
        release: f.rel,
        lang: f.lang,
        language: langLabel(f.lang),
        file: f.rel,
        name: f.name,
        score,
        matchedLabel,
        matchedQuery: bestQueryText,
        downloadable: false,
        local: true,
      });
    }
    out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return out.slice(0, Math.max(5, Math.min(50, Number(this.conf.maxResults) || 20)));
  }

  /** 播放器打开视频时列出字幕库里与该条目匹配的字幕，供自动续用/手动切换。 */
  async itemLibraryCandidates(item, limit = 8) {
    if (!item || !item.id || this.conf.enabled === false) return [];
    const plan = buildSubtitleQueries(item, '');
    if (!plan.length) return [];
    const idx = await this.libraryIndex(false);
    const cacheKey = [item.id, idx.at, plan.map((p) => p.q).join('~')].join('|');
    const hit = this._itemLibraryCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.value;
    const found = await this.searchLibrary(item, plan);
    const wantZh = /^zh/i.test(String(this.conf.language || 'zh'));
    const usable = wantZh ? found.filter((c) => /^zh/i.test(String(c.lang || ''))) : found;
    const value = usable.slice(0, Math.max(1, Math.min(20, Number(limit) || 8)));
    this._itemLibraryCache.set(cacheKey, { at: Date.now(), value });
    if (this._itemLibraryCache.size > 120) {
      const cutoff = Date.now() - 10 * 60 * 1000;
      for (const [k, v] of this._itemLibraryCache) if (v.at < cutoff) this._itemLibraryCache.delete(k);
    }
    return value;
  }

  _remember(candidate) {
    const id = sha1([candidate.provider, candidate.url, candidate.fileUrl, candidate.title, Date.now(), Math.random()].join('|')).slice(0, 24);
    candidate.id = id;
    this._candidates.set(id, { ...candidate, at: Date.now() });
    if (this._candidates.size > 600) {
      const cutoff = Date.now() - 30 * 60 * 1000;
      for (const [k, v] of this._candidates) if (v.at < cutoff) this._candidates.delete(k);
    }
    return candidate;
  }

  candidate(id) {
    const c = this._candidates.get(String(id || ''));
    if (!c || Date.now() - c.at > 30 * 60 * 1000) return null;
    return c;
  }

  async search(item, query, opts = {}) {
    const s = this.conf;
    const customQ = cleanText(query || '', 160);
    const plan = buildSubtitleQueries(item, customQ);
    if (s.enabled === false) return { query: customQ, queries: [], local: [], online: [], errors: ['字幕功能已在设置中关闭'] };
    if (!plan.length) return { query: customQ, queries: [], local: [], online: [], errors: ['条目没有可用于搜索的标题、文件名或番号'] };
    const primary = customQ || plan[0].q;
    const cacheKey = [item.id, customQ ? 'c:' + norm(customQ) : 'auto', plan.map((p) => p.q).join('~'), item.season, item.episode].join('|');
    const hit = this._searchCache.get(cacheKey);
    if (!opts.manual && !opts.refresh && hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.value;
    const local = await this.searchLibrary(item, plan).catch(() => []);
    const online = [];
    const errors = [];
    const jobs = [];
    if (s.sources.subtitlecat.enabled !== false) {
      jobs.push(this.searchSubtitleCat(item, plan).then((res) => {
        online.push(...(res.rows || []));
        errors.push(...(res.warnings || []));
      }).catch((e) => errors.push('SubtitleCat：' + (e.message || e))));
    }
    if (s.sources.subdl.enabled !== false && s.sources.subdl.apiKey) {
      jobs.push(this.searchSubdl(item, plan).then((res) => {
        online.push(...(res.rows || []));
        errors.push(...(res.warnings || []));
      }).catch((e) => errors.push('SubDL：' + (e.message || e))));
    } else if (s.sources.subdl.enabled !== false) {
      errors.push('SubDL：未配置 API Key（可留空跳过）');
    }
    await Promise.all(jobs);
    const max = Math.max(5, Math.min(50, Number(s.maxResults) || 20));
    // 同一字幕可能被多个查询条件同时命中，合并后保留优先级最高的查询标签。
    const byFile = new Map();
    for (const c of online) {
      const key = [c.provider, c.url].join('|');
      const old = byFile.get(key);
      if (!old) { byFile.set(key, { ...c, matchedLabels: c.matchedLabel ? [c.matchedLabel] : [] }); continue; }
      for (const label of (c.matchedLabels || (c.matchedLabel ? [c.matchedLabel] : []))) {
        if (!old.matchedLabels.includes(label)) old.matchedLabels.push(label);
      }
      old.queryRank = Math.min(rankOf(old.queryRank), rankOf(c.queryRank));
    }
    // 在线源里常混有英文文件；设置语言为中文时只保留中文候选，避免用户误下载。
    const wantZh = /^zh/i.test(String(s.language || 'zh'));
    const usable = [...byFile.values()].filter((c) => !wantZh || /^zh/i.test(String(c.lang || '')));
    for (const c of usable) c.matchedLabel = (c.matchedLabels || []).join(' / ') || c.matchedLabel || '';
    usable.sort((a, b) => rankOf(a.queryRank) - rankOf(b.queryRank)
      || Number(b.downloads || 0) - Number(a.downloads || 0)
      || String(a.name || '').localeCompare(String(b.name || '')));
    const value = {
      query: primary,
      queries: plan.map((p) => ({ q: p.q, label: p.label })),
      local: local.slice(0, max),
      online: usable.slice(0, max),
      errors,
    };
    // 只有“完全无结果且存在真实网络错误”才不缓存；单个查询失败但其他查询成功时仍缓存。
    const fatal = usable.length === 0 && errors.some((e) => !/未配置 API Key/.test(String(e || '')));
    if (!fatal) this._searchCache.set(cacheKey, { at: Date.now(), value });
    if (this._searchCache.size > 120) {
      const cutoff = Date.now() - 30 * 60 * 1000;
      for (const [k, v] of this._searchCache) if (v.at < cutoff) this._searchCache.delete(k);
    }
    return value;
  }

  async searchSubdl(item, plan) {
    const queries = Array.isArray(plan) ? plan : [{ q: plan, label: '查询', rank: 0 }];
    const rows = [];
    const warnings = [];
    for (const p of queries.slice(0, MAX_SUBTITLE_QUERIES)) {
      try {
        const found = await this._searchSubdlQuery(item, p.q);
        for (const c of found) {
          c.matchedQuery = p.q;
          c.matchedLabel = p.label;
          c.queryRank = p.rank;
          rows.push(c);
        }
      } catch (e) {
        warnings.push(`SubDL「${p.label}」：${e.message || e}`);
      }
    }
    if (!rows.length && warnings.length) throw new Error(warnings[0]);
    return { rows, warnings: rows.length ? [] : warnings };
  }

  async _searchSubdlQuery(item, q) {
    const key = String(this.conf.sources.subdl.apiKey || '').trim();
    if (!key) throw new Error('未配置 API Key');
    const u = new URL('https://api.subdl.com/api/v1/subtitles');
    u.searchParams.set('api_key', key);
    u.searchParams.set('film_name', q);
    u.searchParams.set('languages', 'ZH');
    u.searchParams.set('subs_per_page', String(Math.max(10, Math.min(30, Number(this.conf.maxResults) || 20))));
    u.searchParams.set('unpack', '1');
    if (item.year) u.searchParams.set('year', String(item.year));
    if (item.type === 'episode' || item.type === 'series') u.searchParams.set('type', 'tv');
    else u.searchParams.set('type', 'movie');
    if (item.season != null) u.searchParams.set('season_number', String(item.season));
    if (item.episode != null) u.searchParams.set('episode_number', String(item.episode));
    const r = await this.net.request(u.toString(), { timeoutMs: 25000, json: true, maxBytes: 10 * 1024 * 1024 });
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    let data;
    try { data = JSON.parse(r.body.toString('utf8')); } catch { throw new Error('返回内容不是 JSON'); }
    if (!data || data.status === false) throw new Error((data && (data.error || data.message)) || '接口返回失败');
    const resultName = cleanText((data.results && data.results[0] && (data.results[0].name || data.results[0].title)) || q, 160);
    const rows = [];
    for (const sub of (data.subtitles || [])) {
      const release = cleanText(sub.release_name || sub.name || resultName, 180);
      const language = String(sub.language || 'ZH');
      if (!looksChinese(language, release)) continue;
      const files = Array.isArray(sub.unpack_files) && sub.unpack_files.length ? sub.unpack_files : [sub];
      for (const f of files) {
        const rawUrl = f.url || sub.url || '';
        if (!rawUrl) continue;
        const fileName = cleanText(f.name || sub.name || release, 180);
        const full = /^https?:\/\//i.test(rawUrl) ? rawUrl : ('https://dl.subdl.com' + (rawUrl.startsWith('/') ? '' : '/') + rawUrl);
        const c = this._remember({
          provider: 'subdl', providerName: 'SubDL', title: release, release,
          lang: langCode(f.language || language), language: langLabel(f.language || language),
          url: full, fileUrl: full, name: fileName, downloads: Number(sub.downloads || 0) || 0,
          season: sub.season, episode: sub.episode, ext: chooseExt(fileName, f.format),
        });
        rows.push(c);
      }
    }
    return rows;
  }

  async searchSubtitleCat(item, plan) {
    const queries = Array.isArray(plan) ? plan : [{ q: plan, label: '查询', rank: 0 }];
    const warnings = [];
    const indexed = await Promise.all(queries.slice(0, 4).map((p) => this._searchSubtitleCatIndex(p.q)
      .then((links) => ({ p, links }))
      .catch((e) => {
        warnings.push(`SubtitleCat「${p.label}」：${e.message || e}`);
        return { p, links: [] };
      })));
    if (warnings.length === indexed.length && !indexed.some((x) => x.links.length)) throw new Error(warnings[0]);
    // 按查询优先级轮流取详情页，避免第一个条件占满所有抓取名额。
    const queues = indexed.map((x) => ({ ...x, cursor: 0 }));
    const picked = [];
    const seen = new Set();
    for (let round = 0; round < 8 && picked.length < 12; round++) {
      for (const q of queues) {
        const link = q.links[q.cursor++];
        if (!link || seen.has(link.url)) continue;
        seen.add(link.url);
        picked.push({ ...link, matchedQuery: q.p.q, matchedLabel: q.p.label, queryRank: q.p.rank });
        if (picked.length >= 12) break;
      }
    }
    const rowGroups = await mapLimit(picked, 4, async (link) => {
      try { return await this._subtitleCatRows(link); } catch { return []; }
    });
    const rows = [];
    const seenRows = new Set();
    for (const group of rowGroups) {
      for (const c of group) {
        const key = [c.provider, c.url].join('|');
        if (seenRows.has(key)) continue;
        seenRows.add(key);
        rows.push(c);
      }
    }
    return { rows, warnings: rows.length ? [] : warnings };
  }

  async _searchSubtitleCatIndex(q) {
    const u = 'https://www.subtitlecat.com/index.php?search=' + encodeURIComponent(q);
    const r = await this.net.request(u, { timeoutMs: 20000, maxBytes: 4 * 1024 * 1024 });
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    const html = decodeText(r.body);
    const links = [];
    // 搜索结果当前使用相对链接（subs/...），旧版是 /subs/...，两种都接受
    const re = /href=["']((?:https?:\/\/www\.subtitlecat\.com\/)?(?:\.\/|\/)?subs\/[^"']+\.html)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) && links.length < 8) {
      let href;
      try { href = new URL(m[1], 'https://www.subtitlecat.com/').toString(); } catch { continue; }
      if (!/^https?:\/\/www\.subtitlecat\.com\//i.test(href)) continue;
      const label = cleanText(m[2].replace(/<[^>]+>/g, ' '), 180);
      if (!links.some((x) => x.url === href)) links.push({ url: href, label: label || q });
    }
    return links;
  }

  async _subtitleCatRows(link) {
    const d = await this.net.request(link.url, { timeoutMs: 20000, maxBytes: 5 * 1024 * 1024 });
    if (d.status !== 200) throw new Error('HTTP ' + d.status);
    const detail = decodeText(d.body);
    const rows = [];
    const hrefRe = /href=["']([^"']+\.(?:srt|ass|ssa|vtt))["']/gi;
    let hm;
    while ((hm = hrefRe.exec(detail))) {
      const raw = hm[1];
      const base = path.basename(raw.split(/[?#]/)[0]);
      if (!looksChinese(base, raw)) continue;
      const full = /^https?:\/\//i.test(raw) ? raw : new URL(raw, 'https://www.subtitlecat.com').toString();
      rows.push(this._remember({
        provider: 'subtitlecat', providerName: 'SubtitleCat', title: link.label,
        release: base, lang: langCode(base), language: langLabel(base),
        url: full, fileUrl: full, name: base, downloads: 0, ext: chooseExt(base),
        matchedQuery: link.matchedQuery, matchedLabel: link.matchedLabel, queryRank: link.queryRank,
      }));
    }
    return rows;
  }

  async downloadCandidate(candidate) {
    if (!candidate || !candidate.url) throw new Error('字幕候选已失效，请重新搜索');
    const host = new URL(candidate.url).hostname.toLowerCase();
    const allowed = candidate.provider === 'subdl'
      ? /(^|\.)subdl\.com$/.test(host)
      : /(^|\.)subtitlecat\.com$/.test(host);
    if (!allowed) throw new Error('字幕来源域名不在允许列表内');
    const r = await this.net.request(candidate.url, {
      timeoutMs: 45000, maxBytes: 25 * 1024 * 1024,
      headers: { Referer: candidate.provider === 'subdl' ? 'https://subdl.com/' : 'https://www.subtitlecat.com/' },
    });
    if (r.status !== 200) throw new Error('下载失败：HTTP ' + r.status);
    let buf = r.body;
    let name = candidate.name || candidate.release || 'subtitle';
    if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
      const z = unzipFirstSubtitle(buf);
      buf = z.buf;
      name = z.name || name;
    }
    if (!buf.length) throw new Error('下载到的字幕为空');
    const ext = chooseExt(name, candidate.ext);
    let text = decodeSubtitle(buf);
    if (!text.trim()) throw new Error('字幕内容为空或编码无法识别');
    // 统一存 UTF-8，播放器转换 VTT 时不再猜编码
    if (ext === '.srt' || ext === '.ass' || ext === '.ssa' || ext === '.vtt') text = text.replace(/^\uFEFF/, '');
    return { buf: Buffer.from(text, 'utf8'), ext, name };
  }

  async saveDownload(item, candidate) {
    const dir = await this.ensureLibrary();
    const got = await this.downloadCandidate(candidate);
    const title = safeName(item.title || candidate.title || 'subtitle', 80);
    const year = item.year ? ` (${item.year})` : '';
    const ep = item.type === 'episode' && item.season != null && item.episode != null
      ? ` S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}` : '';
    const hash = sha1([candidate.provider, candidate.url, title].join('|')).slice(0, 8);
    const fileName = `${title}${year}${ep}.${langCode(candidate.lang)}.${candidate.provider}.${hash}${got.ext}`;
    const dest = path.join(dir, safeName(fileName, 180));
    // 同一候选重复点击时复用已存在的文件，不再生成带时间戳的重复字幕。
    const already = await fsp.access(dest).then(() => true).catch(() => false);
    if (!already) {
      try { await fsp.writeFile(dest, got.buf, { flag: 'wx' }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    this._libraryIndex = null;
    this._itemLibraryCache.clear();
    return {
      file: path.basename(dest),
      absPath: dest,
      name: path.basename(dest),
      lang: langCode(candidate.lang),
      language: langLabel(candidate.lang),
      provider: candidate.provider,
      providerName: candidate.providerName,
      size: got.buf.length,
    };
  }

  async saveBuffer(item, buf, meta = {}) {
    const dir = await this.ensureLibrary();
    const ext = chooseExt(meta.name || '', meta.ext);
    const title = safeName(item.title || meta.title || 'subtitle', 80);
    const year = item.year ? ` (${item.year})` : '';
    const hash = sha1([meta.provider || 'upload', title, Date.now(), Math.random()].join('|')).slice(0, 8);
    const fileName = `${title}${year}.${meta.lang || 'zh-CN'}.${meta.provider || 'local'}.${hash}${ext}`;
    const dest = path.join(dir, safeName(fileName, 180));
    const text = decodeSubtitle(buf);
    await fsp.writeFile(dest, Buffer.from(text, 'utf8'), { flag: 'wx' });
    this._libraryIndex = null;
    this._itemLibraryCache.clear();
    return { file: path.basename(dest), absPath: dest, name: path.basename(dest), lang: meta.lang || 'zh-CN', language: langLabel(meta.lang), provider: meta.provider || 'local', providerName: meta.providerName || '本地字幕库', size: Buffer.byteLength(text) };
  }

  resolveLibraryFile(file) {
    const root = this.libraryDir();
    const full = path.resolve(root, String(file || ''));
    const rel = path.relative(root, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('非法的字幕文件路径');
    if (!SUB_EXTS.has(path.extname(full).toLowerCase())) throw new Error('不支持的字幕格式');
    return full;
  }

  async testSources() {
    const out = [];
    const cat = this.conf.sources.subtitlecat.enabled !== false;
    if (cat) {
      try {
        const r = await this.net.request('https://www.subtitlecat.com/index.php?search=test', { timeoutMs: 15000, maxBytes: 1024 * 1024 });
        out.push({ id: 'subtitlecat', ok: r.status === 200, status: r.status, message: r.status === 200 ? '可访问' : 'HTTP ' + r.status });
      } catch (e) { out.push({ id: 'subtitlecat', ok: false, message: e.message || String(e) }); }
    }
    const key = String(this.conf.sources.subdl.apiKey || '').trim();
    if (this.conf.sources.subdl.enabled !== false) {
      if (!key) out.push({ id: 'subdl', ok: false, message: '未配置 API Key' });
      else {
        try {
          const u = 'https://api.subdl.com/api/v1/subtitles?api_key=' + encodeURIComponent(key) + '&film_name=test&languages=ZH';
          const r = await this.net.request(u, { timeoutMs: 15000, maxBytes: 2 * 1024 * 1024 });
          out.push({ id: 'subdl', ok: r.status === 200, status: r.status, message: r.status === 200 ? 'API 可用' : 'HTTP ' + r.status });
        } catch (e) { out.push({ id: 'subdl', ok: false, message: e.message || String(e) }); }
      }
    }
    return out;
  }
}

function guessLang(name) {
  const s = String(name || '').toLowerCase();
  if (/zh[-_. ]?tw|cht|chi|big5|繁|hk/.test(s)) return 'zh-TW';
  if (/zh|chs|简|中|cn|sc/.test(s)) return 'zh-CN';
  if (/eng|english|英文/.test(s)) return 'en';
  return 'zh-CN';
}

module.exports = {
  SubtitleLibrary, unzipFirstSubtitle, decodeSubtitle, chooseExt, guessLang, langCode,
  buildSubtitleQueries, extractVideoCodes, cleanReleaseName, stripMediaExt,
};
