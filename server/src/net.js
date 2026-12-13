'use strict';
/**
 * 统一网络层：直连 / HTTP 代理 / SOCKS5 代理，带重试、按站点限速与熔断。
 *
 * 设计目标：
 * - 刮削站点普遍有限流和 Cloudflare 拦截，集中在这里做“礼貌访问”
 * - 代理不可用时自动回退直连，避免用户配错一个地址就让整站刮削全挂
 * - 探测结果要能区分「可访问 / 被站点拒绝 / 网络不通 / 缺少凭据」
 */
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');
const { URL } = require('node:url');

const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const keepAliveHttp = new http.Agent({ keepAlive: true, maxSockets: 8, timeout: 30000 });
const keepAliveHttps = new https.Agent({ keepAlive: true, maxSockets: 8, timeout: 30000 });

function parseProxy(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const withScheme = /^[a-z0-9+]+:\/\//i.test(s) ? s : 'http://' + s;
  let u;
  try { u = new URL(withScheme); } catch { return null; }
  const proto = u.protocol.replace(':', '').toLowerCase();
  let protocol = '';
  if (proto === 'http' || proto === 'https') protocol = 'http';
  else if (proto === 'socks5' || proto === 'socks5h' || proto === 'socks') protocol = 'socks5';
  else return null;
  const port = Number(u.port) || (protocol === 'socks5' ? 1080 : 8080);
  if (!u.hostname || !port) return null;
  return {
    protocol,
    host: u.hostname,
    port,
    auth: u.username ? { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password || '') } : null,
    raw: withScheme,
  };
}

function proxyLabel(p) {
  if (!p) return '直连';
  return `${p.protocol}://${p.host}:${p.port}`;
}

/**
 * Windows 系统代理（IE/Clash 等设置的 127.0.0.1:7890）。
 * 国内直连 javbus/javdb 这类站点时 DNS 会被污染（解析到无关 IP 后必然超时），
 * 而浏览器能打开正是因为走了系统代理；这里在未显式配置代理时跟随系统代理。
 */
let systemProxyCache;
function readSystemProxy() {
  if (systemProxyCache !== undefined) return systemProxyCache;
  systemProxyCache = null;
  if (process.platform !== 'win32') return systemProxyCache;
  try {
    const { execFileSync } = require('node:child_process');
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out);
    const server = (out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i) || [])[1];
    if (enabled && server) {
      // 形如 127.0.0.1:7890 或 http=127.0.0.1:7890;https=...，只取 http 那一段
      const first = String(server).split(';').map((s) => s.trim()).filter(Boolean)
        .map((s) => s.replace(/^https?=/i, ''))[0];
      systemProxyCache = parseProxy(first);
    }
  } catch { /* 读不到就直连 */ }
  return systemProxyCache;
}

