'use strict';
/**
 * 音乐元数据刮削。
 *
 * 原则：本地标签优先。扫描阶段已经从文件标签、目录和本地图片读到信息，
 * 这里只补缺失字段；用户明确点“重新匹配”时才覆盖。
 * 所有下载的封面只写入 dataDir 缓存，不改用户的音乐目录。
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { ensureDir } = require('./util');
const { Net } = require('./net');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const REFERER = 'https://music.163.com/';
const SEARCH_URL = 'https://music.163.com/api/search/get/web';
const ALBUM_URL = 'https://music.163.com/api/album';
const SONG_URL = 'https://music.163.com/api/song/detail';
const ITUNES_SEARCH = 'https://itunes.apple.com/search';
const ITUNES_COUNTRIES = ['HK', 'TW', 'JP', 'US'];

function norm(value) {
  const cn = { 零: '0', 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' };
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/十([一二三四五六七八九])/g, (_, d) => '1' + cn[d])
    .replace(/([一二三四五六七八九])十([一二三四五六七八九])?/g, (_, a, b) => cn[a] + '0' + (b ? cn[b] : ''))
    .replace(/十/g, '10')
    .replace(/[零一二三四五六七八九]/g, (d) => cn[d] || d)
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, ' ')
    .replace(/\b(feat|ft|featuring|remix|live|version|deluxe|edition|伴奏|纯音乐|现场版?)\b\.?/gi, ' ')
    .replace(/[\s\-_·•,，.。!！?？'"“”‘’/\\|&+~`@#$%^*=:：;；<>《》]/g, '')
    .trim();
}

function yearOf(value) {
  if (!value) return null;
  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value))) {
    const n = Number(value);
    const d = new Date(n < 1e12 ? n * 1000 : n);
    return Number.isNaN(d.getTime()) ? null : d.getFullYear();
  }
  const m = /^(\d{4})/.exec(String(value));
  return m ? Number(m[1]) : null;
}

function artistsOf(row) {
  return (row && (row.artists || row.ar) || []).map((a) => (a && a.name) || '').filter(Boolean);
}

/** 简繁/译名不完全一致时，用字符重合度兜底（如“萧邦”/“蕭邦”）。 */
function textSim(a, b) {
  if (!a || !b) return 0;
  const A = new Set([...a]);
  const B = new Set([...b]);
  let hit = 0;
  for (const ch of A) if (B.has(ch)) hit++;
  return hit / Math.max(A.size, B.size);
}

class MusicMeta {
  constructor(cfg, log, store, cache, lyrics) {
    this.cfg = cfg;
    this.log = log || { warn() {}, info() {}, debug() {} };
    this.store = store;
    this.cache = cache;
    this.lyrics = lyrics;
    this.net = new Net(cfg, log || { warn() {}, info() {}, debug() {} });
    this.jobs = new Map();
    this.lastRequestAt = 0;
    this.blockedUntil = 0;
  }

