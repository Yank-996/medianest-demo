'use strict';
/**
 * 图片处理（ffmpeg）：生成影视墙用的缩略图变体、提取主色、抽取视频帧做剧集封面。
 * ffmpeg 不存在时全部降级为“直接用原图”，不影响功能。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ensureDir } = require('./util');

const COLOR_CACHE_MAX = 5000;

function runFfmpeg(ffmpeg, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let err = '';
    let done = false;
    const child = spawn(ffmpeg, args, { windowsHide: true });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve({ ok: false, stderr: err, timedOut: true });
    }, timeoutMs);
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: false, stderr: e.message }); } });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stderr: err.slice(-400) });
    });
  });
}

class Thumbs {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.enabled = !!(cfg.ffmpeg && fs.existsSync(cfg.ffmpeg));
    this.failCount = 0;
    this.colorCache = new Map();
    this.inflight = new Map();
  }

  _dedupe(key, fn) {
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = fn().finally(() => { if (this.inflight.get(key) === p) this.inflight.delete(key); });
    this.inflight.set(key, p);
    return p;
  }

  async resize(src, dest, width, quality = 4) {
    if (!this.enabled) return false;
    return this._dedupe('r|' + dest, () => this._resize(src, dest, width, quality));
  }

  async _resize(src, dest, width, quality = 4) {
    await ensureDir(path.dirname(dest));
    const vf = `scale=${width}:-2:flags=lanczos`;
    const r = await runFfmpeg(this.cfg.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vf', vf, '-q:v', String(quality), '-frames:v', '1', dest]);
    if (!r.ok) this.log.debug('缩略图生成失败', path.basename(src), r.stderr);
    return r.ok;
  }

  /** 取平均色，用于图片加载前的占位背景，避免影视墙闪烁 */
  async averageColor(src) {
    if (!this.enabled) return null;
    if (this.colorCache.has(src)) return this.colorCache.get(src);
    return this._dedupe('c|' + src, () => this._averageColor(src));
  }

  async _averageColor(src) {
    const args = ['-hide_banner', '-loglevel', 'error', '-i', src, '-vf', 'scale=1:1:flags=area,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'];
    const color = await new Promise((resolve) => {
      let buf = Buffer.alloc(0);
      let done = false;
      const child = spawn(this.cfg.ffmpeg, args, { windowsHide: true });
      const timer = setTimeout(() => { if (!done) { done = true; try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(null); } }, 12000);
      child.stdout.on('data', (d) => { buf = Buffer.concat([buf, d]); });
      child.on('error', () => { if (!done) { done = true; clearTimeout(timer); resolve(null); } });
      child.on('close', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (buf.length >= 3) resolve(`rgb(${buf[0]},${buf[1]},${buf[2]})`);
        else resolve(null);
      });
    });
    this.colorCache.delete(src);
    this.colorCache.set(src, color);
    while (this.colorCache.size > COLOR_CACHE_MAX) this.colorCache.delete(this.colorCache.keys().next().value);
    return color;
  }

  /** 从视频抽一帧作为剧集/电影/家庭视频封面（没有 poster 时兜底） */
  async frame(video, dest, atSeconds = 60, width = 480) {
    if (!this.enabled) return false;
    return this._dedupe('f|' + dest, () => this._frame(video, dest, atSeconds, width));
  }

  async _frame(video, dest, atSeconds = 60, width = 480) {
    await ensureDir(path.dirname(dest));
    const t = Math.max(0, Math.round(atSeconds || 0));
    const w = Math.max(160, Math.min(1920, Math.round(Number(width) || 480)));
    const r = await runFfmpeg(this.cfg.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y', '-ss', String(t), '-i', video,
      '-vf', `scale=${w}:-2`, '-frames:v', '1', '-q:v', '5', dest,
    ], 30000);
    return r.ok;
  }
}

module.exports = { Thumbs, runFfmpeg };
