'use strict';
/**
 * 字幕：外挂字幕（srt/ass/ssa/vtt/sub）与内封字幕轨，统一转成 WebVTT 给浏览器。
 * 云盘字幕按需复制到缓存目录，避免每次播放都去网盘拉一遍。
 *
 * 外挂字幕现在会扫描视频目录 + 常见的字幕子目录（Subs/Subtitles/字幕），
 * 兼容语言后缀、SxxExx 命名与云盘挂载，不再只认顶层且必须以 baseName 开头的文件。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { spawn } = require('node:child_process');
const { isSubtitle, extOf, sha1 } = require('./util');
const { SubtitleLibrary } = require('./subtitle-library');

const SUB_DIR_RE = /^(subs?|subtitles?|字幕|字幕文件|subtitle[s]?)$/i;
const LIST_TTL_MS = 20 * 1000;
const MAX_LIST = 60;
const FFMPEG_SUBTITLE_TIMEOUT_MS = 60 * 1000;

class Subtitles {
  constructor(cfg, log, fsx, cache, prober) {
    this.cfg = cfg;
    this.log = log;
    this.fsx = fsx;
    this.cache = cache;
    this.prober = prober;
    this.library = new SubtitleLibrary(cfg, log, fsx, cache);
    this._listCache = new Map(); // item.id -> {at, list}
  }

  invalidate(itemId) {
    if (!itemId) this._listCache.clear();
    else this._listCache.delete(itemId);
  }

  async _collect(dir, depth, relPrefix, out, seen, opts = {}) {
    if (depth > 2 || out.length >= MAX_LIST * 3) return;
    let entries;
    try { entries = await this.fsx.readdir(dir); } catch { return; }
    for (const ent of entries) {
      if (!ent.isFile || !isSubtitle(ent.name)) {
        if (ent.isDir && depth < 2 && SUB_DIR_RE.test(ent.name)) {
          const sub = relPrefix ? relPrefix + '/' + ent.name : ent.name;
          await this._collect(ent.path, depth + 1, sub, out, seen, opts);
        }
        continue;
      }
      // 云盘缓存里的 12 位 hash.vtt 是程序生成的 WebVTT，不作为用户字幕候选。
      if (opts.skipGeneratedVtt && !relPrefix && /^[0-9a-f]{12}\.vtt$/i.test(ent.name)) continue;
      if (out.length >= MAX_LIST * 3) return;
      const rel = relPrefix ? relPrefix + '/' + ent.name : ent.name;
      const key = rel.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const st = await this.fsx.stat(ent.path).catch(() => null);
      out.push({ name: ent.name, rel, path: ent.path, size: st ? st.size : 0 });
    }
  }

  async _scanItem(item) {
    const roots = [];
    if (item.sourceDir) roots.push({ dir: item.sourceDir, rel: '', deep: true });
    // 剧集：有些媒体把字幕统一放在剧集根目录的 Subs/ 下
    if (item.type === 'episode' && item.sourceDir) {
      const parent = path.dirname(item.sourceDir);
      if (parent && parent !== item.sourceDir) roots.push({ dir: parent, rel: '..', deep: false });
    }
    const out = [];
    const seen = new Set();
    for (const root of roots) {
      if (root.deep) {
        await this._collect(root.dir, 0, '', out, seen);
      } else {
        let entries = [];
        try { entries = await this.fsx.readdir(root.dir); } catch { entries = []; }
        for (const ent of entries) {
          if (!ent.isDir || !SUB_DIR_RE.test(ent.name)) continue;
          await this._collect(ent.path, 1, ent.name, out, seen);
        }
      }
    }
    // 云盘挂载离线/超时时，仍列出之前缓存到本地的外挂字幕，避免字幕菜单变空。
    if (item.libKind === 'cloud') {
      const cachedDir = path.join(this.cache.itemDir(item.libId, item.id), 'subs');
      await this._collect(cachedDir, 0, '', out, seen, { skipGeneratedVtt: true });
    }
    return out;
  }

  _matchScore(item, file) {
    const base = norm(item.baseName || '');
    const n = norm(file.rel);
    let score = 0;
    if (item.type === 'episode' && item.season != null && item.episode != null) {
      const tag = `s${String(item.season).padStart(2, '0')}e${String(item.episode).padStart(2, '0')}`;
      const explicit = n.match(/s(\d{1,2})e(\d{1,3})/);
      if (explicit) {
        const candS = Number(explicit[1]);
        const candE = Number(explicit[2]);
        if (candS !== Number(item.season) || candE !== Number(item.episode)) return -1; // 明确是别的集
      }
      if (n.includes(tag)) score += 14;
      const eTag = `e${String(item.episode).padStart(2, '0')}`;
      if (n.includes(eTag)) score += 3;
    }
    if (base && n.includes(base)) score += 12;
    if (item.type === 'movie' && item.year && n.includes(String(item.year))) score += 2;
    const titleTokens = tokensOf(item.title || item.baseName || '');
    if (titleTokens.length) {
      const hit = titleTokens.filter((t) => n.includes(norm(t))).length;
      score += (hit / titleTokens.length) * 4;
    }
    if (SUB_DIR_RE.test(file.rel.split('/')[0] || '')) score += 1;
    return score;
  }

  /** 列出外挂字幕（带语言猜测）；refresh=true 时强制重新扫描 */
  async list(item, opts = {}) {
    if (!item || !item.sourceDir) return [];
    const cached = this._listCache.get(item.id);
    if (!opts.refresh && cached && Date.now() - cached.at < LIST_TTL_MS) return cached.list;
    const files = await this._scanItem(item);
    const scored = files.map((f) => ({ ...f, score: this._matchScore(item, f) }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'zh-CN'));
    const matched = scored.filter((f) => f.score >= 5);
    // 专门的字幕目录里若没有严格匹配，也把候选放出来让用户自选，避免「读不到字幕」
    const inSubDir = scored.filter((f) => SUB_DIR_RE.test(f.rel.split('/')[0] || ''));
    const pool = matched.length ? matched : (inSubDir.length ? inSubDir : scored).slice(0, 20);
    const list = pool.slice(0, MAX_LIST).map((f, i) => {
      const lang = guessLang(f.name);
      return {
        index: i,
        name: f.name,
        rel: f.rel,
        lang: lang.code,
        label: lang.label + (f.score >= 5 ? '' : '（相似）'),
        url: `/api/subtitle/${encodeURIComponent(item.id)}/${i}.vtt`,
      };
    });
    this._listCache.set(item.id, { at: Date.now(), list });
    return list;
  }

  async _toVtt(item, src, cacheKey) {
    const vtt = path.join(this.cache.itemDir(item.libId, item.id), 'subs', sha1(cacheKey).slice(0, 12) + '.vtt');
    if (await exists(vtt)) return vtt;
    let ok = false;
    if (this.cfg.ffmpeg) ok = await this.convertWithFfmpeg(src, vtt);
    if (!ok) {
      const text = await this.fsx.readText(src, 8 * 1024 * 1024).catch(() => '');
      if (!text) return null;
      await fsp.mkdir(path.dirname(vtt), { recursive: true });
      await fsp.writeFile(vtt, srtToVtt(text), 'utf8');
    }
    return vtt;
  }

  async serveExternal(req, res, item, index) {
    const list = await this.list(item);
    const sub = list[Number(index)];
    if (!sub) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('字幕不存在');
    }
    let src;
    if (item.libKind === 'cloud') {
      const cached = await this.cache.cacheSubtitle(item, sub.rel);
      src = cached || path.join(item.sourceDir, sub.rel);
    } else {
      src = path.join(item.sourceDir, sub.rel);
    }
    const vtt = await this._toVtt(item, src, 'ext:' + sub.rel).catch(() => null);
    if (!vtt) { res.writeHead(500); return res.end('字幕转换失败'); }
    return sendVtt(res, vtt);
  }

  async serveLibrary(req, res, item, file) {
    const name = String(file || '').replace(/\.vtt$/i, '');
    let src;
    try { src = this.library.resolveLibraryFile(name); } catch (e) { res.writeHead(400); return res.end(e.message); }
    if (!(await exists(src))) { res.writeHead(404); return res.end('字幕不存在'); }
    const vtt = await this._toVtt(item, src, 'lib:' + name).catch(() => null);
    if (!vtt) { res.writeHead(500); return res.end('字幕转换失败'); }
    return sendVtt(res, vtt);
  }

  async serveEmbedded(req, res, item, streamIndex) {
    const out = path.join(this.cache.itemDir(item.libId, item.id), 'subs', `embedded-${streamIndex}.vtt`);
    if (!(await exists(out))) {
      if (!this.cfg.ffmpeg) { res.writeHead(500); return res.end('需要 ffmpeg 提取内封字幕'); }
      await fsp.mkdir(path.dirname(out), { recursive: true });
      const ok = await new Promise((resolve) => {
        let done = false;
        const child = spawn(this.cfg.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', item.path,
          '-map', `0:${streamIndex}`, '-c:s', 'webvtt', out], { windowsHide: true });
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve(false);
        }, FFMPEG_SUBTITLE_TIMEOUT_MS);
        child.on('error', () => { if (!done) { done = true; clearTimeout(timer); resolve(false); } });
        child.on('close', (code) => { if (!done) { done = true; clearTimeout(timer); resolve(code === 0); } });
      });
      if (!ok) {
        await fsp.unlink(out).catch(() => {});
        res.writeHead(500); return res.end('内封字幕提取失败');
      }
    }
    return sendVtt(res, out);
  }

  convertWithFfmpeg(src, dest) {
    return new Promise((resolve) => {
      let done = false;
      const child = spawn(this.cfg.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-c:s', 'webvtt', dest], { windowsHide: true });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve(false);
      }, FFMPEG_SUBTITLE_TIMEOUT_MS);
      child.on('error', () => { if (!done) { done = true; clearTimeout(timer); resolve(false); } });
      child.on('close', (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(code === 0 && fs.existsSync(dest));
      });
    });
  }

  /** 在线搜索：本地字幕库 + 已启用的在线源 */
  async search(item, query, opts = {}) {
    return this.library.search(item, query, opts);
  }

  /** 把登记过的在线候选下载到字幕库，并返回可直接播放的字幕条目 */
  async applyCandidate(item, candidateId) {
    const c = this.library.candidate(candidateId);
    if (!c) throw new Error('字幕候选已失效，请重新搜索');
    const saved = await this.library.saveDownload(item, c);
    return {
      name: saved.name,
      rel: saved.file,
      lang: saved.lang,
      label: saved.language + ' · ' + saved.providerName,
      url: `/api/subtitle-library/${encodeURIComponent(item.id)}/${encodeURIComponent(saved.file)}.vtt`,
      provider: saved.provider,
      size: saved.size,
    };
  }

  librarySettings() { return this.library.publicSettings(); }
  libraryStatus() { return this.library.status(); }
  testLibrarySources() { return this.library.testSources(); }
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s._\-()[\]{}【】「」·,，:：;；'’"!?！？]+/g, '')
    .replace(/第(\d+)集/g, 'e$1');
}

