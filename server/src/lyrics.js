'use strict';
/**
 * 歌词服务。
 *
 * 优先级：音轨内嵌歌词（扫描时写入）→ 同目录同名 .lrc → 网易云匹配下载。
 * 所有下载结果缓存在 dataDir/lyrics，不改动用户的音乐目录。
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { ensureDir, readJson, writeJson, cleanTitle } = require('./util');
const { decodeText } = require('./fsx');
const { Net } = require('./net');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const REFERER = 'https://music.163.com/';
const SEARCH_URL = 'https://music.163.com/api/search/get/web';
const LYRIC_URL = 'https://music.163.com/api/song/lyric';
const LRCLIB_SEARCH = 'https://lrclib.net/api/search';
const LRCLIB_UA = 'MediaNest/1.0 (https://github.com/)';

function normName(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, ' ')
    .replace(/\b(feat|ft|featuring|remix|live|version|伴奏|纯音乐|现场版?)\b\.?/gi, ' ')
    .replace(/[\s\-_·•,，.。!！?？'"“”‘’/\\|&+~`@#$%^*=:：;；<>《》]/g, '')
    .trim();
}

function artistNames(song) {
  return (song && (song.artists || song.ar) || []).map((a) => (a && (a.name || (a[0] && a[0].name))) || '').filter(Boolean);
}

function tagSeconds(tag) {
  let body = String(tag || '').trim();
  let frac = 0;
  const dot = body.lastIndexOf('.');
  if (dot >= 0) {
    frac = Number('0' + body.slice(dot)) || 0;
    body = body.slice(0, dot);
  }
  const parts = body.split(':').map(Number);
  if (parts.length >= 3) return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0) + frac;
  if (parts.length === 2) return (parts[0] || 0) * 60 + (parts[1] || 0) + frac;
  return frac;
}

function parseLrc(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  // 同时支持 [mm:ss.xx]、[mm:ss:xx] 和部分内嵌歌词使用的 [h:mm:ss]。
  const timeRe = /\[(\d{1,3}:\d{1,2}(?::\d{1,3})?(?:\.\d{1,3})?)\]/g;
  const lines = [];
  let offset = 0;
  for (const line of raw.split('\n')) {
    const o = /^\[offset:\s*(-?\d+)\]/i.exec(line.trim());
    if (o) { offset = Number(o[1]) / 1000; continue; }
    const times = [];
    let m;
    timeRe.lastIndex = 0;
    while ((m = timeRe.exec(line))) times.push(tagSeconds(m[1]));
    const textPart = line.replace(timeRe, '').trim();
    if (!times.length || !textPart) continue;
    if (/^(ar|ti|al|by|re|ve|length):/i.test(textPart)) continue;
    for (const t of times) lines.push({ time: Math.max(0, t + offset), text: textPart });
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

function hasTimeline(text) {
  return /\[\d{1,3}:\d{1,2}(?::\d{1,3})?(?:\.\d{1,3})?\]/.test(String(text || ''));
}

function hasCjk(text) {
  return /[\u3400-\u9fff]/.test(String(text || ''));
}

function hasKanaOrHangul(text) {
  return /[\u3040-\u30ff\uac00-\ud7af]/.test(String(text || ''));
}

/** 纯中文行：含汉字，且不含假名/韩文。日文、韩文行即使有汉字也不算中文。 */
function isChineseLine(text) {
  const s = String(text || '');
  return hasCjk(s) && !hasKanaOrHangul(s);
}

/** 韩文歌词里夹中文翻译，例如“오늘도 今天也”。日文汉字不能按这个规则判断。 */
function isMixedBilingual(text) {
  const s = String(text || '');
  return hasCjk(s) && /[\uac00-\ud7af]/.test(s);
}

function hasForeign(text) {
  return /[A-Za-z\u3040-\u30ff\uac00-\ud7af]/.test(String(text || ''));
}

function looksLikeCredit(text) {
  return /^(作词|作曲|编曲|制作人?|词|曲|OP|SP|produced|written|composed)\s*[:：]/i.test(String(text || '').trim());
}

/** 判断这版歌词是否缺中文翻译：外语行不少，中文行占比低。 */
function needsTranslation(lines) {
  const usable = (lines || []).filter((l) => l && l.text && !looksLikeCredit(l.text));
  if (!usable.length) return false;
  const foreign = usable.filter((l) => !l.trans && !isChineseLine(l.text) && !isMixedBilingual(l.text) && hasForeign(l.text)).length;
  const chinese = usable.filter((l) => isChineseLine(l.text) || isMixedBilingual(l.text)).length;
  return foreign >= 3 && chinese / usable.length < 0.3;
}

