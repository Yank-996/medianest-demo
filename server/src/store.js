'use strict';
/**
 * 索引存储层。
 * 优先使用 Node 22+ 内置的 node:sqlite（无第三方依赖）；不可用时自动退化为 JSON 索引。
 * 存的是"刮削后的元数据 + 缓存图片索引"，不存视频本体。
 */
const fs = require('node:fs');
const path = require('node:path');
const { ensureDir, writeFileAtomic, readJson } = require('./util');

function hydrateRow(row) {
  let data = {};
  try { data = row.data ? JSON.parse(row.data) : {}; } catch { data = {}; }
  return {
    id: row.id,
    libId: row.lib_id,
    type: row.type,
    parentId: row.parent_id || null,
    title: row.title || '',
    sortTitle: row.sort_title || '',
    year: row.year || null,
    season: row.season === null || row.season === undefined ? null : row.season,
    episode: row.episode === null || row.episode === undefined ? null : row.episode,
    path: row.path || '',
    size: row.size || 0,
    mtimeMs: row.mtime || 0,
    fingerprint: row.fingerprint || '',
    addedAt: row.added_at || 0,
    updatedAt: row.updated_at || 0,
    ...data,
    hidden: !!(row.hidden === 1 || row.hidden === true || data.hidden),
    partOf: row.part_of || data.partOf || null,
  };
}

function rowOf(item) {
  const { id, libId, type, parentId, title, sortTitle, year, season, episode, path: p, size, mtimeMs, fingerprint, addedAt, updatedAt, hidden, partOf, ...rest } = item;
  return {
    id, lib_id: libId, type, parent_id: parentId || null,
    title: title || '', sort_title: sortTitle || '', year: year || null,
    season: season ?? null, episode: episode ?? null,
    path: p || '', size: size || 0, mtime: mtimeMs || 0, fingerprint: fingerprint || '',
    added_at: addedAt || Date.now(), updated_at: updatedAt || Date.now(),
    hidden: hidden ? 1 : 0, part_of: partOf || null,
    data: JSON.stringify(rest),
  };
}

const SORTS = {
  title: (a, b) => String(a.sortTitle || a.title).localeCompare(String(b.sortTitle || b.title), 'zh-CN'),
  filename: (a, b) => String(a.sortTitle || a.title).localeCompare(String(b.sortTitle || b.title), 'en'),
  filenameDesc: (a, b) => String(b.sortTitle || b.title).localeCompare(String(a.sortTitle || a.title), 'en'),
  added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
  old: (a, b) => (a.addedAt || 0) - (b.addedAt || 0),
  taken: (a, b) => (b.takenAt || b.addedAt || 0) - (a.takenAt || a.addedAt || 0),
  takenAsc: (a, b) => (a.takenAt || a.addedAt || 0) - (b.takenAt || b.addedAt || 0),
  year: (a, b) => (b.year || 0) - (a.year || 0),
  rating: (a, b) => (b.rating || 0) - (a.rating || 0),
  premiered: (a, b) => String(b.premiered || '').localeCompare(String(a.premiered || '')),
  episode: (a, b) => (a.season || 0) - (b.season || 0) || (a.episode || 0) - (b.episode || 0),
  part: (a, b) => (a.partNumber || 0) - (b.partNumber || 0),
};

