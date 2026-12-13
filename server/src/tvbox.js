'use strict';
/**
 * TVBox / OK影视 配置解析（只吸收可直接请求的 Apple CMS JSON 接口）。
 *
 * 不支持 TVBox Spider（type=3，csp_*.js / *.jar / *.py）和 XML 接口：
 * 这些要么依赖 TVBox 私有运行时，要么返回的不是当前聚合器能解析的 JSON。
 */

function stripBom(text) {
  return String(text == null ? '' : text).replace(/^\uFEFF/, '');
}

/** 去掉 // 与 block 注释、修补字符串内裸换行；字符串里的 http:// 不受影响。 */
function stripComments(text) {
  const s = String(text || '');
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1];
    if (inStr) {
      if (esc) { out += c; esc = false; }
      else if (c === '\\') { out += c; esc = true; }
      else if (c === '"') { out += c; inStr = false; }
      else if (c === '\n') out += '\\n';
      else if (c === '\r') out += '\\r';
      else if (c === '\t') out += '\\t';
      else if (c.charCodeAt(0) < 0x20) out += ' ';
      else out += c;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && n === '/') {
      while (i < s.length && s[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

/** TVBox 配置常见的是「宽松 JSON」：注释、尾逗号、裸换行、前置赋值语句。 */
function parseLooseJson(input) {
  let s = stripBom(input).trim();
  if (!s) throw new Error('配置内容为空');
  // 常见误操作：把 README、博客页或 GitHub blob 页面当成配置地址。
  // 先给出可执行的提示，避免落入 JSON.parse 的语法错误。
  if (/^<(!doctype|html|head|body|script)/i.test(s)) {
    throw new Error('这个地址返回的是网页（HTML），不是 TVBox 配置 JSON；请填写配置文件的 raw/直链，不要填 README、博客或 GitHub blob 页面');
  }
  if (/^<\?xml/i.test(s)) {
    throw new Error('这个地址返回的是 XML，不是 TVBox 配置 JSON；当前只支持 Apple CMS JSON 接口');
  }
  if (/^(#{1,6}\s|```)/.test(s)) {
    throw new Error('这个地址返回的是说明文档（Markdown），不是 TVBox 配置 JSON；请填写配置文件本身的 raw 直链');
  }
  // 先去掉注释，避免注释里的 [ 或 { 被误当成配置起点。
  s = stripComments(s).trim();
  // 有些配置是 `var config = {...};` / `config = {...}` / JSONP 包装。
  const start = s.search(/[\[{]/);
  if (start > 0) s = s.slice(start);
  const end = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (end >= 0) s = s.slice(0, end + 1);
  s = s.replace(/,\s*([}\]])/g, '$1').trim();
  try {
    return JSON.parse(s);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    throw new Error('TVBox 配置不是有效 JSON：' + msg);
  }
}

function absHttpUrl(raw, base) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  if (!/^https?:\/\//i.test(s)) {
    if (!base) return '';
    try { s = new URL(s, base).href; } catch { return ''; }
  }
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    u.hash = '';
    return u.toString();
  } catch { return ''; }
}

/** GitHub blob 页面不是配置文件本身；自动换成 raw 直链。 */
function normalizeConfigUrl(raw) {
  const url = absHttpUrl(raw);
  if (!url) return '';
  try {
    const u = new URL(url);
    if (!/^(www\.)?github\.com$/i.test(u.hostname)) return url;
    const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
    if (!m) return url;
    return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}${u.search || ''}`;
  } catch { return url; }
}

function looksLikeAppleCms(apiUrl) {
  let u;
  try { u = new URL(apiUrl); } catch { return false; }
  const p = (u.pathname + u.search).toLowerCase();
  if (/\.(jar|js|py|json|txt|xml)(?:$|\?)/.test(p) && !/provide\/vod/.test(p)) return false;
  if (/\/at\/xml(?:\/|$)/.test(p)) return false;
  if (/csp_|quickjs|spider|js:|py:/.test(p)) return false;
  return /api\.php(?:\/|$).*provide\/vod/.test(p)
    || /\/provide\/vod(?:\/|$)/.test(p)
    || /[?&]ac=(?:videolist|detail)\b/.test(p);
}

function siteType(site) {
  const raw = site && site.type;
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : String(raw).toLowerCase();
}

function isImportableSite(site, base) {
  if (!site || typeof site !== 'object') return { ok: false, reason: '不是对象' };
  const label = String(site.name || '') + ' ' + String(site.api || '');
  if (/(成人|麻豆|无码|里番|色情|福利|约炮|裸|做爱|性爱|激情|\bav\b|porn|xxx|18\+|老色|jkun|91md|apittzy|kkzy|apilj|shayuapi|lbapi9|apilyzy|155api|slapibf)/i.test(label)) {
    return { ok: false, reason: '成人内容' };
  }
  if (site.searchable === 0 || site.searchable === false || site.searchable === '0') {
    return { ok: false, reason: '不可搜索' };
  }
  const type = siteType(site);
  const api = absHttpUrl(site.api || (site.ext && site.ext.api), base);
  // 少数配置会把可直接访问的 Apple CMS 接口误标成 type:3/4。
  // 只要接口本身是可请求的 JSON CMS，就按 CMS 吸收；真正依赖 Spider 运行时的仍跳过。
  const appleCms = api && looksLikeAppleCms(api);
  if (type === 3 || type === 4 || type === '3' || type === '4') {
    if (!appleCms) return { ok: false, reason: 'Spider/外链' };
  }
  if (!api) return { ok: false, reason: '没有 HTTP 接口' };
  if (!appleCms) return { ok: false, reason: '不是 Apple CMS JSON 接口' };
  if (type !== null && type !== 1 && type !== 0 && type !== '1' && type !== '0'
    && type !== 3 && type !== 4 && type !== '3' && type !== '4') {
    return { ok: false, reason: '非 JSON 类型' };
  }
  return { ok: true, api, type: type === null ? 1 : Number(type) || 0 };
}

function cleanName(raw, fallback) {
  return String(raw == null ? '' : raw)
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || fallback;
}

function siteHost(api) {
  try { return new URL(api).hostname; } catch { return 'TVBox 点播源'; }
}

/** 从单个配置对象提取可导入的站点，按 URL 去重。 */
function extractSites(root, base, stats) {
  const out = [];
  const seen = new Set();
  const list = root && Array.isArray(root.sites) ? root.sites : [];
  for (const site of list) {
    const r = isImportableSite(site, base);
    if (!r.ok) {
      if (stats) stats.skippedSites.push({ name: site && site.name ? String(site.name) : '', reason: r.reason, type: site && site.type });
      continue;
    }
    if (seen.has(r.api)) continue;
    seen.add(r.api);
    out.push({
      name: cleanName(site.name, siteHost(r.api)),
      url: r.api,
      type: r.type,
      quality: String(site.quality || '').slice(0, 12),
    });
  }
  return out;
}

/** TVBox / OK影视 的 lives[]：只接受 type:0 的远程 M3U/TXT 订阅；不执行 Spider。 */
function extractLives(root, base) {
  const out = [];
  const seen = new Set();
  const list = root && Array.isArray(root.lives) ? root.lives : [];
  for (const live of list) {
    if (!live || typeof live !== 'object') continue;
    const type = live.type == null ? 0 : Number(live.type);
    if (type !== 0) continue;
    const url = absHttpUrl(live.url, base);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const epg = String(live.epg || '').trim();
    const logo = String(live.logo || '').trim();
    out.push({
      name: cleanName(live.name, 'TVBox 直播源'),
      url,
      epg: /^https?:\/\//i.test(epg) ? epg : absHttpUrl(epg, base),
      logo: /^https?:\/\//i.test(logo) ? logo : absHttpUrl(logo, base),
      ua: String(live.ua || '').trim(),
      playerType: live.playerType == null ? null : Number(live.playerType),
    });
  }
  return out;
}

/** 多仓配置：{ urls: ["...", {url:"..."}] }。只展开一层，避免配置链失控。 */
function extractConfigUrls(root, base) {
  const list = root && Array.isArray(root.urls) ? root.urls : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= 20) break;
    const raw = typeof item === 'string' ? item : (item && (item.url || item.api));
    const url = absHttpUrl(raw, base);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const name = typeof item === 'object' && item ? cleanName(item.name, '') : '';
    out.push({ url, name });
  }
  return out;
}

module.exports = {
  parseLooseJson,
  stripComments,
  absHttpUrl,
  normalizeConfigUrl,
  looksLikeAppleCms,
  isImportableSite,
  extractSites,
  extractLives,
  extractConfigUrls,
};
