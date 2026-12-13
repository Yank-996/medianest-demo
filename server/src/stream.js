'use strict';
/**
 * 播放引擎。
 *
 * 两条路径：
 *  1) 直连播放（direct）：浏览器原生支持的容器/编码，用 HTTP Range 直接把原文件喂给 <video>，
 *     可以秒开、原生拖动进度条，不消耗 CPU。
 *  2) 实时转封装/转码（stream）：mkv/avi/rmvb/hevc 等浏览器不认的格式，
 *     用 ffmpeg 输出 fragmented MP4（frag_keyframe+empty_moov）通过管道推给浏览器。
 *     快进通过 ?t=秒 重新开流实现（seekRestart），延迟低、无需 HLS 切片。
 *
 * 音频同理：不支持的格式转成 mp3 流。
 */
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { extOf, isVideo, isAudio } = require('./util');

class Streamer {
  constructor(cfg, log, prober) {
    this.cfg = cfg;
    this.log = log;
    this.prober = prober;
    this.active = new Map(); // id -> count
    this.totalActive = 0;
    this.children = new Set(); // 正在运行的 ffmpeg，用于服务停止/重启时强制回收
  }

  /** 决定播放策略：默认始终直连原文件，转码只能由用户在网络质量菜单中手动选择 */
  async decide(item, opts = {}) {
    const ext = extOf(item.path);
    const probe = opts.probe || await this.prober.probe(item.path, { size: item.size, mtimeMs: item.mtimeMs }).catch(() => null);
    const browserOk = canBrowserPlay(probe, ext);
    const audioOnly = !!(probe && probe.ok && probe.audioOnly) || (!isVideo(ext) && isAudio(ext));
    const autoTranscode = needsAutoTranscode(probe, audioOnly);
    const hdr = !!(probe && probe.video && probe.video.hdr);
    return {
      mode: autoTranscode ? 'transcode' : 'direct',
      autoTranscode,
      hdr,
      directSupported: browserOk,
      directUrl: `/media/direct/${encodeURIComponent(item.id)}`,
      streamUrl: `/media/stream/${encodeURIComponent(item.id)}`,
      ext,
      audioOnly,
      duration: probe && probe.duration ? probe.duration : (item.tech && item.tech.durationSeconds) || (item.runtimeMin ? item.runtimeMin * 60 : null),
      video: probe && probe.video ? probe.video : null,
      audio: probe && probe.audio ? probe.audio : [],
      subtitles: probe && probe.subtitles ? probe.subtitles : [],
      qualities: qualityOptions(probe, audioOnly),
      probeOk: !!(probe && probe.ok),
      reason: autoTranscode
        ? (hdr
          ? '检测到 HDR 视频，已自动切换为实时转码并做 HDR→SDR 色调映射'
          : '浏览器无法直接解码该视频编码（如 HEVC/H.265）或不支持的音轨，已自动切换为实时转码')
        : browserOk
          ? '默认直连原文件，不转码'
          : '默认直连原文件；浏览器不支持该编码/容器时，请在“网络质量”中手动选择分辨率',
      seekRestart: this.cfg.playback.seekRestart !== false,
      maxHeight: this.cfg.playback.maxTranscodeHeight || 1080,
    };
  }

