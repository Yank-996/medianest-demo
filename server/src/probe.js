'use strict';
/**
 * 媒体探测（ffprobe）：拿到时长、编码、音轨、字幕轨，用于决定直连播放还是转封装/转码。
 * 结果按 文件路径+大小+修改时间 缓存，避免每次播放都启动 ffprobe。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ensureDir, readJson, writeJson, sha1 } = require('./util');

// ffprobe 结果只是加速播放决策，不应无限驻留内存；磁盘缓存仍然保留。
const MEM_CACHE_MAX = 2000;
// 探测结果结构版本：新增音乐标签后递增，令旧缓存失效并重新读取一次标签。
const PROBE_SCHEMA = 2;

function run(cmd, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const child = spawn(cmd, args, { windowsHide: true });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve({ code: -1, stdout: out, stderr: err, timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: err + '\n' + e.message });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
  });
}

class Prober {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.dir = path.join(cfg.dataDir, 'probe');
    this.mem = new Map();
    ensureDir(this.dir);
    this.inflight = new Map();
  }

  _remember(key, data) {
    // 保持 Map 的插入顺序，超出上限时淘汰最早的结果（LRU 的轻量近似）。
    this.mem.delete(key);
    this.mem.set(key, data);
    while (this.mem.size > MEM_CACHE_MAX) this.mem.delete(this.mem.keys().next().value);
  }

  cacheFile(p) {
    return path.join(this.dir, sha1(p).slice(0, 24) + '.json');
  }

  /** 只读内存/磁盘缓存，不启动 ffprobe；详情页首屏用它避免为了音轨字幕卡住数秒。 */
  async peek(file, st) {
    if (!this.cfg.ffprobe || !file) return null;
    const key = file + '|' + (st ? st.size : '') + '|' + (st ? st.mtimeMs : '') + '|p' + PROBE_SCHEMA;
    if (this.mem.has(key)) return this.mem.get(key);
    const saved = await readJson(this.cacheFile(file), null).catch(() => null);
    if (saved && saved.key === key && saved.data) {
      this._remember(key, saved.data);
      return saved.data;
    }
    return null;
  }

  async probe(file, st) {
    if (!this.cfg.ffprobe) {
      return { ok: false, reason: 'ffprobe 不可用', duration: null };
    }
    const key = file + '|' + (st ? st.size : '') + '|' + (st ? st.mtimeMs : '') + '|p' + PROBE_SCHEMA;
    if (this.mem.has(key)) return this.mem.get(key);
    if (this.inflight.has(key)) return this.inflight.get(key);

    const promise = (async () => {
      const saved = await readJson(this.cacheFile(file), null);
      if (saved && saved.key === key && saved.data) {
        this._remember(key, saved.data);
        return saved.data;
      }
      const args = ['-hide_banner', '-loglevel', 'error', '-print_format', 'json', '-show_format', '-show_streams', file];
      const r = await run(this.cfg.ffprobe, args, 30000);
      if (r.code !== 0 && !r.stdout.trim()) {
        const fail = { ok: false, reason: (r.stderr || 'ffprobe 失败').slice(0, 300), duration: null, file };
        // 失败结果不落盘，避免临时网络错误固化
        return fail;
      }
      let json = {};
      try { json = JSON.parse(r.stdout); } catch { /* ignore */ }
      const data = this.normalize(file, json, st);
      this._remember(key, data);
      await writeJson(this.cacheFile(file), { key, data, updatedAt: Date.now() }).catch(() => {});
      return data;
    })().finally(() => this.inflight.delete(key));

    this.inflight.set(key, promise);
    return promise;
  }

  normalize(file, json, st) {
    const fmt = json.format || {};
    const streams = Array.isArray(json.streams) ? json.streams : [];
    const video = streams.find((s) => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic !== 1);
    const audios = streams.filter((s) => s.codec_type === 'audio');
    const subs = streams.filter((s) => s.codec_type === 'subtitle');
    const duration = Number(fmt.duration) || (video && Number(video.duration)) || null;
    return {
      ok: true,
      file,
      container: String(fmt.format_name || '').split(',')[0],
      duration,
      size: st ? st.size : Number(fmt.size) || null,
      bitrate: Number(fmt.bit_rate) || null,
      video: video ? {
        codec: video.codec_name,
        profile: video.profile,
        width: video.width,
        height: video.height,
        pixFmt: video.pix_fmt,
        fps: video.r_frame_rate ? evalFps(video.r_frame_rate) : null,
        bitrate: Number(video.bit_rate) || null,
        hdr: isHdr(video),
      } : null,
      audio: audios.map((a, i) => ({
        index: a.index,
        codec: a.codec_name,
        channels: a.channels,
        language: (a.tags && (a.tags.language || a.tags.LANGUAGE)) || '',
        title: (a.tags && a.tags.title) || '',
        default: !!(a.disposition && a.disposition.default),
      })),
      subtitles: subs.map((s) => ({
        index: s.index,
        codec: s.codec_name,
        language: (s.tags && (s.tags.language || s.tags.LANGUAGE)) || '',
        title: (s.tags && s.tags.title) || '',
        default: !!(s.disposition && s.disposition.default),
        forced: !!(s.disposition && s.disposition.forced),
      })),
      audioOnly: !video && audios.length > 0,
      // 音乐标签与内嵌歌词：扫描器只在音轨条目上取用，不参与播放决策缓存膨胀。
      tags: normalizeTags(fmt.tags, audios[0] && audios[0].tags),
      sampleRate: audios[0] ? Number(audios[0].sample_rate) || null : null,
      channels: audios[0] ? Number(audios[0].channels) || null : null,
    };
  }
}