function tokensOf(s) {
  return String(s || '').toLowerCase()
    .split(/[\s._\-()[\]{}【】「」·,，:：;；/\\'’"!?！？]+/)
    .filter((t) => t.length >= 2 && !/^(the|and|a|an|of|to|in|on|for|with|season|episode|complete|bluray|webrip|web|dl|hdrip|1080p|720p|2160p|4k|x264|x265|h264|h265|hevc|aac|dts|remux)$/i.test(t));
}

function guessLang(name) {
  const raw = String(name).toLowerCase().replace(/\.(srt|ass|ssa|vtt|sub|idx)$/i, '');
  const tokens = raw.split(/[^a-z0-9\u4e00-\u9fa5]+/).filter(Boolean);
  for (const token of tokens) {
    if (['chs', 'sc', 'zh', 'zh-cn', 'zh-hans', 'zhhans', 'chi', 'zho', 'cn', 'gb', 'gbk', '简体', '简中', '中文'].includes(token)) return { code: 'zh-CN', label: '简体中文' };
    if (['cht', 'tc', 'zh-tw', 'zh-hant', 'zhtw', 'big5', '繁体', '繁中'].includes(token)) return { code: 'zh-TW', label: '繁體中文' };
    if (['en', 'eng', 'english', '英文', '英语'].includes(token)) return { code: 'en', label: 'English' };
    if (['ja', 'jp', 'jpn', 'japanese', '日语', '日文'].includes(token)) return { code: 'ja', label: '日本語' };
    if (['ko', 'kr', 'kor', 'korean', '韩语', '韩文'].includes(token)) return { code: 'ko', label: '한국어' };
    if (['fr', 'fre', 'fra', 'french', '法语'].includes(token)) return { code: 'fr', label: 'Français' };
    if (['de', 'ger', 'deu', 'german', '德语'].includes(token)) return { code: 'de', label: 'Deutsch' };
    if (['es', 'spa', 'spanish', '西班牙语'].includes(token)) return { code: 'es', label: 'Español' };
    if (['ru', 'rus', 'russian', '俄语'].includes(token)) return { code: 'ru', label: 'Русский' };
  }
  if (/[\u4e00-\u9fa5]/.test(raw)) return { code: 'zh-CN', label: '简体中文' };
  return { code: 'und', label: '字幕' };
}

/** SRT / ASS 文本转 VTT（ffmpeg 不可用时的兜底） */
function srtToVtt(text) {
  let t = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/\[Script Info\]/i.test(t) || /\[Events\]/i.test(t)) return assToVtt(t);
  const blocks = t.split(/\n{2,}/);
  const out = ['WEBVTT', ''];
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '');
    if (lines.length < 2) continue;
    const idx = /^\d+$/.test(lines[0].trim()) ? 1 : 0;
    const time = lines[idx];
    if (!time || !time.includes('-->')) continue;
    const fixed = time.trim()
      .replace(/,/g, '.')
      .replace(/^(\d{1,2}):(\d{2}):(\d{2})/, (m, h, mm, ss) => String(Number(h)).padStart(2, '0') + ':' + mm + ':' + ss);
    out.push(fixed);
    out.push(lines.slice(idx + 1).join('\n'));
    out.push('');
  }
  return out.join('\n');
}