  /** 直连：带 Range 的原文件响应 */
  async serveDirect(req, res, item) {
    const file = item.path;
    let st;
    try { st = await fs.promises.stat(file); } catch (e) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: '文件不存在或云盘离线', code: 'ENOENT' }));
    }
    if (!st.isFile()) {
      res.writeHead(404); return res.end();
    }
    const total = st.size;
    const type = mimeOf(item.path);
    const range = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Last-Modified', new Date(st.mtimeMs).toUTCString());

    if (!range) {
      res.writeHead(200, { 'Content-Length': total });
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(file);
      stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
      req.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
      return stream.pipe(res);
    }

    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    let start = m[1] === '' ? null : Number(m[1]);
    let end = m[2] === '' ? null : Number(m[2]);
    if (start === null) { start = Math.max(0, total - (end || 0)); end = total - 1; }
    if (end === null || end >= total) end = total - 1;
    if (start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    const len = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': len,
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    req.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
    stream.pipe(res);
  }

  /**
   * 转封装/转码流
   * @param {object} opts {t: 起始秒, mode: 'remux'|'transcode', height: 目标高度, bitrate: 目标码率, audio: 音轨绝对索引}
   */
  async serveStream(req, res, item, opts = {}) {
    if (!this.cfg.ffmpeg) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: '服务器未找到 ffmpeg，无法播放该格式' }));
    }
    const decide = await this.decide(item, opts);
    const mode = opts.mode === 'direct' ? 'direct' : (opts.mode === 'remux' ? 'remux' : 'transcode');
    if (mode === 'direct') return this.serveDirect(req, res, item);
    const maxTranscodes = Number((this.cfg.playback && this.cfg.playback.maxTranscodes) || 3);
    if (this.totalActive >= maxTranscodes) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '5' });
      return res.end(JSON.stringify({ error: '当前转码任务已满，请稍后重试或切换直连' }));
    }

    const t = Math.max(0, Number(opts.t) || 0);
    const ext = extOf(item.path);
    const audioOnly = decide.audioOnly || (!isVideo(ext) && isAudio(ext));
    const probe = await this.prober.probe(item.path, { size: item.size, mtimeMs: item.mtimeMs }).catch(() => null);

    const args = ['-hide_banner', '-loglevel', 'warning', '-nostdin'];
    if (t > 0) args.push('-ss', String(Math.floor(t * 1000) / 1000));
    args.push('-i', item.path);
    args.push('-map_metadata', '-1');

    // 音轨用 ffprobe 的绝对流索引（例如 0:2），而不是音频序号；
    // 这样前端切换时传入同一份 audio.index 即可准确映射。
    const requestedAudio = Number.isInteger(opts.audio) ? opts.audio : null;
    const audioList = probe && Array.isArray(probe.audio) ? probe.audio : [];
    const selectedAudio = requestedAudio !== null
      ? audioList.find((a) => a.index === requestedAudio)
      : audioList[0];
    const audioIdx = selectedAudio ? selectedAudio.index : null;

    if (audioOnly) {
      args.push('-vn', '-map', audioIdx !== null ? `0:${audioIdx}` : '0:a:0?');
      args.push('-c:a', 'libmp3lame', '-b:a', this.cfg.playback.audioBitrate || '192k', '-ac', '2');
      args.push('-f', 'mp3', 'pipe:1');
    } else {
      args.push('-map', '0:v:0');
      if (audioIdx !== null) args.push('-map', `0:${audioIdx}`);
      else args.push('-map', '0:a:0?');

      const vcodec = probe && probe.video ? probe.video.codec : '';
      const canCopyVideo = mode === 'remux' && isCopyableVideo(vcodec);
      if (canCopyVideo) {
        args.push('-c:v', 'copy');
      } else {
        const sourceH = probe && probe.video ? Number(probe.video.height) || 0 : 0;
        const requestedH = clampInt(opts.height, 144, 2160) || clampInt(this.cfg.playback.maxTranscodeHeight, 144, 2160) || 1080;
        const targetH = sourceH && requestedH > sourceH ? sourceH : requestedH;
        const filter = buildVideoFilter(probe, targetH);
        if (filter) args.push('-vf', filter);
        args.push('-c:v', 'libx264', '-preset', this.cfg.playback.transcodePreset || 'veryfast',
          '-pix_fmt', 'yuv420p', '-profile:v', 'high');
        if (probe && probe.video && probe.video.hdr) {
          args.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv');
        }
        const vb = normalizeBitrate(opts.bitrate || this.cfg.playback.videoBitrate, 0);
        if (vb) {
          args.push('-b:v', String(vb), '-maxrate', String(vb), '-bufsize', String(Math.max(vb * 2, 1 * 1024 * 1024)));
        } else {
          args.push('-crf', String(this.cfg.playback.transcodeCrf || 23));
        }
      }
      // 音轨：当前选中的是 aac/mp3 且视频可转封装时直接 copy，否则统一转 aac
      const acodec = selectedAudio ? selectedAudio.codec : '';
      if (canCopyVideo && audioIdx !== null && ['aac', 'mp3'].includes(acodec)) {
        args.push('-c:a', 'copy');
      } else {
        args.push('-c:a', 'aac', '-b:a', this.cfg.playback.audioBitrate || '160k', '-ac', '2');
      }
      args.push('-movflags', '+frag_keyframe+empty_moov+default_base_moof+faststart');
      args.push('-f', 'mp4', 'pipe:1');
    }

    this.log.debug('ffmpeg', args.join(' '));
    this._count(item.id, +1);
    let child;
    try {
      child = spawn(this.cfg.ffmpeg, args, { windowsHide: true });
    } catch (e) {
      this._count(item.id, -1);
      this.log.warn('ffmpeg 启动失败', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: '转码进程启动失败' }));
    }
    this.children.add(child);
    let stderr = '';
    let finished = false;
    const cleanup = () => {
      if (finished) return;
      finished = true;
      this._count(item.id, -1);
      this.children.delete(child);
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };

    res.writeHead(200, {
      'Content-Type': audioOnly ? 'audio/mpeg' : 'video/mp4',
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'none',
      'X-Accel-Buffering': 'no',
    });
    child.stdout.pipe(res);
    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 6000) stderr = stderr.slice(-3000);
    });
    child.on('error', (e) => {
      stderr += e.message;
      this.log.warn('ffmpeg 启动失败', e.message);
      cleanup();
      try { res.destroy(); } catch { /* ignore */ }
    });
    child.on('close', (code) => {
      if (!finished) {
        finished = true;
        this._count(item.id, -1);
      }
      this.children.delete(child);
      if (code !== 0 && code !== null) this.log.debug('ffmpeg 结束', code, stderr.slice(-500));
      try { res.end(); } catch { /* ignore */ }
    });
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  _count(id, delta) {
    const n = (this.active.get(id) || 0) + delta;
    this.totalActive = Math.max(0, (this.totalActive || 0) + delta);
    if (n <= 0) this.active.delete(id); else this.active.set(id, n);
  }

  /** 服务停止/重启时主动杀掉所有转码子进程，避免 Windows 上留下孤儿 ffmpeg。 */
  shutdown() {
    for (const child of [...this.children]) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    this.children.clear();
    this.active.clear();
    this.totalActive = 0;
  }

  activeCount(id) { return this.active.get(id) || 0; }
}