  async requestJson(url) {
    const now = Date.now();
    if (now < this.blockedUntil) {
      const err = new Error('网易云接口限流，请稍后重试');
      err.code = 405;
      throw err;
    }
    const wait = Math.max(this.blockedUntil - now, 1400 - (now - this.lastRequestAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastRequestAt = Date.now();
    const data = await this.net.json(url, {
      headers: { 'User-Agent': UA, Referer: REFERER },
      referer: REFERER,
      timeoutMs: 8000,
      retries: 0,
    });
    if (data && Number(data.code) === 405) {
      this.blockedUntil = Date.now() + 10 * 60 * 1000;
      const err = new Error('网易云接口限流，请稍后重试');
      err.code = 405;
      throw err;
    }
    return data;
  }

  async withDeadline(promise, ms, fallback) {
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async searchItunesAlbums(title, artist) {
    const term = [title, artist].filter(Boolean).join(' ').trim();
    if (!term) return [];
    const batches = await Promise.all(ITUNES_COUNTRIES.map(async (country) => {
      const url = `${ITUNES_SEARCH}?term=${encodeURIComponent(term)}&entity=album&limit=8&country=${country}`;
      try {
        const data = await this.net.json(url, { timeoutMs: 6000, retries: 0 });
        return ((data && data.results) || []).map((row) => ({ row, score: this.scoreItunesAlbum({ title, artist }, row), country }));
      } catch (e) {
        this.log.debug && this.log.debug('iTunes 专辑搜索失败', country, e.message);
        return [];
      }
    }));
    const seen = new Set();
    const rows = [];
    for (const item of batches.flat()) {
      const id = item.row.collectionId;
      if (!id || seen.has(String(id))) continue;
      seen.add(String(id));
      rows.push(item);
    }
    return rows.sort((a, b) => b.score - a.score);
  }

  scoreItunesAlbum(item, row) {
    const a = norm(item.title);
    const b = norm(row.collectionName);
    if (!a || !b) return 0;
    let score = a === b ? 60 : 0;
    if (!score) {
      const sim = textSim(a, b);
      if (sim >= 0.78) score = 50;
      else if (sim >= 0.6) score = 36;
    }
    if (!score) return 0;
    const ia = norm(item.artist || '');
    const ib = norm(row.artistName || '');
    if (ia && ib) {
      const sim = textSim(ia, ib);
      if (sim >= 0.95) score += 25;
      else if (sim >= 0.6) score += 15;
      else if (item.artist) score -= 10;
    }
    const sa = yearOf(item.year || item.premiered);
    const sb = yearOf(row.releaseDate);
    if (sa && sb) {
      if (sa === sb) score += 8;
      else if (Math.abs(sa - sb) >= 3) score -= 8;
    }
    return score;
  }

  async searchItunesSongs(title, artist) {
    const term = [title, artist].filter(Boolean).join(' ').trim();
    if (!term) return [];
    const batches = await Promise.all(ITUNES_COUNTRIES.map(async (country) => {
      const url = `${ITUNES_SEARCH}?term=${encodeURIComponent(term)}&entity=song&limit=8&country=${country}`;
      try {
        const data = await this.net.json(url, { timeoutMs: 6000, retries: 0 });
        return ((data && data.results) || []).map((row) => ({ row, score: this.scoreItunesSong({ title, artist }, row), country }));
      } catch {
        return [];
      }
    }));
    return batches.flat().sort((a, b) => b.score - a.score);
  }

  scoreItunesSong(item, row) {
    const a = norm(item.title);
    const b = norm(row.trackName);
    if (!a || !b) return 0;
    let score = a === b ? 60 : 0;
    if (!score) {
      const sim = textSim(a, b);
      if (sim >= 0.78) score = 50;
      else if (sim >= 0.6) score = 36;
    }
    if (!score) return 0;
    const ia = norm(item.artist || '');
    const ib = norm(row.artistName || '');
    if (ia && ib) {
      const sim = textSim(ia, ib);
      if (sim >= 0.95) score += 25;
      else if (sim >= 0.6) score += 15;
      else if (item.artist) score -= 10;
    }
    return score;
  }

  async searchAlbums(title, artist) {
    const queries = [];
    if (artist) queries.push(`${title} ${artist}`);
    queries.push(title);
    const seen = new Set();
    const rows = [];
    for (const q of queries) {
      const data = await this.requestJson(`${SEARCH_URL}?s=${encodeURIComponent(q)}&type=10&limit=8`);
      const list = (data && data.result && (data.result.albums || data.result.album)) || [];
      for (const row of list) {
        const id = row.id || row.albumId;
        if (!id || seen.has(String(id))) continue;
        seen.add(String(id));
        rows.push({ row, score: this.scoreAlbum({ title, artist }, row) });
      }
      if (rows.some((x) => x.score >= 70)) break;
    }
    return rows.sort((a, b) => b.score - a.score);
  }

  scoreAlbum(item, row) {
    const a = norm(item.title);
    const b = norm(row.name || row.title);
    if (!a || !b) return 0;
    let score = a === b ? 60 : (a.includes(b) || b.includes(a) ? 35 : 0);
    if (!score) return 0;
    const ia = norm(item.artist || '');
    const names = artistsOf(row).map(norm);
    if (ia && names.some((n) => n && (n === ia || n.includes(ia) || ia.includes(n)))) score += 30;
    const sa = yearOf(item.year || item.premiered);
    const sb = yearOf(row.publishTime);
    if (sa && sb) {
      if (sa === sb) score += 10;
      else if (Math.abs(sa - sb) >= 2) score -= 10;
    }
    return score;
  }

  async albumDetail(id) {
    const data = await this.requestJson(`${ALBUM_URL}/${encodeURIComponent(id)}`);
    return (data && data.album) || null;
  }

  async scrapeAlbum(album, opts = {}) {
    const force = !!opts.force;
    const local = {
      title: String(album.title || '').trim(),
      artist: String(album.albumArtist || album.artist || '').trim(),
      year: Number(album.year) || null,
      overview: String(album.overview || album.plot || '').trim(),
    };
    if (!force && !this.albumNeeds(album)) {
      return { ok: true, skipped: true, reason: '本地信息已完整' };
    }
    let matched = null;
    try {
      const rows = await this.withDeadline(this.searchItunesAlbums(local.title, local.artist), 7000, []);
      const best = rows.find((x) => x.score >= 45);
      if (best) {
        const row = best.row;
        matched = {
          source: 'itunes',
          id: row.collectionId,
          name: row.collectionName || local.title,
          artist: row.artistName || local.artist,
          year: yearOf(row.releaseDate) || local.year,
          overview: '',
          coverUrl: String(row.artworkUrl100 || '').replace(/\/\d+x\d+bb\.(jpg|png)$/i, '/1000x1000bb.$1'),
          score: best.score,
        };
      }
    } catch (e) {
      this.log.warn && this.log.warn('iTunes 专辑刮削失败', local.title, e.message);
    }
    if (!matched) {
      try {
        const rows = await this.withDeadline(this.searchAlbums(local.title, local.artist), 10000, []);
        const best = rows.find((x) => x.score >= 55);
        if (best) {
          let detail = null;
          try { detail = await this.albumDetail(best.row.id); } catch (e) { this.log.debug && this.log.debug('读取网易云专辑详情失败', e.message); }
          const row = detail || best.row;
          matched = {
            source: 'netease-music',
            id: best.row.id,
            name: row.name || best.row.name || local.title,
            artist: artistsOf(row).join(' / ') || (best.row.artist && best.row.artist.name) || local.artist,
            year: yearOf(row.publishTime) || yearOf(best.row.publishTime) || local.year,
            overview: String(row.description || row.desc || '').trim(),
            coverUrl: row.picUrl || row.blurPicUrl || best.row.picUrl || best.row.blurPicUrl || '',
            score: best.score,
          };
        }
      } catch (e) {
        if (e && e.code === 405) this.log.warn && this.log.warn('网易云音乐接口限流，跳过专辑', local.title);
        else this.log.warn && this.log.warn('网易云专辑刮削失败', local.title, e.message);
      }
    }
    if (!matched) return { ok: false, reason: '未匹配到专辑（iTunes / 网易云均无结果）' };
    const patch = { scraped: true, scrapeSource: matched.source, musicScrapedAt: Date.now() };
    if (!local.title) patch.title = String(matched.name || '').trim();
    if (!local.artist) { patch.artist = matched.artist || ''; patch.albumArtist = matched.artist || ''; }
    if (!local.year && matched.year) patch.year = matched.year;
    if ((!local.overview || force) && matched.overview) patch.overview = matched.overview;
    if (patch.title && patch.title !== album.title) patch.sortTitle = patch.title;

    const files = {};
    const coverUrl = matched.coverUrl;
    if (coverUrl && (force || !(await this.hasLocalCover(album)))) {
      try {
        const img = await this.net.image(coverUrl, { headers: { 'User-Agent': UA, Referer: REFERER }, timeoutMs: 8000, retries: 0 });
        const dir = this.cache.itemDir(album.libId, album.id);
        await ensureDir(dir);
        await fsp.writeFile(path.join(dir, 'scraped-cover' + img.ext), img.buf);
        files.poster = 'scraped-cover' + img.ext;
      } catch (e) {
        this.log.warn && this.log.warn('下载音乐封面失败', album.title, e.message);
      }
    }
    const fresh = { ...album, ...patch };
    this.store.putItems([fresh]);
    if (this.cache && this.cache.saveScraped) {
      await this.cache.saveScraped(fresh, {
        source: matched.source,
        sourceId: matched.id,
        title: String(matched.name || ''),
        artist: matched.artist,
        year: matched.year,
        overview: matched.overview,
        score: matched.score,
      }, files).catch((e) => this.log.warn && this.log.warn('保存音乐刮削缓存失败', e.message));
    }
    return { ok: true, item: fresh, provider: matched.source, score: matched.score, cover: !!files.poster };
  }

  async scrapeTrack(track, opts = {}) {
    const force = !!opts.force;
    const title = String(track.title || '').trim();
    const artist = String(track.artist || track.albumArtist || '').trim();
    if (!title) return { ok: false, reason: '曲目缺少标题' };
    if (!force && artist && track.musicScrapedAt) return { ok: true, skipped: true, reason: '本地信息已完整' };
    let matched = null;
    try {
      const rows = await this.searchItunesSongs(title, artist);
      const best = rows.find((x) => x.score >= 45);
      if (best) {
        const row = best.row;
        matched = {
          source: 'itunes',
          name: row.trackName || title,
          artist: row.artistName || artist,
          album: row.collectionName || track.album || '',
          year: yearOf(row.releaseDate) || Number(track.year) || null,
          score: best.score,
        };
      }
    } catch (e) {
      this.log.warn && this.log.warn('iTunes 曲目刮削失败', title, e.message);
    }
    if (!matched) {
      try {
        const data = await this.requestJson(`${SEARCH_URL}?s=${encodeURIComponent(artist ? `${title} ${artist}` : title)}&type=1&limit=8`);
        const list = (data && data.result && data.result.songs) || [];
        let best = null;
        for (const song of list) {
          const s = this.scoreSong({ title, artist }, song);
          if (!best || s > best.score) best = { song, score: s };
        }
        if (best && best.score >= 55) {
          matched = {
            source: 'netease-music',
            name: best.song.name || title,
            artist: artistsOf(best.song).join(' / ') || artist,
            album: (best.song.album && best.song.album.name) || track.album || '',
            year: yearOf(best.song.album && best.song.album.publishTime) || Number(track.year) || null,
            score: best.score,
          };
        }
      } catch (e) {
        if (!e || e.code !== 405) this.log.warn && this.log.warn('网易云曲目刮削失败', title, e.message);
      }
    }
    let lyricOk = false;
    if (this.lyrics && (!this.lyrics.hasUsable(track) || force)) {
      const lr = await this.lyrics.resolve(track, { force }).catch((e) => {
        this.log.warn && this.log.warn('刮削时下载歌词失败', track.title, e.message);
        return null;
      });
      lyricOk = !!(lr && lr.ok);
    }
    if (!matched) {
      if (lyricOk) return { ok: true, item: track, provider: 'lyrics', score: 0 };
      return { ok: false, reason: '未匹配到曲目（iTunes / 网易云均无结果）' };
    }
    const patch = { scraped: true, scrapeSource: matched.source, musicScrapedAt: Date.now() };
    if (force && !title) patch.title = String(matched.name || '').trim();
    if (matched.artist && !artist) { patch.artist = matched.artist; patch.albumArtist = matched.artist; }
    if (matched.album && !track.album) patch.album = matched.album;
    if (matched.year && !track.year) patch.year = matched.year;
    const fresh = { ...track, ...patch };
    if (lyricOk) fresh.hasLyrics = true;
    this.store.putItems([fresh]);
    return { ok: true, item: fresh, provider: matched.source, score: matched.score };
  }

  scoreSong(item, song) {
    const a = norm(item.title);
    const b = norm(song.name || song.title);
    if (!a || !b) return 0;
    let score = a === b ? 60 : (a.includes(b) || b.includes(a) ? 35 : 0);
    if (!score) return 0;
    const ia = norm(item.artist || '');
    const names = artistsOf(song).map(norm);
    if (ia && names.some((n) => n && (n === ia || n.includes(ia) || ia.includes(n)))) score += 30;
    return score;
  }

  async hasLocalCover(album) {
    if (album && album.images && (album.images.poster || album.images.backdrop)) return true;
    try {
      const meta = await this.cache.readMeta(album.libId, album.id);
      if (meta && meta.images && (meta.images.poster || (meta.images.backdrops || []).length)) return true;
    } catch { /* ignore */ }
    return false;
  }

  async albumNeeds(album) {
    if (!album) return false;
    if (!album.albumArtist && !album.artist) return true;
    if (!album.year) return true;
    if (!(await this.hasLocalCover(album))) return true;
    return false;
  }

  async scrapeItem(item, opts = {}) {
    if (!item) return { ok: false, reason: '条目不存在' };
    if (item.type === 'track') return this.scrapeTrack(item, opts);
    if (item.type === 'album') {
      const result = await this.scrapeAlbum(item, opts);
      if (result.ok) {
        // 专辑刮削后同时补齐该专辑所有缺失歌词，后台顺序执行，避免阻塞当前请求。
        const tracks = this.store.listItems({ parentId: item.id, type: 'track', limit: 1000 }).items || [];
        (async () => {
          for (const t of tracks) {
            if (!this.lyrics || this.lyrics.hasUsable(t)) continue;
            await this.lyrics.resolve(t, { force: !!opts.force }).catch(() => {});
          }
        })();
      }
      return result;
    }
    return { ok: false, reason: '不是音乐条目' };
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
    const force = !!opts.force;
    const artist = String(opts.artist || '').trim();
    const st = {
      libId: key,
      running: true,
      force,
      artist,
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
        const albums = (() => {
          if (!artist) return this.store.listItems({ libId: key, type: 'album', limit: 100000, sort: 'title' }).items || [];
          const tracks = this.store.listItems({ libId: key, type: 'track', artist, limit: 100000 }).items || [];
          const ids = [...new Set(tracks.map((t) => t.parentId).filter(Boolean))];
          return ids.map((id) => this.store.getItem(id)).filter(Boolean);
        })();
        st.total = albums.length;
        for (const album of albums) {
          if (st.cancelled) break;
          st.current = `${album.artist ? album.artist + ' - ' : ''}${album.title}`;
          try {
            const r = await this.scrapeAlbum(album, { force });
            if (r.skipped) st.skipped++;
            else if (r.ok) st.matched++;
            else st.failed++;
          } catch (e) {
            if (e && e.code === 405) {
              st.error = '网易云接口限流，已暂停音乐刮削，请稍后重试';
              st.cancelled = true;
              break;
            }
            st.failed++;
            this.log.warn && this.log.warn('音乐刮削失败', album.title, e.message);
          }
          st.done++;
        }
      } catch (e) {
        st.error = e.message;
      } finally {
        st.running = false;
        st.finishedAt = Date.now();
        st.current = '';
        if (!st.cancelled && this.lyrics) {
          this.lyrics.queueLibrary(key, { force, artist }).catch((e) => this.log.warn && this.log.warn('刮削后匹配歌词失败', e.message));
        }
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

module.exports = { MusicMeta };