function normalizeTags(formatTags, streamTags) {
  const out = {};
  for (const src of [formatTags, streamTags]) {
    if (!src || typeof src !== 'object') continue;
    for (const [k, v] of Object.entries(src)) {
      if (v === null || v === undefined) continue;
      const key = String(k).trim().toLowerCase();
      if (!key || out[key] !== undefined) continue;
      out[key] = typeof v === 'string' ? v : String(v);
    }
  }
  return out;
}

function evalFps(rate) {
  const m = /^(\d+)\/(\d+)$/.exec(String(rate || ''));
  if (!m) return null;
  const n = Number(m[1]); const d = Number(m[2]);
  return d ? Math.round((n / d) * 1000) / 1000 : null;
}
function isHdr(v) {
  const t = (v.color_transfer || '') + '|' + (v.color_primaries || '');
  return /smpte2084|arib-std-b67|bt2020/i.test(t);
}

/** 判断浏览器能否直接播放（决定直连 vs 转码） */
function canDirectPlay(probe, ext) {
  if (!probe || !probe.ok) return ['mp4', 'm4v', 'mov', 'webm'].includes(String(ext || '').replace('.', '')) && !String(ext).includes('mkv');
  const v = probe.video;
  const a = probe.audio && probe.audio[0];
  if (probe.audioOnly) {
    const codec = a ? a.codec : '';
    const containerOk = ['.mp3', '.m4a', '.aac', '.ogg', '.opus', '.flac', '.wav'].includes(ext);
    return containerOk && ['mp3', 'aac', 'opus', 'vorbis', 'flac', 'pcm_s16le'].includes(codec);
  }
  if (!v) return false;
  const vcodecOk = ['h264', 'vp8', 'vp9', 'av1'].includes(v.codec);
  const acodecOk = !a || ['aac', 'mp3', 'opus', 'vorbis', 'flac'].includes(a.codec);
  const containerOk = ['.mp4', '.m4v', '.mov', '.webm', '.ogv'].includes(ext);
  const hdrBad = v.hdr;
  const tooBig = v.width > 4096 || v.height > 2160;
  return vcodecOk && acodecOk && containerOk && !hdrBad && !tooBig;
}

module.exports = { Prober, canDirectPlay, run };