function assToVtt(text) {
  const out = ['WEBVTT', ''];
  const lines = String(text).split('\n');
  let inEvents = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[Events\]/i.test(trimmed)) { inEvents = true; continue; }
    if (/^\[/.test(trimmed)) { inEvents = /^\[Events\]/i.test(trimmed); continue; }
    if (!inEvents) continue;
    if (!/^Dialogue:/i.test(trimmed)) continue;
    const parts = trimmed.slice(9).split(',');
    if (parts.length < 10) continue;
    const start = assTime(parts[1]);
    const end = assTime(parts[2]);
    const body = parts.slice(9).join(',')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/gi, '\n')
      .replace(/\\h/gi, ' ')
      .trim();
    if (!body) continue;
    out.push(`${start} --> ${end}`);
    out.push(body);
    out.push('');
  }
  return out.join('\n');
}

function assTime(t) {
  const m = /^(\d+):(\d{2}):(\d{2})[.:](\d{1,2})$/.exec(String(t).trim());
  if (!m) return '00:00:00.000';
  return `${String(m[1]).padStart(2, '0')}:${m[2]}:${m[3]}.${String(m[4]).padEnd(3, '0').slice(0, 3)}`;
}

async function sendVtt(res, file) {
  const body = await fsp.readFile(file, 'utf8').catch(() => null);
  if (body === null) { res.writeHead(404); return res.end('字幕不存在'); }
  res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
  res.end(body.startsWith('WEBVTT') ? body : 'WEBVTT\n\n' + body);
}

async function exists(p) { try { await fsp.access(p); return true; } catch { return false; } }

module.exports = { Subtitles, srtToVtt, assToVtt, guessLang };