class SqliteStore {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.kind = 'sqlite';
    this.dbFile = path.join(cfg.dataDir, 'library.db');
    const { DatabaseSync } = require('node:sqlite');
    ensureDir(cfg.dataDir);
    this.db = new DatabaseSync(this.dbFile);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS items(
        id TEXT PRIMARY KEY, lib_id TEXT, type TEXT, parent_id TEXT,
        title TEXT, sort_title TEXT, year INTEGER, season INTEGER, episode INTEGER,
        path TEXT, size INTEGER, mtime INTEGER, fingerprint TEXT,
        added_at INTEGER, updated_at INTEGER, data TEXT,
        hidden INTEGER DEFAULT 0, part_of TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_items_lib ON items(lib_id, type);
      CREATE INDEX IF NOT EXISTS idx_items_lib_added ON items(lib_id, type, added_at DESC);
      CREATE INDEX IF NOT EXISTS idx_items_added ON items(added_at DESC);
      CREATE INDEX IF NOT EXISTS idx_items_parent ON items(parent_id);
      CREATE TABLE IF NOT EXISTS user_favorites(
        user_id TEXT NOT NULL, item_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(user_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_favorites ON user_favorites(user_id, created_at);
      CREATE TABLE IF NOT EXISTS progress(
        item_id TEXT PRIMARY KEY, position REAL, duration REAL, played INTEGER, updated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS user_progress(
        user_id TEXT NOT NULL, item_id TEXT NOT NULL, position REAL, duration REAL, played INTEGER, updated_at INTEGER, client_at INTEGER DEFAULT 0,
        PRIMARY KEY(user_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_progress ON user_progress(user_id, updated_at);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
    `);
    // 旧索引库平滑升级：补充拆分视频/文件堆叠用到的隐藏子条目字段
    const cols = new Set(this.db.prepare('PRAGMA table_info(items)').all().map((c) => c.name));
    if (!cols.has('hidden')) this.db.exec('ALTER TABLE items ADD COLUMN hidden INTEGER DEFAULT 0');
    if (!cols.has('part_of')) this.db.exec('ALTER TABLE items ADD COLUMN part_of TEXT');
    const pcols = new Set(this.db.prepare('PRAGMA table_info(user_progress)').all().map((c) => c.name));
    if (!pcols.has('client_at')) this.db.exec('ALTER TABLE user_progress ADD COLUMN client_at INTEGER DEFAULT 0');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_items_part ON items(part_of); CREATE INDEX IF NOT EXISTS idx_items_hidden ON items(hidden);');
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_items_lib_parent ON items(lib_id, parent_id, season, episode);
      CREATE INDEX IF NOT EXISTS idx_items_sort_title ON items(sort_title COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_items_type_added ON items(type, added_at DESC);`);
    // 旧版进度按单用户存储；迁移为本地匿名用户的进度，原数据不丢
    try {
      this.db.exec(`INSERT OR IGNORE INTO user_progress(user_id, item_id, position, duration, played, updated_at)
        SELECT 'local', item_id, position, duration, played, updated_at FROM progress`);
    } catch { /* ignore */ }
    this._upsert = this.db.prepare(`
      INSERT INTO items(id, lib_id, type, parent_id, title, sort_title, year, season, episode, path, size, mtime, fingerprint, added_at, updated_at, data, hidden, part_of)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        lib_id=excluded.lib_id, type=excluded.type, parent_id=excluded.parent_id,
        title=excluded.title, sort_title=excluded.sort_title, year=excluded.year,
        season=excluded.season, episode=excluded.episode, path=excluded.path,
        size=excluded.size, mtime=excluded.mtime, fingerprint=excluded.fingerprint,
        updated_at=excluded.updated_at, data=excluded.data,
        hidden=excluded.hidden, part_of=excluded.part_of
    `);
    this._get = this.db.prepare('SELECT * FROM items WHERE id = ?');
    this._del = this.db.prepare('DELETE FROM items WHERE id = ?');
    this._delLib = this.db.prepare('DELETE FROM items WHERE lib_id = ?');
    this._all = this.db.prepare('SELECT * FROM items');  }

  async init() { return this; }

  putItem(item) {
    const r = rowOf(item);
    this._upsert.run(r.id, r.lib_id, r.type, r.parent_id, r.title, r.sort_title, r.year, r.season, r.episode, r.path, r.size, r.mtime, r.fingerprint, r.added_at, r.updated_at, r.data, r.hidden, r.part_of);
    return item;
  }

  putItems(items) {
    if (!items.length) return 0;
    this.db.exec('BEGIN');
    try {
      for (const it of items) this.putItem(it);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return items.length;
  }

  getItem(id) {
    const row = this._get.get(String(id));
    return row ? hydrateRow(row) : null;
  }

  listItems(filter = {}) {
    // 搜索/标签/演员以及非列字段排序仍走内存过滤；首页和媒体库列表直接下推 SQL，
    // 避免每次请求都把整库条目的 JSON 解析一遍（旧实现首页实测约 2.5s）。
    const sortTypes = filter.type ? (Array.isArray(filter.type) ? filter.type : [filter.type]) : [];
    const needsMemory = !!(filter.q || filter.tag || filter.actor || filter.artist)
      || ['title', 'rating', 'premiered', 'part'].includes(filter.sort)
      || (filter.sort === 'episode' && sortTypes.includes('track'));
    if (needsMemory) {
      const rows = this._all.all().map(hydrateRow);
      return filterItems(rows, filter);
    }
    const where = [];
    const params = [];
    if (!filter.includeHidden) where.push('COALESCE(hidden,0)=0');
    if (filter.libId) { where.push('lib_id = ?'); params.push(String(filter.libId)); }
    if (filter.partOf) { where.push('part_of = ?'); params.push(String(filter.partOf)); }
    if (filter.type) {
      const types = (Array.isArray(filter.type) ? filter.type : [filter.type]).map(String);
      if (!types.length) where.push('1=0');
      else { where.push('type IN (' + types.map(() => '?').join(',') + ')'); params.push(...types); }
    }
    if (filter.parentId !== undefined) {
      if (filter.parentId === null || filter.parentId === '') where.push('parent_id IS NULL');
      else { where.push('parent_id = ?'); params.push(String(filter.parentId)); }
    }
    if (filter.hasParent === false) where.push('parent_id IS NULL');
    if (filter.hasParent === true) where.push('parent_id IS NOT NULL');
    if (filter.ids) {
      const ids = Array.from(new Set(filter.ids.map(String)));
      if (!ids.length) where.push('1=0');
      else { where.push('id IN (' + ids.map(() => '?').join(',') + ')'); params.push(...ids); }
    }
    if (filter.since) { where.push('added_at >= ?'); params.push(Number(filter.since) || 0); }
    if (filter.folder !== undefined) {
      where.push("COALESCE(json_extract(data, '$.folder'), '') = ?");
      params.push(String(filter.folder || ''));
    }
    if (filter.folders) {
      const folders = Array.from(new Set(filter.folders.map((x) => String(x || ''))));
      if (!folders.length) where.push('1=0');
      else {
        where.push("COALESCE(json_extract(data, '$.folder'), '') IN (" + folders.map(() => '?').join(',') + ')');
        params.push(...folders);
      }
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const order = filter.sort === 'title'
      ? 'sort_title COLLATE NOCASE ASC, title COLLATE NOCASE ASC'
      : filter.sort === 'filename' ? 'sort_title COLLATE NOCASE ASC, title COLLATE NOCASE ASC'
      : filter.sort === 'filenameDesc' ? 'sort_title COLLATE NOCASE DESC, title COLLATE NOCASE DESC'
      : filter.sort === 'old' ? 'added_at ASC, id ASC'
      : filter.sort === 'taken' ? "COALESCE(CAST(json_extract(data, '$.takenAt') AS INTEGER), added_at) DESC, added_at DESC"
      : filter.sort === 'takenAsc' ? "COALESCE(CAST(json_extract(data, '$.takenAt') AS INTEGER), added_at) ASC, added_at ASC"
      : filter.sort === 'year' ? 'year DESC, added_at DESC'
      : filter.sort === 'episode' ? 'season ASC, episode ASC, added_at DESC'
      : 'added_at DESC, id ASC';
    const total = Number(this.db.prepare('SELECT COUNT(*) c FROM items' + whereSql).get(...params).c) || 0;
    const offset = Math.max(0, Number(filter.offset) || 0);
    let sql = 'SELECT * FROM items' + whereSql + ' ORDER BY ' + order;
    let args = params;
    if (filter.limit === undefined) sql += ' LIMIT -1 OFFSET ?';
    else sql += ' LIMIT ? OFFSET ?';
    if (filter.limit === undefined) args = params.concat([offset]);
    else args = params.concat([Math.max(0, Number(filter.limit) || 0), offset]);
    const rows = this.db.prepare(sql).all(...args).map(hydrateRow);
    return { items: rows, total };
  }

  listHomeFolders(libId, types) {
    const list = (Array.isArray(types) ? types : [types]).map(String).filter(Boolean);
    if (!list.length) return [];
    const sql = `
      WITH f AS (
        SELECT id, type, title, added_at,
               COALESCE(json_extract(data, '$.folder'), '') AS folder,
               COALESCE(CAST(json_extract(data, '$.takenAt') AS INTEGER), added_at) AS taken_at
        FROM items
        WHERE lib_id = ? AND type IN (${list.map(() => '?').join(',')}) AND COALESCE(hidden, 0) = 0
      ), ranked AS (
        SELECT folder, id, type, title,
               COUNT(*) OVER (PARTITION BY folder) AS total,
               SUM(CASE WHEN type = 'photo' THEN 1 ELSE 0 END) OVER (PARTITION BY folder) AS photos,
               MAX(taken_at) OVER (PARTITION BY folder) AS latest,
               ROW_NUMBER() OVER (PARTITION BY folder ORDER BY taken_at DESC, added_at DESC, id) AS rn
        FROM f
      )
      SELECT folder, total, photos, total - photos AS videos, latest, id AS cover_id, type AS cover_type, title AS cover_title
      FROM ranked WHERE rn = 1
      ORDER BY folder`;
    return this.db.prepare(sql).all(String(libId), ...list).map((r) => ({
      folder: r.folder || '',
      total: Number(r.total) || 0,
      photos: Number(r.photos) || 0,
      videos: Number(r.videos) || 0,
      latest: Number(r.latest) || 0,
      cover: r.cover_id ? { id: r.cover_id, type: r.cover_type, title: r.cover_title || '' } : null,
    }));
  }

  countByLib() {
    const rows = this.db.prepare('SELECT lib_id, type, COUNT(*) c FROM items WHERE COALESCE(hidden,0)=0 GROUP BY lib_id, type').all();
    return rows;
  }

  /** 条目换 id（整理后文件路径变了）：写入新记录、迁移进度/收藏、删除旧记录 */
  rekeyItem(oldId, next) {
    const old = String(oldId);
    const fresh = String((next && next.id) || '');
    if (!fresh) throw new Error('rekeyItem 缺少新 id');
    if (old === fresh) return this.putItem(next);
    this.db.exec('BEGIN');
    try {
      this.putItem(next);
      this.db.prepare('INSERT OR REPLACE INTO progress(item_id, position, duration, played, updated_at) SELECT ?, position, duration, played, updated_at FROM progress WHERE item_id = ?').run(fresh, old);
      this.db.prepare('DELETE FROM progress WHERE item_id = ?').run(old);
      this.db.prepare('INSERT OR REPLACE INTO user_progress(user_id, item_id, position, duration, played, updated_at, client_at) SELECT user_id, ?, position, duration, played, updated_at, client_at FROM user_progress WHERE item_id = ?').run(fresh, old);
      this.db.prepare('DELETE FROM user_progress WHERE item_id = ?').run(old);
      this.db.prepare('INSERT OR REPLACE INTO user_favorites(user_id, item_id, created_at) SELECT user_id, ?, created_at FROM user_favorites WHERE item_id = ?').run(fresh, old);
      this.db.prepare('DELETE FROM user_favorites WHERE item_id = ?').run(old);
      this.db.prepare('DELETE FROM items WHERE id = ?').run(old);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return next;
  }

  deleteItem(id) {
    const itemId = String(id);
    const parts = this.db.prepare('SELECT id FROM items WHERE part_of = ?').all(itemId);
    this.db.exec('BEGIN');
    try {
      for (const p of parts) {
        this.db.prepare('DELETE FROM user_favorites WHERE item_id = ?').run(p.id);
        this.db.prepare('DELETE FROM progress WHERE item_id = ?').run(p.id);
        this.db.prepare('DELETE FROM user_progress WHERE item_id = ?').run(p.id);
      }
      this.db.prepare('DELETE FROM items WHERE part_of = ?').run(itemId);
      this.db.prepare('DELETE FROM user_favorites WHERE item_id = ?').run(itemId);
      this.db.prepare('DELETE FROM progress WHERE item_id = ?').run(itemId);
      this.db.prepare('DELETE FROM user_progress WHERE item_id = ?').run(itemId);
      this._del.run(itemId);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }
  deleteLibrary(libId) {
    const lid = String(libId);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM user_progress WHERE item_id IN (SELECT id FROM items WHERE lib_id = ?)').run(lid);
      this.db.prepare('DELETE FROM progress WHERE item_id IN (SELECT id FROM items WHERE lib_id = ?)').run(lid);
      this.db.prepare('DELETE FROM user_favorites WHERE item_id IN (SELECT id FROM items WHERE lib_id = ?)').run(lid);
      this._delLib.run(lid);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  /** 删除不再存在的条目（lib 内未出现在 keepIds 中） */
  pruneMissing(libId, keepIds) {
    const rows = this.db.prepare('SELECT id FROM items WHERE lib_id = ?').all(String(libId));
    const keep = new Set(keepIds);
    let removed = 0;
    this.db.exec('BEGIN');
    try {
      for (const r of rows) {
        if (!keep.has(r.id)) {
          this.db.prepare('DELETE FROM user_favorites WHERE item_id = ?').run(r.id);
          this.db.prepare('DELETE FROM progress WHERE item_id = ?').run(r.id);
          this.db.prepare('DELETE FROM user_progress WHERE item_id = ?').run(r.id);
          this._del.run(r.id);
          removed++;
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return removed;
  }

  setProgress(itemId, { position = 0, duration = 0, played = false, at = 0, manual = false } = {}, userId = 'local') {
    // 手动“标记已看/未看”必须立即生效，不能用客户端时间戳把它挡回去；
    // 同时记下手动标记时间，后续只有更新的真实播放进度才能把“已看”改回“未看”。
    const clientAt = Math.max(0, Number(at) || 0) || (manual ? Date.now() : 0);
    const positionNext = manual
      ? 'excluded.position'
      : 'CASE WHEN excluded.client_at >= user_progress.client_at THEN excluded.position ELSE user_progress.position END';
    const durationNext = manual
      ? 'CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE user_progress.duration END'
      : 'CASE WHEN excluded.client_at >= user_progress.client_at AND excluded.duration > 0 THEN excluded.duration ELSE user_progress.duration END';
    const playedNext = manual
      ? 'excluded.played'
      : `CASE
          WHEN excluded.client_at > user_progress.client_at THEN excluded.played
          WHEN excluded.client_at = user_progress.client_at AND excluded.played = 1 THEN 1
          ELSE user_progress.played
        END`;
    const updatedNext = manual
      ? 'excluded.updated_at'
      : 'CASE WHEN excluded.client_at >= user_progress.client_at THEN excluded.updated_at ELSE user_progress.updated_at END';
    this.db.prepare(`INSERT INTO user_progress(user_id, item_id, position, duration, played, updated_at, client_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(user_id, item_id) DO UPDATE SET
      position=${positionNext},
      duration=${durationNext},
      played=${playedNext},
      client_at=MAX(user_progress.client_at, excluded.client_at),
      updated_at=${updatedNext}`).run(String(userId || 'local'), String(itemId), Number(position) || 0, Number(duration) || 0, played ? 1 : 0, Date.now(), clientAt);
  }

  deleteProgress(itemId, userId = 'local') {
    this.db.prepare('DELETE FROM user_progress WHERE user_id = ? AND item_id = ?').run(String(userId || 'local'), String(itemId));
    this.db.prepare('DELETE FROM progress WHERE item_id = ?').run(String(itemId));
  }

  getProgress(itemId, userId = 'local') {
    const r = this.db.prepare('SELECT * FROM user_progress WHERE user_id = ? AND item_id = ?').get(String(userId || 'local'), String(itemId));
    return r ? { itemId: r.item_id, position: r.position, duration: r.duration, played: !!r.played, updatedAt: r.updated_at, userId: r.user_id } : null;
  }

  listProgress(limit = 40, userId = 'local') {
    return this.db.prepare('SELECT * FROM user_progress WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?').all(String(userId || 'local'), limit)
      .map((r) => ({ itemId: r.item_id, position: r.position, duration: r.duration, played: !!r.played, updatedAt: r.updated_at, userId: r.user_id }));
  }

  setFavorite(itemId, favorite, userId = 'local') {
    const uid = String(userId || 'local');
    const id = String(itemId);
    if (favorite) {
      this.db.prepare('INSERT INTO user_favorites(user_id, item_id, created_at) VALUES(?,?,?) ON CONFLICT(user_id, item_id) DO NOTHING')
        .run(uid, id, Date.now());
    } else {
      this.db.prepare('DELETE FROM user_favorites WHERE user_id = ? AND item_id = ?').run(uid, id);
    }
  }

  isFavorite(itemId, userId = 'local') {
    return !!this.db.prepare('SELECT 1 FROM user_favorites WHERE user_id = ? AND item_id = ?').get(String(userId || 'local'), String(itemId));
  }

  listFavorites(limit = 200, userId = 'local') {
    return this.db.prepare('SELECT * FROM user_favorites WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(String(userId || 'local'), Math.max(1, Number(limit) || 200))
      .map((r) => ({ itemId: r.item_id, createdAt: r.created_at, userId: r.user_id }));
  }

  /** 收藏 + 条目一次 JOIN 取回，避免逐条 getItem 的 N+1。 */
  listFavoriteItems(limit = 200, userId = 'local') {
    const rows = this.db.prepare(`SELECT i.*, f.created_at AS favorited_at
      FROM user_favorites f JOIN items i ON i.id = f.item_id
      WHERE f.user_id = ? ORDER BY f.created_at DESC LIMIT ?`)
      .all(String(userId || 'local'), Math.max(1, Number(limit) || 200));
    return rows.map((r) => ({ ...hydrateRow(r), favoritedAt: r.favorited_at }));
  }

  countFavorites(userId = 'local') {
    const r = this.db.prepare('SELECT COUNT(*) c FROM user_favorites WHERE user_id = ?').get(String(userId || 'local'));
    return r ? r.c : 0;
  }

  getSetting(key, fallback = null) {
    const r = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(String(key));
    if (!r) return fallback;
    try { return JSON.parse(r.value); } catch { return r.value; }
  }

  setSetting(key, value) {
    this.db.prepare('INSERT INTO settings(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(String(key), JSON.stringify(value));
  }

  vacuum() { try { this.db.exec('VACUUM'); } catch { /* ignore */ } }
  close() { try { this.db.close(); } catch { /* ignore */ } }
}

/** 老旧 Node 环境的兜底实现（全内存 + JSON 落盘） */
class JsonStore {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.kind = 'json';
    this.file = path.join(cfg.dataDir, 'library.json');
    this.items = new Map();
    this.progress = new Map();
    this.favorites = new Map();
    this.settings = new Map();
    this._dirty = false;
    this._timer = null;
  }

  async init() {
    const saved = await readJson(this.file, null);
    if (saved && Array.isArray(saved.items)) for (const it of saved.items) this.items.set(it.id, it);
    if (saved && saved.progress) for (const p of saved.progress) {
      const uid = p.userId || 'local';
      this.progress.set(uid + '|' + p.itemId, { ...p, userId: uid });
    }
    if (saved && saved.settings) for (const s of saved.settings) this.settings.set(s.key, s.value);
    if (saved && saved.favorites) for (const f of saved.favorites) {
      const uid = f.userId || 'local';
      this.favorites.set(uid + '|' + f.itemId, { ...f, userId: uid });
    }
    return this;
  }

  _touch() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => this.flush(), 1500);
    if (this._timer.unref) this._timer.unref();
  }

  async flush() {
    if (!this._dirty) return;
    this._dirty = false;
    const payload = {
      items: [...this.items.values()],
      progress: [...this.progress.values()],
      favorites: [...this.favorites.values()],
      settings: [...this.settings.entries()].map(([key, value]) => ({ key, value })),
    };
    await writeFileAtomic(this.file, JSON.stringify(payload));
  }

  rekeyItem(oldId, next) {
    const old = String(oldId);
    if (old === String(next.id)) return this.putItem(next);
    this.items.set(next.id, next);
    this.items.delete(old);
    for (const [key, f] of this.favorites) if (f.itemId === old) { this.favorites.delete(key); this.favorites.set(f.userId + '|' + next.id, { ...f, itemId: next.id }); }
    for (const [key, p] of this.progress) if (p.itemId === old) { this.progress.delete(key); this.progress.set(next.id, { ...p, itemId: next.id }); }
    this._touch();
    return next;
  }
  putItem(item) { this.items.set(item.id, item); this._touch(); return item; }
  putItems(items) { for (const it of items) this.items.set(it.id, it); this._touch(); return items.length; }
  getItem(id) { return this.items.get(String(id)) || null; }
  listItems(filter = {}) { return filterItems([...this.items.values()], filter); }
  listHomeFolders(libId, types) {
    const typeList = (Array.isArray(types) ? types : [types]).map(String);
    const groups = new Map();
    for (const it of this.items.values()) {
      if (it.hidden || it.libId !== libId || !typeList.includes(it.type)) continue;
      const key = String(it.folder || '');
      let g = groups.get(key);
      if (!g) { g = { folder: key, total: 0, photos: 0, videos: 0, latest: 0, cover: null, coverAt: -1 }; groups.set(key, g); }
      g.total += 1;
      if (it.type === 'photo') g.photos += 1; else g.videos += 1;
      const at = Number(it.takenAt || it.addedAt || 0);
      if (at > g.latest) g.latest = at;
      if (at > g.coverAt) { g.coverAt = at; g.cover = { id: it.id, type: it.type, title: it.title || '' }; }
    }
    return [...groups.values()].map(({ coverAt, ...rest }) => rest).sort((a, b) => a.folder.localeCompare(b.folder));
  }
  countByLib() {
    const acc = new Map();
    for (const it of this.items.values()) {
      if (it.hidden) continue;
      const k = it.libId + '|' + it.type;
      acc.set(k, (acc.get(k) || 0) + 1);
    }
    return [...acc.entries()].map(([k, c]) => ({ lib_id: k.split('|')[0], type: k.split('|')[1], c }));
  }
  _removeProgress(itemId) {
    const id = String(itemId);
    for (const [key, p] of this.progress) if (p.itemId === id) this.progress.delete(key);
  }
  deleteItem(id) {
    const itemId = String(id);
    for (const [pid, it] of [...this.items]) if (it.partOf === itemId) {
      this.items.delete(pid);
      for (const [key, f] of this.favorites) if (f.itemId === pid) this.favorites.delete(key);
      this._removeProgress(pid);
    }
    this.items.delete(itemId);
    for (const [key, f] of this.favorites) if (f.itemId === itemId) this.favorites.delete(key);
    this._removeProgress(itemId);
    this._touch();
  }
  deleteLibrary(libId) {
    const removed = new Set();
    for (const [id, it] of this.items) if (it.libId === libId) { this.items.delete(id); removed.add(id); }
    for (const [key, f] of this.favorites) if (removed.has(f.itemId)) this.favorites.delete(key);
    for (const id of removed) this._removeProgress(id);
    this._touch();
  }
  pruneMissing(libId, keepIds) {
    const keep = new Set(keepIds);
    let removed = 0;
    for (const [id, it] of this.items) {
      if (it.libId === libId && !keep.has(id)) {
        this.items.delete(id);
        for (const [key, f] of this.favorites) if (f.itemId === id) this.favorites.delete(key);
        this._removeProgress(id);
        removed++;
      }
    }
    if (removed) this._touch();
    return removed;
  }
  setProgress(itemId, { position = 0, duration = 0, played = false, at = 0, manual = false } = {}, userId = 'local') {
    const uid = String(userId || 'local');
    const key = uid + '|' + String(itemId);
    const prev = this.progress.get(key);
    const clientAt = Math.max(0, Number(at) || 0) || (manual ? Date.now() : 0);
    const prevAt = Math.max(0, Number(prev && prev.clientAt) || 0);
    // 旧客户端不带 at 的进度上报不能覆盖手动标记；带 at 的真实播放进度则可以清除“已看”。
    const behind = !!prev && clientAt < prevAt;
    const applyPos = manual || !prev || !behind;
    let nextPlayed;
    if (manual) nextPlayed = !!played;
    else if (clientAt > prevAt) nextPlayed = !!played;
    else if (clientAt === prevAt && played) nextPlayed = true;
    else nextPlayed = prev ? !!prev.played : false;
    this.progress.set(key, {
      itemId: String(itemId), userId: uid,
      position: applyPos ? (Number(position) || 0) : prev.position,
      duration: manual
        ? (Number(duration) || (prev && prev.duration) || 0)
        : (applyPos && Number(duration) > 0 ? Number(duration) : ((prev && prev.duration) || 0)),
      played: nextPlayed,
      clientAt: Math.max(prevAt, clientAt),
      updatedAt: applyPos ? Date.now() : (prev.updatedAt || Date.now()),
    });
    this._touch();
  }
  deleteProgress(itemId, userId = 'local') {
    this.progress.delete(String(userId || 'local') + '|' + String(itemId));
    this._touch();
  }
  getProgress(itemId, userId = 'local') { return this.progress.get(String(userId || 'local') + '|' + String(itemId)) || null; }
  listProgress(limit = 40, userId = 'local') {
    const uid = String(userId || 'local');
    return [...this.progress.values()].filter((p) => (p.userId || 'local') === uid)
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }
  setFavorite(itemId, favorite, userId = 'local') {
    const uid = String(userId || 'local');
    const id = String(itemId);
    const key = uid + '|' + id;
    if (favorite) {
      if (!this.favorites.has(key)) this.favorites.set(key, { itemId: id, userId: uid, createdAt: Date.now() });
    } else {
      this.favorites.delete(key);
    }
    this._touch();
  }
  isFavorite(itemId, userId = 'local') {
    return this.favorites.has(String(userId || 'local') + '|' + String(itemId));
  }
  listFavorites(limit = 200, userId = 'local') {
    const uid = String(userId || 'local');
    return [...this.favorites.values()].filter((f) => f.userId === uid)
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, Math.max(1, Number(limit) || 200));
  }
  listFavoriteItems(limit = 200, userId = 'local') {
    return this.listFavorites(limit, userId).map((f) => {
      const it = this.items.get(f.itemId);
      return it ? { ...it, favoritedAt: f.createdAt } : null;
    }).filter(Boolean);
  }
  countFavorites(userId = 'local') {
    const uid = String(userId || 'local');
    let n = 0;
    for (const f of this.favorites.values()) if (f.userId === uid) n++;
    return n;
  }
  getSetting(key, fallback = null) { return this.settings.has(key) ? this.settings.get(key) : fallback; }
  setSetting(key, value) { this.settings.set(key, value); this._touch(); }
  vacuum() { /* noop */ }
  async close() { if (this._timer) clearTimeout(this._timer); await this.flush(); }
}

function filterItems(items, filter = {}) {
  let out = items;
  // 文件堆叠产生的额外分段是隐藏子条目：默认不出现在列表、搜索、首页和计数里，
  // 只有详情页按 partOf 显式查询时才取出。
  if (!filter.includeHidden) out = out.filter((it) => !it.hidden);
  if (filter.libId) out = out.filter((it) => it.libId === filter.libId);
  if (filter.partOf) out = out.filter((it) => it.partOf === filter.partOf);
  if (filter.type) {
    const types = Array.isArray(filter.type) ? filter.type : [filter.type];
    out = out.filter((it) => types.includes(it.type));
  }
  if (filter.parentId !== undefined) out = out.filter((it) => (it.parentId || null) === (filter.parentId || null));
  if (filter.hasParent === false) out = out.filter((it) => !it.parentId);
  if (filter.ids) {
    const ids = new Set(filter.ids);
    out = out.filter((it) => ids.has(it.id));
  }
  if (filter.since) out = out.filter((it) => (it.addedAt || 0) >= filter.since);
  if (filter.folder !== undefined) {
    const folder = String(filter.folder || '');
    out = out.filter((it) => String(it.folder || '') === folder);
  }
  if (filter.folders) {
    const folders = new Set(filter.folders.map((x) => String(x || '')));
    out = out.filter((it) => folders.has(String(it.folder || '')));
  }
  if (filter.q) {
    const q = String(filter.q).toLowerCase().trim();
    if (q) {
      out = out.filter((it) => {
        const hay = [it.title, it.originalTitle, it.sortTitle, it.artist, it.albumArtist, it.album, ...(it.genres || []), ...(it.actors || []).map((a) => a.name)].join(' ').toLowerCase();
        return hay.includes(q);
      });
    }
  }
  // 标签/类型：标签词可能同时来自 genres 与 tags，按完整词匹配，避免“动作”命中“动作喜剧”
  if (filter.tag) {
    const tag = String(filter.tag).trim().toLowerCase();
    out = out.filter((it) => [...(it.tags || []), ...(it.genres || [])].some((t) => String(t || '').trim().toLowerCase() === tag));
  }
  // 演员：按演员名完整匹配，点击演员后只返回同一演员的影视
  if (filter.actor) {
    const actor = String(filter.actor).trim().toLowerCase();
    out = out.filter((it) => (it.actors || []).some((a) => String((a && a.name) || a || '').trim().toLowerCase() === actor));
  }
  // 歌手：音乐库按 albumArtist/artist 完整匹配，供歌手页和歌手筛选使用
  if (filter.artist) {
    const artist = String(filter.artist).trim().toLowerCase();
    out = out.filter((it) => [it.albumArtist, it.artist].some((name) => String(name || '').toLowerCase()
      .split(/\s*[,，;；、]\s*|\s+\/\s+/).map((x) => x.trim()).includes(artist)));
  }
  const sorter = SORTS[filter.sort] || SORTS[filter.sort === 'random' ? 'title' : 'added'];
  out = out.slice().sort(sorter);
  if (filter.sort === 'episode' && filter.asc !== false) { /* 集号从小到大 */ }
  const offset = Math.max(0, Number(filter.offset) || 0);
  const limit = filter.limit === undefined ? out.length : Math.max(0, Number(filter.limit));
  const total = out.length;
  out = out.slice(offset, offset + limit);
  return { items: out, total };
}

async function createStore(cfg, log) {
  let store;
  try {
    store = new SqliteStore(cfg, log);
    await store.init();
    log.info('索引存储：SQLite（内置）', store.dbFile);
    return store;
  } catch (e) {
    log.warn('node:sqlite 不可用，退化为 JSON 索引：', e.message);
    store = new JsonStore(cfg, log);
    await store.init();
    return store;
  }
}

module.exports = { createStore, SqliteStore, JsonStore, filterItems, SORTS };