/** 建立一个到目标站点的原始 socket（必要时走代理） */
function openSocket(target, proxy, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接超时')), timeoutMs);
    const done = (fn) => (v) => { clearTimeout(timer); fn(v); };
    const fail = done(reject);
    if (!proxy) {
      const s = net.connect({ host: target.host, port: target.port }, () => done(resolve)(s));
      s.setTimeout(timeoutMs, () => { s.destroy(); fail(new Error('连接超时')); });
      s.on('error', fail);
      return;
    }
    if (proxy.protocol === 'http') {
      const headers = { Host: `${target.host}:${target.port}`, 'Proxy-Connection': 'Keep-Alive' };
      if (proxy.auth) {
        headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${proxy.auth.user}:${proxy.auth.pass}`).toString('base64');
      }
      const req = http.request({
        host: proxy.host,
        port: proxy.port,
        method: 'CONNECT',
        path: `${target.host}:${target.port}`,
        headers,
        agent: false,
      });
      req.setTimeout(timeoutMs, () => { req.destroy(); fail(new Error('代理连接超时')); });
      req.on('connect', (res, socket, head) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          fail(Object.assign(new Error(`代理 CONNECT 失败 HTTP ${res.statusCode}`), { code: 'EPROXY' }));
          return;
        }
        socket.setTimeout(0);
        if (head && head.length) socket.unshift(head);
        done(resolve)(socket);
      });
      req.on('error', (e) => fail(Object.assign(e, { code: e.code || 'EPROXY' })));
      req.end();
      return;
    }
    // SOCKS5（无认证）
    const s = net.connect({ host: proxy.host, port: proxy.port }, () => {
      const methods = proxy.auth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
      s.write(methods);
    });
    let stage = 0;
    let buf = Buffer.alloc(0);
    s.setTimeout(timeoutMs, () => { s.destroy(); fail(new Error('SOCKS 代理超时')); });
    s.on('error', (e) => fail(Object.assign(e, { code: e.code || 'EPROXY' })));
    s.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        const method = buf[1];
        if (method === 0xff) { s.destroy(); fail(new Error('SOCKS 代理拒绝认证方式')); return; }
        if (method === 0x02) {
          if (!proxy.auth) { s.destroy(); fail(new Error('SOCKS 代理要求认证')); return; }
          const u = Buffer.from(proxy.auth.user);
          const p = Buffer.from(proxy.auth.pass);
          s.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          stage = 1;
          buf = Buffer.alloc(0);
          return;
        }
        buf = Buffer.alloc(0);
        stage = 2;
        sendConnect();
        return;
      }
      if (stage === 1) {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) { s.destroy(); fail(new Error('SOCKS 认证失败')); return; }
        buf = Buffer.alloc(0);
        stage = 2;
        sendConnect();
        return;
      }
      if (stage === 2) {
        if (buf.length < 10) return;
        if (buf[1] !== 0x00) { s.destroy(); fail(new Error('SOCKS 连接目标失败 code=' + buf[1])); return; }
        s.removeAllListeners('data');
        s.pause();
        done(resolve)(s);
      }
    });
    function sendConnect() {
      const hostBuf = Buffer.from(target.host);
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(target.port, 0);
      s.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
    }
  });
}

function decodeBody(buf, encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (!buf || !buf.length) return buf;
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') return zlib.inflateSync(buf);
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
  } catch { /* 解压失败时返回原始内容 */ }
  return buf;
}

/** 单次请求（不重试） */
async function requestOnce(urlStr, opts = {}) {
  const started = Date.now();
  const u = new URL(urlStr);
  const target = { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
  const proxy = opts.proxy || null;
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 15000);
  const maxBytes = Number(opts.maxBytes) || 8 * 1024 * 1024;
  const isHttps = u.protocol === 'https:';

  let socket = null;
  const proxyUsed = !!proxy;
  if (proxy) {
    socket = await openSocket(target, proxy, timeoutMs);
    socket.setTimeout(0);
  }
  // 注意：https.request 在 agent:false 时不会使用传入的 createConnection（会二次握手），
  // 必须用独立 Agent 覆盖 createConnection，否则代理下的 HTTPS 全部 ECONNRESET。
  let proxyAgent = null;
  let tlsSocket = null;
  if (isHttps && proxy) {
    proxyAgent = new https.Agent({ keepAlive: false, maxSockets: 1 });
    proxyAgent.createConnection = () => {
      tlsSocket = tls.connect({ socket, servername: target.host, rejectUnauthorized: opts.rejectUnauthorized !== false });
      tlsSocket.once('close', () => { tlsSocket = null; });
      return tlsSocket;
    };
  }

  const headers = {
    'User-Agent': UA_DESKTOP,
    'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7',
    ...(opts.headers || {}),
  };
  if (opts.referer) headers.Referer = opts.referer;
  if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
  if (opts.json) {
    headers['Content-Type'] = 'application/json';
    headers.Accept = headers.Accept || 'application/json';
  }

  const reqOpts = {
    method: opts.method || 'GET',
    headers,
    timeout: timeoutMs,
    agent: proxyAgent || (isHttps ? keepAliveHttps : keepAliveHttp),
  };
  if (!isHttps && proxy) {
    // 明文 HTTP 走代理时用绝对 URI，Host 必须指向目标站点而不是代理
    reqOpts.host = proxy.host;
    reqOpts.port = proxy.port;
    reqOpts.path = u.href;
    headers.Host = target.port === 80 ? target.host : `${target.host}:${target.port}`;
    if (proxy.auth) headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${proxy.auth.user}:${proxy.auth.pass}`).toString('base64');
  } else {
    reqOpts.host = target.host;
    reqOpts.port = target.port;
    reqOpts.path = u.pathname + u.search;
    if (proxyAgent) reqOpts.servername = target.host;
  }

  const bodyBuf = opts.body == null ? null : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body));
  if (bodyBuf) headers['Content-Length'] = bodyBuf.length;

  return new Promise((resolve, reject) => {
    const mod = isHttps ? https : http;
    const req = mod.request(reqOpts, (res) => {
      const chunks = [];
      let size = 0;
      let aborted = false;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) {
          aborted = true;
          res.destroy();
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: decodeBody(Buffer.concat(chunks), res.headers['content-encoding']),
            url: urlStr,
            elapsedMs: Date.now() - started,
            proxyUsed,
            truncated: true,
          });
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        if (aborted) return;
        const raw = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: decodeBody(raw, res.headers['content-encoding']),
          url: urlStr,
          elapsedMs: Date.now() - started,
          proxyUsed,
        });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (e) => {
      if (socket) { try { socket.destroy(); } catch { /* ignore */ } }
      if (tlsSocket) { try { tlsSocket.destroy(); } catch { /* ignore */ } }
      reject(e);
    });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