/** 把翻译 LRC 按时间对齐到原文行。 */
function attachTranslations(lines, transLrc) {
  if (!transLrc) return;
  const trans = parseLrc(transLrc);
  if (!trans.length) return;
  let cursor = 0;
  for (const line of lines) {
    if (looksLikeCredit(line.text)) continue;
    while (cursor < trans.length && trans[cursor].time < line.time - 0.6) cursor++;
    let best = null;
    for (let i = cursor; i < trans.length && i < cursor + 4; i++) {
      const diff = Math.abs(trans[i].time - line.time);
      if (diff <= 0.6 && (!best || diff < best.diff)) best = { diff, text: trans[i].text };
    }
    if (best && best.text && best.text !== line.text) line.trans = best.text;
  }
}

/**
 * 内嵌歌词里常见“原文一行、中文翻译紧跟在下一行”的格式（翻译可能晚几秒）。
 * 合并成一行原文 + 一行译文，避免播放器把翻译当成独立歌词轮播。
 */
function mergeBilingualLines(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i];
    const b = lines[i + 1];
    if (b && !a.trans && !b.trans && a.text !== b.text
      && !looksLikeCredit(a.text) && !looksLikeCredit(b.text)) {
      const ac = isChineseLine(a.text);
      const bc = isChineseLine(b.text);
      // 常见格式：原文在 t，翻译紧跟在后面（可能隔几秒甚至一段间奏），下一句原文再出现。
      if (!ac && bc && b.time >= a.time - 0.05 && b.time - a.time <= 30) {
        out.push({ time: a.time, text: a.text, trans: b.text });
        i++;
        continue;
      }
    }
    out.push(a);
  }
  return out;
}

class Lyrics {
  constructor(cfg, log, store) {
    this.cfg = cfg;
    this.log = log || { warn() {}, info() {}, debug() {} };
    this.store = store;
    this.dir = path.join(cfg.dataDir, 'lyrics');
    ensureDir(this.dir);
    this.net = new Net(cfg, log || { warn() {}, debug() {}, info() {} });
    this.jobs = new Map();
    this.lastRequestAt = 0;
    this.lastLrAt = 0;
    this.blockedUntil = 0;
  }

  fileOf(id) { return path.join(this.dir, String(id).replace(/[^a-z0-9_-]/gi, '') + '.lrc'); }
  metaOf(id) { return path.join(this.dir, String(id).replace(/[^a-z0-9_-]/gi, '') + '.json'); }

  async saveEmbedded(id, text) {
    if (!id) return false;
    const raw = String(text || '').replace(/\r\n?/g, '\n').trim();
    if (raw.length < 10) return false;
    const body = raw + '\n';
    const file = this.fileOf(id);
    try {
      if (fs.existsSync(file)) {
        const old = await fsp.readFile(file, 'utf8').catch(() => '');
        if (old && old.trim() === body.trim()) return true;
      }
      await fsp.writeFile(file, body, 'utf8');
      await writeJson(this.metaOf(id), { source: 'embedded', matchedAt: Date.now() });
      return true;
    } catch (e) {
      this.log.warn && this.log.warn('写入内嵌歌词失败', id, e.message);
      return false;
    }
  }

