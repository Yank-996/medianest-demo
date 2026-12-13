'use strict';
/**
 * 「重读本地刮削信息」。
 *
 * 关键约束：读取/解析失败时不做任何写操作，绝不把已有 metadata 或 scraped 清空。
 * 本地库与云盘挂载分开处理：
 * - 本地库：直接读视频目录里的 NFO；
 * - 云盘：优先读挂载目录，超时/不可用时回退 cache/<lib>/<item>/item.nfo；
 * - 无论哪种，成功读到 NFO 后都会顺手缓存一份原文，给下次兜底。
 */
const fsp = require('node:fs').promises;
const path = require('node:path');
const { parseNfoText } = require('./nfo');

const NFO_MAX = 4 * 1024 * 1024;
const CLOUD_READ_TIMEOUT = 8000;

function has(v) {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === 'object') return Object.keys(v).length > 0;
  return v !== undefined && v !== null && String(v).trim() !== '';
}

function sameName(a) {
  return String(a || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function findNfoEntry(entries, wanted, type) {
  let list = (entries || []).filter((e) => e.isFile && /\.nfo$/i.test(e.name));
  // 剧集不能把季/剧集级 NFO 当成某一集的元数据，否则重读后标题会变成「第 1 季」
  if (type === 'episode') {
    list = list.filter((e) => !/^(season|tvshow)\.nfo$/i.test(e.name));
  }
  if (!list.length) return null;
  const want = String(wanted || '').toLowerCase();
  if (want) {
    const hit = list.find((e) => e.name.toLowerCase() === want);
    if (hit) return hit;
  }
  const preferred = type === 'episode'
    ? ['episodedetails.nfo', 'episode.nfo']
    : type === 'season'
      ? ['season.nfo']
      : type === 'series'
        ? ['tvshow.nfo']
        : type === 'movie'
          ? ['movie.nfo']
          : ['movie.nfo', 'tvshow.nfo', 'season.nfo', 'album.nfo', 'artist.nfo', 'episodedetails.nfo'];
  for (const name of preferred) {
    const hit = list.find((e) => e.name.toLowerCase() === name);
    if (hit) return hit;
  }
  return list.length === 1 ? list[0] : null;
}

async function readCachedNfo(cache, item) {
  const p = path.join(cache.itemDir(item.libId, item.id), 'item.nfo');
  try {
    const buf = await fsp.readFile(p);
    return { buf, path: p, name: (item.nfoName || 'item.nfo') };
  } catch {
    return null;
  }
}

async function readSourceNfo(ctx, item) {
  const { fsx } = ctx;
  const dir = item.sourceDir || (item.path ? path.dirname(item.path) : '');
  if (!dir) throw new Error('条目没有源目录');
  let entries = [];
  try { entries = await fsx.readdir(dir); } catch { /* 云盘目录可能暂时不可读 */ }
  let entry = findNfoEntry(entries, item.nfoName, item.type);
  if (!entry) {
    const base = String(item.baseName || path.basename(item.path || '', path.extname(item.path || ''))).trim();
    if (base) entry = entries.find((e) => e.isFile && e.name.toLowerCase() === (base + '.nfo').toLowerCase()) || null;
  }
  if (!entry) throw Object.assign(new Error('源目录没有找到 NFO'), { code: 'NFO_NOT_FOUND' });
  const promise = fsx.readBuffer(entry.path, NFO_MAX);
  const buf = item.libKind === 'cloud'
    ? await fsx.withTimeout(promise, Math.min(CLOUD_READ_TIMEOUT, ctx.cfg.scan.cloudTimeoutMs || CLOUD_READ_TIMEOUT), '重读 NFO ' + entry.path)
    : await promise;
  if (!buf || !buf.length) throw Object.assign(new Error('NFO 文件为空'), { code: 'NFO_EMPTY' });
  return { buf, path: entry.path, name: entry.name, entries };
}

function mergeActors(oldActors, newActors) {
  if (!Array.isArray(newActors) || !newActors.length) return null;
  const oldMap = new Map();
  for (const a of (Array.isArray(oldActors) ? oldActors : [])) {
    if (a && a.name) oldMap.set(sameName(a.name), a);
  }
  return newActors.map((a) => {
    const old = a && a.name ? oldMap.get(sameName(a.name)) : null;
    return old ? { ...old, ...a, image: a.image || old.image, thumb: a.thumb || old.thumb } : a;
  });
}

/** 只覆盖 NFO 里真实存在且非空的字段；缺失字段保持原值 */
function mergeNfo(item, meta) {
  if (!meta) return item;
  const out = { ...item };
  const textFields = ['title', 'originalTitle', 'sortTitle', 'plot', 'outline', 'tagline', 'mpaa', 'premiered', 'status', 'trailer', 'album', 'artist'];
  for (const k of textFields) if (has(meta[k])) out[k] = meta[k];
  // NFO 常见的 0 / -1 是占位值（如 Emby 的 <rating>0</rating>、<season>-1</season>），
  // 不能覆盖已有刮削结果，否则「重读本地刮削」会把评分、集数清空。
  const numFields = ['year', 'runtimeMin', 'rating', 'criticRating', 'votes', 'seasonCount', 'episodeCount'];
  for (const k of numFields) {
    if (meta[k] === null || meta[k] === undefined) continue;
    const n = Number(meta[k]);
    if (!Number.isFinite(n)) continue;
    if (n <= 0) continue;
    out[k] = n;
  }
  for (const k of ['genres', 'countries', 'studios', 'directors', 'writers', 'tags']) {
    if (Array.isArray(meta[k]) && meta[k].length) out[k] = meta[k];
  }
  if (Array.isArray(meta.actors) && meta.actors.length) out.actors = mergeActors(item.actors, meta.actors) || meta.actors;
  if (has(meta.ids)) out.ids = { ...(item.ids || {}), ...meta.ids };
  if (has(meta.tech)) out.tech = { ...(item.tech || {}), ...meta.tech };
  if (item.type === 'episode') {
    if (meta.aired) out.aired = meta.aired;
    if (meta.season != null && item.season == null) out.season = meta.season;
    if (meta.episode != null && item.episode == null) out.episode = meta.episode;
  }
  if (meta.year && !out.year) out.year = meta.year;
  out.localNfoReadAt = Date.now();
  out.updatedAt = Date.now();
  return out;
}

async function rereadLocalNfo(ctx, item) {
  const { cache, fsx, cfg } = ctx;
  const isCloud = item.libKind === 'cloud' || (cfg.libraries || []).some((l) => l.id === item.libId && l.kind === 'cloud');
  let source = null;
  let sourceError = null;
  try {
    source = await readSourceNfo(ctx, item);
  } catch (e) {
    sourceError = e;
  }

  let cached = null;
  if (!source) cached = await readCachedNfo(cache, item);

  const picked = source || cached;
  if (!picked) {
    const reason = sourceError ? (sourceError.code === 'NFO_NOT_FOUND' ? '源目录没有找到 NFO' : sourceError.message) : '没有找到 NFO';
    return {
      ok: false,
      cloud: isCloud,
      code: sourceError && sourceError.code ? sourceError.code : 'NFO_NOT_FOUND',
      message: isCloud
        ? `云盘 NFO 读取失败（${reason}），缓存里也没有可用的 NFO；已保留现有刮削信息。`
        : `${reason}；已保留现有刮削信息。`,
    };
  }

  const text = fsx ? await fsx.readText(picked.path, NFO_MAX).catch(() => null) : null;
  const xml = text || picked.buf.toString('utf8');
  const meta = parseNfoText(xml, item.type === 'series' ? 'series' : item.type);
  if (!meta || (!has(meta.title) && !has(meta.plot) && !has(meta.ids) && !has(meta.tech) && !has(meta.genres))) {
    return {
      ok: false,
      cloud: isCloud,
      code: 'NFO_PARSE_EMPTY',
      message: 'NFO 内容无法解析出有效信息；已保留现有刮削信息。',
    };
  }

  const merged = mergeNfo(item, meta);
  merged.nfoName = picked.name || item.nfoName || '';
  merged.localNfoSource = source ? 'source' : 'cache';
  await ctx.store.putItem(merged);

  if (source && picked.entries) {
    cache.saveNfo(item, picked.name, picked.buf, picked.entries).catch(() => {});
  }

  return {
    ok: true,
    cloud: isCloud,
    source: source ? 'source' : 'cache',
    nfoName: picked.name,
    message: source
      ? (isCloud ? '已从云盘挂载目录重读 NFO。' : '已从本地目录重读 NFO。')
      : (isCloud
        ? '云盘源目录暂时不可读，已从本地缓存 NFO 恢复；原刮削信息未被清空。'
        : '源目录里的 NFO 暂不可读，已从本地缓存 NFO 恢复；原刮削信息未被清空。'),
    item: merged,
  };
}

module.exports = { rereadLocalNfo, mergeNfo, findNfoEntry };
