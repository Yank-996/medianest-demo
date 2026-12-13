'use strict';
/**
 * 文件系统访问层。
 * 对本地盘直接走 fs；对挂载的云盘（WebDAV/rclone/CloudDrive 等）加超时、重试、stat 短缓存，
 * 避免刮削时反复打网盘请求导致卡顿或限流。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { isJunkName, sleep } = require('./util');

/** NFO 常见编码兜底：UTF-8 失败时尝试 GBK/Big5（Node 官方构建自带 ICU） */
function decodeText(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
  const trimmed = raw.length && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF ? raw.subarray(3) : raw;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(trimmed).replace(/^\uFEFF/, '');
  } catch { /* 继续尝试 */ }
  for (const enc of ['gbk', 'gb18030', 'big5']) {
    try {
      const t = new TextDecoder(enc, { fatal: false }).decode(trimmed);
      if (t && !/\uFFFD\uFFFD/.test(t)) return t.replace(/^\uFEFF/, '');
    } catch { /* ignore */ }
  }
  return trimmed.toString('utf8').replace(/^\uFEFF/, '');
}

class Fsx {
  constructor(cfg, logger) {
    this.cfg = cfg;
    this.log = logger;
    this.statCache = new Map(); // path -> {t, value}
    this.statTtl = 45 * 1000;
    this.timeoutMs = (cfg.scan && cfg.scan.cloudTimeoutMs) || 25000;
    this.retries = (cfg.scan && cfg.scan.cloudRetries) || 2;
  }

  clearStatCache() { this.statCache.clear(); }

  withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error('IO 超时: ' + (label || '') + ' (' + ms + 'ms)');
        e.code = 'ETIMEDOUT';
        reject(e);
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  async retry(fn, label) {
    let lastErr;
    for (let i = 0; i <= this.retries; i++) {
      try {
        return await this.withTimeout(fn(), this.timeoutMs, label);
      } catch (e) {
        lastErr = e;
        if (e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 'EPERM') throw e;
        if (i < this.retries) {
          this.log.debug('IO 重试', i + 1, label, e.code || e.message);
          await sleep(400 * (i + 1));
        }
      }
    }
    throw lastErr;
  }

  async stat(p, opts = {}) {
    const useCache = opts.cache !== false;
    const c = this.statCache.get(p);
    if (useCache && c && Date.now() - c.t < this.statTtl) return c.value;
    const st = await this.retry(() => fsp.stat(p), 'stat ' + p);
    const value = {
      isDir: st.isDirectory(),
      isFile: st.isFile(),
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
      birthtimeMs: Math.round(st.birthtimeMs || st.ctimeMs || 0),
    };
    this.statCache.set(p, { t: Date.now(), value });
    return value;
  }

  /** 返回目录项，已过滤系统垃圾文件 */
  async readdir(dir, opts = {}) {
    const st = await this.stat(dir);
    if (!st.isDir) throw Object.assign(new Error('不是目录: ' + dir), { code: 'ENOTDIR' });
    const names = await this.retry(() => fsp.readdir(dir, { withFileTypes: true }), 'readdir ' + dir);
    const out = [];
    for (const d of names) {
      const name = d.name;
      if (isJunkName(name)) continue;
      let isDir = d.isDirectory();
      let isFile = d.isFile();
      let size = 0;
      let mtimeMs = 0;
      if (d.isSymbolicLink()) {
        if (!this.cfg.scan.followSymlinks) continue;
        try {
          const s = await fsp.stat(path.join(dir, name));
          isDir = s.isDirectory(); isFile = s.isFile(); size = s.size; mtimeMs = Math.round(s.mtimeMs);
        } catch { continue; }
      }
      // 不在这里对每个文件 stat：云盘上每个 stat 都是一次网络请求，
      // 图片/视频的大小与时间由真正需要它们的环节按需取（缓存层有 TTL，重复扫描时零请求）。
      out.push({ name, path: path.join(dir, name), isDir, isFile, size, mtimeMs });
    }
    out.sort((a, b) => (Number(b.isDir) - Number(a.isDir)) || a.name.localeCompare(b.name, 'zh-CN'));
    return out;
  }

  async readText(p, maxBytes = 2 * 1024 * 1024) {
    const buf = await this.readBuffer(p, maxBytes);
    return decodeText(buf);
  }

  async readBuffer(p, maxBytes = 2 * 1024 * 1024) {
    const st = await this.stat(p);
    if (!st.isFile) throw Object.assign(new Error('不是文件: ' + p), { code: 'EISDIR' });
    const limit = Math.max(0, Math.min(Number(maxBytes) || 0, st.size || 0));
    return this.retry(async () => {
      const fh = await fsp.open(p, 'r');
      try {
        const buf = Buffer.allocUnsafe(limit);
        const { bytesRead } = await fh.read(buf, 0, limit, 0);
        return buf.subarray(0, bytesRead);
      } finally {
        await fh.close().catch(() => {});
      }
    }, 'read ' + p);
  }

  /** 复制文件到本地缓存（云盘时流式复制，带空闲超时） */
  async copyToLocal(src, dest) {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = dest + '.part-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
    await this.retry(async () => {
      // 先在同一个卷内写临时文件，成功后原子替换，避免半截缓存被当成有效文件
      await this.streamCopy(src, tmp);
    }, 'copy ' + src);
    await fsp.rename(tmp, dest).catch(async (e) => {
      try { await fsp.unlink(dest); } catch { /* ignore */ }
      if (e.code === 'EEXIST' || e.code === 'EPERM') return fsp.rename(tmp, dest);
      throw e;
    });
    return dest;
  }

  streamCopy(src, dest) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const rs = fs.createReadStream(src, { highWaterMark: 1024 * 1024 });
      const ws = fs.createWriteStream(dest);
      const idle = setTimeout(() => {
        if (settled) return;
        settled = true;
        rs.destroy(); ws.destroy();
        reject(Object.assign(new Error('复制超时: ' + src), { code: 'ETIMEDOUT' }));
      }, Math.max(this.timeoutMs, 60000));
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(idle);
        if (err) reject(err); else resolve();
      };
      rs.on('error', done);
      ws.on('error', done);
      ws.on('finish', () => done(null));
      rs.on('data', () => { if (idle.refresh) idle.refresh(); });
      rs.pipe(ws);
    });
  }

  async unlinkQuiet(p) {
    try { await fsp.unlink(p); return true; } catch { return false; }
  }

  async rmQuiet(p) {
    try { await fsp.rm(p, { recursive: true, force: true }); return true; } catch { return false; }
  }
}

module.exports = { Fsx, decodeText };
