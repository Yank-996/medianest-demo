'use strict';
/**
 * 直播 / IPTV（借鉴 LibreTV 的 M3U 订阅、分组浏览、EPG 与长连接代理思路）。
 *
 * 设计边界：
 *   - 只解析标准 M3U/M3U8 与「频道名,地址」TXT，以及 TVBox 配置里的 lives[]；
 *   - 不执行任何第三方 JAR / JS / Python Spider；
 *   - 所有上游请求都经本站同源代理，前端不直连外站，避免 CORS/防盗链与 CSP 问题；
 *   - 直播流代理不缓存、不落盘，客户端断开即中止上游。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const dns = require('node:dns').promises;
const { Readable } = require('node:stream');
const { parseLooseJson, extractLives, extractConfigUrls, absHttpUrl } = require('./tvbox');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;
const MAX_EPG_BYTES = 24 * 1024 * 1024;
const SOURCE_DATA_VERSION = 2;
const CACHE_TTL_MS = 5 * 60 * 1000;
const EPG_TTL_MS = 8 * 60 * 1000;
// 直播源可能很多，EPG/XMLTV 又体积大；缓存必须有上限，否则长时间运行会持续吃内存。
const HOST_CACHE_MAX = 2000;
const CHANNEL_CACHE_MAX = 32;
const EPG_CACHE_MAX = 1500;
const XMLTV_CACHE_MAX = 4;
const MAX_CHANNELS = 8000;
const DEFAULT_EPG = 'https://epg.pw/xmltv/epg_CN.xml';
// 已知失效或需要授权的主机：证书过期、DNS 不存在或只返回错误占位视频，加载时直接跳过。
const DEAD_LIVE_HOSTS = new Set(['live.264788.xyz', 'cdn.ttvb.eu.org']);

const GROUPS = [
  ['央视', /央视|cctv|中央/i],
  ['卫视', /卫视|satellite/i],
  ['体育', /体育|赛事|sport/i],
  ['影视', /影视|电影|剧场|电视剧|movie|film/i],
  ['新闻', /新闻|news|资讯/i],
  ['少儿', /少儿|卡通|动漫|儿童|kids|cartoon/i],
  ['纪录', /纪录|纪实|探索|document/i],
  ['地方', /地方|城市|都市|区县|省市/i],
  ['港澳台', /港澳台|香港|澳门|台湾|翡翠|明珠|tvb/i],
  ['国际', /国际|外语|cgtn|cnn|bbc|nhk|kbs/i],
  ['音乐', /音乐|music|演唱会/i],
];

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

function decodeText(buf) {
  const b = Buffer.from(buf);
  const head = b.slice(0, 400).toString('latin1');
  const declared = (head.match(/encoding\s*=\s*["']([\w-]+)["']/i) || [])[1] || '';
  if (/^(gbk|gb2312|gb18030)$/i.test(declared)) {
    try { return new TextDecoder('gbk').decode(b).replace(/^\uFEFF/, ''); } catch { /* ignore */ }
  }
  if (/^utf-16(le|be)?$/i.test(declared)) {
    try { return new TextDecoder(declared.toLowerCase()).decode(b).replace(/^\uFEFF/, ''); } catch { /* ignore */ }
  }
  let text = b.toString('utf8').replace(/^\uFEFF/, '');
  const bad = (text.match(/\uFFFD/g) || []).length;
  // 个别损坏字节不应让整份 9MB XMLTV 误判成 GBK；只有乱码比例明显时才回退。
  if (bad > 0 && bad / Math.max(1, text.length) > 0.002) {
    try {
      const gbk = new TextDecoder('gbk').decode(b).replace(/^\uFEFF/, '');
      const gbkBad = (gbk.match(/\uFFFD/g) || []).length;
      if (gbkBad < bad) text = gbk;
    } catch { /* ignore */ }
  }
  return text;
}

function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function decodeEntities(s) {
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

function cleanName(raw) {
  return decodeEntities(String(raw || ''))
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,，|]+|[\s,，|]+$/g, '')
    .slice(0, 80);
}