function isCopyableVideo(codec) {
  // 转封装只能 copy 浏览器普遍支持的编码；hevc/av1 需要看客户端能力，这里保守处理
  return ['h264'].includes(String(codec || '').toLowerCase());
}

/**
 * HDR 10bit/HLG 直接转成 yuv420p 会变成灰暗、发白或过饱和；转码前先线性化、
 * 色调映射到 BT.709，再交给 x264。非 HDR 只做缩放。
 */
function buildVideoFilter(probe, targetH) {
  const sourceH = probe && probe.video ? Number(probe.video.height) || 0 : 0;
  const hdr = !!(probe && probe.video && probe.video.hdr);
  const needScale = !!(sourceH && targetH && sourceH > targetH);
  const filters = [];
  if (hdr) {
    if (needScale) filters.push(`scale=-2:${targetH}:flags=lanczos`);
    filters.push('zscale=t=linear:npl=100');
    filters.push('format=gbrpf32le');
    filters.push('zscale=p=bt709');
    filters.push('tonemap=tonemap=hable:desat=0.5');
    filters.push('zscale=t=bt709:m=bt709:r=tv');
    filters.push('format=yuv420p');
  } else if (needScale) {
    filters.push(`scale=-2:${targetH}`);
  }
  return filters.join(',');
}

