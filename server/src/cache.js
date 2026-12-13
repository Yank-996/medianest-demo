'use strict';
/**
 * 刮削资源缓存（云盘场景的核心优化）。
 *
 * 设计要点：
 * 1. 扫描时只用一次 readdir 拿到目录清单；不再对每个图片/视频单独 stat。
 * 2. 云盘的 .nfo 与图片首次访问后复制到 cache/<库>/<条目>/，之后影视墙只读本地磁盘，
 *    彻底避免"每次滚动都去请求网盘图片"造成的卡顿与限流。
 * 3. 用 "文件名 + size + mtime" 做指纹；在 cacheVerifyHours 内直接信任缓存（0 次云盘请求），
 *    超期后才重新校验，兼顾更新与性能。
 * 4. 预取队列并发可配，失败只记录不阻塞，网盘临时抽风也不会让影视墙变空。
 * 5. 生成 200/300/400/600/780 多档缩略图与主色占位色，滚动加载更顺滑。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { ensureDir, readJson, writeJson, isImage, extOf, sha1 } = require('./util');

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.bmp': 'image/bmp', '.gif': 'image/gif' };

const POSTER_BASES = ['poster', 'folder', 'cover', 'show', 'movie', '{base}', '{base}-poster', '{base}_poster'];
const BACKDROP_BASES = ['fanart', 'backdrop', 'background', 'art', 'fanart1', 'fanart2', 'fanart3', 'fanart4', '{base}-fanart', '{base}-backdrop'];
const THUMB_BASES = ['thumb', '{base}-thumb', 'episode', '{base}'];
const LOGO_BASES = ['logo', 'clearlogo', '{base}-logo'];
const BANNER_BASES = ['banner', '{base}-banner'];
const LANDSCAPE_BASES = ['landscape', 'thumb', 'fanart'];
const CLEARART_BASES = ['clearart', '{base}-clearart'];
const DISCART_BASES = ['discart', 'disc', 'cdart'];

const VARIANTS = {
  poster: [200, 300, 400, 600, 780],
  backdrop: [600, 1280, 1920],
  thumb: [300, 480, 800],
  logo: [300, 600],
  banner: [600, 1000],
  landscape: [600, 1000],
  clearart: [400, 800],
  discart: [300, 600],
};

class TaskQueue {
  constructor(concurrency, logger) {
    this.concurrency = Math.max(1, concurrency || 1);
    this.log = logger;
    this.running = 0;
    this.queue = [];
    this.stat = { queued: 0, done: 0, failed: 0, skipped: 0, active: 0 };
    this._idleWaiters = [];
  }

  get size() { return this.queue.length + this.running; }

  push(task, meta = {}) {
    this.stat.queued++;
    return new Promise((resolve) => {
      this.queue.push({ task, meta, resolve });
      this._pump();
    });
  }

  _pump() {
    while (this.running < this.concurrency && this.queue.length) {
      const job = this.queue.shift();
      this.running++;
      this.stat.active = this.running;
      Promise.resolve()
        .then(() => job.task())
        .then((r) => { this.stat.done++; job.resolve(r); })
        .catch((e) => {
          this.stat.failed++;
          this.log.debug('缓存任务失败', job.meta && job.meta.itemId, e.message);
          job.resolve(null);
        })
        .finally(() => {
          this.running--;
          this.stat.active = this.running;
          this._pump();
          if (this.size === 0) this._idleWaiters.splice(0).forEach((fn) => fn());
        });
    }
  }

  onIdle() {
    if (this.size === 0) return Promise.resolve();
    return new Promise((resolve) => this._idleWaiters.push(resolve));
  }

  clear() { this.queue.length = 0; this.stat.queued = this.stat.done; }
}

class MediaCache {
  constructor(cfg, log, fsx, thumbs) {
    this.cfg = cfg;
    this.log = log;
    this.fsx = fsx;
    this.thumbs = thumbs;
    this.root = path.join(cfg.cacheDir, 'images');
    this.queue = new TaskQueue(cfg.scan.imagePool || 3, log);
    this.metaMem = new Map();
    this.metaLocks = new Map();
    this.syncInflight = new Map();
    this.colors = new Map();
    // 缓存目录大小统计可能遍历几千个缩略图；用短 TTL 缓存 + 后台计算，避免阻塞设置页
    this._sizeCache = { value: 0, at: 0, pending: null };
  }

  _remember(map, key, value, max) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > max) map.delete(map.keys().next().value);
  }

  /** 主色（用于图片加载前的占位，避免影视墙白闪） */
  colorOf(item) {
    if (!item) return null;
    const c = this.colors.get(item.libId + '|' + item.id);
    if (c) return c;
    const meta = this.metaMem.get(item.libId + '|' + item.id);
    return (meta && meta.images && meta.images.poster && meta.images.poster.color) || null;
  }

  async init() { await ensureDir(this.root); return this; }

  /** 设置页修改缓存目录后热切换，旧目录的索引/主色/大小统计不能继续复用。 */
  async setRoot(root) {
    this.root = root;
    this.metaMem.clear();
    this.colors.clear();
    this._sizeCache = { value: 0, at: 0, pending: null };
    await ensureDir(this.root);
    return this;
  }

  itemDir(libId, itemId) {
    return path.join(this.root, String(libId).replace(/[^\w.-]/g, '_'), String(itemId).replace(/[^\w.-]/g, '_'));
  }
  metaPath(libId, itemId) { return path.join(this.itemDir(libId, itemId), 'meta.json'); }

  async readMeta(libId, itemId) {
    const key = libId + '|' + itemId;
    if (this.metaMem.has(key)) return this.metaMem.get(key);
    const meta = await readJson(this.metaPath(libId, itemId), null);
    if (meta) this._remember(this.metaMem, key, meta, 4000);
    return meta;
  }

  /** 同一文件的 meta 读改写在进程内串行，避免扫描/刮削/缩略图互相覆盖。 */
  async withMetaLock(key, fn) {
    const prev = this.metaLocks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => gate, () => gate);
    this.metaLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.metaLocks.get(key) === tail) this.metaLocks.delete(key);
    }
  }

  async _writeMetaNow(libId, itemId, meta) {
    this._remember(this.metaMem, libId + '|' + itemId, meta, 4000);
    await writeJson(this.metaPath(libId, itemId), meta).catch(() => {});
  }

  async writeMeta(libId, itemId, meta) {
    return this.withMetaLock(libId + '|' + itemId, () => this._writeMetaNow(libId, itemId, meta));
  }

  /** 在锁内基于最新 meta 修改，避免 read-modify-write 丢更新。 */
  async mutateMeta(libId, itemId, fn) {
    const key = libId + '|' + itemId;
    return this.withMetaLock(key, async () => {
      let cur = this.metaMem.get(key);
      if (!cur) cur = await readJson(this.metaPath(libId, itemId), null);
      if (!cur) return null;
      const next = (await fn(cur)) || cur;
      await this._writeMetaNow(libId, itemId, next);
      return next;
    });
  }

  /**
   * 从目录清单 + NFO 里挑出图片（不产生任何额外 IO）
   * @param {Array<{name,isDir}>} entries
   */
  static resolveImages(entries, baseName, meta, type) {
    const files = entries.filter((e) => !e.isDir && IMAGE_EXT.has(extOf(e.name)));
    const byLower = new Map(files.map((f) => [f.name.toLowerCase(), f]));
    const isEpisode = type === 'episode';
    const pick = (bases, limit = 1) => {
      const out = [];
      for (const b of bases) {
        const base = String(b).replace('{base}', baseName || '');
        for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
          const hit = byLower.get((base + ext).toLowerCase());
          if (hit && !out.find((o) => o.name === hit.name)) { out.push(slim(hit)); break; }
        }
        if (out.length >= limit) break;
      }
      return out;
    };
    // NFO 里声明的本地图片作为兜底（Emby 导出的 <thumb> 一般就是同目录文件名）
    const nfoRefs = [];
    if (meta) {
      if (meta.thumbRef) nfoRefs.push(meta.thumbRef);
      if (Array.isArray(meta.fanartRefs)) nfoRefs.push(...meta.fanartRefs);
    }
    const fromNfo = () => {
      for (const ref of nfoRefs) {
        const name = String(ref).split('/').pop();
        const hit = name && byLower.get(name.toLowerCase());
        if (hit) return slim(hit);
      }
      return null;
    };

    const posterList = pick(isEpisode ? ['{base}-thumb', 'thumb', 'poster', 'folder'] : POSTER_BASES, 1);
    const backdrops = pick(BACKDROP_BASES, 4);
    const nfoOnly = fromNfo();
    const thumb = pick(THUMB_BASES, 1)[0] || null;
    return {
      poster: posterList[0] || (nfoOnly && IMAGE_EXT.has(extOf(nfoOnly.name)) ? nfoOnly : null) || null,
      backdrops,
      thumb,
      logo: pick(LOGO_BASES, 1)[0] || null,
      banner: pick(BANNER_BASES, 1)[0] || null,
      landscape: pick(LANDSCAPE_BASES, 1)[0] || null,
      clearart: pick(CLEARART_BASES, 1)[0] || null,
      discart: pick(DISCART_BASES, 1)[0] || null,
    };
  }

  /** 季度海报：Season01/poster.jpg 或 season01-poster.jpg（在剧集根目录） */
  static resolveSeasonPoster(entries, seasonNumber) {
    const n = String(Number(seasonNumber) || 1).padStart(2, '0');
    const n1 = String(Number(seasonNumber) || 1);
    const names = ['poster', 'folder', 'cover', `season${n}-poster`, `season${n1}-poster`, `season-${n}-poster`, `season${n}`, `season${n1}`];
    for (const base of names) {
      for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
        const hit = entries.find((e) => !e.isDir && e.name.toLowerCase() === (base + ext).toLowerCase());
        if (hit) return slim(hit);
      }
    }
    return null;
  }

  /**
   * 同步一个条目的图片到本地缓存。
   * @param {object} item 索引条目（含 libId, id, type, sourceDir, images 映射）
   * @param {object} opts {kind:'all'|'poster'|..., force:boolean, lazy:boolean}
   */
  async syncItem(item, opts = {}) {
    const key = item.libId + '|' + item.id;
    if (this.syncInflight.has(key)) return this.syncInflight.get(key);
    const p = this.withMetaLock(key, () => this._syncItem(item, opts))
      .finally(() => { if (this.syncInflight.get(key) === p) this.syncInflight.delete(key); });
    this.syncInflight.set(key, p);
    return p;
  }

  async _syncItem(item, opts = {}) {
    const libKind = opts.libKind || item.libKind || 'local';
    const dir = this.itemDir(item.libId, item.id);
    let meta = await this.readMeta(item.libId, item.id);
    const isNew = !meta;
    if (!meta) {
      meta = { version: 1, libId: item.libId, itemId: item.id, sourceDir: item.sourceDir, kind: libKind, images: {}, variants: {}, missing: [], updatedAt: 0, errors: [] };
    }
    meta.libKind = libKind;
    meta.sourceDir = item.sourceDir;
    if (opts.force) meta.updatedAt = 0;

    const now = Date.now();
    const ttlMs = ((this.cfg.scan.cacheVerifyHours ?? 24) || 0) * 3600 * 1000;
    const trustCache = !opts.force && ttlMs > 0 && meta.updatedAt && (now - meta.updatedAt) < ttlMs;

    const wanted = opts.kind && opts.kind !== 'all' ? [opts.kind] : ['poster', 'backdrops', 'thumb', 'logo', 'banner', 'landscape', 'clearart', 'discart'];
    const map = item.images || {};
    const statOf = opts.statOf || (async (name) => {
      const full = path.join(item.sourceDir, name);
      try { const st = await this.fsx.stat(full); return { size: st.size, mtimeMs: st.mtimeMs }; } catch { return null; }
    });
    const baseName = item.baseName || '';

    let changed = false;

    const cacheOne = async (kind, entry, index = 0) => {
      if (!entry) {
        const cur = kind === 'backdrops' ? (meta.images.backdrops || [])[index] : meta.images[kind];
        if (cur && cur.scraped) return cur; // 在线刮削写入的缓存图不受源目录图片变化影响
        if (meta.images[kind] || (kind === 'backdrops')) {
          // 源文件被删：清掉缓存，避免显示错图
          delete meta.images[kind];
          changed = true;
        }
        return null;
      }
      const src = path.join(item.sourceDir, entry.name);
      const prev = (kind === 'backdrops' ? (meta.images.backdrops || [])[index] : meta.images[kind]);
      const sameName = prev && prev.srcName === entry.name;
      if (sameName && entry.size && entry.mtimeMs && prev.size === entry.size && prev.mtimeMs === entry.mtimeMs) {
        return prev;
      }
      if (sameName && trustCache && (!prev.file || await existsSafe(path.join(dir, prev.file)))) {
        return prev;
      }
      // 本地库：直接引用源文件，只缓存缩略图；云盘库：把原图抓到本地
      let rel = null;
      if (libKind === 'cloud') {
        const ext = extOf(entry.name) || '.jpg';
        meta.srcFiles = meta.srcFiles || {};
        const already = meta.srcFiles[entry.name];
        if (already && await existsSafe(path.join(dir, already))) {
          rel = already; // 同一个文件被多个用途引用（如剧集 thumb 同时是 poster），只存一份
        } else {
          rel = path.join('images', kind === 'backdrops' ? `backdrop${index + 1}${ext}` : `${kind}${ext}`);
          try {
            await this.fsx.copyToLocal(src, path.join(dir, rel));
            meta.srcFiles[entry.name] = rel;
          } catch (e) {
            meta.errors = [...(meta.errors || []).slice(-5), { kind, name: entry.name, err: e.message, at: now }];
            // 复制失败时保留旧缓存（网盘临时故障不能把海报弄丢）
            return prev || null;
          }
        }
      }
      const st = entry.size ? entry : await statOf(entry.name) || {};
      const info = {
        srcName: entry.name,
        src,
        size: st.size || 0,
        mtimeMs: st.mtimeMs || 0,
        file: rel,
        cachedAt: now,
      };
      if (kind === 'backdrops') {
        meta.images.backdrops = meta.images.backdrops || [];
        meta.images.backdrops[index] = info;
      } else {
        meta.images[kind] = info;
      }
      changed = true;
      return info;
    };

    for (const kind of wanted) {
      if (kind === 'poster' || kind === 'thumb' || kind === 'logo' || kind === 'banner' || kind === 'landscape' || kind === 'clearart' || kind === 'discart') {
        const entry = map[kind];
        if (!entry) { if (meta.images[kind] && !meta.images[kind].scraped) { delete meta.images[kind]; changed = true; } continue; }
        if (trustCache && meta.images[kind] && meta.images[kind].srcName === entry.name) continue;
        await cacheOne(kind, entry);
      } else if (kind === 'backdrops') {
        const list = Array.isArray(map.backdrops) ? map.backdrops.slice(0, 4) : [];
        if (!list.length) continue;
        if (trustCache && meta.images.backdrops && meta.images.backdrops.length) continue;
        for (let i = 0; i < list.length; i++) await cacheOne('backdrops', list[i], i);
      }
    }

    meta.missing = ['poster', 'thumb', 'logo', 'banner', 'landscape', 'clearart', 'discart'].filter((k) => !(meta.images[k] && (meta.images[k].file || meta.images[k].src)));
    meta.updatedAt = now;

    // 主色占位（只对主图做，避免扫描时开销过大）
    if (meta.images.poster && !meta.images.poster.color && this.thumbs.enabled && (opts.withColor !== false)) {
      const p = meta.images.poster.file ? path.join(dir, meta.images.poster.file) : meta.images.poster.src;
      const color = await this.thumbs.averageColor(p).catch(() => null);
      if (color) {
        meta.images.poster.color = color;
        this._remember(this.colors, item.libId + '|' + item.id, color, 10000);
        changed = true;
      }
    }
    if (meta.images.poster && meta.images.poster.color) this._remember(this.colors, item.libId + '|' + item.id, meta.images.poster.color, 10000);

    if (changed || isNew || !(await existsSafe(this.metaPath(item.libId, item.id)))) {
      await this._writeMetaNow(item.libId, item.id, meta);
    }
    return meta;
  }

  /**
   * 返回可直接读取的图片路径；width 命中变体则返回缩略图。
   * @returns {{path, mime, etag}|null}
   */
  async imagePath(item, kind, opts = {}) {
    const width = Number(opts.width) || 0;
    const index = Number(opts.index) || 0;
    const cacheKind = kind === 'backdrop' ? 'backdrops' : kind;
    let meta = await this.readMeta(item.libId, item.id);
    if (!meta || !meta.images) meta = await this.syncItem(item, { libKind: item.libKind, kind: cacheKind });
    if (!meta) return null;
    let info = kind === 'backdrop' ? (meta.images.backdrops || [])[index] : meta.images[kind];
    if (!info) {
      // 懒加载：之前只同步过别的图片类型（例如首页先取 backdrop，详情页才要 poster）
      meta = (await this.syncItem(item, { libKind: item.libKind, kind: cacheKind })) || meta;
      info = kind === 'backdrop' ? (meta.images.backdrops || [])[index] : meta.images[kind];
    }
    if (!info && kind === 'poster' && meta.images.thumb) info = meta.images.thumb;
    if (!info && kind === 'backdrop' && meta.images.poster) info = meta.images.poster;
    if (!info) return null;
    const dir = this.itemDir(item.libId, item.id);
    const original = info.file ? path.join(dir, info.file) : info.src;
    if (!original || !(await existsSafe(original))) {
      if (info.file) {
        // 缓存文件丢了，重抓一次；只重试一次，避免源文件持续缺失时无限递归
        if (opts.retry === false) return null;
        try {
          const m2 = await this.syncItem(item, { libKind: item.libKind, kind: kind === 'backdrop' ? 'backdrops' : kind, force: true });
          const info2 = kind === 'backdrop' ? (m2.images.backdrops || [])[index] : m2.images[kind];
          if (!info2) return null;
          return this.imagePath(item, kind, { ...opts, width: 0, retry: false });
        } catch { return null; }
      }
      return null;
    }
    const etagBase = `${item.libId}-${item.id}-${kind}-${index}-${info.srcName}-${info.size}-${info.mtimeMs}`;
    if (width) {
      const allowed = pickVariant(width, kind);
      const vdir = path.join(dir, 'v');
      const vfile = path.join(vdir, `${kind}${index ? index + 1 : ''}@${allowed}${path.extname(original) === '.png' ? '.png' : '.jpg'}`);
      const vmeta = (meta.variants && meta.variants[`${kind}${index}@${allowed}`]);
      if (!(vmeta && vmeta.srcMtimeMs === info.mtimeMs && await existsSafe(vfile))) {
        const ok = await this.thumbs.resize(original, vfile, allowed).catch(() => false);
        if (ok) {
          await this.mutateMeta(item.libId, item.id, (cur) => {
            cur.variants = cur.variants || {};
            cur.variants[`${kind}${index}@${allowed}`] = { w: allowed, srcMtimeMs: info.mtimeMs, cachedAt: Date.now() };
            return cur;
          });
        }
      }
      if (await existsSafe(vfile)) {
        return { path: vfile, mime: MIME[path.extname(vfile)] || 'image/jpeg', etag: sha1(etagBase + '@' + allowed).slice(0, 24), width: allowed, color: info.color || null };
      }
    }
    return { path: original, mime: MIME[path.extname(original).toLowerCase()] || 'image/jpeg', etag: sha1(etagBase).slice(0, 24), width: null, color: info.color || null };
  }

  /** 把 NFO 原文也缓存下来（云盘断网后仍能重建索引）。扫描时直接写入，避免二次读取网盘 */
  async saveNfo(item, nfoName, buf, entries = []) {
    if (!buf || !nfoName) return null;
    const dir = this.itemDir(item.libId, item.id);
    await ensureDir(dir);
    const dest = path.join(dir, 'item.nfo');
    const meta = (await this.readMeta(item.libId, item.id)) || { version: 1, libId: item.libId, itemId: item.id, images: {}, variants: {}, updatedAt: 0 };
    await fsp.writeFile(dest, buf);
    const entry = entries.find((e) => e.name === nfoName);
    meta.nfo = { name: nfoName, size: (entry && entry.size) || buf.length, mtimeMs: (entry && entry.mtimeMs) || 0, file: 'item.nfo', cachedAt: Date.now() };
    await this.writeMeta(item.libId, item.id, meta);
    return meta.nfo;
  }

  /** 读取在线刮削结果（元数据随缓存一起保存，重扫/重启后仍生效） */
  async readScraped(item) {
    const meta = await this.readMeta(item.libId, item.id);
    return meta && meta.scraped ? meta.scraped : null;
  }

  /**
   * 保存刮削结果到缓存目录（不修改媒体目录）。
   * files: {poster:'scraped-poster.jpg', backdrop:'scraped-backdrop.jpg'}
   */
  async saveScraped(item, data, files = {}) {
    const key = item.libId + '|' + item.id;
    return this.withMetaLock(key, () => this._saveScraped(item, data, files));
  }

  async _saveScraped(item, data, files = {}) {
    const dir = this.itemDir(item.libId, item.id);
    await ensureDir(dir);
    const meta = (await this.readMeta(item.libId, item.id)) || {
      version: 1, libId: item.libId, itemId: item.id, images: {}, variants: {}, missing: [], updatedAt: 0,
    };
    meta.images = meta.images || {};
    meta.variants = meta.variants || {};
    const now = Date.now();
    const statInfo = async (rel) => {
      if (!rel) return null;
      try {
        const st = await fsp.stat(path.join(dir, rel));
        return { scraped: true, file: rel, size: st.size, mtimeMs: st.mtimeMs, cachedAt: now };
      } catch { return null; }
    };
    if (files.poster) {
      const p = await statInfo(files.poster);
      if (p) {
        meta.images.poster = { ...p, srcName: 'scraped:poster' };
        delete meta.variants['poster@300'];
        delete meta.variants['poster@600'];
      }
    }
    if (files.backdrop) {
      const b = await statInfo(files.backdrop);
      if (b) {
        meta.images.backdrops = [{ ...b, srcName: 'scraped:backdrop' }];
        delete meta.variants['backdrop0@1280'];
        delete meta.variants['backdrop0@1920'];
      }
    }
    meta.scraped = { ...data, scrapedAt: now };
    meta.missing = ['poster', 'thumb', 'logo', 'banner', 'landscape', 'clearart', 'discart']
      .filter((k) => !(meta.images[k] && (meta.images[k].file || meta.images[k].src)));
    meta.updatedAt = now;
    if (meta.images.poster) {
      const p = path.join(dir, meta.images.poster.file || '');
      const color = await this.thumbs.averageColor(p).catch(() => null);
      if (color) {
        meta.images.poster.color = color;
        this._remember(this.colors, item.libId + '|' + item.id, color, 10000);
      }
    }
    await this._writeMetaNow(item.libId, item.id, meta);
    return meta;
  }

  /** 把生成/下载的 NFO 写入缓存目录 */
  async saveGeneratedNfo(item, xml, source) {
    const dir = this.itemDir(item.libId, item.id);
    await ensureDir(dir);
    const dest = path.join(dir, 'item.nfo');
    await fsp.writeFile(dest, String(xml || ''), 'utf8');
    const meta = (await this.readMeta(item.libId, item.id)) || { version: 1, libId: item.libId, itemId: item.id, images: {}, variants: {}, updatedAt: 0 };
    const st = await fsp.stat(dest).catch(() => ({ size: 0, mtimeMs: 0 }));
    meta.nfo = { name: 'item.nfo', size: st.size, mtimeMs: st.mtimeMs, file: 'item.nfo', cachedAt: Date.now(), scraped: true, source: source || '' };
    await this.writeMeta(item.libId, item.id, meta);
    return meta.nfo;
  }

  /** 把 NFO 原文也缓存下来（云盘断网后仍能重建索引） */
  async cacheNfo(item, nfoName) {
    const dir = this.itemDir(item.libId, item.id);
    const meta = (await this.readMeta(item.libId, item.id)) || { version: 1, libId: item.libId, itemId: item.id, images: {}, variants: {}, updatedAt: 0 };
    if (meta.nfo && meta.nfo.name === nfoName && meta.nfo.size) {
      const f = path.join(dir, meta.nfo.file || '');
      if (await existsSafe(f)) return meta.nfo;
    }
    const src = path.join(item.sourceDir, nfoName);
    try {
      await this.fsx.copyToLocal(src, path.join(dir, 'item.nfo'));
      const st = await this.fsx.stat(src).catch(() => ({ size: 0 }));
      meta.nfo = { name: nfoName, size: st.size, file: 'item.nfo', cachedAt: Date.now() };
      await this.writeMeta(item.libId, item.id, meta);
      return meta.nfo;
    } catch (e) {
      this.log.debug('NFO 缓存失败', item.id, e.message);
      return null;
    }
  }

  async cacheSubtitle(item, subName) {
    const dir = this.itemDir(item.libId, item.id);
    // 外挂字幕现在支持 Subs/ 等子目录，缓存时保留相对目录结构，
    // 同时拒绝 .. 越界，避免被构造的文件名写到缓存目录之外。
    const rel = String(subName || '').replace(/\\/g, '/').replace(/^\.?\//, '');
    if (!rel || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;
    const safe = rel.split('/').map((seg) => seg.replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_')).join('/');
    const dest = path.join(dir, 'subs', safe);
    if (await existsSafe(dest)) return dest;
    try {
      await this.fsx.copyToLocal(path.join(item.sourceDir, ...rel.split('/')), dest);
      return dest;
    } catch { return null; }
  }

  /** 队列化预取（扫描完成后后台跑，避免阻塞接口） */
  enqueue(item, opts = {}) {
    return this.queue.push(() => this.syncItem(item, opts), { itemId: item.id });
  }

  stats() {
    return { ...this.queue.stat, queuedLeft: this.queue.size, concurrency: this.queue.concurrency };
  }

  /**
   * 非阻塞地读取缓存目录大小。首次调用立刻返回 0 并在后台统计，
   * 统计完成后 60 秒内直接复用，避免每次打开设置页都递归 stat 整个缓存目录。
   */
  sizeInfo(ttlMs = 60000) {
    const now = Date.now();
    const box = this._sizeCache;
    if (!box.at || now - box.at >= ttlMs) {
      if (!box.pending) {
        box.pending = this.dirSize()
          .then((value) => {
            box.value = value;
            box.at = Date.now();
            return value;
          })
          .catch(() => 0)
          .finally(() => { box.pending = null; });
      }
    }
    return { size: box.value, at: box.at, pending: !!box.pending };
  }

  async dirSize(dir = this.root) {
    let total = 0;
    try {
      const ents = await fsp.readdir(dir, { withFileTypes: true });
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) total += await this.dirSize(p);
        else { const st = await fsp.stat(p); total += st.size; }
      }
    } catch { /* ignore */ }
    return total;
  }

  async pruneOrphans(validKeys) {
    // validKeys: Set('libId|itemId')
    let removed = 0;
    try {
      const libs = await fsp.readdir(this.root, { withFileTypes: true });
      for (const lib of libs) {
        if (!lib.isDirectory()) continue;
        const items = await fsp.readdir(path.join(this.root, lib.name), { withFileTypes: true });
        for (const it of items) {
          if (!it.isDirectory()) continue;
          if (!validKeys.has(lib.name + '|' + it.name)) {
            await fsp.rm(path.join(this.root, lib.name, it.name), { recursive: true, force: true });
            removed++;
          }
        }
      }
    } catch { /* ignore */ }
    return removed;
  }
}

function slim(entry) {
  if (!entry) return null;
  return { name: entry.name, size: entry.size || 0, mtimeMs: entry.mtimeMs || 0 };
}

function pickVariant(width, kind) {
  const list = VARIANTS[kind] || VARIANTS.poster;
  const w = Number(width) || 300;
  const allowed = list.find((v) => v >= w) || list[list.length - 1];
  return allowed;
}

async function existsSafe(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

module.exports = { MediaCache, TaskQueue, existsSafe, IMAGE_EXT, MIME };