/** 名称归一化：只用于跨源合并与搜索，不改变展示名。 */
function channelKey(name, tvgId) {
  // 以频道名为准合并：不少订阅里几十个不同频道共用同一个 tvg-id（如「咪咕体育」），
  // 用 tvg-id 当键会把它们合并成一个频道，看起来就是「很多频道没识别到」。
  const base = String(name || '').trim() || String(tvgId || '').trim();
  let s = base.toLowerCase();
  s = s.replace(/^\[(hd|uhd|4k|8k|bd)\]/i, '')
    .replace(/[\s\-_:：·.。'"“”‘’()（）\[\]【】]/g, '')
    .replace(/高清|超清|蓝光|4k|8k|uhd|hd|频道|直播/g, '');
  s = s.replace(/^cctv(\d+)/, 'cctv$1');
  return s || String(name || '').trim().toLowerCase();
}

function isAdultName(name) {
  return /(成人|麻豆|无码|里番|色情|福利|约炮|裸|做爱|性爱|激情|\bav\b|porn|xxx|18\+|老色|91md|jkun)/i.test(String(name || ''));
}

function isJunkChannel(name, url) {
  if (!name || !url) return true;
  if (isAdultName(name)) return true;
  if (/^(支持作者|更新时间|公告|通知|广告|测试|备用)$/i.test(name)) return true;
  if (/^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/.test(name)) return true;
  if (/春晚|倚天屠龙记|刑事侦缉档案|西游记|还珠格格/.test(name) && !/频道|卫视|CCTV/i.test(name)) return true;
  if (/\.(jpg|jpeg|png|gif|webp|html?|js|css)(\?|$)/i.test(url)) return true;
  if (/\.mp4(\?|$)/i.test(url) && !/live|stream|hls/i.test(url)) return true;
  return false;
}

/** 把「📺央视频道」「☘️广东频道」这类分组名归一化，便于侧栏稳定分组。 */
function normalizeGroup(raw) {
  let s = String(raw || '').replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '').trim();
  s = s.replace(/^[^\u4e00-\u9fa5A-Za-z「」《》]+|[^\u4e00-\u9fa5A-Za-z「」《》]+$/g, '');
  if (/更新时间|公告|通知/.test(s)) return '';
  if (/央视|CCTV|中央/i.test(s)) return '央视';
  if (/卫视/.test(s)) return '卫视';
  if (/体育|赛事/.test(s)) return '体育';
  if (/电影|影视|剧场|电视剧/.test(s)) return '影视';
  if (/新闻/.test(s)) return '新闻';
  if (/儿童|少儿|卡通|动漫/.test(s)) return '少儿';
  if (/纪录|纪实|探索/.test(s)) return '纪录';
  if (/动画|儿童|少儿|卡通|动漫/.test(s)) return '少儿';
  if (/地方|广东|浙江|江苏|北京|上海|天津|重庆|河北|河南|山东|山西|陕西|辽宁|吉林|黑龙江|安徽|福建|江西|湖北|湖南|广西|海南|四川|贵州|云南|西藏|甘肃|青海|宁夏|新疆|内蒙古|城市|区县/.test(s)) return '地方';
  if (/港.*澳.*台|香港|澳门|台湾/.test(s)) return '港澳台';
  if (/国际|外语|CGTN|CNN|BBC|NHK/i.test(s)) return '国际';
  if (/音乐|演唱会/.test(s)) return '音乐';
  if (/频道$/.test(s) && !/体育|新闻|影视|电影|纪录|少儿|音乐|国际/.test(s)) return '地方';
  return s || '其他';
}

function contentTypeProtocol(ct) {
  const s = String(ct || '').toLowerCase();
  if (!s) return '';
  if (/mpegurl|vnd\.apple/.test(s)) return 'hls';
  if (/x-flv|flv/.test(s)) return 'flv';
  if (/mp2t|mpeg-ts|mpegts/.test(s)) return 'ts';
  if (/mp4|video\/mp4/.test(s)) return 'mp4';
  return '';
}

/**
 * 按 URL 后缀推断协议，只作为播放器/测试的初始提示。
 * 真实协议必须用 sniffProtocol() 看响应体魔数，因为 IPTV 里大量
 * 「.m3u8 结尾但返回 FLV/TS」的地址，按后缀判断会直接把可播源判死。
 */
function protocolOf(url, contentType) {
  const byCt = contentTypeProtocol(contentType);
  if (byCt) return byCt;
  const s = String(url || '').toLowerCase();
  if (/\.m3u8(\?|$)|[?&](?:type|format)=m3u8/i.test(s)) return 'hls';
  if (/\.flv(\?|$)|[?&](?:type|format)=flv/i.test(s)) return 'flv';
  if (/\.ts(\?|$)/.test(s)) return 'ts';
  if (/\.mp4(\?|$)/.test(s)) return 'mp4';
  // 虎牙/斗鱼等轮播地址常以无扩展名形式提供 HTTP-FLV。
  if (/\/huya\/|\/douyu\/|\/bilibili\//i.test(s)) return 'flv';
  // 很多直播源使用无扩展名地址（如 /channel/cctv1?streamid=...），实际仍是 HLS；
  // 归为 hls 让播放器走 HLS 内核，避免落入“暂不支持该直播协议”。
  if (/^https?:\/\//i.test(s) && !/\/(?:udp|rtp)\//i.test(s)) return 'hls';
  return 'other';
}

/** 根据首块字节 + Content-Type 判断真实流类型，优先相信字节。 */
function sniffProtocol(chunk, contentType) {
  const b = chunk && chunk.length ? Buffer.from(chunk) : null;
  if (b && b.length >= 4) {
    if (b[0] === 0x46 && b[1] === 0x4c && b[2] === 0x56) return 'flv';
    if (b[0] === 0x47 && ((b.length >= 189 && b[188] === 0x47) || /mp2t|mpeg-ts|mpegts/i.test(String(contentType || '')))) return 'ts';
    if (b.length >= 8 && b.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4';
  }
  const head = b ? b.subarray(0, 4096).toString('utf8').replace(/^\uFEFF/, '').trimStart() : '';
  if (/^#EXTM3U/i.test(head)) return 'hls';
  if (/^<!doctype\s+html|^<html[\s>]/i.test(head)) return 'html';
  return contentTypeProtocol(contentType) || 'other';
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function qualityOf(name, sourceQuality) {
  const s = String(name || '');
  if (/\b8k\b/i.test(s)) return '8K';
  if (/\b4k\b|uhd/i.test(s)) return '4K';
  if (/1080|fhd|全高清/i.test(s)) return '1080P';
  if (/720|高清|hd/i.test(s)) return '720P';
  return String(sourceQuality || '');
}

function naturalGroup(name) {
  const s = String(name || '');
  for (const [g, re] of GROUPS) if (re.test(s)) return g;
  return '其他';
}

function groupRank(group) {
  const i = GROUPS.findIndex(([g]) => g === group);
  return i < 0 ? 999 : i;
}

function isPlayableUrl(raw) {
  const s = String(raw || '').trim();
  return /^https?:\/\//i.test(s) && !/^https?:\/\/\s*$/i.test(s);
}

function sexagesimalToMs(text) {
  const m = String(text || '').match(/^(\d+):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/);
  if (!m) return NaN;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const se = Number(m[3] || 0);
  const frac = m[4] ? Number((m[4] + '00').slice(0, 3)) : 0;
  return ((h * 3600 + mi * 60 + se) * 1000) + frac;
}

function parseXmltvTime(raw) {
  const m = String(raw || '').trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?$/);
  if (!m) {
    const t = Date.parse(raw);
    return Number.isFinite(t) ? t : NaN;
  }
  const [, y, mo, d, h, mi, se = '00', tz] = m;
  const zone = tz ? `${tz.slice(0, 3)}:${tz.slice(3)}` : '+08:00';
  return new Date(`${y}-${mo}-${d}T${h}:${mi}:${se}${zone}`).getTime();
}

function parseExtinf(line) {
  const attrs = {};
  const attrRe = /([\w-]+)="([^"]*)"/g;
  let m;
  while ((m = attrRe.exec(line))) attrs[m[1].toLowerCase()] = m[2];
  // 频道名取最后一个逗号之后的文本；有些源把属性写在第一个逗号后面，仍能正确取到名称。
  let idx = -1;
  let quote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') quote = !quote;
    else if (ch === ',' && !quote) idx = i;
  }
  let name = idx >= 0 ? line.slice(idx + 1) : '';
  name = cleanName(name);
  if (!name) name = cleanName(attrs['tvg-name'] || '');
  return { attrs, name };
}

function parseM3u(text, baseUrl) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  let pending = null;
  let group = '';
  let vlcUa = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXTM3U/i.test(line)) continue;
    if (/^#EXTINF/i.test(line)) {
      pending = parseExtinf(line);
      group = normalizeGroup(pending.attrs['group-title'] || pending.attrs['group'] || group || '');
      vlcUa = '';
      continue;
    }
    if (/^#EXTGRP:/i.test(line)) { group = normalizeGroup(line.slice(8)); continue; }
    if (/^#EXTVLCOPT:/i.test(line)) {
      const m = line.match(/http-user-agent=(.+)$/i);
      if (m) vlcUa = m[1].trim();
      continue;
    }
    if (/^#KODIPROP:/i.test(line) || /^#EXT-X-/i.test(line) || /^#/.test(line)) continue;
    if (!pending || !isPlayableUrl(line)) { pending = null; continue; }
    const url = line.split('|')[0].trim();
    if (!isPlayableUrl(url)) { pending = null; continue; }
    const name = pending.name || cleanName(pending.attrs['tvg-name'] || '');
    if (!isJunkChannel(name, url)) {
      out.push({
        name,
        group: group || naturalGroup(pending.attrs['group-title'] || name),
        url: absHttpUrl(url, baseUrl),
        logo: absHttpUrl(pending.attrs['tvg-logo'] || pending.attrs.logo || '', baseUrl),
        tvgId: cleanName(pending.attrs['tvg-id'] || ''),
        tvgName: cleanName(pending.attrs['tvg-name'] || ''),
        ua: vlcUa,
      });
    }
    pending = null;
    vlcUa = '';
  }
  return out;
}

function parseTxt(text, baseUrl) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  let group = '其他';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/,#genre#$/i.test(line)) {
      group = normalizeGroup(line.replace(/,#genre#$/i, '')) || '其他';
      continue;
    }
    // 兼容「名称,地址」以及少数「名称|地址」
    let m = line.match(/^(.+?),(https?:\/\/.+)$/i) || line.match(/^(.+?)\|(https?:\/\/.+)$/i);
    if (!m) continue;
    const name = cleanName(m[1]);
    const urls = String(m[2]).split(/[#\s]+/).filter(isPlayableUrl);
    for (const rawUrl of urls) {
      const url = rawUrl.split('|')[0].trim();
      if (isJunkChannel(name, url)) continue;
      out.push({
        name,
        group,
        url: absHttpUrl(url, baseUrl),
        logo: '', tvgId: '', tvgName: name, ua: '',
      });
    }
  }
  return out;
}

function parsePlaylist(text, baseUrl) {
  if (/^\s*#EXTM3U/i.test(String(text || ''))) return parseM3u(text, baseUrl);
  const txt = parseTxt(text, baseUrl);
  if (txt.length) return txt;
  // 有些源虽然不写 #EXTM3U，但内容仍是 EXTINF 行
  if (/#EXTINF/i.test(text)) return parseM3u(text, baseUrl);
  return [];
}

function sourceLatency(source) {
  const n = Number(source && (source.latencyMs || (source.lastStatus && source.lastStatus.ms) || (source.lastTest && source.lastTest.ms)));
  return Number.isFinite(n) && n > 0 ? n : Infinity;
}

function sortSources(list) {
  return (list || []).slice().sort((a, b) => {
    if ((a.enabled !== false) !== (b.enabled !== false)) return a.enabled === false ? 1 : -1;
    const la = sourceLatency(a);
    const lb = sourceLatency(b);
    if (la !== lb) return la - lb;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
  });
}

function putBounded(map, key, value, max) {
  // Map 按插入顺序淘汰最旧项；缓存只是可再抓取的派生数据，不需要持久保留。
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

class Live {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.file = path.join(cfg.dataDir, 'live-sources.json');
    this.defaultFile = path.join(__dirname, '..', 'defaults', 'live-sources.json');
    this.sources = [];
    this.secret = crypto.randomBytes(32);
    this.hostCache = new Map();
    this.channelCache = new Map(); // sourceId -> {at, channels}
    this.epgCache = new Map();     // key -> {at, data}
    this.xmltvCache = new Map();    // url -> {at, parsed}
    this.allowPrivate = process.env.MN_LIVE_ALLOW_PRIVATE === '1';
  }

  _hydrate(list) {
    return Array.isArray(list) ? list.filter((s) => s && s.id && (s.url || s.content)).map((s) => ({
      id: String(s.id),
      name: String(s.name || '未命名直播源').slice(0, 60),
      url: String(s.url || ''),
      content: typeof s.content === 'string' ? s.content : '',
      contentHash: String(s.contentHash || ''),
      channelCount: Number(s.channelCount) || 0,
      enabled: s.enabled !== false,
      epg: String(s.epg || ''),
      logo: String(s.logo || ''),
      ua: String(s.ua || ''),
      quality: String(s.quality || ''),
      origin: String(s.origin || 'manual'),
      createdAt: Number(s.createdAt) || Date.now(),
      latencyMs: Number(s.latencyMs) || 0,
      lastTest: s.lastTest || null,
      lastStatus: s.lastStatus || null,
    })) : [];
  }

  async _readDefaults() {
    try {
      const data = JSON.parse(await fsp.readFile(this.defaultFile, 'utf8'));
      return this._hydrate(data.sources);
    } catch (e) {
      if (e.code !== 'ENOENT') this.log.warn('默认直播源读取失败', e.message);
      return [];
    }
  }

  async init() {
    let loaded = false;
    let version = 0;
    try {
      const data = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      this.sources = this._hydrate(data.sources);
      version = Number(data.version) || 1;
      loaded = true;
    } catch (e) {
      if (e.code !== 'ENOENT') {
        this.log.warn('直播源配置读取失败，将从空列表开始', e.message);
        try { await fsp.rename(this.file, this.file + '.bad-' + Date.now()); } catch { /* ignore */ }
      }
    }
    if (!loaded && !this.sources.length) {
      const defaults = await this._readDefaults();
      if (defaults.length) {
        this.sources = defaults;
        await this.save().catch((err) => this.log.warn('默认直播源写入失败', err.message));
        this.log.info(`已写入默认直播源 ${this.sources.length} 个`);
      }
    } else if (loaded && version < SOURCE_DATA_VERSION) {
      const defaults = await this._readDefaults();
      const known = new Set(this.sources.map((s) => s.url));
      let added = 0;
      for (const d of defaults) {
        if (known.has(d.url)) continue;
        this.sources.push({ ...d, id: 'live_' + crypto.randomBytes(6).toString('hex') });
        known.add(d.url);
        added++;
      }
      if (added) await this.save().catch((err) => this.log.warn('直播源结构升级保存失败', err.message));
    }
    this.log.info(`直播源 ${this.sources.length} 个`);
  }

  save() {
    const payload = {
      version: SOURCE_DATA_VERSION,
      updatedAt: Date.now(),
      sources: this.sources.map((s) => ({
        id: s.id, name: s.name, url: s.url || '', enabled: s.enabled, epg: s.epg || '',
        logo: s.logo || '', ua: s.ua || '', quality: s.quality || '', origin: s.origin || 'manual',
        content: s.content || '', contentHash: s.contentHash || '', channelCount: Number(s.channelCount) || 0,
        createdAt: s.createdAt, latencyMs: s.latencyMs || 0, lastTest: s.lastTest || null,
      })),
    };
    const tmp = this.file + '.tmp';
    return fsp.mkdir(path.dirname(this.file), { recursive: true })
      .then(() => fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8'))
      .then(() => fsp.rename(tmp, this.file));
  }

  list() {
    return sortSources(this.sources).map((s) => ({
      id: s.id, name: s.name, url: s.url || '', enabled: s.enabled !== false,
      local: !!s.content, channelCount: Number(s.channelCount) || 0,
      size: s.content ? Buffer.byteLength(s.content, 'utf8') : 0,
      epg: s.epg || '', logo: s.logo || '', ua: s.ua || '', quality: s.quality || '',
      origin: s.origin || 'manual', createdAt: s.createdAt, latencyMs: s.latencyMs || 0,
      lastTest: s.lastTest || null, lastStatus: s.lastStatus || null,
    }));
  }

  get(id) { return this.sources.find((s) => s.id === id) || null; }

  async add(input = {}) {
    const rawContent = typeof input.content === 'string' ? input.content.replace(/^\uFEFF/, '') : '';
    const content = rawContent.trim() ? rawContent : '';
    let url = '';
    let parsed = [];
    let hash = '';
    if (content) {
      if (Buffer.byteLength(content, 'utf8') > MAX_PLAYLIST_BYTES) {
        throw Object.assign(new Error('本地播放列表超过 8MB'), { statusCode: 413 });
      }
      hash = hashText(content);
      if (this.sources.some((s) => s.contentHash === hash)) {
        throw Object.assign(new Error('这份本地播放列表已经添加过了'), { statusCode: 409 });
      }
      parsed = parsePlaylist(content, 'local://preview').slice(0, MAX_CHANNELS);
      if (!parsed.length) {
        throw Object.assign(new Error('没有解析到直播频道，确认是 M3U 或「频道名,地址」TXT'), { statusCode: 422 });
      }
    } else {
      url = this.normalizeSourceUrl(input.url);
      if (this.sources.some((s) => s.url === url)) throw Object.assign(new Error('这个直播源已经添加过了'), { statusCode: 409 });
    }
    let host = '';
    try { host = new URL(url).hostname; } catch { /* ignore */ }
    const source = {
      id: 'live_' + crypto.randomBytes(6).toString('hex'),
      name: String(input.name || (content ? '本地直播源' : host) || '直播源').trim().slice(0, 60) || '直播源',
      url,
      content,
      contentHash: hash,
      channelCount: parsed.length,
      enabled: input.enabled !== false,
      epg: this.normalizeEpgUrl(input.epg || '') || DEFAULT_EPG,
      logo: String(input.logo || '').trim(),
      ua: String(input.ua || '').trim(),
      quality: String(input.quality || '').trim().slice(0, 20),
      origin: String(input.origin || (content ? 'local' : 'manual')),
      createdAt: Date.now(),
      latencyMs: 0,
      lastTest: null,
      lastStatus: null,
    };
    this.sources.push(source);
    await this.save();
    return this.list().find((s) => s.id === source.id);
  }

  async update(id, patch = {}) {
    const source = this.get(id);
    if (!source) throw Object.assign(new Error('直播源不存在'), { statusCode: 404 });
    if (typeof patch.content === 'string' && patch.content.trim()) {
      const content = patch.content.replace(/^\uFEFF/, '');
      if (Buffer.byteLength(content, 'utf8') > MAX_PLAYLIST_BYTES) {
        throw Object.assign(new Error('本地播放列表超过 8MB'), { statusCode: 413 });
      }
      const hash = hashText(content);
      if (this.sources.some((s) => s.id !== id && s.contentHash === hash)) {
        throw Object.assign(new Error('这份本地播放列表已经添加过了'), { statusCode: 409 });
      }
      const parsed = parsePlaylist(content, 'local://preview').slice(0, MAX_CHANNELS);
      if (!parsed.length) {
        throw Object.assign(new Error('没有解析到直播频道，确认是 M3U 或「频道名,地址」TXT'), { statusCode: 422 });
      }
      source.content = content;
      source.contentHash = hash;
      source.channelCount = parsed.length;
      source.url = '';
      source.origin = 'local';
      this.channelCache.delete(id);
    } else if (patch.url !== undefined && String(patch.url).trim()) {
      const url = this.normalizeSourceUrl(patch.url);
      if (this.sources.some((s) => s.id !== id && s.url === url)) throw Object.assign(new Error('这个直播源已经添加过了'), { statusCode: 409 });
      source.url = url;
      source.content = '';
      source.contentHash = '';
      source.channelCount = 0;
      this.channelCache.delete(id);
    }
    if (patch.name !== undefined) source.name = String(patch.name || '').trim().slice(0, 60) || source.name;
    if (patch.enabled !== undefined) source.enabled = patch.enabled !== false;
    if (patch.epg !== undefined) source.epg = this.normalizeEpgUrl(patch.epg || '') || '';
    if (patch.logo !== undefined) source.logo = String(patch.logo || '').trim();
    if (patch.ua !== undefined) source.ua = String(patch.ua || '').trim();
    if (patch.quality !== undefined) source.quality = String(patch.quality || '').trim().slice(0, 20);
    await this.save();
    return this.list().find((s) => s.id === id);
  }

  async remove(id) {
    const idx = this.sources.findIndex((s) => s.id === id);
    if (idx < 0) throw Object.assign(new Error('直播源不存在'), { statusCode: 404 });
    this.sources.splice(idx, 1);
    this.channelCache.delete(id);
    await this.save();
  }

  normalizeSourceUrl(raw) {
    let s = String(raw || '').trim();
    if (!s) throw Object.assign(new Error('请填写 M3U / TXT 订阅地址'), { statusCode: 400 });
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    let u;
    try { u = new URL(s); } catch { throw Object.assign(new Error('订阅地址格式不正确'), { statusCode: 400 }); }
    if (!u.hostname) throw Object.assign(new Error('订阅地址缺少域名'), { statusCode: 400 });
    return u.toString();
  }

  normalizeEpgUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) return '';
    // 保留 {name} / {date} 模板原样，不能交给 URL 编码成 %7Bname%7D
    try { new URL(s.replace(/\{[a-z]+\}/gi, 'x')); } catch { return ''; }
    return s;
  }

  async fetchText(url, opts = {}) {
    const timeout = Math.max(2000, Number(opts.timeout) || 12000);
    const ac = new AbortController();
    const timer = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, timeout);
    try {
      await this.assertPublicUrl(url);
      const r = await fetch(url, {
        headers: {
          'User-Agent': opts.ua || UA,
          Accept: '*/*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
          ...(opts.headers || {}),
        },
        redirect: 'follow',
        signal: ac.signal,
      });
      if (!r.ok) throw Object.assign(new Error(`订阅返回 HTTP ${r.status}`), { statusCode: 502 });
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > (opts.maxBytes || MAX_PLAYLIST_BYTES)) throw Object.assign(new Error('订阅文件过大'), { statusCode: 502 });
      return decodeText(buf);
    } catch (e) {
      if (e && e.name === 'AbortError') throw Object.assign(new Error('订阅请求超时'), { statusCode: 504 });
      throw e;
    } finally { clearTimeout(timer); }
  }

  async assertPublicUrl(raw) {
    let u;
    try { u = new URL(String(raw)); } catch { throw Object.assign(new Error('地址格式不正确'), { statusCode: 400 }); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Object.assign(new Error('只支持 http/https 地址'), { statusCode: 400 });
    if (u.username || u.password) throw Object.assign(new Error('地址不能包含账号密码'), { statusCode: 400 });
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) throw Object.assign(new Error('地址缺少域名'), { statusCode: 400 });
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
      if (!hit.ok) throw Object.assign(new Error('域名解析到内网地址，已阻止代理'), { statusCode: 403 });
      return u;
    }
    let addrs;
    try { addrs = await dns.lookup(host, { all: true, verbatim: true }); } catch {
      throw Object.assign(new Error(`域名解析失败：${host}`), { statusCode: 502 });
    }
    const usable = (addrs || []).filter((a) => a && a.address);
    if (!usable.length) throw Object.assign(new Error(`域名解析失败：${host}`), { statusCode: 502 });
    if (usable.some((a) => isPrivateIp(a.address))) {
      putBounded(this.hostCache, host, { at: Date.now(), ok: false }, HOST_CACHE_MAX);
      throw Object.assign(new Error('域名解析到内网地址，已阻止代理'), { statusCode: 403 });
    }
    putBounded(this.hostCache, host, { at: Date.now(), ok: true }, HOST_CACHE_MAX);
    return u;
  }

  async loadSource(source, opts = {}) {
    const cached = this.channelCache.get(source.id);
    if (!opts.force && cached && Date.now() - cached.at < (opts.ttl || CACHE_TTL_MS)) return cached.channels;
    const text = source.content
      ? source.content
      : await this.fetchText(source.url, { timeout: opts.timeout || 12000, ua: source.ua, maxBytes: MAX_PLAYLIST_BYTES });
    const channels = parsePlaylist(text, source.url || ('local://' + source.id)).slice(0, MAX_CHANNELS);
    if (!channels.length) throw Object.assign(new Error('没有解析到直播频道，确认是 M3U 或「频道名,地址」TXT'), { statusCode: 422 });
    source.channelCount = channels.length;
    putBounded(this.channelCache, source.id, { at: Date.now(), channels }, CHANNEL_CACHE_MAX);
    return channels;
  }

  async channels(opts = {}) {
    const enabled = opts.sourceIds && opts.sourceIds.length
      ? this.sources.filter((s) => s.enabled !== false && opts.sourceIds.includes(s.id))
      : this.sources.filter((s) => s.enabled !== false);
    const errors = [];
    const results = await Promise.allSettled(enabled.map(async (s) => {
      try { return { source: s, channels: await this.loadSource(s, { force: opts.refresh, timeout: opts.timeout }) }; }
      catch (e) { errors.push({ id: s.id, name: s.name, error: e.message || String(e) }); throw e; }
    }));
    const merged = new Map();
    const sourceOrder = new Map(enabled.map((s, i) => [s.id, i]));
    for (const r of results) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      const { source, channels } = r.value;
      for (const c of channels) {
        const key = channelKey(c.name, c.tvgId);
        if (!key) continue;
        let item = merged.get(key);
        if (!item) {
          item = {
            id: 'ch_' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 12),
            key,
            name: c.name,
            group: normalizeGroup(c.group || naturalGroup(c.name)),
            logo: c.logo || '',
            tvgId: c.tvgId || '',
            tvgName: c.tvgName || c.name,
            streams: [],
          };
          merged.set(key, item);
        }
        const url = c.url;
        if (!url || item.streams.some((x) => x.url === url)) continue;
        let host = '';
        try { host = new URL(url).hostname; } catch { /* ignore */ }
        if (DEAD_LIVE_HOSTS.has(host)) continue;
        item.streams.push({
          sourceId: source.id,
          sourceName: source.name,
          name: c.name,
          url,
          protocol: protocolOf(url),
          quality: qualityOf(c.name, source.quality),
          latencyMs: source.latencyMs || 0,
          sourceOrder: sourceOrder.get(source.id) || 0,
        });
        if (!item.logo && c.logo) item.logo = c.logo;
        if (!item.tvgId && c.tvgId) item.tvgId = c.tvgId;
      }
    }
    const channels = [...merged.values()].map((item) => {
      item.streams.sort((a, b) => {
        const la = a.latencyMs || Infinity;
        const lb = b.latencyMs || Infinity;
        if (la !== lb) return la - lb;
        if (a.protocol !== b.protocol) return a.protocol === 'hls' ? -1 : 1;
        return a.sourceOrder - b.sourceOrder;
      });
      const best = item.streams[0] || {};
      return {
        id: item.id, name: item.name, group: item.group, logo: item.logo,
        tvgId: item.tvgId, tvgName: item.tvgName,
        url: best.url || '', sourceId: best.sourceId || '', sourceName: best.sourceName || '',
        protocol: best.protocol || 'other', quality: best.quality || '',
        streamCount: item.streams.length,
        streams: item.streams,
      };
    }).filter((c) => c.url);
    channels.sort((a, b) => {
      const ga = groupRank(a.group);
      const gb = groupRank(b.group);
      if (ga !== gb) return ga - gb;
      if (a.group !== b.group) return String(a.group).localeCompare(String(b.group), 'zh-CN');
      return String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true });
    });
    const groups = [];
    const byGroup = new Map();
    for (const c of channels) {
      let g = byGroup.get(c.group);
      if (!g) { g = { name: c.group, count: 0 }; byGroup.set(c.group, g); groups.push(g); }
      g.count++;
    }
    groups.sort((a, b) => groupRank(a.name) - groupRank(b.name) || String(a.name).localeCompare(String(b.name), 'zh-CN'));
    return {
      ok: true,
      channels,
      groups,
      total: channels.length,
      sources: enabled.map((s) => ({ id: s.id, name: s.name, lastStatus: s.lastStatus || null, latencyMs: s.latencyMs || 0 })),
      errors,
      updatedAt: Date.now(),
    };
  }

  sign(url) { return crypto.createHmac('sha256', this.secret).update(String(url)).digest('hex').slice(0, 40); }
  verify(url, sig) {
    const a = Buffer.from(String(sig || ''));
    const b = Buffer.from(this.sign(url));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  proxyPath(url, token, sourceId) {
    const q = new URLSearchParams({ url: String(url), sig: this.sign(url) });
    if (token) q.set('token', String(token));
    if (sourceId) q.set('sid', String(sourceId));
    return '/api/live/stream?' + q.toString();
  }

  async probeStream(url, opts = {}) {
    const declared = protocolOf(url);
    const timeout = Math.max(2000, Number(opts.timeout) || 6000);
    const ac = new AbortController();
    const timer = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, timeout);
    const t0 = Date.now();
    try {
      await this.assertPublicUrl(url);
      const r = await fetch(url, {
        headers: { 'User-Agent': opts.ua || UA, Accept: '*/*', Referer: (() => { try { return new URL(url).origin + '/'; } catch { return ''; } })() },
        redirect: 'follow',
        signal: ac.signal,
      });
      if (!r.ok) return { ok: false, ms: Date.now() - t0, protocol: declared, declared, message: `HTTP ${r.status}` };
      const ct = String(r.headers.get('content-type') || '').toLowerCase();
      let chunk = null;
      if (r.body && r.body.getReader) {
        const reader = r.body.getReader();
        try {
          const first = await reader.read();
          if (first && first.value) chunk = Buffer.from(first.value);
        } catch { /* ignore */ }
        try { await reader.cancel(); } catch { /* ignore */ }
      } else {
        try { chunk = Buffer.from(await r.arrayBuffer()); } catch { /* ignore */ }
      }
      const actual = sniffProtocol(chunk, ct);
      if (actual === 'html') return { ok: false, ms: Date.now() - t0, protocol: actual, declared, message: '返回的是网页，不是直播流' };
      if (actual === 'other') return { ok: false, ms: Date.now() - t0, protocol: actual, declared, message: '返回内容不是 M3U8 / FLV / TS' };
      const label = actual === 'hls' ? 'HLS 正常' : actual === 'flv' ? 'FLV 已连接' : actual === 'ts' ? 'TS 已连接' : '已连接';
      return { ok: true, ms: Date.now() - t0, protocol: actual, declared, contentType: ct, message: label };
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, protocol: declared, declared, message: e.name === 'AbortError' ? '连接超时' : (e.message || String(e)) };
    } finally { clearTimeout(timer); }
  }

  async test(id, opts = {}) {
    const targets = id ? this.sources.filter((s) => s.id === id) : this.sources.slice();
    if (id && !targets.length) throw Object.assign(new Error('直播源不存在'), { statusCode: 404 });
    const autoToggle = opts.autoToggle === true;
    const timeout = Math.max(3000, Number(opts.timeout) || 9000);
    const concurrency = Math.max(1, Math.min(4, Number(opts.concurrency) || 3));
    const results = new Array(targets.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
      while (cursor < targets.length) {
        const idx = cursor++;
        const source = targets[idx];
        const t0 = Date.now();
        let test = null;
        try {
          this.channelCache.delete(source.id);
          const channels = await this.loadSource(source, { force: true, timeout });
          const candidates = [];
          const seen = new Set();
          for (const c of channels) {
            const p = protocolOf(c.url);
            if (!['hls', 'flv', 'ts'].includes(p) || seen.has(c.url)) continue;
            seen.add(c.url);
            candidates.push(c);
          }
          const sampleTotal = Math.min(channels.length > 500 ? 9 : 5, candidates.length);
          const samples = [];
          for (let i = 0; i < sampleTotal; i++) {
            const idx = sampleTotal <= 1 ? 0 : Math.round(i * (candidates.length - 1) / (sampleTotal - 1));
            samples.push(candidates[idx]);
          }
          const probes = await Promise.all(samples.map((c) => this.probeStream(c.url, { timeout: Math.min(timeout, 6000), ua: source.ua })));
          const okCount = probes.filter((x) => x.ok).length;
          const ok = okCount > 0;
          const bestMs = probes.filter((x) => x.ok).map((x) => x.ms).sort((a, b) => a - b)[0] || (Date.now() - t0);
          test = {
            ok, count: channels.length, sampleTotal: probes.length, sampleOk: okCount,
            ms: Math.round(bestMs), at: Date.now(),
            message: ok ? `解析 ${channels.length} 个频道，抽样 ${okCount}/${probes.length} 可播放` : `解析 ${channels.length} 个频道，但抽样线路均不可播放`,
          };
          if (ok) {
            const n = Number(bestMs);
            const prev = Number(source.latencyMs) || 0;
            source.latencyMs = Math.round(prev > 0 ? prev * 0.6 + n * 0.4 : n);
            if (!source.quality) {
              const q = channels.map((c) => qualityOf(c.name, '')).find(Boolean);
              if (q) source.quality = q;
            }
          }
        } catch (e) {
          test = { ok: false, count: 0, sampleTotal: 0, sampleOk: 0, ms: Date.now() - t0, at: Date.now(), message: e.message || String(e) };
        }
        source.lastTest = test;
        source.lastStatus = { ok: test.ok, at: test.at, ms: test.ms, count: test.count, sampleOk: test.sampleOk, sampleTotal: test.sampleTotal, message: test.message };
        if (autoToggle) source.enabled = source.content ? true : test.ok;
        results[idx] = { id: source.id, name: source.name, ...test, latencyMs: source.latencyMs || 0, enabled: source.enabled !== false };
      }
    });
    await Promise.all(workers);
    if (targets.length) await this.save().catch(() => {});
    return results;
  }

  async importTvbox(options = {}) {
    const timeout = Math.max(4000, Math.min(20000, Number(options.timeout) || 12000));
    const autoTest = options.autoTest !== false;
    const enabled = options.enabled !== false;
    const roots = [];
    const errors = [];
    if (options.text) {
      roots.push({ root: parseLooseJson(options.text), base: absHttpUrl(options.url || '') });
    } else {
      const configUrl = absHttpUrl(options.url || '');
      if (!configUrl) throw Object.assign(new Error('请填写 TVBox 配置地址或粘贴配置内容'), { statusCode: 400 });
      const raw = await this.fetchText(configUrl, { timeout });
      const root = parseLooseJson(raw);
      roots.push({ root, base: configUrl });
      const children = extractConfigUrls(root, configUrl);
      if (children.length) {
        const got = await Promise.all(children.map(async (child) => {
          try {
            const text = await this.fetchText(child.url, { timeout: Math.min(timeout, 9000) });
            return { root: parseLooseJson(text), base: child.url };
          } catch (e) {
            errors.push({ url: child.url, error: e.message || String(e) });
            return null;
          }
        }));
        for (const x of got) if (x) roots.push(x);
      }
    }
    const candidates = [];
    const seen = new Set();
    for (const item of roots) {
      const list = Array.isArray(item.root) ? [] : extractLives(item.root, item.base);
      for (const x of list) {
        if (seen.has(x.url)) continue;
        seen.add(x.url);
        candidates.push(x);
      }
      if (Array.isArray(item.root)) {
        for (const sub of item.root) {
          if (!sub || typeof sub !== 'object') continue;
          for (const x of extractLives(sub, item.base)) {
            if (seen.has(x.url)) continue;
            seen.add(x.url);
            candidates.push(x);
          }
        }
      }
    }
    const existing = new Set(this.sources.map((s) => s.url));
    const added = [];
    let duplicates = 0;
    for (const c of candidates) {
      if (!c.url || existing.has(c.url)) { duplicates++; continue; }
      if (added.length >= 60) break;
      const source = {
        id: 'live_' + crypto.randomBytes(6).toString('hex'),
        name: String(c.name || 'TVBox 直播源').trim().slice(0, 60) || 'TVBox 直播源',
        url: c.url,
        enabled,
        epg: this.normalizeEpgUrl(c.epg || '') || DEFAULT_EPG,
        logo: String(c.logo || '').trim(),
        ua: String(c.ua || '').trim(),
        quality: '',
        origin: 'tvbox',
        createdAt: Date.now(),
        latencyMs: 0,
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
      const results = await this.test('', { autoToggle: true, timeout: Math.min(8000, timeout), concurrency: 3 });
      const mine = new Set(added.map((s) => s.id));
      tested = results.filter((r) => mine.has(r.id)).length;
      available = results.filter((r) => mine.has(r.id) && r.ok).length;
    } else if (added.length) {
      await this.save();
    }
    return {
      ok: true, configs: roots.length, candidates: candidates.length, added: added.length,
      duplicates, tested, available, errors: errors.slice(0, 10),
      sources: this.list().filter((s) => added.some((x) => x.id === s.id)),
    };
  }

  async epgFor(channel, date) {
    if (!channel) throw Object.assign(new Error('频道不存在'), { statusCode: 404 });
    const source = this.get(channel.sourceId) || this.sources.find((s) => s.epg);
    const template = (source && source.epg) || DEFAULT_EPG;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : new Date().toISOString().slice(0, 10);
    const name = channel.tvgName || channel.name || '';
    const url = template
      .replace(/\{name\}/gi, encodeURIComponent(name))
      .replace(/\{channel\}/gi, encodeURIComponent(name))
      .replace(/\{date\}/gi, day);
    const key = `${source ? source.id : 'default'}|${channel.key || channel.id}|${day}|${url}`;
    const hit = this.epgCache.get(key);
    if (hit && Date.now() - hit.at < EPG_TTL_MS) return hit.data;
    let programmes = [];
    const xmlHit = this.xmltvCache.get(url);
    if (xmlHit && Date.now() - xmlHit.at < EPG_TTL_MS) {
      programmes = this.pickXmltv(xmlHit.parsed, channel);
    } else {
      const text = await this.fetchText(url, { timeout: 18000, maxBytes: MAX_EPG_BYTES });
      const trimmed = text.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        programmes = this.parseJsonEpg(trimmed, day);
      } else {
        // 大型 XMLTV（如 epg.pw 全国节目单）只抓一次、按频道缓存，避免每个频道重复下载。
        const parsed = this.parseXmltvAll(trimmed);
        putBounded(this.xmltvCache, url, { at: Date.now(), parsed }, XMLTV_CACHE_MAX);
        programmes = this.pickXmltv(parsed, channel);
      }
    }
    const data = { channel: { id: channel.id, name: channel.name, tvgId: channel.tvgId }, date: day, programmes };
    putBounded(this.epgCache, key, { at: Date.now(), data }, EPG_CACHE_MAX);
    return data;
  }

  parseJsonEpg(text, day) {
    let root;
    try { root = JSON.parse(text); } catch { return []; }
    const list = Array.isArray(root) ? root : (root.epg_data || root.data || root.programmes || []);
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const p of list) {
      if (!p) continue;
      const title = cleanName(p.title || p.name || '');
      if (!title) continue;
      const start = this.dayTime(day, p.start || p.start_time);
      let stop = this.dayTime(day, p.end || p.stop || p.end_time);
      if (Number.isFinite(start) && Number.isFinite(stop) && stop <= start) stop += 86400000;
      out.push({ start, stop, title, desc: cleanName(p.desc || p.description || ''), current: false });
    }
    return this.finishEpg(out);
  }

  dayTime(day, hhmm) {
    const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return NaN;
    return new Date(`${day}T${String(m[1]).padStart(2, '0')}:${m[2]}:${m[3] || '00'}+08:00`).getTime();
  }

  /** 解析整份 XMLTV：channel id ↔ display-name 映射 + 按 channelId 分组的节目。 */
  parseXmltvAll(text) {
    const idsByName = new Map();
    const programmes = new Map();
    const addName = (name, id) => {
      const k = channelKey(name, name);
      if (!k) return;
      let set = idsByName.get(k);
      if (!set) { set = new Set(); idsByName.set(k, set); }
      set.add(String(id));
    };
    const chRe = /<channel\b([^>]*)>([\s\S]*?)<\/channel>/gi;
    let m;
    while ((m = chRe.exec(text))) {
      const id = (m[1].match(/\bid="([^"]*)"/i) || [])[1] || '';
      if (!id) continue;
      const names = [...m[2].matchAll(/<display-name[^>]*>([\s\S]*?)<\/display-name>/gi)].map((x) => cleanName(x[1]));
      for (const n of names) if (n) addName(n, id);
    }
    const re = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/gi;
    while ((m = re.exec(text))) {
      const attrs = {};
      const ar = /([\w-]+)="([^"]*)"/g;
      let a;
      while ((a = ar.exec(m[1]))) attrs[a[1].toLowerCase()] = a[2];
      const id = String(attrs.channel || '');
      const body = m[2];
      const title = cleanName((body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
      if (!id || !title) continue;
      const desc = cleanName((body.match(/<desc[^>]*>([\s\S]*?)<\/desc>/i) || [])[1] || '');
      const start = parseXmltvTime(attrs.start);
      const stop = parseXmltvTime(attrs.stop);
      if (!Number.isFinite(start) || !Number.isFinite(stop)) continue;
      let list = programmes.get(id);
      if (!list) { list = []; programmes.set(id, list); }
      list.push({ start, stop, title, desc, current: false });
    }
    return { idsByName, programmes };
  }

  pickXmltv(parsed, channel) {
    const candidates = [channel.tvgId, channel.tvgName, channel.name].filter(Boolean);
    const choose = (ids) => {
      let best = '';
      let bestCount = -1;
      for (const id of ids || []) {
        const n = (parsed.programmes.get(id) || []).length;
        if (n > bestCount) { best = id; bestCount = n; }
      }
      return bestCount > 0 ? best : '';
    };
    let picked = '';
    for (const name of candidates) {
      picked = choose(parsed.idsByName.get(channelKey(name, name)));
      if (picked) break;
    }
    // 兼容「CCTV-1 综合」与「CCTV1」这类同一频道的不同写法
    if (!picked) {
      const needle = channelKey(channel.tvgName || channel.name, channel.tvgId);
      const fuzzy = new Set();
      for (const [k, ids] of parsed.idsByName) {
        if (k && needle && (k.includes(needle) || needle.includes(k))) for (const id of ids) fuzzy.add(id);
      }
      picked = choose(fuzzy);
    }
    return this.finishEpg(picked ? (parsed.programmes.get(picked) || []) : []);
  }

  finishEpg(list) {
    const now = Date.now();
    const seen = new Set();
    const out = [];
    for (const p of (list || []).slice().sort((a, b) => a.start - b.start)) {
      if (!Number.isFinite(p.start) || !Number.isFinite(p.stop)) continue;
      const key = `${p.start}|${p.stop}|${p.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      p.current = p.start <= now && now < p.stop;
      p.startLabel = new Date(p.start).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      p.stopLabel = new Date(p.stop).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
      out.push(p);
    }
    return out;
  }

  rewritePlaylist(text, baseUrl, token, sourceId) {
    const out = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      const s = line.trim();
      if (!s) { out.push(line); continue; }
      if (s.startsWith('#')) {
        out.push(line.replace(/URI="([^"]+)"/g, (m, uri) => {
          const abs = absHttpUrl(uri, baseUrl);
          return abs ? `URI="${this.proxyPath(abs, token, sourceId)}"` : m;
        }));
        continue;
      }
      const abs = absHttpUrl(s, baseUrl);
      out.push(abs ? this.proxyPath(abs, token, sourceId) : line);
    }
    return out.join('\n');
  }

  async fetchUpstream(url, req, source) {
    let current = String(url);
    const ac = new AbortController();
    if (req && req.res) {
      req.res.once('close', () => { if (!req.res.writableEnded) { try { ac.abort(); } catch { /* ignore */ } } });
    }
    const headers = {
      'User-Agent': (source && source.ua) || UA, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    };
    if (req && req.headers && req.headers.range) headers.Range = String(req.headers.range);
    try { headers.Referer = new URL(current).origin + '/'; } catch { /* ignore */ }
    for (let hop = 0; hop < 5; hop++) {
      await this.assertPublicUrl(current);
      // 只限制「等响应头」的时间；拿到响应后直播可以一直读，不能套总超时。
      const timer = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, 20000);
      let r;
      try { r = await fetch(current, { headers, redirect: 'manual', signal: ac.signal }); }
      finally { clearTimeout(timer); }
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        const loc = r.headers.get('location');
        if (!loc) throw Object.assign(new Error('上游返回空重定向'), { statusCode: 502 });
        current = new URL(loc, current).href;
        try { if (r.body) await r.body.cancel(); } catch { /* ignore */ }
        continue;
      }
      return { response: r, finalUrl: current, abort: ac };
    }
    throw Object.assign(new Error('上游重定向次数过多'), { statusCode: 502 });
  }

  async _readWithTimeout(reader, ms, message) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(message || '读取上游超时'), { statusCode: 504 })), Math.max(200, ms));
    });
    try { return await Promise.race([reader.read(), timeout]); }
    finally { if (timer) clearTimeout(timer); }
  }

  async _readPlaylist(reader, firstChunk, abort) {
    const chunks = firstChunk && firstChunk.length ? [firstChunk] : [];
    let total = firstChunk ? firstChunk.length : 0;
    const deadline = Date.now() + 12000;
    while (total <= MAX_PLAYLIST_BYTES) {
      const left = deadline - Date.now();
      if (left <= 0) throw Object.assign(new Error('读取播放列表超时'), { statusCode: 504 });
      const { value, done } = await this._readWithTimeout(reader, left, '读取播放列表超时');
      if (done) break;
      if (value && value.length) {
        total += value.length;
        if (total > MAX_PLAYLIST_BYTES) throw Object.assign(new Error('播放列表过大'), { statusCode: 502 });
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks);
  }

  _pipeUpstream(req, res, r, firstChunk, reader, actual, abort) {
    res.statusCode = r.status;
    const passthrough = ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
    for (const h of passthrough) { const v = r.headers.get(h); if (v) res.setHeader(h, v); }
    const ctMap = { hls: 'application/vnd.apple.mpegurl; charset=utf-8', flv: 'video/x-flv', ts: 'video/mp2t', mp4: 'video/mp4' };
    const upstreamCt = r.headers.get('content-type') || '';
    res.setHeader('Content-Type', ctMap[actual] || upstreamCt || 'application/octet-stream');
    res.setHeader('X-MN-Protocol', actual || 'other');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'HEAD' || (!firstChunk && !reader && !r.body)) { res.end(); return; }
    let body;
    if (firstChunk || reader) {
      body = Readable.from((async function* () {
        if (firstChunk && firstChunk.length) yield firstChunk;
        if (reader) {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.length) yield Buffer.from(value);
          }
        }
      })());
    } else {
      body = Readable.fromWeb(r.body);
    }
    body.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    res.on('close', () => {
      if (!res.writableEnded) {
        try { body.destroy(); } catch { /* ignore */ }
        try { if (reader) reader.cancel(); } catch { /* ignore */ }
        try { abort.abort(); } catch { /* ignore */ }
      }
    });
    body.pipe(res);
  }

  async sniffTarget(url, sig, sourceId) {
    const target = String(url || '');
    if (!target || !this.verify(target, sig)) throw Object.assign(new Error('直播代理地址校验失败'), { statusCode: 403 });
    const source = sourceId ? this.get(sourceId) : null;
    const upstream = await this.fetchUpstream(target, null, source);
    const r = upstream.response;
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    let chunk = null;
    let reader = null;
    if (r.body && r.body.getReader) {
      reader = r.body.getReader();
      try {
        const first = await this._readWithTimeout(reader, 8000, '探测上游超时');
        if (first && first.value) chunk = Buffer.from(first.value);
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
        try { upstream.abort.abort(); } catch { /* ignore */ }
      }
    }
    return {
      ok: r.ok, status: r.status, protocol: sniffProtocol(chunk, ct), contentType: ct,
      finalUrl: upstream.finalUrl,
    };
  }

  async handleProxy(req, res, url, sig, token, sourceId) {
    const target = String(url || '');
    if (!target || !this.verify(target, sig)) {
      res.statusCode = 403; res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('直播代理地址校验失败'); return;
    }
    let upstream = null;
    try {
      const source = sourceId ? this.get(sourceId) : null;
      upstream = await this.fetchUpstream(target, req, source);
      const r = upstream.response;
      const ct = String(r.headers.get('content-type') || '').toLowerCase();
      if (req.method === 'HEAD') {
        this._pipeUpstream(req, res, r, null, null, protocolOf(target, ct), upstream.abort); return;
      }
      // 带 Range 的请求按字节透传，不参与协议嗅探。
      if ((req.headers && req.headers.range) || r.status === 206) {
        this._pipeUpstream(req, res, r, null, null, protocolOf(target, ct), upstream.abort); return;
      }
      // Content-Type 已明确是 HLS：完整读取播放列表并改写分片地址。
      if (/mpegurl|vnd\.apple/.test(ct)) {
        const reader = r.body && r.body.getReader ? r.body.getReader() : null;
        let buf;
        if (reader) {
          const first = await this._readWithTimeout(reader, 12000, '读取播放列表超时');
          buf = await this._readPlaylist(reader, first && first.value ? Buffer.from(first.value) : null, upstream.abort);
        } else {
          buf = Buffer.from(await r.arrayBuffer());
        }
        if (buf.length > MAX_PLAYLIST_BYTES) throw Object.assign(new Error('播放列表过大'), { statusCode: 502 });
        const text = decodeText(buf);
        if (/^#EXTM3U/m.test(text.trim())) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('X-MN-Protocol', 'hls');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.end(this.rewritePlaylist(text, upstream.finalUrl, token, sourceId));
          return;
        }
        // 上游 Content-Type 说谎：按实际内容透传，避免把 FLV 当成播放列表缓冲到死。
        this._pipeUpstream(req, res, r, buf, null, sniffProtocol(buf, ct), upstream.abort);
        return;
      }
      // Content-Type 明确是 FLV/TS/MP4：直接流式转发，不再按 .m3u8 后缀判断。
      const solid = /x-flv|flv|mp2t|mpeg-ts|mpegts|video\/mp4/.test(ct);
      if (solid) {
        this._pipeUpstream(req, res, r, null, null, protocolOf(target, ct), upstream.abort); return;
      }
      // 类型不明或 text/plain：读取首块看魔数，兼容「.m3u8 实际是 FLV」「无扩展名 HLS」。
      const reader = r.body && r.body.getReader ? r.body.getReader() : null;
      if (!reader) {
        const buf = r.body ? Buffer.from(await r.arrayBuffer()) : null;
        this._pipeUpstream(req, res, r, buf, null, sniffProtocol(buf, ct), upstream.abort); return;
      }
      const first = await this._readWithTimeout(reader, 8000, '读取上游超时');
      const chunk = first && first.value ? Buffer.from(first.value) : null;
      const actual = sniffProtocol(chunk, ct);
      if (actual === 'html') {
        throw Object.assign(new Error('上游返回的是网页，不是直播流'), { statusCode: 502 });
      }
      if (actual === 'hls') {
        const buf = await this._readPlaylist(reader, chunk, upstream.abort);
        if (buf.length > MAX_PLAYLIST_BYTES) throw Object.assign(new Error('播放列表过大'), { statusCode: 502 });
        const text = decodeText(buf);
        if (!/^#EXTM3U/m.test(text.trim())) {
          this._pipeUpstream(req, res, r, buf, null, sniffProtocol(buf, ct), upstream.abort); return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('X-MN-Protocol', 'hls');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(this.rewritePlaylist(text, upstream.finalUrl, token, sourceId));
        return;
      }
      this._pipeUpstream(req, res, r, chunk, reader, actual, upstream.abort);
    } catch (e) {
      const code = e && e.name === 'AbortError' ? 499 : (e.statusCode || 502);
      if (!res.headersSent) {
        res.statusCode = code; res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('直播代理失败：' + (e.message || String(e)));
      } else { try { res.destroy(); } catch { /* ignore */ } }
    }
  }
}

module.exports = {
  Live,
  parsePlaylist,
  parseM3u,
  parseTxt,
  protocolOf,
  channelKey,
  normalizeGroup,
  sourceLatency,
  isPrivateIp,
  parseXmltvTime,
  DEFAULT_EPG,
};