class HostLimiter {
  constructor(getOpts) {
    this.getOpts = getOpts || (() => ({}));
    this.map = new Map();
  }
  _state(host) {
    let s = this.map.get(host);
    if (!s) {
      s = { queue: [], active: 0, nextAt: 0 };
      this.map.set(host, s);
    }
    return s;
  }
  run(host, fn) {
    const st = this._state(host);
    return new Promise((resolve, reject) => {
      st.queue.push({ fn, resolve, reject });
      this._pump(host);
    });
  }
  _pump(host) {
    const st = this._state(host);
    const opts = this.getOpts() || {};
    const maxConcurrent = Math.max(1, Number(opts.perHostConcurrency) || 1);
    if (st.active >= maxConcurrent) return;
    const job = st.queue.shift();
    if (!job) return;
    st.active++;
    const interval = Math.max(0, Number(opts.hostIntervalMs) || 0);
    const wait = Math.max(0, st.nextAt - Date.now());
    const start = async () => {
      try {
        job.resolve(await job.fn());
      } catch (e) {
        job.reject(e);
      } finally {
        st.active--;
        st.nextAt = Date.now() + interval;
        this._pump(host);
      }
    };
    if (wait > 0) setTimeout(start, wait);
    else start();
  }
  snapshot() {
    const out = {};
    for (const [host, st] of this.map) {
      if (st.active || st.queue.length) out[host] = { active: st.active, queued: st.queue.length, nextAt: st.nextAt };
    }
    return out;
  }
}

class Breaker {
  constructor() {
    this.map = new Map();
  }
  isOpen(host) {
    const s = this.map.get(host);
    if (!s) return false;
    if (s.until && s.until > Date.now()) return true;
    this.map.delete(host);
    return false;
  }
  remaining(host) {
    const s = this.map.get(host);
    if (!s || !s.until) return 0;
    return Math.max(0, s.until - Date.now());
  }
  fail(host, cooldownMs) {
    const s = this.map.get(host) || { fails: 0, until: 0 };
    s.fails++;
    if (s.fails >= 3) {
      s.until = Date.now() + (cooldownMs || 5 * 60 * 1000);
      s.fails = 0;
    }
    this.map.set(host, s);
  }
  ok(host) { this.map.delete(host); }
  snapshot() {
    const out = {};
    for (const [host, s] of this.map) {
      if (s.until > Date.now()) out[host] = { until: s.until, inMs: s.until - Date.now() };
    }
    return out;
  }
}

function netReason(e) {
  const code = e && e.code || '';
  const msg = (e && e.message) || '';
  if (code === 'ENOTFOUND') return '域名解析失败';
  if (code === 'ECONNREFUSED') return '连接被拒绝（代理未启动或端口不对）';
  if (code === 'ETIMEDOUT') return '连接超时';
  if (code === 'ECIRCUIT') return '连续失败，已临时暂停';
  if (code === 'EPROXY') return msg || '代理连接失败';
  if (/ECONNRESET|socket hang up/i.test(msg)) return '连接被重置（站点或网络中断）';
  if (/ETIMEDOUT|timeout/i.test(msg)) return '连接超时';
  if (/CERT|certificate|self.signed/i.test(msg)) return '证书校验失败';
  return msg || '请求失败';
}

