'use strict';
/**
 * 极简 HTTP 框架：路由、JSON 响应、静态文件、Range。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const zlib = require('node:zlib');
const { safeJoin, parseRangeHeader } = require('./util');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.vtt': 'text/vtt; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/\/:([A-Za-z0-9_]+)/g, (m, k) => {
      keys.push(k);
      return '/([^/]+)';
    }).replace(/\*/g, '(.*)') + '$');
    this.routes.push({ method: method.toUpperCase(), pattern, re, keys, handler });
    return this;
  }

  get(p, h) { return this.add('GET', p, h); }
  post(p, h) { return this.add('POST', p, h); }
  put(p, h) { return this.add('PUT', p, h); }
  patch(p, h) { return this.add('PATCH', p, h); }
  delete(p, h) { return this.add('DELETE', p, h); }

  match(method, pathname) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method && !(r.method === 'GET' && method === 'HEAD')) continue;
      const params = {};
      r.keys.forEach((k, i) => {
        try { params[k] = decodeURIComponent(m[i + 1]); } catch { params[k] = m[i + 1]; }
      });
      return { route: r, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }
}

function sendJson(res, obj, status = 200, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  const raw = Buffer.byteLength(body);
  const accept = String((res.req && res.req.headers && res.req.headers['accept-encoding']) || '');
  let payload = body;
  let encoding = '';
  if (raw > 1024) {
    // 列表接口常有数百 KB JSON；Brotli 最高压缩级别会同步阻塞事件循环近 1 秒。
    // q5 与 q11 的体积通常只差约 10%，但编码耗时相差两个数量级。
    if (/\bbr\b/.test(accept)) {
      payload = zlib.brotliCompressSync(body, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
      });
      encoding = 'br';
    } else if (/\bgzip\b/.test(accept)) {
      payload = zlib.gzipSync(body, { level: 5 });
      encoding = 'gzip';
    }
  }
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...(encoding ? { 'Content-Encoding': encoding, Vary: 'Accept-Encoding' } : {}),
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(payload);
}

function sendError(res, status, message, code) {
  sendJson(res, { error: message, code: code || status }, status);
}

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('JSON 解析失败'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

function parseQuery(urlObj) {
  const q = {};
  for (const [k, v] of urlObj.searchParams.entries()) q[k] = v;
  return q;
}

/** 静态文件（带 ETag / 304，资源长缓存） */
const STATIC_EXT = new Set([
  '.html', '.js', '.mjs', '.css', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico',
  '.woff', '.woff2', '.ttf', '.eot', '.mp4', '.webm', '.vtt', '.webmanifest',
]);

async function serveStatic(root, req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400); return res.end('bad request'); }
  if (rel.includes('\0')) { res.writeHead(400); return res.end('bad request'); }
  if (rel === '/' || rel === '') rel = '/index.html';
  // 白名单：只允许真实前端资源，禁止 .bak-orig/.map/.db 等备份或数据文件被下载
  const relExt = path.extname(rel).toLowerCase();
  if (relExt && !STATIC_EXT.has(relExt)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  let file;
  try {
    file = safeJoin(root, '.' + rel);
  } catch { res.writeHead(403); return res.end('forbidden'); }
  let st;
  try { st = await fsp.stat(file); } catch { st = null; }
  if (!st || !st.isFile()) {
    // 静态目录里找不到、又是无扩展名路径 → 返回 index.html（兼容直接访问 /home 等）
    if (!path.extname(rel)) {
      file = path.join(root, 'index.html');
      try { st = await fsp.stat(file); } catch { st = null; }
    }
    if (!st) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
  }
  const etag = `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304); return res.end();
  }
  const ext = path.extname(file).toLowerCase();
  const isAsset = /\.(png|jpg|jpeg|webp|svg|woff2|ico)$/.test(ext) || rel.startsWith('/assets/');
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', isAsset ? 'public, max-age=604800' : 'no-cache');
  res.setHeader('Accept-Ranges', 'bytes');

  const range = req.headers.range;
  if (range) {
    const r = parseRangeHeader(range, st.size);
    if (r && r.invalid) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    if (r) {
      const len = r.end - r.start + 1;
      res.writeHead(206, { 'Content-Range': `bytes ${r.start}-${r.end}/${st.size}`, 'Content-Length': len });
      if (req.method === 'HEAD') return res.end();
      const s = fs.createReadStream(file, { start: r.start, end: r.end });
      s.on('error', () => res.destroy());
      return s.pipe(res);
    }
  }
  const type = res.getHeader('Content-Type') || '';
  const accept = String(req.headers['accept-encoding'] || '');
  const enc = st.size > 1024 && /^(text\/|application\/(javascript|json|xml)|image\/svg)/.test(type)
    ? (/\bbr\b/.test(accept) ? 'br' : (/\bgzip\b/.test(accept) ? 'gzip' : ''))
    : '';
  if (enc) {
    res.writeHead(200, { 'Content-Encoding': enc, Vary: 'Accept-Encoding' });
    if (req.method === 'HEAD') return res.end();
    const s = fs.createReadStream(file);
    const zip = enc === 'br'
      ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
      : zlib.createGzip({ level: 6 });
    s.on('error', () => res.destroy());
    zip.on('error', () => res.destroy());
    return s.pipe(zip).pipe(res);
  }
  res.writeHead(200, { 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  const s = fs.createReadStream(file);
  s.on('error', () => res.destroy());
  return s.pipe(res);
}

module.exports = { Router, sendJson, sendError, readBody, parseQuery, serveStatic, MIME };