/** 网络质量菜单：第一项永远是原文件直连，其余仅在用户手动选择时转码 */
function qualityOptions(probe, audioOnly) {
  const sourceH = probe && probe.video ? Number(probe.video.height) || 0 : 0;
  const direct = { key: 'direct', label: '媒体源直接传输', mode: 'direct', height: sourceH || null, bitrate: null };
  if (audioOnly) return [direct];
  return [
    direct,
    { key: '1080p-uhd', label: '1080P【超清】', mode: 'transcode', height: 1080, bitrate: 12000000 },
    { key: '1080p-fhd', label: '1080P【高清】', mode: 'transcode', height: 1080, bitrate: 8000000 },
    { key: '1080p-sd', label: '1080P【标清】', mode: 'transcode', height: 1080, bitrate: 4000000 },
    { key: '1080p-smooth', label: '1080P【流畅】', mode: 'transcode', height: 1080, bitrate: 2000000 },
    { key: '720p', label: '720P【清晰】', mode: 'transcode', height: 720, bitrate: 3000000 },
    { key: '480p', label: '480P【流畅】', mode: 'transcode', height: 480, bitrate: 1500000 },
    { key: '240p', label: '240P【极速】', mode: 'transcode', height: 240, bitrate: 700000 },
    { key: 'auto', label: '自动', mode: 'transcode', height: 1080, bitrate: 6000000 },
  ];
}

function clampInt(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeBitrate(v, fallback) {
  if (Number.isFinite(Number(v)) && Number(v) > 0) return Math.round(Number(v));
  const m = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(String(v || '').trim());
  if (!m) return fallback;
  const n = Number(m[1]) * (m[2].toLowerCase() === 'm' ? 1024 * 1024 : m[2].toLowerCase() === 'k' ? 1024 : 1);
  return n > 0 ? Math.round(n) : fallback;
}

/**
 * 只针对“浏览器确实解不了”的编码/音轨自动转码，容器不支持仍保持默认直连，
 * 避免改变 mkv 等已有播放策略。HEVC/H.265 是最常见的黑屏原因。
 */
function needsAutoTranscode(probe, audioOnly) {
  if (audioOnly || !probe || !probe.ok) return false;
  const v = probe.video;
  if (!v) return false;
  const a = (probe.audio || [])[0];
  const vOk = ['h264', 'vp8', 'vp9', 'av1'].includes(String(v.codec).toLowerCase());
  const aOk = !a || ['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le'].includes(String(a.codec).toLowerCase());
  return !vOk || !aOk || !!v.hdr;
}

function canBrowserPlay(probe, ext) {
  if (!probe || !probe.ok) {
    return ['.mp4', '.m4v', '.mov', '.webm', '.mp3', '.m4a', '.ogg', '.flac', '.wav'].includes(ext);
  }
  if (probe.audioOnly) {
    return ['.mp3', '.m4a', '.aac', '.ogg', '.opus', '.flac', '.wav'].includes(ext)
      && ['mp3', 'aac', 'opus', 'vorbis', 'flac', 'pcm_s16le'].includes((probe.audio[0] || {}).codec);
  }
  const v = probe.video;
  const a = (probe.audio || [])[0];
  if (!v) return false;
  const vOk = ['h264', 'vp8', 'vp9', 'av1'].includes(String(v.codec).toLowerCase());
  const aOk = !a || ['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le'].includes(String(a.codec).toLowerCase());
  const cOk = ['.mp4', '.m4v', '.mov', '.webm'].includes(ext);
  return vOk && aOk && cOk && !v.hdr;
}

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t',
  '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv', '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.ape': 'audio/x-ape',
};
function mimeOf(p) { return MIME[extOf(p)] || 'application/octet-stream'; }

module.exports = { Streamer, canBrowserPlay, mimeOf, qualityOptions, buildVideoFilter };