class Net {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log || { warn() {}, debug() {}, info() {} };
    this.limiter = new HostLimiter(() => (this.cfg && this.cfg.network) || {});
    this.breaker = new Breaker();
    this.stats = { requests: 0, failures: 0, proxyFallsBack: 0, lastError: '' };
  }

  get settings() { return (this.cfg && this.cfg.network) || {}; }

  defaultProxy() {
    const s = this.settings;
    if (s.proxyEnabled === false) return null;
    const explicit = parseProxy(s.proxy);
    if (explicit) return explicit;
    // 未显式配置时跟随 Windows 系统代理（浏览器能打开、程序直连却超时的站点靠这条救回来）
    if (s.useSystemProxy !== false) return readSystemProxy();
    return null;
  }

  async request(urlStr, opts = {}) {
    const s = this.settings;
    const timeoutMs = Number(opts.timeoutMs) || Number(s.timeoutMs) || 15000;
    const retries = Math.max(0, Math.min(3, opts.retries == null ? (Number(s.retries) || 0) : opts.retries));
    const proxy = opts.proxy === undefined ? this.defaultProxy() : parseProxy(opts.proxy);
    let host = '';
    try { host = new URL(urlStr).hostname; } catch { throw new Error('非法 URL'); }
    if (this.breaker.isOpen(host)) {
      const rest = Math.ceil(this.breaker.remaining(host) / 1000);
      throw Object.assign(new Error(`站点连续失败，已临时暂停 ${rest} 秒`), { code: 'ECIRCUIT', host });
    }
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        this.stats.requests++;
        const res = await this.limiter.run(host, () => requestOnce(urlStr, { ...opts, proxy, timeoutMs }));
        this.stats.failures = this.stats.failures || 0;
        if (res.status === 429 || res.status === 503) {
          this.breaker.fail(host, Number(s.cooldownMs) || 5 * 60 * 1000);
          throw Object.assign(new Error(`HTTP ${res.status}（站点限流）`), { code: 'ERATELIMIT', status: res.status });
        }
        if (res.status === 403) {
          // 403 通常是 Cloudflare/站点风控，短时间内重试也会失败
          this.breaker.fail(host, Number(s.cooldownMs) || 5 * 60 * 1000);
        } else if (res.status < 400) {
          this.breaker.ok(host);
        }
        return res;
      } catch (e) {
        lastErr = e;
        this.stats.failures++;
        this.stats.lastError = `${host}: ${e.message}`;
        const viaProxy = !!proxy;
        if (viaProxy && (e.code === 'ECONNREFUSED' || e.code === 'EPROXY' || e.code === 'ECONNRESET') && opts.fallbackDirect !== false) {
          // 用户代理没开或端口写错时，退回直连，保证刮削还能用
          this.stats.proxyFallsBack++;
          this.log.warn('代理不可用，改用直连', host, e.message);
          try {
            const res = await this.limiter.run(host, () => requestOnce(urlStr, { ...opts, proxy: null, timeoutMs }));
            return res;
          } catch (e2) { lastErr = e2; }
        }
        const retryable = ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND', 'ERATELIMIT'].includes(e.code)
          || (e.status && e.status >= 500);
        if (attempt >= retries || !retryable) break;
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
    throw lastErr || new Error('请求失败');
  }

  async text(urlStr, opts = {}) {
    const res = await this.request(urlStr, opts);
    if (res.status >= 400) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, code: 'EHTTP' });
    return res.body.toString(opts.encoding || 'utf8');
  }

  async json(urlStr, opts = {}) {
    const res = await this.request(urlStr, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) } });
    if (res.status >= 400) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, code: 'EHTTP' });
    const text = res.body.toString('utf8');
    try { return JSON.parse(text); } catch (e) {
      throw Object.assign(new Error('返回内容不是 JSON'), { code: 'EJSON' });
    }
  }

  async image(urlStr, opts = {}) {
    const res = await this.request(urlStr, { ...opts, maxBytes: 20 * 1024 * 1024 });
    if (res.status >= 400) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
    const ct = String(res.headers['content-type'] || '');
    if (res.body.length < 10) throw new Error('图片为空');
    const ext = ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : '.jpg';
    return { buf: res.body, ext, contentType: ct };
  }

  /**
   * 连通性探测：区分 可访问 / 被站点拒绝 / 需要凭据 / 网络不通
   * 返回 { ok, status, code, reason, elapsedMs, httpStatus }
   */
  async probe(urlStr, opts = {}) {
    const started = Date.now();
    try {
      const res = await this.request(urlStr, {
        timeoutMs: opts.timeoutMs || 8000,
        retries: 0,
        maxBytes: 64 * 1024,
        ...opts,
      });
      const status = res.status;
      const server = String(res.headers.server || '').toLowerCase();
      if (status >= 200 && status < 400) {
        return { ok: true, status: 'ok', httpStatus: status, elapsedMs: Date.now() - started, reason: 'HTTP ' + status, viaProxy: !!res.proxyUsed };
      }
      if (status === 401 || status === 407) {
        return { ok: false, status: 'key', httpStatus: status, elapsedMs: Date.now() - started, reason: '需要 API Key 或凭据' };
      }
      if (status === 403) {
        const cf = server.includes('cloudflare') || res.headers['cf-mitigated'];
        return {
          ok: false,
          status: 'blocked',
          httpStatus: status,
          elapsedMs: Date.now() - started,
          reason: (cf ? 'Cloudflare 拦截' : '请求被站点拒绝') + ' HTTP 403',
        };
      }
      if (status === 429) {
        return { ok: false, status: 'blocked', httpStatus: status, elapsedMs: Date.now() - started, reason: '请求过于频繁 HTTP 429' };
      }
      return { ok: false, status: 'error', httpStatus: status, elapsedMs: Date.now() - started, reason: 'HTTP ' + status };
    } catch (e) {
      const code = e.code || '';
      return { ok: false, status: 'error', httpStatus: 0, elapsedMs: Date.now() - started, reason: netReason(e), code };
    }
  }

  /**
   * 代理连通性自测：直接用请求里填写的代理（不落盘、不回退直连），
   * 先测 HTTPS（刮削实际用的 CONNECT + TLS），再测 HTTP 作对照。
   * 返回 { ok, enabled, proxy, elapsedMs, reason, checks:[{url,ok,httpStatus,elapsedMs,reason}] }
   */
  async testProxy(proxyRaw, opts = {}) {
    const started = Date.now();
    const enabled = opts.enabled !== false && !!String(proxyRaw || '').trim();
    const proxy = enabled ? parseProxy(proxyRaw) : null;
    if (enabled && !proxy) {
      return {
        ok: false,
        enabled: true,
        proxy: String(proxyRaw || ''),
        elapsedMs: 0,
        reason: '代理地址格式不正确，示例：http://127.0.0.1:7890 或 socks5://127.0.0.1:7891',
        checks: [],
      };
    }
    const timeoutMs = Math.max(2000, Math.min(30000, Number(opts.timeoutMs) || 8000));
    const targets = (Array.isArray(opts.targets) && opts.targets.length)
      ? opts.targets.slice(0, 3)
      : ['https://www.gstatic.com/generate_204', 'http://www.gstatic.com/generate_204'];
    const checks = [];
    for (const url of targets) {
      const t = Date.now();
      try {
        const res = await requestOnce(url, {
          proxy,
          timeoutMs,
          retries: 0,
          maxBytes: 64 * 1024,
          headers: { 'Cache-Control': 'no-cache' },
        });
        const ok = res.status >= 200 && res.status < 400;
        checks.push({
          url,
          ok,
          httpStatus: res.status,
          elapsedMs: Date.now() - t,
          reason: ok ? `HTTP ${res.status}` : `HTTP ${res.status}（目标返回异常）`,
          viaProxy: !!proxy,
        });
      } catch (e) {
        checks.push({
          url,
          ok: false,
          httpStatus: 0,
          elapsedMs: Date.now() - t,
          reason: netReason(e),
          code: e.code || '',
          viaProxy: !!proxy,
        });
      }
    }
    const httpsCheck = checks[0];
    const httpCheck = checks[1];
    const ok = !!(httpsCheck && httpsCheck.ok);
    let reason;
    if (ok) reason = proxy ? '代理可用，HTTPS 隧道正常' : '直连可用';
    else if (httpCheck && httpCheck.ok) reason = `代理端口可用，但 HTTPS 隧道失败：${(httpsCheck && httpsCheck.reason) || '未知原因'}`;
    else reason = (httpsCheck && httpsCheck.reason) || '连通性测试失败';
    return {
      ok,
      enabled,
      proxy: proxy ? proxyLabel(proxy) : '直连',
      elapsedMs: Date.now() - started,
      reason,
      checks,
    };
  }

  status() {
    const s = this.settings;
    return {
      proxy: s.proxy || '',
      proxyEnabled: s.proxyEnabled !== false,
      proxyLabel: proxyLabel(this.defaultProxy()),
      timeoutMs: Number(s.timeoutMs) || 15000,
      retries: Number(s.retries) || 0,
      hostIntervalMs: Number(s.hostIntervalMs) || 0,
      perHostConcurrency: Number(s.perHostConcurrency) || 1,
      stats: this.stats,
      hosts: this.limiter.snapshot(),
      cooldowns: this.breaker.snapshot(),
    };
  }
}

module.exports = { Net, parseProxy, proxyLabel, requestOnce, HostLimiter, Breaker, UA_DESKTOP };