  cached(id) {
    const file = this.fileOf(id);
    if (!fs.existsSync(file)) return null;
    try {
      const lrc = fs.readFileSync(file, 'utf8');
      if (!lrc || lrc.trim().length < 10) return null;
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(this.metaOf(id), 'utf8')); } catch { /* ignore */ }
      return { lrc, meta };
    } catch { return null; }
  }

  localFile(item) {
    if (!item || !item.path) return '';
    const base = item.path.replace(/\.[^.\\/]+$/, '');
    for (const ext of ['.lrc', '.LRC']) {
      const p = base + ext;
      if (fs.existsSync(p)) return p;
    }
    return '';
  }

  hasUsable(item) {
    if (!item) return false;
    const cached = this.cached(item.id);
    if (cached) return true;
    return !!this.localFile(item);
  }

  async resolve(item, opts = {}) {
    if (!item || item.type !== 'track') return { ok: false, reason: '不是音乐曲目' };
    const force = !!opts.force;
    const cached = this.cached(item.id);
    if (cached && (cached.meta.source === 'embedded' || !force)) {
      const meta = await this.enrichBilingual(item, cached.lrc, cached.meta);
      return this._pack(item, cached.lrc, meta);
    }
    const local = this.localFile(item);
    if (local) {
      try {
        const text = decodeText(await fsp.readFile(local));
        if (text && text.trim()) {
          await fsp.writeFile(this.fileOf(item.id), text, 'utf8').catch(() => {});
          const meta = { source: 'local', file: local, matchedAt: Date.now() };
          await writeJson(this.metaOf(item.id), meta).catch(() => {});
          const enriched = await this.enrichBilingual(item, text, meta);
          return this._pack(item, text, enriched);
        }
      } catch (e) { this.log.warn && this.log.warn('读取本地歌词失败', local, e.message); }
    }
    if (cached && !force) {
      const meta = await this.enrichBilingual(item, cached.lrc, cached.meta);
      return this._pack(item, cached.lrc, meta);
    }

    const found = await this.findOnline(item).catch((e) => {
      if (e && e.code === 405) throw e;
      this.log.warn && this.log.warn('在线歌词匹配失败', item.title, e.message);
      return null;
    });
    if (!found) return { ok: false, reason: '未找到匹配歌词', itemId: item.id };
    await fsp.writeFile(this.fileOf(item.id), found.lrc, 'utf8').catch(() => {});
    const meta = await this.enrichBilingual(item, found.lrc, found.meta);
    await writeJson(this.metaOf(item.id), meta).catch(() => {});
    this._updateItem(item, meta);
    return this._pack(item, found.lrc, meta);
  }

  _pack(item, lrc, meta) {
    let lines = parseLrc(lrc);
    if (meta && meta.transLrc) attachTranslations(lines, meta.transLrc);
    lines = mergeBilingualLines(lines);
    return {
      ok: true,
      itemId: item.id,
      source: (meta && meta.source) || 'unknown',
      lrc,
      lines,
      bilingual: lines.some((l) => !!l.trans) || lines.some((l) => isMixedBilingual(l.text)),
      synced: lines.length > 0,
      meta: {
        title: (meta && meta.title) || '',
        artist: (meta && meta.artist) || '',
        album: (meta && meta.album) || '',
        neteaseId: (meta && meta.neteaseId) || null,
      },
    };
  }

  _updateItem(item, meta) {
    try {
      const fresh = this.store.getItem(item.id) || item;
      fresh.hasLyrics = true;
      fresh.lyricSource = (meta && meta.source) || 'netease';
      fresh.lyricMatchedAt = Date.now();
      if (meta && meta.neteaseId) fresh.lyricNeteaseId = meta.neteaseId;
      this.store.putItems([fresh]);
    } catch (e) { this.log.warn && this.log.warn('更新歌词状态失败', item.id, e.message); }
  }

  /**
   * 外文歌词只有原文时，按需向网易云补一份中文翻译。
   * 翻译单独存在 meta 里，不改写原始 LRC；已经检查过的曲目会留下 transCheckedAt，避免每次打开都请求。
   */
  async enrichBilingual(item, lrc, meta) {
    const info = meta || {};
    if (info.transLrc || info.transCheckedAt) return info;
    const lines = parseLrc(lrc);
    if (!needsTranslation(lines)) return info;
    if (Date.now() < this.blockedUntil) return info;
    try {
      let neteaseId = info.neteaseId;
      if (!neteaseId) {
        const best = await this.searchNeteaseCandidate(item);
        if (!best) {
          info.transCheckedAt = Date.now();
          await writeJson(this.metaOf(item.id), info).catch(() => {});
          return info;
        }
        neteaseId = best.id;
        info.neteaseId = neteaseId;
      }
      const trans = await this.fetchTranslation(neteaseId);
      info.transCheckedAt = Date.now();
      if (trans) info.transLrc = trans.replace(/\r\n?/g, '\n').trim();
      await writeJson(this.metaOf(item.id), info).catch(() => {});
    } catch (e) {
      if (e && e.code === 405) this.log.warn && this.log.warn('网易云限流，暂未补到双语歌词', item.title);
      else this.log.warn && this.log.warn('补全双语歌词失败', item.title, e.message);
    }
    return info;
  }

  async searchNeteaseCandidate(item) {
    const title = cleanTitle(item.title || '');
    if (!title) return null;
    const artist = item.artist || '';
    const queries = [];
    if (artist) queries.push(`${title} ${artist}`);
    queries.push(title);
    const seen = new Set();
    const candidates = [];
    for (const q of queries) {
      const songs = await this.search(q);
      for (const s of songs) {
        const sid = s.id || s.songId;
        if (!sid || seen.has(String(sid))) continue;
        seen.add(String(sid));
        candidates.push({ song: s, score: this.score(item, s) });
      }
      if (candidates.some((c) => c.score >= 70)) break;
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates.find((c) => c.score >= 55) || null;
  }

  async findOnline(item) {
    const title = cleanTitle(item.title || '');
    if (!title) return null;
    const artist = item.artist || '';
    // 网易云被限流时直接跳过，避免每条曲目都白等一次退避。
    if (Date.now() >= this.blockedUntil) {
      try {
        const result = await this.findNetease(item, title, artist);
        if (result) return result;
      } catch (e) {
        if (!e || e.code !== 405) throw e;
        this.log.warn && this.log.warn('网易云限流，改用 LRCLIB 继续匹配');
      }
    }
    return this.findLrclib(item, title, artist);
  }

  async findNetease(item, title, artist) {
    const queries = [];
    if (artist) queries.push(`${title} ${artist}`);
    queries.push(title);
    const seen = new Set();
    const candidates = [];
    for (const q of queries) {
      const songs = await this.search(q);
      for (const s of songs) {
        const sid = s.id || s.songId;
        if (!sid || seen.has(String(sid))) continue;
        seen.add(String(sid));
        candidates.push({ song: s, score: this.score(item, s) });
      }
      if (candidates.some((c) => c.score >= 70)) break;
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const c of candidates.slice(0, 3)) {
      if (c.score < 50) break;
      const got = await this.fetchLyric(c.song.id || c.song.songId).catch(() => ({ lrc: '', trans: '' }));
      const lrc = got.lrc;
      if (!lrc || !hasTimeline(lrc)) continue;
      return {
        lrc: lrc.replace(/\r\n?/g, '\n').trim() + '\n',
        meta: {
          source: 'netease',
          neteaseId: c.song.id || c.song.songId,
          title: c.song.name || '',
          artist: artistNames(c.song).join(' / '),
          album: (c.song.album && c.song.album.name) || (c.song.al && c.song.al.name) || '',
          score: c.score,
          transLrc: got.trans || '',
          transCheckedAt: Date.now(),
          matchedAt: Date.now(),
        },
      };
    }
    return null;
  }

  async findLrclib(item, title, artist) {
    const now = Date.now();
    const wait = 1200 - (now - this.lastLrAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastLrAt = Date.now();
    const params = new URLSearchParams({ track_name: title });
    if (artist) params.set('artist_name', artist);
    const data = await this.net.json(`${LRCLIB_SEARCH}?${params.toString()}`, {
      headers: { 'User-Agent': LRCLIB_UA }, timeoutMs: 12000, retries: 0,
    }).catch(() => null);
    if (!Array.isArray(data) || !data.length) return null;
    const candidates = data.map((r) => ({
      row: r,
      score: this.score(item, {
        name: r.trackName || r.name,
        artists: r.artistName ? [{ name: r.artistName }] : [],
        duration: r.duration,
      }),
    })).filter((c) => !c.row.instrumental).sort((a, b) => b.score - a.score);
    for (const c of candidates.slice(0, 3)) {
      if (c.score < 50) break;
      const lrc = String(c.row.syncedLyrics || c.row.plainLyrics || '').trim();
      if (lrc.length < 10) continue;
      return {
        lrc: lrc.replace(/\r\n?/g, '\n') + '\n',
        meta: {
          source: 'lrclib',
          lrclibId: c.row.id,
          title: c.row.trackName || c.row.name || '',
          artist: c.row.artistName || '',
          album: c.row.albumName || '',
          score: c.score,
          matchedAt: Date.now(),
        },
      };
    }
    return null;
  }

  score(item, song) {
    const a = normName(item.title);
    const b = normName(song.name || song.title);
    let score = 0;
    if (!a || !b) return 0;
    if (a === b) score += 60;
    else if (a.includes(b) || b.includes(a)) score += 35;
    else return 0;
    const ia = normName(item.artist);
    if (ia) {
      const names = artistNames(song).map(normName);
      if (names.some((n) => n && (n === ia || n.includes(ia) || ia.includes(n)))) score += 25;
    }
    const dur = Number(item.durationSeconds) || 0;
    let sd = Number(song.duration || (song.dt && song.dt / 1000)) || 0;
    if (sd > 10000) sd = sd / 1000; // web 搜索接口的 duration 是毫秒
    if (dur && sd) {
      const diff = Math.abs(dur - sd);
      if (diff <= 4) score += 15;
      else if (diff <= 10) score += 5;
      else if (diff > 45) score -= 15;
    }
    return score;
  }

  async requestJson(url) {
    const now = Date.now();
    const wait = Math.max(this.blockedUntil - now, 2500 - (now - this.lastRequestAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastRequestAt = Date.now();
    const data = await this.net.json(url, { headers: { 'User-Agent': UA, Referer: REFERER }, referer: REFERER, timeoutMs: 12000, retries: 0 });
    if (data && Number(data.code) === 405) {
      this.blockedUntil = Date.now() + 10 * 60 * 1000;
      const err = new Error('网易云接口限流，请稍后重试');
      err.code = 405;
      throw err;
    }
    return data;
  }

  async search(query) {
    const url = `${SEARCH_URL}?s=${encodeURIComponent(query)}&type=1&limit=8`;
    const data = await this.requestJson(url);
    const list = (data && data.result && (data.result.songs || data.result.song)) || [];
    return Array.isArray(list) ? list : [];
  }

  async fetchLyric(id) {
    const url = `${LYRIC_URL}?id=${encodeURIComponent(id)}&lv=-1&tv=-1&kv=-1`;
    const data = await this.requestJson(url);
    if (!data || data.nolyric || data.uncollected) return { lrc: '', trans: '' };
    return {
      lrc: (data.lrc && data.lrc.lyric) || '',
      trans: (data.tlyric && data.tlyric.lyric) || '',
    };
  }

  async fetchTranslation(id) {
    const url = `${LYRIC_URL}?id=${encodeURIComponent(id)}&lv=-1&tv=-1&kv=-1`;
    const data = await this.requestJson(url);
    if (!data || data.nolyric || data.uncollected) return '';
    return (data.tlyric && data.tlyric.lyric) || '';
  }

  status(libId) {
    const st = this.jobs.get(String(libId || ''));
    if (!st) return { libId: libId || '', running: false };
    const { promise, ...rest } = st;
    return rest;
  }

  queueLibrary(libId, opts = {}) {
    const key = String(libId || '');
    if (!key) return Promise.reject(new Error('缺少媒体库 ID'));
    const running = this.jobs.get(key);
    if (running && running.running) return running.promise;
    const st = {
      libId: key,
      running: true,
      total: 0,
      done: 0,
      matched: 0,
      skipped: 0,
      failed: 0,
      current: '',
      startedAt: Date.now(),
      finishedAt: null,
    };
    this.jobs.set(key, st);
    const promise = (async () => {
      try {
        const trackFilter = { libId: key, type: 'track', limit: 100000 };
        if (opts.artist) trackFilter.artist = String(opts.artist);
        const listed = this.store.listItems(trackFilter);
        const tracks = (listed && (listed.items || listed)) || [];
        st.total = tracks.length;
        const pending = [];
        for (const t of tracks) {
          if (this.hasUsable(t)) { st.skipped++; st.done++; }
          else pending.push(t);
        }
        const concurrency = Math.max(1, Math.min(2, Number(opts.concurrency) || 1));
        let cursor = 0;
        const worker = async () => {
          while (cursor < pending.length) {
            if (st.cancelled) return;
            const item = pending[cursor++];
            st.current = `${item.artist ? item.artist + ' - ' : ''}${item.title}`;
            try {
              const r = await this.resolve(item);
              if (r.ok) st.matched++; else st.failed++;
            } catch (e) {
              if (e && e.code === 405) {
                st.error = '网易云接口限流，已暂停自动匹配，请稍后重试';
                st.cancelled = true;
                return;
              }
              st.failed++;
              this.log.warn && this.log.warn('歌词下载失败', item.title, e.message);
            }
            st.done++;
            await new Promise((r) => setTimeout(r, 260));
          }
        };
        await Promise.all(Array.from({ length: concurrency }, worker));
      } catch (e) {
        st.error = e.message;
      } finally {
        st.running = false;
        st.finishedAt = Date.now();
        st.current = '';
      }
    })();
    st.promise = promise;
    return promise;
  }

  cancel(libId) {
    const st = this.jobs.get(String(libId || ''));
    if (st) st.cancelled = true;
    return this.status(libId);
  }
}

module.exports = { Lyrics, parseLrc, mergeBilingualLines, needsTranslation };