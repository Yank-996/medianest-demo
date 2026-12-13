'use strict';
/**
 * REST API。所有接口都同时被 PC 端与安卓端（WebView/浏览器）复用。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const pkg = require('../package.json');
const { Router, sendJson, sendError, readBody, parseQuery } = require('./http');
const { safeInt, isVideo, isAudio, ensureDir } = require('./util');
const { normalizeLibrary, saveConfig, PROJECT_ROOT } = require('./config');
const { run: runProcess } = require('./probe');
const sourcesLib = require('./sources');
const { parseProxy } = require('./net');
const { rereadLocalNfo } = require('./localmeta');
const { buildSubtitleQueries } = require('./subtitle-library');

const IMAGE_KINDS = new Set(['poster', 'backdrop', 'thumb', 'logo', 'banner', 'landscape', 'clearart', 'discart']);
const PHOTO_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.gif': 'image/gif', '.tbn': 'image/jpeg',
};

class Api {
  constructor(ctx) {
    this.ctx = ctx; // {cfg, log, store, fsx, cache, scanner, streamer, subtitles, prober, thumbs}
    this.router = new Router();
    this.actorPending = new Map();
    this.actorFailed = new Map();
    this.actorThin = new Map();
    this.coverPending = new Map();
    this._buildRoutes();
  }

  _buildRoutes() {
    const r = this.router;
    r.get('/api/health', async (req, res) => sendJson(res, { ok: true, time: Date.now() }));
    r.post('/api/auth/login', (req, res) => this.login(req, res));
    r.post('/api/auth/logout', (req, res) => this.logout(req, res));
    r.get('/api/auth/me', (req, res) => this.me(req, res));
    r.post('/api/auth/password', (req, res) => this.changeOwnPassword(req, res));
    r.post('/api/auth/settings', (req, res) => this.authSettings(req, res));
    r.get('/api/users', (req, res) => this.listUsers(req, res));
    r.post('/api/users', (req, res) => this.createUser(req, res));
    r.patch('/api/users/:id', (req, res) => this.updateUser(req, res));
    r.delete('/api/users/:id', (req, res) => this.deleteUser(req, res));
    r.get('/api/config', (req, res) => this.configInfo(req, res));
    r.get('/api/libraries', (req, res) => this.listLibraries(req, res));
    r.post('/api/libraries', (req, res) => this.addLibrary(req, res));
    r.patch('/api/libraries/:id', (req, res) => this.updateLibrary(req, res));
    r.delete('/api/libraries/:id', (req, res) => this.deleteLibrary(req, res));
    r.post('/api/libraries/:id/scan', (req, res) => this.scanLibrary(req, res));
    r.post('/api/libraries/:id/organize', (req, res) => this.organizeLibrary(req, res));
    r.get('/api/organize/status', (req, res) => this.organizeStatus(req, res));
    r.post('/api/item/:id/organize', (req, res) => this.organizeItem(req, res));
    r.get('/api/scan/status', (req, res) => this.scanStatus(req, res));
    r.post('/api/scan/pause/:id', (req, res) => this.scanControl(req, res, 'pause'));
    r.post('/api/scan/resume/:id', (req, res) => this.scanControl(req, res, 'resume'));
    r.post('/api/scan/stop/:id', (req, res) => this.scanControl(req, res, 'stop'));
    r.post('/api/scan/cancel/:id', (req, res) => this.scanControl(req, res, 'stop'));

    r.get('/api/items', (req, res) => this.items(req, res));
    r.get('/api/home/folders', (req, res) => this.homeFolders(req, res));
    r.get('/api/item/:id', (req, res) => this.itemDetail(req, res));
    r.get('/api/item/:id/children', (req, res) => this.itemChildren(req, res));
    r.get('/api/item/:id/lyrics', (req, res) => this.itemLyrics(req, res));
    r.post('/api/item/:id/lyrics/refresh', (req, res) => this.itemLyrics(req, res));
    r.get('/api/lyrics/status', (req, res) => this.lyricsStatus(req, res));
    r.post('/api/lyrics/scan', (req, res) => this.lyricsScan(req, res));
    r.get('/api/music/artists', (req, res) => this.musicArtists(req, res));
    r.get('/api/music/scrape/status', (req, res) => this.musicScrapeStatus(req, res));
    r.post('/api/music/scrape', (req, res) => this.musicScrape(req, res));
    r.post('/api/music/scrape/cancel', (req, res) => this.musicScrapeCancel(req, res));
    r.get('/api/item/:id/play-options', (req, res) => this.itemPlayOptions(req, res));
    r.get('/api/item/:id/scrape', (req, res) => this.scrapeStatus(req, res, req.params.id));
    r.post('/api/item/:id/scrape', (req, res) => this.scrapeItem(req, res));
    r.post('/api/item/:id/read-local', (req, res) => this.readLocalNfo(req, res));
    r.get('/api/actor/:name', (req, res) => this.actorDetail(req, res));
    r.post('/api/actor/:name/scrape', (req, res) => this.scrapeActor(req, res));
    r.get('/api/actor-image/:key', (req, res) => this.actorImage(req, res));
    r.get('/api/scrape/config', (req, res) => this.scrapeConfig(req, res));
    r.get('/api/scrape/sources', (req, res) => this.listScrapeSources(req, res));
    r.post('/api/scrape/sources', (req, res) => this.addScrapeSource(req, res));
    r.post('/api/scrape/sources/reorder', (req, res) => this.reorderScrapeSources(req, res));
    r.patch('/api/scrape/sources/:id', (req, res) => this.updateScrapeSource(req, res));
    r.delete('/api/scrape/sources/:id', (req, res) => this.deleteScrapeSource(req, res));
    r.post('/api/scrape/sources/test', (req, res) => this.startSourceProbe(req, res));
    r.get('/api/scrape/sources/test', (req, res) => this.sourceProbeStatus(req, res));
    r.post('/api/scrape/sources/:id/test', (req, res) => this.probeSingleSource(req, res));
    r.post('/api/scrape/sources/:id/selftest', (req, res) => this.selfTestSource(req, res));
    r.get('/api/scrape/tasks', (req, res) => this.listScrapeTasks(req, res));
    r.post('/api/scrape/tasks/:id/cancel', (req, res) => this.cancelScrapeTask(req, res));
    r.delete('/api/scrape/tasks/:id', (req, res) => this.deleteScrapeTask(req, res));
    r.get('/api/settings/network', (req, res) => this.getNetworkSettings(req, res));
    r.patch('/api/settings/network', (req, res) => this.updateNetworkSettings(req, res));
    r.post('/api/settings/network/test', (req, res) => this.testNetworkSettings(req, res));
    r.patch('/api/settings/scrape', (req, res) => this.updateScrapeSettings(req, res));
    r.get('/api/settings/service', (req, res) => this.getServiceSettings(req, res));
    r.patch('/api/settings/service', (req, res) => this.updateServiceSettings(req, res));
    r.patch('/api/settings/cache', (req, res) => this.updateCacheSettings(req, res));
    r.post('/api/system/service/restart', (req, res) => this.restartService(req, res));
    r.post('/api/system/service/stop', (req, res) => this.stopService(req, res));
    r.patch('/api/system/service/autostart', (req, res) => this.setAutostart(req, res));
    r.get('/api/admin/versions', (req, res) => this.versionsStatus(req, res));
    r.post('/api/admin/versions/settings', (req, res) => this.updateVersionSettings(req, res));
    r.post('/api/admin/versions/backup', (req, res) => this.startBackup(req, res));
    r.get('/api/admin/versions/backup/status', (req, res) => this.backupStatus(req, res));
    r.post('/api/admin/versions/record', (req, res) => this.recordVersion(req, res));
    r.post('/api/admin/versions/rollback', (req, res) => this.rollbackVersion(req, res));
    r.get('/api/admin/versions/rollback/status', (req, res) => this.rollbackStatus(req, res));
    r.get('/api/settings/scan', (req, res) => this.getScanSettings(req, res));
    r.patch('/api/settings/scan', (req, res) => this.updateScanSettings(req, res));
    r.get('/api/settings/subtitles', (req, res) => this.getSubtitleSettings(req, res));
    r.patch('/api/settings/subtitles', (req, res) => this.updateSubtitleSettings(req, res));
    r.post('/api/settings/subtitles/test', (req, res) => this.testSubtitleSettings(req, res));
    r.get('/api/fs/browse', (req, res) => this.browseFs(req, res));
    r.get('/api/scrape/batch/status', (req, res) => this.scrapeBatchStatus(req, res));
    r.post('/api/scrape/batch', (req, res) => this.startScrapeBatch(req, res));
    r.post('/api/scrape/batch/cancel', (req, res) => this.cancelScrapeBatch(req, res));
    r.get('/api/home', (req, res) => this.home(req, res));
    r.get('/api/search', (req, res) => this.search(req, res));

    r.get('/api/img/:id/:kind', (req, res) => this.image(req, res));
    r.get('/api/preview/:id', (req, res) => this.preview(req, res));
    r.get('/api/download/:id', (req, res) => this.download(req, res));
    r.get('/api/media/:id', (req, res) => this.mediaInfo(req, res));
    r.get('/media/direct/:id', (req, res) => this.direct(req, res));
    r.get('/media/stream/:id', (req, res) => this.stream(req, res));
    r.get('/api/subtitles/:id', (req, res) => this.subtitleList(req, res));
    r.get('/api/subtitles/:id/search', (req, res) => this.subtitleSearch(req, res));
    r.post('/api/subtitles/:id/apply', (req, res) => this.subtitleApply(req, res));
    r.get('/api/subtitle-library/:id/:file', (req, res) => this.subtitleLibraryFile(req, res));
    r.get('/api/subtitle/:id/:file', (req, res) => this.subtitleFile(req, res));
    r.get('/api/subtitle-embedded/:id/:file', (req, res) => this.subtitleEmbedded(req, res));

    // 在线影视聚合（Apple CMS 点播源）
    r.get('/api/aggregator/sources', (req, res) => this.aggregatorSources(req, res));
    r.post('/api/aggregator/sources', (req, res) => this.addAggregatorSource(req, res));
    r.patch('/api/aggregator/sources/:id', (req, res) => this.updateAggregatorSource(req, res));
    r.delete('/api/aggregator/sources/:id', (req, res) => this.deleteAggregatorSource(req, res));
    r.post('/api/aggregator/sources/test', (req, res) => this.testAggregatorSources(req, res));
    r.post('/api/aggregator/import', (req, res) => this.importAggregatorSources(req, res));
    r.get('/api/aggregator/search', (req, res) => this.aggregatorSearch(req, res));
    r.get('/api/aggregator/detail', (req, res) => this.aggregatorDetail(req, res));
    r.get('/api/aggregator/proxy', (req, res) => this.aggregatorProxy(req, res));

    // 直播 / IPTV（M3U 订阅、EPG、HLS/FLV 长连接代理）
    r.get('/api/live/sources', (req, res) => this.liveSources(req, res));
    r.post('/api/live/sources', (req, res) => this.addLiveSource(req, res));
    r.patch('/api/live/sources/:id', (req, res) => this.updateLiveSource(req, res));
    r.delete('/api/live/sources/:id', (req, res) => this.deleteLiveSource(req, res));
    r.post('/api/live/sources/test', (req, res) => this.testLiveSources(req, res));
    r.post('/api/live/import', (req, res) => this.importLiveTvbox(req, res));
    r.get('/api/live/channels', (req, res) => this.liveChannels(req, res));
    r.get('/api/live/epg', (req, res) => this.liveEpg(req, res));
    r.get('/api/live/stream', (req, res) => this.liveStream(req, res));

    r.get('/api/progress', (req, res) => this.getProgress(req, res));
    r.post('/api/progress', (req, res) => this.setProgress(req, res));
    r.delete('/api/progress/:id', (req, res) => this.clearProgress(req, res));
    r.get('/api/favorites', (req, res) => this.listFavorites(req, res));
    r.post('/api/favorites/:id', (req, res) => this.setFavorite(req, res));
    r.get('/api/stats', (req, res) => this.stats(req, res));
  }

  // ---------- 多用户与权限 ----------

  _users() { return this.ctx.users; }

  user(req) {
    if (req && req.user) return req.user;
    if (this._users()) return this._users().anonymous();
    return { id: 'local', username: '本地用户', admin: true, anonymous: true, libraryIds: null };
  }

  userId(req) { return this.user(req).id || 'local'; }

  isAdmin(req) { return !!this.user(req).admin; }

  requireAdmin(req, res) {
    if (this.isAdmin(req)) return true;
    sendError(res, 403, '需要管理员权限');
    return false;
  }

  canLib(req, libId) {
    const u = this.user(req);
    return !this._users() ? true : this._users().canLibrary(u, libId);
  }

  canItem(req, item) {
    if (!item) return false;
    if (!this._users()) return true;
    return this._users().canItem(this.user(req), item);
  }

  visibleLibraries(req) {
    const u = this.user(req);
    if (!this._users()) return this.ctx.cfg.libraries;
    return this.ctx.cfg.libraries.filter((l) => this._users().canLibrary(u, l.id));
  }

  _filterVisible(items, req) {
    const u = this.user(req);
    if (!this._users() || u.admin || u.legacy || u.anonymous || u.libraryIds === null || u.libraryIds === undefined) return items;
    const allowed = new Set(u.libraryIds || []);
    return items.filter((i) => allowed.has(i.libId));
  }

  /** 非管理员只拿运行所需字段，不返回库路径/凭据。 */
  libraryDto(lib, includePaths = false) {
    if (includePaths) return { ...lib };
    return {
      id: lib.id,
      name: lib.name,
      type: lib.type,
      kind: lib.kind || 'local',
      enabled: lib.enabled !== false,
      scanOnStart: lib.scanOnStart !== false,
    };
  }

  /** 扫描状态去掉绝对目录和错误详情。 */
  publicScanState(state) {
    if (!state) return state;
    const progress = state.progress && typeof state.progress === 'object'
      ? { ...state.progress, currentDir: '' }
      : state.progress;
    return {
      ...state,
      progress,
      currentDir: '',
      errors: Array.isArray(state.errors) ? state.errors.length : 0,
      error: state.error ? '扫描出错，请查看服务日志' : null,
    };
  }

  _listVisible(filter, req) {
    const u = this.user(req);
    if (!this._users() || u.admin || u.legacy || u.anonymous || u.libraryIds === null || u.libraryIds === undefined) {
      return this.ctx.store.listItems(filter);
    }
    const f = { ...filter, limit: 100000, offset: 0 };
    const all = this.ctx.store.listItems(f).items;
    const vis = this._filterVisible(all, req);
    const offset = Math.max(0, Number(filter.offset) || 0);
    const limit = filter.limit === undefined ? vis.length : Math.max(0, Number(filter.limit));
    return { items: vis.slice(offset, offset + limit), total: vis.length };
  }

  async login(req, res) {
    const body = await readBody(req).catch(() => ({}));
    if (!this._users()) return sendError(res, 501, '用户模块未加载');
    try {
      const ip = req.socket && req.socket.remoteAddress;
      const r = await this._users().login(body.username, body.password, ip);
      sendJson(res, { ok: true, token: r.token, user: r.user, loginRequired: !!this.ctx.cfg.auth.usersEnabled });
    } catch (e) {
      sendError(res, e.statusCode || 401, e.message || '登录失败');
    }
  }

  logout(req, res) {
    const token = String((req.headers && req.headers['x-auth-token']) || '');
    if (this._users()) this._users().logout(token);
    sendJson(res, { ok: true });
  }

  me(req, res) {
    const u = req.user;
    if (!u) {
      return sendJson(res, { user: null, loginRequired: !!this.ctx.cfg.auth.usersEnabled });
    }
    sendJson(res, { user: this._users() ? this._users().publicUser(u) : u, loginRequired: !!this.ctx.cfg.auth.usersEnabled });
  }

  async authSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    if (body.usersEnabled !== undefined) {
      if (body.usersEnabled && this._users() && !this._users().hasAdmin()) {
        return sendError(res, 400, '请先创建一个管理员账号，再开启用户登录');
      }
      this.ctx.cfg.auth.usersEnabled = !!body.usersEnabled;
      this.ctx.cfg.auth.enabled = false;
      this.ctx.cfg.auth.token = '';
      if (this._users()) this._users().clearSessions();
      await saveConfig(this.ctx.cfg);
    }
    sendJson(res, {
      ok: true,
      auth: {
        usersEnabled: !!this.ctx.cfg.auth.usersEnabled,
        loginRequired: !!this.ctx.cfg.auth.usersEnabled,
        hasAdmin: this._users() ? this._users().hasAdmin() : false,
      },
    });
  }

  async listUsers(req, res) {
    if (!this.requireAdmin(req, res)) return;
    sendJson(res, { users: this._users() ? this._users().list() : [] });
  }

  async createUser(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      if (body.libraryIds === undefined) body.libraryIds = this.ctx.cfg.libraries.map((l) => l.id);
      const u = await this._users().create(body);
      sendJson(res, { ok: true, user: u });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || '创建用户失败');
    }
  }

  async updateUser(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const u = await this._users().update(req.params.id, body);
      sendJson(res, { ok: true, user: u });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || '修改用户失败');
    }
  }

  async deleteUser(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      await this._users().remove(req.params.id, this.user(req).id);
      sendJson(res, { ok: true });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || '删除用户失败');
    }
  }

  async changeOwnPassword(req, res) {
    if (!this._users()) return sendError(res, 501, '用户模块未加载');
    const u = req.user;
    if (!u || !u.id || u.anonymous || u.legacy) return sendError(res, 400, '当前为匿名访问，请先登录后再修改密码');
    const body = await readBody(req).catch(() => ({}));
    try {
      await this._users().changePassword(u.id, body.oldPassword, body.newPassword);
      sendJson(res, { ok: true, relogin: true });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || '修改密码失败');
    }
  }

  // ---------- 基础 ----------

  decorate(item, opts = {}) {
    if (!item) return null;
    // 对外 DTO 不暴露服务器绝对路径/指纹，播放与扫描内部仍用原始 item
    const safe = { ...item };
    if (opts.keepPaths === false) {
      for (const k of ['path', 'sourceDir', 'fingerprint', 'mediaPath', 'nfoPath', 'filePath']) delete safe[k];
    }
    const v = item.updatedAt || 0;
    const imgId = item.hidden && item.partOf ? item.partOf : item.id;
    const img = (kind, n) => `/api/img/${encodeURIComponent(imgId)}/${kind}?v=${v}${n ? '&n=' + n : ''}`;
    const homeMedia = item.type === 'photo' || item.type === 'homevideo';
    const preview = `/api/preview/${encodeURIComponent(item.id)}?v=${v}`;
    return {
      ...safe,
      image: homeMedia ? {
        poster: preview, backdrop: preview, thumb: preview, logo: '', banner: '', landscape: preview, color: null,
      } : {
        poster: img('poster'),
        backdrop: img('backdrop'),
        thumb: img('thumb'),
        logo: img('logo'),
        banner: img('banner'),
        landscape: img('landscape'),
        color: (item.images && item.images.poster && item.images.poster.color) || this.ctx.cache.colorOf(item) || null,
      },
      playable: ['movie', 'episode', 'track', 'musicvideo', 'homevideo'].includes(item.type),
      detailUrl: `/api/item/${encodeURIComponent(item.id)}`,
      streamable: ['movie', 'episode', 'track', 'musicvideo', 'homevideo'].includes(item.type),
    };
  }

  /** 详情页：把演员缓存里的头像/简介补到条目演员上；列表卡片不调用，避免额外 IO */
  async decorateDetail(item, opts = {}) {
    const base = this.decorate(item, opts);
    if (!base || !Array.isArray(base.actors) || !base.actors.length || !this.ctx.actors) return base;
    base.actors = await Promise.all(base.actors.map(async (actor) => {
      const source = typeof actor === 'string' ? { name: actor } : (actor || {});
      const name = String(source.name || '').trim();
      if (!name) return actor;
      let profile = null;
      try { profile = await this.ctx.actors.get(name); } catch { /* 单个演员读取失败不影响详情 */ }
      if (!profile) return source;
      const hasImage = !!(profile.image && profile.image.file);
      return {
        ...source,
        thumb: source.thumb || (hasImage ? `/api/actor-image/${encodeURIComponent(profile.key)}?v=${profile.updatedAt || 0}` : ''),
        biography: source.biography || profile.biography || '',
        birthday: source.birthday || profile.birthday || '',
        placeOfBirth: source.placeOfBirth || profile.placeOfBirth || '',
      };
    }));
    return base;
  }

  /** 媒体库网格：在卡片字段上补齐筛选/排序所需信息，但仍不返回 path、plot、actors 等大字段。 */
  decorateListCard(item) {
    const base = this.decorateCard(item);
    if (!base) return null;
    const names = (list) => Array.from(new Set((Array.isArray(list) ? list : [])
      .map((x) => (typeof x === 'string' ? x : (x && (x.name || x.title)) || ''))
      .map((x) => String(x || '').trim())
      .filter(Boolean)));
    const dir = String(item.sourceDir || '').replace(/[\\/]+$/, '');
    return {
      ...base,
      folderName: item.folderName || (dir ? dir.split(/[\\/]/).filter(Boolean).pop() || '' : ''),
      baseName: item.baseName || '',
      directors: names(item.directors),
      genres: names(item.genres),
      tags: names(item.tags),
      studios: names(item.studios),
      mpaa: item.mpaa || '',
      artist: item.artist || '',
      albumArtist: item.albumArtist || '',
      album: item.album || '',
      trackNumber: item.trackNumber || null,
      discNumber: item.discNumber || null,
      durationSeconds: item.durationSeconds || null,
      hasLyrics: item.type === 'track'
        ? !!(item.hasLyrics || (this.ctx.lyrics && this.ctx.lyrics.hasUsable(item)))
        : !!item.hasLyrics,
      addedAt: item.addedAt || 0,
      tech: item.tech && Number(item.tech.height) ? { height: Number(item.tech.height) } : null,
    };
  }

  /** 首页/列表卡片只需要少量字段，避免把 path/tech/actors 等大对象重复塞进首页 JSON */
  decorateCard(item) {
    if (!item) return null;
    const v = item.updatedAt || 0;
    const imgId = item.hidden && item.partOf ? item.partOf : item.id;
    const img = (kind) => `/api/img/${encodeURIComponent(imgId)}/${kind}?v=${v}`;
    const homeMedia = item.type === 'photo' || item.type === 'homevideo';
    const preview = `/api/preview/${encodeURIComponent(item.id)}?v=${v}`;
    return {
      id: item.id,
      type: item.type,
      title: item.title,
      year: item.year || null,
      rating: item.rating || null,
      season: item.season || null,
      episode: item.episode || null,
      episodeCount: item.episodeCount || 0,
      seriesTitle: item.seriesTitle || '',
      runtimeMin: item.runtimeMin || null,
      takenAt: homeMedia ? (item.takenAt || item.addedAt || null) : null,
      folder: homeMedia ? (item.folder || '') : '',
      mediaKind: homeMedia ? item.mediaKind : '',
      image: homeMedia ? {
        poster: preview, backdrop: preview, thumb: preview, color: null,
      } : {
        poster: img('poster'),
        backdrop: img('backdrop'),
        thumb: img('thumb'),
        color: (item.images && item.images.poster && item.images.poster.color) || null,
      },
      playable: ['movie', 'episode', 'track', 'musicvideo', 'homevideo'].includes(item.type),
      detailUrl: `/api/item/${encodeURIComponent(item.id)}`,
      streamable: ['movie', 'episode', 'track', 'musicvideo', 'homevideo'].includes(item.type),
    };
  }

  libraryCounts() {
    const counts = new Map();
    for (const row of this.ctx.store.countByLib()) {
      const cur = counts.get(row.lib_id) || {};
      cur[row.type] = row.c;
      counts.set(row.lib_id, cur);
    }
    return counts;
  }

  async configInfo(req, res) {
    const counts = this.libraryCounts();
    const u = req.user;
    const loginRequired = !!(this.ctx.cfg.auth && this.ctx.cfg.auth.usersEnabled);
    const publicOnly = loginRequired && !u;
    const libs = publicOnly ? [] : this.visibleLibraries(req);
    sendJson(res, {
      serverName: this.ctx.cfg.serverName,
      version: pkg.version,
      platform: process.platform,
      node: process.version,
      features: {
        ffmpeg: !!this.ctx.cfg.ffmpeg,
        ffprobe: !!this.ctx.cfg.ffprobe,
        directPlay: true,
        transcode: !!this.ctx.cfg.ffmpeg,
        hevc: false,
      },
      auth: {
        enabled: loginRequired || !!(this.ctx.cfg.auth && this.ctx.cfg.auth.enabled && this.ctx.cfg.auth.token),
        usersEnabled: loginRequired,
        loginRequired,
        legacyToken: !!(this.ctx.cfg.auth && this.ctx.cfg.auth.enabled && this.ctx.cfg.auth.token),
        user: u ? { id: u.id, username: u.username, admin: !!u.admin, anonymous: !!u.anonymous } : null,
      },
      libraries: libs.map((l) => ({ ...this.libraryDto(l, this.isAdmin(req)), counts: counts.get(l.id) || {} })),
      favoriteCount: publicOnly ? 0 : this.ctx.store.countFavorites(this.userId(req)),
      ui: this.ctx.cfg.ui,
    });
  }

  async listLibraries(req, res) {
    const counts = this.libraryCounts();
    const admin = this.isAdmin(req);
    sendJson(res, {
      libraries: this.visibleLibraries(req).map((l) => {
        const scan = this.ctx.scanner.getState(l.id);
        return {
          ...this.libraryDto(l, admin),
          counts: counts.get(l.id) || {},
          scan: admin ? scan : this.publicScanState(scan),
        };
      }),
    });
  }

  async addLibrary(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req);
    const rawList = Array.isArray(body && body.paths) ? body.paths : [body && body.path];
    const paths = [];
    for (const p of rawList) {
      const v = String(p || '').trim();
      if (v && !paths.includes(v)) paths.push(v);
    }
    if (!paths.length) return sendError(res, 400, '缺少媒体库路径');
    const bad = [];
    for (const p of paths) {
      try {
        const st = await this.ctx.fsx.stat(p, { cache: false });
        if (!st.isDir) bad.push(p + ' 不是目录');
      } catch (e) {
        bad.push(p + ' 当前不可访问（可稍后挂载云盘再扫描）');
      }
    }
    const hint = bad.length ? bad.join('；') : '';
    const lib = normalizeLibrary({
      name: body.name || path.basename(paths[0]) || '媒体库',
      paths,
      type: body.type || 'mixed',
      kind: body.kind === 'cloud' ? 'cloud' : 'local',
      scanOnStart: body.scanOnStart !== false,
      enabled: true,
      cacheMode: body.cacheMode,
    }, this.ctx.cfg.projectRoot);
    if (this.ctx.cfg.libraries.some((l) => l.id === lib.id)) return sendError(res, 409, '该媒体库已存在');
    this.ctx.cfg.libraries.push(lib);
    await saveConfig(this.ctx.cfg);
    if (this._users()) await this._users().grantLibrary(lib.id);
    this.ctx.log.info('新增媒体库', lib.name, lib.paths.join(' + '), lib.kind);
    sendJson(res, { ok: true, library: lib, warning: hint || null });
    if (body.scanNow !== false) {
      setTimeout(() => { this.ctx.scanner.scanLibrary(lib).catch((e) => this.ctx.log.warn('后台扫描失败', e.message)); }, 50);
    }
  }

  async updateLibrary(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const lib = this.ctx.cfg.libraries.find((l) => l.id === req.params.id);
    if (!lib) return sendError(res, 404, '媒体库不存在');
    const body = await readBody(req);
    const before = JSON.stringify({ name: lib.name, type: lib.type, paths: lib.paths || [lib.path], kind: lib.kind });
    if (body.name !== undefined) lib.name = String(body.name || '').trim() || lib.name;
    if (body.type !== undefined) {
      if (!['movies', 'tvshows', 'music', 'mixed', 'homevideos'].includes(body.type)) return sendError(res, 400, '媒体库类型无效');
      lib.type = body.type;
    }
    if (body.kind !== undefined) lib.kind = body.kind === 'cloud' ? 'cloud' : 'local';
    if (body.paths !== undefined || body.path !== undefined) {
      const rawList = Array.isArray(body.paths) ? body.paths : [body.path || ''];
      const paths = [];
      for (const p of rawList) {
        const v = String(p || '').trim();
        if (v && !paths.includes(v)) paths.push(v);
      }
      if (!paths.length) return sendError(res, 400, '至少保留一个视频目录');
      for (const p of paths) {
        try {
          const st = await this.ctx.fsx.stat(p, { cache: false });
          if (!st.isDir) return sendError(res, 400, `路径不是目录：${p}`);
        } catch { /* 云盘暂时离线时允许保存，扫描时会跳过并提示 */ }
      }
      lib.paths = paths;
      lib.path = paths[0];
    }
    if (body.enabled !== undefined) lib.enabled = !!body.enabled;
    if (body.scanOnStart !== undefined) lib.scanOnStart = !!body.scanOnStart;
    if (body.cacheMode !== undefined) lib.cacheMode = body.cacheMode === 'lazy' ? 'lazy' : 'eager';
    if (body.scrapeSources !== undefined) {
      const known = new Set(sourcesLib.listSources(this.ctx.cfg).map((s) => s.id));
      if (!Array.isArray(body.scrapeSources)) return sendError(res, 400, 'scrapeSources 必须是数组');
      lib.scrapeSources = body.scrapeSources.map((s) => String(s || '').trim()).filter((s) => s && known.has(s));
    }
    const normalized = normalizeLibrary(lib, this.ctx.cfg.projectRoot);
    Object.assign(lib, normalized);
    await saveConfig(this.ctx.cfg);
    const changed = before !== JSON.stringify({ name: lib.name, type: lib.type, paths: lib.paths, kind: lib.kind });
    sendJson(res, { ok: true, library: normalized, rescanSuggested: changed });
    if (changed && body.rescan !== false) {
      setTimeout(() => { this.ctx.scanner.scanLibrary(lib).catch((e) => this.ctx.log.warn('媒体库变更后扫描失败', e.message)); }, 100);
    }
  }

  async deleteLibrary(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const idx = this.ctx.cfg.libraries.findIndex((l) => l.id === req.params.id);
    if (idx < 0) return sendError(res, 404, '媒体库不存在');
    const [lib] = this.ctx.cfg.libraries.splice(idx, 1);
    // 先停止并等待扫描退出，避免后台任务继续读写已删除的媒体库
    this.ctx.scanner.stop(lib.id);
    await this.ctx.scanner.wait(lib.id, 3000).catch(() => false);
    const purge = parseQuery(new URL(req.url, 'http://x')).purge === '1';
    try {
      this.ctx.store.deleteLibrary(lib.id);
      if (this._users()) await this._users().revokeLibrary(lib.id);
      if (purge) await fsp.rm(path.join(this.ctx.cfg.cacheDir, 'images', lib.id), { recursive: true, force: true });
      await saveConfig(this.ctx.cfg);
    } catch (e) {
      // 保存失败则把媒体库加回配置，避免配置与运行状态不一致
      if (!this.ctx.cfg.libraries.some((l) => l.id === lib.id)) this.ctx.cfg.libraries.splice(idx, 0, lib);
      this.ctx.log.error('删除媒体库失败', lib.id, e.message);
      return sendError(res, 500, '删除媒体库失败：' + e.message);
    }
    this.ctx.log.info('已删除媒体库', lib.name, purge ? '(含缓存)' : '');
    sendJson(res, { ok: true, removed: lib.id, purged: purge });
  }

  /** 媒体库整理：按「标题 (年份)/」建目录并移动文件；dryRun 默认 true，只出计划不动文件 */
  async organizeLibrary(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const lib = this.ctx.cfg.libraries.find((l) => l.id === req.params.id);
    if (!lib) return sendError(res, 404, '媒体库不存在');
    if (!this.ctx.organizer) return sendError(res, 503, '整理功能不可用');
    const body = await readBody(req).catch(() => ({}));
    if (lib.kind && lib.kind !== 'local' && lib.kind !== 'cloud') {
      return sendError(res, 400, '该媒体库类型不支持整理');
    }
    try {
      const r = this.ctx.organizer.organizeLibrary(lib, {
        dryRun: body.dryRun !== false,
        limit: body.limit,
        itemIds: body.itemIds,
      });
      if (!r.ok) return sendError(res, 409, '该库已有整理任务在进行中');
      sendJson(res, { ok: true, jobId: r.job.id, dryRun: r.job.dryRun, status: r.job.status });
    } catch (e) {
      sendError(res, e.statusCode || 500, e.message);
    }
  }

  organizeStatus(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.organizer) return sendError(res, 503, '整理功能不可用');
    const q = parseQuery(new URL(req.url, 'http://x'));
    if (q.job) {
      const job = this.ctx.organizer.getJob(q.job);
      if (!job) return sendError(res, 404, '整理任务不存在（可能已过期）');
      return sendJson(res, { ok: true, job });
    }
    const status = this.ctx.organizer.getStatus(q.libId || '');
    sendJson(res, { ok: true, ...status });
  }

  /** 单个条目整理（右键整理）：默认 dryRun，传 {dryRun:false} 才真正移动 */
  async organizeItem(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.organizer) return sendError(res, 503, '整理功能不可用');
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    const lib = this.ctx.cfg.libraries.find((l) => l.id === item.libId);
    if (!lib) return sendError(res, 404, '媒体库不存在');
    const body = await readBody(req).catch(() => ({}));
    try {
      const r = await this.ctx.organizer.organizeItem(lib, item, { dryRun: body.dryRun !== false });
      if (r.skipped) return sendError(res, 409, r.reason);
      sendJson(res, r);
    } catch (e) {
      sendError(res, e.statusCode || 500, '整理失败：' + e.message);
    }
  }

  async scanLibrary(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const lib = this.ctx.cfg.libraries.find((l) => l.id === req.params.id);
    if (!lib) return sendError(res, 404, '媒体库不存在');
    const q = parseQuery(new URL(req.url, 'http://x'));
    const force = q.force === '1';
    const current = this.ctx.scanner.getState(lib.id);
    if (['running', 'paused', 'stopping'].includes(current.status)) {
      return sendError(res, 409, current.status === 'paused' ? '扫描已暂停，请继续或停止后再操作' : '该库正在扫描中');
    }
    // 立即返回，扫描在后台进行（影视墙扫描进度用 /api/scan/status 轮询）
    sendJson(res, { ok: true, started: true, libId: lib.id });
    setTimeout(() => {
      this.ctx.scanner.scanLibrary(lib, { force }).catch((e) => this.ctx.log.warn('扫描异常', lib.name, e.message));
    }, 30);
  }

  /** 扫描状态：管理员看全量，普通用户只看自己可见的库，且不返回路径/错误详情 */
  scanStatus(req, res) {
    const admin = this.isAdmin(req);
    let states = this.ctx.scanner.getAllStates();
    if (!admin) {
      const allowed = new Set(this.visibleLibraries(req).map((l) => l.id));
      states = states.filter((s) => allowed.has(s.libId)).map((s) => this.publicScanState(s));
    }
    sendJson(res, {
      states,
      cache: this.ctx.cache.stats(),
      batch: admin && this.ctx.scraper ? this.ctx.scraper.getBatchStatus() : null,
    });
  }

  /** 扫描任务控制：pause / resume / stop，返回操作后的最新任务状态 */
  scanControl(req, res, action) {
    if (!this.requireAdmin(req, res)) return;
    const id = req.params.id;
    const lib = this.ctx.cfg.libraries.find((l) => l.id === id);
    if (!lib) return sendError(res, 404, '媒体库不存在');
    const state = this.ctx.scanner.getState(id);
    if (action === 'pause' && state.status !== 'running') {
      return sendError(res, 409, state.status === 'paused' ? '扫描已经暂停' : '当前没有正在运行的扫描任务');
    }
    if (action === 'resume' && state.status !== 'paused') {
      return sendError(res, 409, state.status === 'running' ? '扫描正在进行中' : '当前没有已暂停的扫描任务');
    }
    const fn = action === 'pause' ? 'pause' : action === 'resume' ? 'resume' : 'stop';
    const ok = this.ctx.scanner[fn](id);
    if (!ok) return sendError(res, 409, '扫描任务已经结束或不存在');
    sendJson(res, { ok: true, action, state: this.ctx.scanner.getState(id) });
  }

  // ---------- 条目 ----------

  queryFilter(req) {
    const q = parseQuery(new URL(req.url, 'http://x'));
    return {
      libId: q.lib || null,
      type: q.type ? String(q.type).split(',').filter(Boolean) : null,
      folder: q.folder !== undefined ? String(q.folder) : undefined,
      parentId: q.parent !== undefined ? q.parent : undefined,
      q: q.q || null,
      tag: q.tag || null,
      actor: q.actor || null,
      artist: q.artist || null,
      sort: q.sort || 'added',
      limit: q.limit === undefined ? 60 : safeInt(q.limit, 60, 1, 500),
      offset: safeInt(q.offset, 0, 0, 1e9),
      ids: q.ids ? String(q.ids).split(',') : null,
    };
  }

  homeRootNames(lib) {
    const base = String((lib && lib.path) || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || '';
    return new Set(['', base, String((lib && lib.name) || '')].filter((x, i, a) => i === 0 || a.indexOf(x) === i));
  }

  async homeFolders(req, res) {
    const q = parseQuery(new URL(req.url, 'http://x'));
    const libId = String(q.lib || '');
    if (!libId) return sendError(res, 400, '缺少媒体库');
    const lib = (this.ctx.cfg.libraries || []).find((x) => x.id === libId);
    if (!lib) return sendError(res, 404, '媒体库不存在');
    if (!this.canLib(req, libId)) return sendJson(res, { folders: [], total: 0 });
    if (!['homevideos', 'mixed'].includes(lib.type)) return sendError(res, 400, '该媒体库不支持文件夹视图');
    const types = lib.type === 'mixed'
      ? ['movie', 'series', 'episode', 'album', 'photo', 'homevideo']
      : ['photo', 'homevideo'];
    const roots = this.homeRootNames(lib);
    const merged = new Map();
    for (const row of this.ctx.store.listHomeFolders(libId, types)) {
      const key = roots.has(String(row.folder || '')) ? '' : String(row.folder || '');
      let group = merged.get(key);
      if (!group) {
        group = { folder: key, total: 0, photos: 0, videos: 0, latest: 0, cover: null };
        merged.set(key, group);
      }
      group.total += Number(row.total) || 0;
      group.photos += Number(row.photos) || 0;
      group.videos += Number(row.videos) || 0;
      if ((Number(row.latest) || 0) >= group.latest) {
        group.latest = Number(row.latest) || group.latest;
        group.cover = row.cover || group.cover;
      }
    }
    const folders = [...merged.values()].sort((a, b) => a.folder.localeCompare(b.folder));
    sendJson(res, { folders, total: folders.length });
  }

  async items(req, res) {
    const f = this.queryFilter(req);
    const q = parseQuery(new URL(req.url, 'http://x'));
    if (q.type && f.type) {
      // 电影库的"全部"要把电影 + 剧集都列出来；混合库还包含家庭照片/视频
      if (f.type.includes('all')) {
        const lib = f.libId ? (this.ctx.cfg.libraries || []).find((x) => x.id === f.libId) : null;
        f.type = lib && lib.type === 'mixed'
          ? ['movie', 'series', 'episode', 'album', 'photo', 'homevideo']
          : ['movie', 'series', 'album'];
      }
      if (f.type.includes('video')) f.type = ['movie', 'episode', 'series', 'homevideo'];
      if (f.type.includes('home')) f.type = ['photo', 'homevideo'];
    }
    if (!q.sort && f.type && (f.type.includes('episode') || f.type.includes('season') || f.type.includes('track'))) f.sort = 'episode';
    if (f.folder !== undefined) {
      const lib = f.libId ? (this.ctx.cfg.libraries || []).find((x) => x.id === f.libId) : null;
      const roots = lib && ['homevideos', 'mixed'].includes(lib.type) ? this.homeRootNames(lib) : null;
      if (roots && roots.has(f.folder)) { f.folders = [...roots]; delete f.folder; }
    }
    if (f.libId && !this.canLib(req, f.libId)) return sendJson(res, { items: [], total: 0, offset: 0, limit: f.limit });
    const { items, total } = this._listVisible(f, req);
    const compact = q.compact === '1' || q.compact === 'true' || q.fields === 'card';
    const keepPaths = compact ? false : this.isAdmin(req);
    const decorate = compact ? (i) => this.decorateListCard(i) : (i) => this.decorate(i, { keepPaths });
    sendJson(res, { items: items.map(decorate), total, offset: f.offset, limit: f.limit });
  }

  async itemDetail(req, res) {
    const id = req.params.id;
    const item = this.ctx.store.getItem(id);
    if (!item || item.hidden) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const uid = this.userId(req);
    const keepPaths = this.isAdmin(req);
    const parent = item.parentId ? this.ctx.store.getItem(item.parentId) : null;
    const parts = this.ctx.store.listItems({ partOf: item.id, includeHidden: true, sort: 'part', limit: 100 }).items;
    let series = null;
    if (item.type === 'episode') {
      series = this.ctx.store.getItem(item.seriesId || (parent && parent.parentId) || '');
      const season = parent;
      const episodes = this.ctx.store.listItems({ parentId: item.parentId, type: 'episode', sort: 'episode', limit: 1000 }).items;
      const idx = episodes.findIndex((e) => e.id === item.id);
      const prev = idx > 0 ? episodes[idx - 1] : null;
      const next = idx >= 0 && idx < episodes.length - 1 ? episodes[idx + 1] : null;
      const nextSeason = next ? null : this.findNextSeasonEpisode(item);
      return sendJson(res, {
        item: await this.decorateDetail(item, { keepPaths }),
        parent: parent ? this.decorate(parent, { keepPaths }) : null,
        series: series ? this.decorate(series, { keepPaths }) : null,
        siblings: episodes.map((e) => this.decorate(e, { keepPaths })),
        parts: parts.map((p) => this.decorate(p, { keepPaths })),
        prev: prev ? this.decorate(prev, { keepPaths }) : null,
        next: next ? this.decorate(next, { keepPaths }) : (nextSeason ? this.decorate(nextSeason, { keepPaths }) : null),
        playOptions: await this.detailPlayOptions(item, { fast: true }),
        progress: this.ctx.store.getProgress(item.id, uid),
      });
    }
    let children = [];
    if (item.type === 'series') {
      children = this.ctx.store.listItems({ parentId: item.id, type: 'season', sort: 'episode', limit: 100 }).items;
    } else if (item.type === 'season') {
      children = this.ctx.store.listItems({ parentId: item.id, type: 'episode', sort: 'episode', limit: 1000 }).items;
    } else if (item.type === 'album') {
      children = this.ctx.store.listItems({ parentId: item.id, type: 'track', sort: 'episode', limit: 500 }).items;
      // 音乐曲目按碟号、音轨号排序（store 的 episode 排序只覆盖剧集字段），同号再按标题。
      children.sort((a, b) => (Number(a.discNumber) || 1) - (Number(b.discNumber) || 1)
        || (Number(a.trackNumber) || 0) - (Number(b.trackNumber) || 0)
        || String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN'));
    }
    sendJson(res, {
      item: await this.decorateDetail(item, { keepPaths }),
      parent: parent ? this.decorate(parent, { keepPaths }) : null,
      children: children.map((c) => this.decorate(c, { keepPaths })),
      parts: parts.map((p) => this.decorate(p, { keepPaths })),
      playOptions: await this.detailPlayOptions(item, { fast: true }),
      progress: this.ctx.store.getProgress(item.id, uid),
    });
  }

  async itemLyrics(req, res) {
    const lyrics = this.ctx.lyrics;
    if (!lyrics) return sendError(res, 503, '歌词服务未启用');
    const item = this.ctx.store.getItem(req.params.id);
    if (!item || item.hidden) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    if (item.type !== 'track') return sendError(res, 400, '只有音乐曲目支持歌词');
    const force = req.method === 'POST' || /[?&]refresh=1/.test(String(req.url || ''));
    const result = await lyrics.resolve(item, { force });
    sendJson(res, result);
  }

  lyricsStatus(req, res) {
    const q = parseQuery(new URL(req.url, 'http://x'));
    sendJson(res, this.ctx.lyrics ? this.ctx.lyrics.status(q.libId || q.lib || '') : { running: false });
  }

  async lyricsScan(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.lyrics) return sendError(res, 503, '歌词服务未启用');
    const body = await readBody(req).catch(() => ({}));
    const libId = String(body.libId || body.lib || '');
    const lib = this.ctx.cfg.libraries.find((l) => l.id === libId);
    if (!lib) return sendError(res, 404, '媒体库不存在');
    if (lib.type !== 'music') return sendError(res, 400, '只有音乐媒体库需要匹配歌词');
    this.ctx.lyrics.queueLibrary(lib.id);
    sendJson(res, { ok: true, status: this.ctx.lyrics.status(lib.id) });
  }

  /** 歌手聚合：音乐库按 albumArtist/artist 汇总曲目与专辑数，供“歌手”页签和歌手页使用。 */
  musicArtists(req, res) {
    const q = parseQuery(new URL(req.url, 'http://x'));
    const libId = String(q.lib || q.libId || '');
    if (!libId) return sendError(res, 400, '缺少媒体库');
    const lib = this.ctx.cfg.libraries.find((l) => l.id === libId);
    if (!lib) return sendError(res, 404, '媒体库不存在');
    if (lib.type !== 'music') return sendError(res, 400, '不是音乐媒体库');
    if (!this.canLib(req, libId)) return sendJson(res, { artists: [], total: 0 });
    const tracks = this.ctx.store.listItems({ libId, type: 'track', limit: 100000 }).items || [];
    const map = new Map();
    for (const t of tracks) {
      const raws = [t.albumArtist, t.artist].map((x) => String(x || '').trim()).filter(Boolean);
      if (!raws.length) continue;
      const names = Array.from(new Set(raws.flatMap((raw) => raw.split(/\s*[,，;；、]\s*|\s+\/\s+/).map((x) => x.trim()).filter(Boolean))));
      for (const name of names) {
        const key = name.toLowerCase();
        let row = map.get(key);
        if (!row) {
          row = { name, key, trackCount: 0, albumIds: new Set(), coverId: t.parentId || t.id, sample: t };
          map.set(key, row);
        }
        row.trackCount++;
        if (t.parentId) row.albumIds.add(String(t.album || t.parentId));
      }
    }
    const artists = [...map.values()]
      .map((r) => ({
        name: r.name,
        key: r.key,
        trackCount: r.trackCount,
        albumCount: r.albumIds.size,
        coverId: r.coverId,
      }))
      .sort((a, b) => b.trackCount - a.trackCount || a.name.localeCompare(b.name, 'zh-CN'));
    sendJson(res, { artists, total: artists.length });
  }

  musicScrapeStatus(req, res) {
    const q = parseQuery(new URL(req.url, 'http://x'));
    const libId = String(q.libId || q.lib || '');
    sendJson(res, {
      ok: true,
      scrape: this.ctx.musicMeta ? this.ctx.musicMeta.status(libId) : { running: false },
      lyrics: this.ctx.lyrics ? this.ctx.lyrics.status(libId) : { running: false },
    });
  }

  async musicScrape(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.musicMeta) return sendError(res, 503, '音乐刮削服务未启用');
    const body = await readBody(req).catch(() => ({}));
    const itemId = String(body.itemId || body.id || '');
    if (itemId) {
      const item = this.ctx.store.getItem(itemId);
      if (!item) return sendError(res, 404, '条目不存在');
      if (!['album', 'track'].includes(item.type)) return sendError(res, 400, '只有音乐专辑或曲目支持刮削');
      const result = await this.ctx.musicMeta.scrapeItem(item, { force: !!body.force }).catch((e) => ({ ok: false, reason: e.message }));
      if (!result.ok) return sendError(res, 502, result.reason || '刮削失败');
      return sendJson(res, {
        ok: true,
        skipped: !!result.skipped,
        reason: result.reason || '',
        provider: result.provider || 'netease-music',
        item: this.decorate(this.ctx.store.getItem(item.id) || result.item || item),
      });
    }
    const libId = String(body.libId || body.lib || '');
    const lib = this.ctx.cfg.libraries.find((l) => l.id === libId);
    if (!lib) return sendError(res, 404, '媒体库不存在');
    if (lib.type !== 'music') return sendError(res, 400, '只有音乐媒体库需要刮削音乐信息');
    this.ctx.musicMeta.queueLibrary(lib.id, { force: !!body.force, artist: String(body.artist || '').trim() });
    sendJson(res, { ok: true, status: this.ctx.musicMeta.status(lib.id) });
  }

  async musicScrapeCancel(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.musicMeta) return sendError(res, 503, '音乐刮削服务未启用');
    const body = await readBody(req).catch(() => ({}));
    const libId = String(body.libId || body.lib || '');
    sendJson(res, { ok: true, status: this.ctx.musicMeta.cancel(libId) });
  }

  async scrapeStatus(req, res, id) {
    const item = this.ctx.store.getItem(id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const scraper = this.ctx.scraper;
    const isMusic = ['album', 'track'].includes(item.type);
    return sendJson(res, {
      item: await this.decorateDetail(item, { keepPaths: this.isAdmin(req) }),
      needsScrape: isMusic ? !item.musicScrapedAt : (scraper ? scraper.needsScrape(item) : false),
      scraped: !!item.scraped,
      source: item.scrapeSource || '',
    });
  }

  async scrapeItem(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const body = await readBody(req).catch(() => ({}));
    // 音乐专辑/曲目走网易云音乐元数据刮削，和影视刮削完全隔离。
    if (['album', 'track'].includes(item.type) && this.ctx.musicMeta) {
      try {
        const result = await this.ctx.musicMeta.scrapeItem(item, { force: !!(body && body.force) });
        if (!result.ok) return sendError(res, 502, result.reason || '音乐刮削失败');
        return sendJson(res, {
          ok: true,
          skipped: !!result.skipped,
          reason: result.reason || '',
          mode: 'music',
          provider: result.provider || 'netease-music',
          item: this.decorate(this.ctx.store.getItem(item.id) || result.item || item),
        });
      } catch (e) {
        return sendError(res, e.statusCode || 502, e.message || '音乐刮削失败');
      }
    }
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    try {
      const customQuery = String((body && (body.query || body.customTitle)) || '').trim().slice(0, 200);
      const result = await this.ctx.scraper.scrape(item, { force: !!(body && body.force), query: customQuery });
      // 条目刮削完成后，后台补前几名演员资料；不阻塞本次响应
      const scrapedItem = this.ctx.store.getItem(item.id) || item;
      if (result.mode !== 'frame') this.ctx.scraper.scheduleActors(scrapedItem.actors, { auto: true });
      sendJson(res, {
        ok: true,
        mode: result.mode || 'matched',
        provider: result.provider || '',
        warning: result.warning || '',
        item: this.decorate(scrapedItem),
      });
    } catch (e) {
      sendError(res, e.statusCode || 502, e.message || '刮削失败');
    }
  }

  async actorDetail(req, res) {
    const name = String(req.params.name || '').replace(/\s+/g, ' ').trim();
    if (!name) return sendError(res, 404, '演员不存在');
    const actors = this.ctx.actors;
    const cached = actors ? await actors.get(name) : null;
    const scrapeCfg = this.ctx.cfg.scrape || {};
    const all = this.ctx.store.listItems({
      actor: name, type: ['movie', 'series'], sort: 'added', limit: 100000,
    }).items;
    const items = this._filterVisible(all, req);
    const context = this.actorContext(name, all);
    const pendingKey = name.toLowerCase();
    let pending = this.actorPending.has(pendingKey);
    // 失败后 10 分钟内不再自动重试：否则每次轮询都会重新发起刮削，页面表现为反复闪动
    const failedAt = this.actorFailed.get(pendingKey);
    const recentlyFailed = !!(failedAt && Date.now() - failedAt.at < 10 * 60 * 1000);
    const thinAt = this.actorThin.get(pendingKey);
    const thinRecently = !!(thinAt && Date.now() - thinAt < 6 * 60 * 60 * 1000);
    // 只有头像或只有“一行三围”的 javbus 缓存不算丰富；打开演员页时最多每 6 小时补一次长资料
    const needsProfile = !cached || !actors.isRich(cached);
    if (this.ctx.scraper && this.ctx.actors && scrapeCfg.actorAuto !== false && needsProfile && !thinRecently
      && context && !pending && !recentlyFailed) {
      pending = true;
      this.actorThin.set(pendingKey, Date.now());
      const task = this.ctx.scraper.scrapeActor(name, context, { auto: true, enrich: true }).then((r) => {
        this.actorFailed.delete(pendingKey);
        if (r && r.actor && this.ctx.actors.isRich(r.actor)) this.actorThin.delete(pendingKey);
        return r;
      }).catch((e) => {
        this.actorFailed.set(pendingKey, { at: Date.now(), message: e.message });
        this.ctx.log.debug('自动刮削演员失败', name, e.message);
        return null;
      }).finally(() => this.actorPending.delete(pendingKey));
      this.actorPending.set(pendingKey, task);
    }
    const profile = cached || {
      key: '', name,
      provider: 'local',
      biography: (context && (context.biography || '')) || '',
      birthday: (context && context.birthday) || '',
      placeOfBirth: (context && context.placeOfBirth) || '',
      image: null,
      sourceUrl: '',
    };
    const actorSources = sourcesLib.listSources(this.ctx.cfg)
      .filter((s) => s.kind === 'actor' || s.kind === 'both');
    const configuredProviders = {};
    for (const s of actorSources) {
      configuredProviders[s.id] = s.enabled !== false && s.adapter !== 'none' && (!s.needKey || !!(s.apiKey || (s.id === 'tmdb' && scrapeCfg.tmdbApiKey)));
    }
    // 兼容旧前端字段
    configuredProviders.laoshi = !!configuredProviders.laoshi;
    configuredProviders.wikipedia = !!configuredProviders.wikipedia;
    configuredProviders.douban = !!configuredProviders.douban;
    configuredProviders.tmdb = !!configuredProviders.tmdb;
    sendJson(res, {
      actor: profile,
      items: items.map((i) => this.decorate(i, { keepPaths: this.isAdmin(req) })),
      total: items.length,
      pending,
      auto: scrapeCfg.actorAuto !== false,
      failed: recentlyFailed ? { at: failedAt.at, message: failedAt.message } : null,
      configuredProviders,
    });
  }

  actorContext(name, items) {
    for (const it of items || []) {
      const hit = (it.actors || []).find((a) => String((a && a.name) || a || '').trim().toLowerCase() === name.toLowerCase());
      if (hit) return typeof hit === 'string' ? { name: hit } : hit;
    }
    return null;
  }

  async scrapeActor(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const name = String(req.params.name || '').replace(/\s+/g, ' ').trim();
    if (!name) return sendError(res, 404, '演员不存在');
    if (!this.ctx.scraper || !this.ctx.actors) return sendError(res, 501, '演员刮削未加载');
    const body = await readBody(req).catch(() => ({}));
    const all = this.ctx.store.listItems({ actor: name, type: ['movie', 'series', 'episode'], limit: 100000 }).items;
    const context = this.actorContext(name, all) || {};
    try {
      const result = await this.ctx.scraper.scrapeActor(name, context, { force: !!(body && body.force) });
      sendJson(res, { ok: true, provider: result.provider || '', actor: result.actor, mode: result.mode || 'matched' });
    } catch (e) {
      sendError(res, e.statusCode || 502, e.message || '演员资料刮削失败');
    }
  }

  async actorImage(req, res) {
    const actors = this.ctx.actors;
    if (!actors) return sendError(res, 404, '没有演员照片');
    const image = await actors.imagePath(req.params.key);
    if (!image) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('no actor image');
    }
    const etag = `"actor-${image.profile.key}-${image.size.toString(16)}"`;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
    res.writeHead(200, {
      'Content-Type': image.mime,
      'Content-Length': image.size,
      'ETag': etag,
      'Cache-Control': 'public, max-age=604800',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(image.path).on('error', () => res.destroy()).pipe(res);
  }

  scrapeConfig(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const s = (this.ctx.cfg && this.ctx.cfg.scrape) || {};
    const list = sourcesLib.listSources(this.ctx.cfg);
    sendJson(res, {
      enabled: s.enabled !== false,
      provider: s.provider || 'auto',
      douban: s.douban !== false,
      tmdbConfigured: !!s.tmdbApiKey,
      fallbackFrame: s.fallbackFrame !== false,
      scanAuto: s.scanAuto !== false,
      actorAuto: s.actorAuto !== false,
      actorProvider: s.actorProvider || 'auto',
      actorDetailPages: !!s.actorDetailPages,
      batchConcurrency: Number(s.batchConcurrency) || 2,
      batchDelayMs: Number.isFinite(Number(s.batchDelayMs)) ? Math.max(0, Number(s.batchDelayMs)) : 300,
      itemBatchFailLimit: Number(s.itemBatchFailLimit) || 20,
      actorBatchConcurrency: Number(s.actorBatchConcurrency) || 2,
      actorBatchDelayMs: Number(s.actorBatchDelayMs) || 400,
      actorBatchFailLimit: Number(s.actorBatchFailLimit) || 12,
      sourcesEnabled: list.filter((x) => x.enabled !== false).length,
      sourcesTotal: list.length,
    });
  }

  listScrapeSources(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    sendJson(res, {
      sources: this.ctx.scraper.sourcesWithHealth(),
      network: this.ctx.scraper.net.status(),
      probe: this.ctx.scraper.getProbeStatus(),
    });
  }

  async addScrapeSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const src = sourcesLib.addSource(this.ctx.cfg, body);
      await saveConfig(this.ctx.cfg);
      sendJson(res, { ok: true, source: src });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message);
    }
  }

  async updateScrapeSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const src = sourcesLib.updateSource(this.ctx.cfg, req.params.id, body);
      // TMDB Key 与旧字段保持同步，避免两处配置不一致
      if (req.params.id === 'tmdb' && body.apiKey !== undefined) {
        this.ctx.cfg.scrape.tmdbApiKey = String(body.apiKey || '').trim();
      }
      await saveConfig(this.ctx.cfg);
      sendJson(res, { ok: true, source: src });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message);
    }
  }

  async reorderScrapeSources(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const orders = body.orders && typeof body.orders === 'object'
        ? body.orders
        : { [body.kind === 'actor' ? 'actor' : 'item']: body.ids };
      const list = sourcesLib.reorderSourceOrders(this.ctx.cfg, orders);
      await saveConfig(this.ctx.cfg);
      sendJson(res, { ok: true, sources: list });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message);
    }
  }

  async deleteScrapeSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      const out = sourcesLib.removeSource(this.ctx.cfg, req.params.id);
      await saveConfig(this.ctx.cfg);
      sendJson(res, { ok: true, ...out });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message);
    }
  }

  async startSourceProbe(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    const body = await readBody(req).catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    try {
      const probe = await this.ctx.scraper.startProbe(ids);
      sendJson(res, { ok: true, probe });
    } catch (e) {
      sendError(res, 500, e.message || '检测失败');
    }
  }

  sourceProbeStatus(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    sendJson(res, { ok: true, probe: this.ctx.scraper.getProbeStatus() });
  }

  async probeSingleSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    try {
      const result = await this.ctx.scraper.probeOne(req.params.id);
      sendJson(res, { ok: true, result });
    } catch (e) {
      sendError(res, e.statusCode || 500, e.message || '检测失败');
    }
  }

  listScrapeTasks(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    sendJson(res, { ok: true, tasks: this.ctx.scraper.listTasks(), batch: this.ctx.scraper.getBatchStatus() });
  }

  async cancelScrapeTask(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    const ok = this.ctx.scraper.cancelTask(req.params.id);
    if (!ok) return sendError(res, 409, '任务不存在或已结束');
    sendJson(res, { ok: true, tasks: this.ctx.scraper.listTasks(), batch: this.ctx.scraper.getBatchStatus() });
  }

  async deleteScrapeTask(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    const task = this.ctx.scraper.getTask(req.params.id);
    if (!task) return sendError(res, 404, '任务不存在');
    if (['running', 'stopping', 'queued'].includes(task.status)) {
      return sendError(res, 409, '任务还在进行中，请先取消并等待停止');
    }
    this.ctx.scraper.deleteTask(req.params.id);
    sendJson(res, { ok: true, tasks: this.ctx.scraper.listTasks(), batch: this.ctx.scraper.getBatchStatus() });
  }

  getNetworkSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const n = (this.ctx.cfg && this.ctx.cfg.network) || {};
    sendJson(res, {
      network: {
        proxy: n.proxy || '',
        proxyEnabled: n.proxyEnabled !== false,
        timeoutMs: Number(n.timeoutMs) || 15000,
        retries: Number(n.retries) || 0,
        hostIntervalMs: Number(n.hostIntervalMs) || 0,
        perHostConcurrency: Number(n.perHostConcurrency) || 1,
        cooldownMs: Number(n.cooldownMs) || 300000,
      },
      status: this.ctx.scraper ? this.ctx.scraper.net.status() : null,
    });
  }

  async updateNetworkSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    const cfg = this.ctx.cfg;
    if (!cfg.network) cfg.network = {};
    const n = cfg.network;
    try {
      if (body.proxy !== undefined) {
        const raw = String(body.proxy || '').trim();
        if (raw && !parseProxy(raw)) throw Object.assign(new Error('代理地址无效，示例：http://127.0.0.1:7890 或 socks5://127.0.0.1:7891'), { statusCode: 400 });
        n.proxy = raw;
      }
      if (body.proxyEnabled !== undefined) n.proxyEnabled = !!body.proxyEnabled;
      if (body.useSystemProxy !== undefined) n.useSystemProxy = !!body.useSystemProxy;
      if (body.timeoutMs !== undefined) n.timeoutMs = Math.max(2000, Math.min(120000, Number(body.timeoutMs) || 15000));
      if (body.retries !== undefined) n.retries = Math.max(0, Math.min(3, Number(body.retries) || 0));
      if (body.hostIntervalMs !== undefined) n.hostIntervalMs = Math.max(0, Math.min(10000, Number(body.hostIntervalMs) || 0));
      if (body.perHostConcurrency !== undefined) n.perHostConcurrency = Math.max(1, Math.min(4, Number(body.perHostConcurrency) || 1));
      if (body.cooldownMs !== undefined) n.cooldownMs = Math.max(30000, Math.min(3600000, Number(body.cooldownMs) || 300000));
      await saveConfig(cfg);
      if (this.ctx.scraper) this.ctx.scraper.laoshiIndex = null;
      if (this.ctx.scraper) this.ctx.scraper.gfriendsIndex = null;
      sendJson(res, { ok: true, network: n, status: this.ctx.scraper ? this.ctx.scraper.net.status() : null });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message);
    }
  }

  async testNetworkSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper || !this.ctx.scraper.net) return sendError(res, 501, '网络层未加载');
    const body = await readBody(req).catch(() => ({}));
    const cfgNet = (this.ctx.cfg && this.ctx.cfg.network) || {};
    const enabled = body.proxyEnabled !== undefined ? !!body.proxyEnabled : cfgNet.proxyEnabled !== false;
    const raw = body.proxy !== undefined ? String(body.proxy || '').trim() : String(cfgNet.proxy || '').trim();
    if (enabled && !raw) return sendError(res, 400, '请先填写代理地址，例如 http://127.0.0.1:7890');
    if (enabled && !parseProxy(raw)) return sendError(res, 400, '代理地址无效，示例：http://127.0.0.1:7890 或 socks5://127.0.0.1:7891');
    const target = String(body.target || '').trim();
    if (target && !/^https?:\/\//i.test(target)) return sendError(res, 400, '测试目标必须是 http/https 地址');
    try {
      const result = await this.ctx.scraper.net.testProxy(enabled ? raw : '', {
        timeoutMs: Math.max(2000, Math.min(15000, Number(body.timeoutMs) || Number(cfgNet.timeoutMs) || 8000)),
        targets: target ? [target] : undefined,
      });
      sendJson(res, { ok: true, result });
    } catch (e) {
      sendError(res, 500, e.message || '代理测试失败');
    }
  }

  async updateScrapeSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    const s = this.ctx.cfg.scrape || (this.ctx.cfg.scrape = {});
    try {
      if (body.enabled !== undefined) s.enabled = !!body.enabled;
      if (body.douban !== undefined) s.douban = !!body.douban;
      if (body.tmdbApiKey !== undefined) s.tmdbApiKey = String(body.tmdbApiKey || '').trim();
      if (body.provider !== undefined) {
        const p = String(body.provider || 'auto').toLowerCase();
        if (!['auto', 'douban', 'tmdb'].includes(p)) throw Object.assign(new Error('provider 只能是 auto / douban / tmdb'), { statusCode: 400 });
        s.provider = p;
      }
      if (body.fallbackFrame !== undefined) s.fallbackFrame = !!body.fallbackFrame;
      if (body.sourceTimeoutMs !== undefined) s.sourceTimeoutMs = Math.max(2000, Math.min(60000, Number(body.sourceTimeoutMs) || 12000));
      if (body.scanAuto !== undefined) s.scanAuto = !!body.scanAuto;
      if (body.actorAuto !== undefined) s.actorAuto = !!body.actorAuto;
      if (body.actorProvider !== undefined) s.actorProvider = String(body.actorProvider || 'auto');
      if (body.actorDetailPages !== undefined) s.actorDetailPages = !!body.actorDetailPages;
      if (body.batchConcurrency !== undefined) s.batchConcurrency = Math.max(1, Math.min(4, Number(body.batchConcurrency) || 2));
      if (body.batchDelayMs !== undefined) s.batchDelayMs = Math.max(0, Math.min(10000, Number(body.batchDelayMs) || 0));
      if (body.itemBatchFailLimit !== undefined) s.itemBatchFailLimit = Math.max(1, Math.min(500, Number(body.itemBatchFailLimit) || 20));
      if (body.actorBatchConcurrency !== undefined) s.actorBatchConcurrency = Math.max(1, Math.min(4, Number(body.actorBatchConcurrency) || 2));
      if (body.actorBatchDelayMs !== undefined) s.actorBatchDelayMs = Math.max(0, Math.min(5000, Number(body.actorBatchDelayMs) || 0));
      if (body.actorBatchFailLimit !== undefined) s.actorBatchFailLimit = Math.max(1, Math.min(500, Number(body.actorBatchFailLimit) || 12));
      await saveConfig(this.ctx.cfg);
      this.scrapeConfig(req, res);
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message);
    }
  }

  getServiceSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    sendJson(res, { ok: true, service: this.serviceStatus() });
  }

  serviceStatus() {
    const files = this.autostartPaths();
    const port = Number(this.ctx.cfg.port) || 8099;
    const lan = [];
    for (const [name, list] of Object.entries(os.networkInterfaces() || {})) {
      for (const a of list || []) {
        if (a && a.family === 'IPv4' && !a.internal && a.address && !a.address.startsWith('169.254.')) {
          lan.push({ name, address: a.address, url: `http://${a.address}:${port}` });
        }
      }
    }
    return {
      port,
      bind: this.ctx.cfg.bind || '0.0.0.0',
      pid: process.pid,
      platform: process.platform,
      hostname: os.hostname(),
      version: pkg.version,
      localUrl: `http://127.0.0.1:${port}`,
      lan,
      publicUrl: String(this.ctx.cfg.publicUrl || ''),
      autostart: !!(files && fs.existsSync(files.vbs)),
      autostartFile: files ? files.vbs : '',
      node: process.execPath,
      configFile: this.ctx.cfg.configFile || '',
    };
  }

  autostartPaths() {
    if (process.platform !== 'win32') return null;
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const startup = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const dataDir = this.ctx.cfg.dataDir || path.join(PROJECT_ROOT, 'data');
    return {
      startup,
      vbs: path.join(startup, 'MediaNest.vbs'),
      cmd: path.join(dataDir, 'MediaNest-autostart.cmd'),
    };
  }

  async writeAutostartFiles() {
    const files = this.autostartPaths();
    if (!files) throw Object.assign(new Error('当前系统不支持开机自启动设置（仅支持 Windows）'), { statusCode: 400 });
    await fsp.mkdir(files.startup, { recursive: true });
    const main = path.join(PROJECT_ROOT, 'server', 'src', 'main.js');
    const cfgFile = this.ctx.cfg.configFile || path.join(this.ctx.cfg.dataDir || path.join(PROJECT_ROOT, 'data'), 'config.json');
    const port = Number(this.ctx.cfg.port) || 8099;
    const cmd = [
      '@echo off',
      'cd /d "' + PROJECT_ROOT + '"',
      '"' + process.execPath + '" --no-warnings "' + main + '" --config "' + cfgFile + '" --port ' + port,
      '',
    ].join('\r\n');
    await fsp.writeFile(files.cmd, cmd, 'utf8');
    const vbs = [
      'Set sh = CreateObject("WScript.Shell")',
      'sh.Run """' + files.cmd + '""", 0, False',
      '',
    ].join('\r\n');
    await fsp.writeFile(files.vbs, vbs, 'utf8');
    return files;
  }

  async updateServiceSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      if (body.port !== undefined) {
        const port = Number(body.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('端口必须是 1–65535 之间的整数'), { statusCode: 400 });
        this.ctx.cfg.port = port;
      }
      await saveConfig(this.ctx.cfg);
      const files = this.autostartPaths();
      if (files && fs.existsSync(files.vbs)) await this.writeAutostartFiles();
      sendJson(res, { ok: true, restartRequired: true, service: this.serviceStatus() });
    } catch (e) { sendError(res, e.statusCode || 400, e.message); }
  }

  /** 缓存目录只保存封面/剧照/演员头像；修改后热切换，可选把旧缓存合并复制过来。 */
  async updateCacheSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (this._cacheSwitching) return sendError(res, 409, '缓存目录正在切换，请稍候');
    const body = await readBody(req).catch(() => ({}));
    const raw = String(body.cacheDir || body.path || '').trim();
    if (!raw) return sendError(res, 400, '请填写缓存目录');
    if (!path.isAbsolute(raw)) return sendError(res, 400, '缓存目录必须是绝对路径，例如 D:\\MediaNestCache');

    const norm = (p) => {
      const v = path.resolve(String(p || ''));
      return process.platform === 'win32' ? v.toLowerCase() : v;
    };
    const within = (child, parent) => {
      const rel = path.relative(norm(parent), norm(child));
      return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
    };

    const next = path.resolve(raw);
    const old = path.resolve(this.ctx.cfg.cacheDir || '');
    if (norm(next) === norm(old)) {
      return sendJson(res, { ok: true, unchanged: true, cacheDir: this.ctx.cfg.cacheDir });
    }
    if (norm(next) === norm(path.parse(next).root)) {
      return sendError(res, 400, '不能把缓存目录设置为磁盘根目录，请选择子目录');
    }
    // 避免缓存图片被媒体库当成媒体文件扫描；也避免新旧目录互相包含导致复制递归。
    for (const lib of this.ctx.cfg.libraries || []) {
      const paths = Array.isArray(lib.paths) && lib.paths.length ? lib.paths : [lib.path];
      if (paths.some((p) => p && within(next, p))) {
        return sendError(res, 400, `缓存目录不能放在媒体库「${lib.name}」的目录内`);
      }
    }
    if (within(next, old) || within(old, next)) {
      return sendError(res, 400, '新旧缓存目录不能相同或互相包含，请选择独立目录');
    }

    this._cacheSwitching = true;
    try {
      try {
        const st = await fsp.stat(next);
        if (!st.isDirectory()) return sendError(res, 400, '目标路径不是目录');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        await fsp.mkdir(next, { recursive: true });
      }
      const probe = path.join(next, `.medianest-write-test-${process.pid}-${Date.now()}`);
      await fsp.writeFile(probe, 'ok');
      await fsp.unlink(probe).catch(() => {});
      await fsp.mkdir(path.join(next, 'images'), { recursive: true });
      await fsp.mkdir(path.join(next, 'actors'), { recursive: true });

      const migrate = body.migrate !== false;
      if (migrate && fs.existsSync(old)) {
        this.ctx.log.info('迁移缓存目录', old, '->', next);
        // force:false + errorOnExist:false：目标已有文件不覆盖，只补缺失文件。
        await fsp.cp(old, next, { recursive: true, force: false, errorOnExist: false });
      }

      this.ctx.cfg.cacheDir = next;
      await saveConfig(this.ctx.cfg);
      if (this.ctx.cache && typeof this.ctx.cache.setRoot === 'function') {
        await this.ctx.cache.setRoot(path.join(next, 'images'));
      }
      if (this.ctx.actors && typeof this.ctx.actors.setRoot === 'function') {
        await this.ctx.actors.setRoot(path.join(next, 'actors'));
      }
      this.ctx.log.info('缓存目录已切换', next, migrate ? '(已合并旧缓存)' : '(未迁移旧缓存)');
      sendJson(res, { ok: true, cacheDir: next, migrated: !!(migrate && fs.existsSync(old)) });
    } catch (e) {
      sendError(res, e.statusCode || 500, '修改缓存目录失败：' + (e.message || e));
    } finally {
      this._cacheSwitching = false;
    }
  }

  restartService(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (typeof this.ctx.restartServer !== 'function') return sendError(res, 501, '当前服务不支持在线重启，请手动重启进程');
    const port = Number(this.ctx.cfg.port) || 8099;
    sendJson(res, { ok: true, restarting: true, port });
    setTimeout(() => {
      this.ctx.restartServer(port).catch((e) => this.ctx.log.error('重启服务失败:', e.message));
    }, 300);
  }

  stopService(req, res) {
    if (!this.requireAdmin(req, res)) return;
    sendJson(res, { ok: true, stopping: true });
    setTimeout(() => process.exit(0), 350);
  }

  async versionsStatus(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      if (!this.ctx.versions) return sendError(res, 501, '版本管理不可用');
      sendJson(res, await this.ctx.versions.status());
    } catch (e) { sendError(res, e.statusCode || 500, e.message); }
  }

  async updateVersionSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      const v = this.ctx.versions;
      if (!v) return sendError(res, 501, '版本管理不可用');
      if (v.backupJob && v.backupJob.status === 'running') return sendError(res, 409, '正在全量备份，请完成后再修改保存目录');
      const body = await readBody(req).catch(() => ({}));
      const r = await v.setBackupDir(body.backupDir || body.path || '', { migrate: body.migrate !== false });
      if (!r.unchanged) {
        this.ctx.cfg.backupDir = r.backupDir;
        await saveConfig(this.ctx.cfg);
        this.ctx.log.info('备份保存目录已切换', r.backupDir, r.migrated ? `(迁移 ${r.migrated} 个旧备份)` : '(未迁移旧备份)');
      }
      sendJson(res, r);
    } catch (e) { sendError(res, e.statusCode || 500, '修改备份保存目录失败：' + (e.message || e)); }
  }

  async startBackup(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      if (!this.ctx.versions) return sendError(res, 501, '版本管理不可用');
      const body = await readBody(req).catch(() => ({}));
      const job = this.ctx.versions.createBackup(String(body.label || 'manual').slice(0, 40));
      sendJson(res, { ok: true, job }, 202);
    } catch (e) { sendError(res, e.statusCode || 500, e.message); }
  }

  async backupStatus(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      const v = this.ctx.versions;
      if (!v) return sendError(res, 501, '版本管理不可用');
      sendJson(res, { ok: true, job: v.backupJob ? { ...v.backupJob } : null });
    } catch (e) { sendError(res, e.statusCode || 500, e.message); }
  }

  async recordVersion(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      if (!this.ctx.versions) return sendError(res, 501, '版本管理不可用');
      const body = await readBody(req).catch(() => ({}));
      sendJson(res, await this.ctx.versions.record(String(body.message || '').slice(0, 200)));
    } catch (e) { sendError(res, e.statusCode || 500, e.message); }
  }

  async rollbackVersion(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      if (!this.ctx.versions) return sendError(res, 501, '版本管理不可用');
      const body = await readBody(req).catch(() => ({}));
      const r = this.ctx.versions.rollback(String(body.tag || ''));
      if (!r.ok) return sendError(res, 400, r.error || '回退失败');
      sendJson(res, r, 202);
    } catch (e) { sendError(res, e.statusCode || 500, e.message); }
  }

  async rollbackStatus(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      const v = this.ctx.versions;
      if (!v) return sendError(res, 501, '版本管理不可用');
      sendJson(res, { ok: true, job: v.rollbackJob ? { ...v.rollbackJob } : null });
    } catch (e) { sendError(res, e.statusCode || 500, e.message); }
  }

  async setAutostart(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const enabled = !!body.enabled;
      const files = this.autostartPaths();
      if (!files) throw Object.assign(new Error('当前系统不支持开机自启动设置（仅支持 Windows）'), { statusCode: 400 });
      if (enabled) await this.writeAutostartFiles();
      else {
        for (const f of [files.vbs, files.cmd]) {
          try { await fsp.unlink(f); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
      }
      sendJson(res, { ok: true, enabled, service: this.serviceStatus() });
    } catch (e) { sendError(res, e.statusCode || 500, e.message); }
  }

  async selfTestSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    const body = await readBody(req).catch(() => ({}));
    try {
      const result = await this.ctx.scraper.selfTestSource(req.params.id, body && body.number);
      sendJson(res, { ok: true, result });
    } catch (e) {
      sendError(res, e.statusCode || 500, e.message);
    }
  }

  async getScanSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const s = (this.ctx.cfg.scan && this.ctx.cfg.scan.schedule) || {};
    sendJson(res, {
      schedule: {
        onStart: s.onStart !== false,
        mode: s.mode || 'off',
        intervalMinutes: Number(s.intervalMinutes) || 360,
        dailyTime: s.dailyTime || '03:00',
      },
      status: this.ctx.scheduler ? this.ctx.scheduler.status() : null,
      scanAuto: !(this.ctx.cfg.scrape && this.ctx.cfg.scrape.scanAuto === false),
      libraries: (this.ctx.cfg.libraries || []).map((l) => ({ id: l.id, name: l.name, scanOnStart: l.scanOnStart !== false, paths: l.paths || [l.path] })),
    });
  }

  async updateScanSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    const cfg = this.ctx.cfg;
    if (!cfg.scan) cfg.scan = {};
    const s = cfg.scan.schedule || (cfg.scan.schedule = {});
    try {
      if (body.onStart !== undefined) s.onStart = !!body.onStart;
      if (body.mode !== undefined) {
        const mode = String(body.mode || 'off');
        if (!['off', 'interval', 'daily'].includes(mode)) throw Object.assign(new Error('mode 只能是 off / interval / daily'), { statusCode: 400 });
        s.mode = mode;
      }
      if (body.intervalMinutes !== undefined) {
        const n = Number(body.intervalMinutes) || 360;
        if (n < 5) throw Object.assign(new Error('扫描间隔不能小于 5 分钟'), { statusCode: 400 });
        s.intervalMinutes = Math.min(10080, n);
      }
      if (body.dailyTime !== undefined) {
        const t = String(body.dailyTime || '').trim();
        if (!/^\d{1,2}:\d{2}$/.test(t) || Number(t.split(':')[0]) > 23 || Number(t.split(':')[1]) > 59) {
          throw Object.assign(new Error('每日扫描时间格式应为 HH:MM'), { statusCode: 400 });
        }
        s.dailyTime = t;
      }
      if (body.scanAuto !== undefined) {
        if (!cfg.scrape) cfg.scrape = {};
        cfg.scrape.scanAuto = !!body.scanAuto;
      }
      if (body.libraries !== undefined && Array.isArray(body.libraries)) {
        for (const row of body.libraries) {
          const lib = cfg.libraries.find((l) => l.id === row.id);
          if (lib) lib.scanOnStart = row.scanOnStart !== false;
        }
      }
      await saveConfig(cfg);
      const status = this.ctx.scheduler ? this.ctx.scheduler.reload() : null;
      sendJson(res, { ok: true, status });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message);
    }
  }

  /** 服务器目录浏览：给「添加/编辑媒体库」选文件夹用 */
  async browseFs(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const q = parseQuery(new URL(req.url, 'http://x'));
    const raw = String(q.path || '').trim();
    const dirs = [];
    let parent = '';
    let current = raw;
    try {
      if (!raw) {
        if (process.platform === 'win32') {
          for (let i = 67; i <= 90; i++) {
            const drive = String.fromCharCode(i) + ':\\';
            try {
              const st = await this.ctx.fsx.stat(drive, { cache: false });
              if (st.isDir) dirs.push({ name: drive, path: drive });
            } catch { /* 盘符不存在 */ }
          }
          return sendJson(res, { path: '', parent: '', dirs, drives: true });
        }
        current = '/';
      }
      const st = await this.ctx.fsx.stat(current, { cache: false });
      if (!st.isDir) return sendError(res, 400, '不是目录');
      const entries = await fsp.readdir(current, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (/^(\$RECYCLE\.BIN|System Volume Information|@eaDir|#recycle)$/i.test(e.name)) continue;
        dirs.push({ name: e.name, path: path.join(current, e.name) });
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      const up = path.dirname(current);
      parent = up && up !== current ? up : '';
      sendJson(res, { path: current, parent, dirs, drives: false });
    } catch (e) {
      sendError(res, 400, '目录不可访问：' + e.message);
    }
  }

  scrapeBatchStatus(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    sendJson(res, { batch: this.ctx.scraper.getBatchStatus() });
  }

  async startScrapeBatch(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    const body = await readBody(req).catch(() => ({}));
    const kind = String(body.kind || '').toLowerCase();
    if (!['items', 'actors'].includes(kind)) return sendError(res, 400, 'kind 必须是 items 或 actors');
    const libId = String(body.libId || '').trim();
    const lib = libId ? this.ctx.cfg.libraries.find((l) => l.id === libId) : null;
    if (kind === 'items' && !lib) return sendError(res, 400, '批量刮削条目需要选择一个存在的媒体库');
    try {
      const result = kind === 'items'
        ? await this.ctx.scraper.startItemBatch(lib, { force: !!(body && body.force), auto: false })
        : await this.ctx.scraper.startActorBatch(lib || null, {
          overwrite: !!(body && body.overwrite),
          deep: !!(body && body.deep),
        });
      sendJson(res, { ok: !!result.ok, ...result, batch: this.ctx.scraper.getBatchStatus() });
    } catch (e) {
      sendError(res, e.statusCode || 500, e.message || '启动批量刮削失败');
    }
  }

  async cancelScrapeBatch(req, res) {
    if (!this.requireAdmin(req, res)) return;
    if (!this.ctx.scraper) return sendError(res, 501, '在线刮削未加载');
    const body = await readBody(req).catch(() => ({}));
    const kind = String(body.kind || 'items').toLowerCase();
    if (!['items', 'actors'].includes(kind)) return sendError(res, 400, 'kind 必须是 items 或 actors');
    const ok = this.ctx.scraper.cancelBatch(kind);
    if (!ok) return sendError(res, 409, '没有正在运行的批量刮削任务');
    sendJson(res, { ok: true, batch: this.ctx.scraper.getBatchStatus() });
  }

  findNextSeasonEpisode(episode) {
    const series = this.ctx.store.getItem(episode.seriesId || '');
    if (!series) return null;
    const seasons = this.ctx.store.listItems({ parentId: series.id, type: 'season', sort: 'episode', limit: 100 }).items;
    const sIdx = seasons.findIndex((s) => s.id === episode.parentId);
    for (let i = sIdx + 1; i < seasons.length; i++) {
      const eps = this.ctx.store.listItems({ parentId: seasons[i].id, type: 'episode', sort: 'episode', limit: 1000 }).items;
      if (eps.length) return eps[0];
    }
    return null;
  }

  async itemChildren(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const q = parseQuery(new URL(req.url, 'http://x'));
    const type = q.type || (item.type === 'series' ? 'season' : item.type === 'season' ? 'episode' : item.type === 'album' ? 'track' : null);
    const data = this.ctx.store.listItems({ parentId: item.id, type, sort: q.sort || 'episode', limit: 2000 });
    const keepPaths = this.isAdmin(req);
    sendJson(res, { items: data.items.map((i) => this.decorate(i, { keepPaths })), total: data.total });
  }

  async home(req, res) {
    const rows = [];
    const counts = this.libraryCounts();
    const uid = this.userId(req);
    // 继续观看（按当前用户）
    const progress = this.ctx.store.listProgress(30, uid)
      .map((p) => ({ p, item: this.ctx.store.getItem(p.itemId) }))
      .filter((x) => x.item && this.canItem(req, x.item) && x.p.position > 20 && !x.p.played)
      .slice(0, 12);
    if (progress.length) {
      rows.push({
        id: 'continue', title: '继续观看', type: 'continue',
        items: progress.map(({ p, item }) => ({ ...this.decorateCard(item), progress: p.position, progressPercent: p.duration ? Math.min(100, Math.round((p.position / p.duration) * 100)) : null })),
      });
    }
    // 每个库最近添加（只返回当前用户可见的库；首页每行最多 12 个，足够横向滚动）
    for (const lib of this.visibleLibraries(req)) {
      if (lib.enabled === false) continue;
      const c = counts.get(lib.id) || {};
      const mainType = lib.type === 'tvshows' ? 'series'
        : lib.type === 'music' ? 'album'
          : lib.type === 'movies' ? 'movie'
            : lib.type === 'homevideos' ? ['photo', 'homevideo'] : null;
      let list;
      if (mainType) list = this.ctx.store.listItems({ libId: lib.id, type: mainType, sort: 'added', limit: 12 }).items;
      else {
        list = this.ctx.store.listItems({ libId: lib.id, type: ['movie', 'series', 'album'], sort: 'added', limit: 12 }).items;
      }
      if (list.length) {
        rows.push({
          id: 'lib-' + lib.id, title: lib.name, type: lib.type, libId: lib.id,
          items: list.map((i) => this.decorateCard(i)), total: c,
        });
      }
    }
    // 最近添加（只保留当前用户可见的媒体库）
    const recentAll = this.ctx.store.listItems({ type: ['movie', 'series', 'album'], sort: 'added', limit: 24 }).items;
    const recent = this._filterVisible(recentAll, req).slice(0, 12);
    // 首页大图优先电影/剧集，且优先有横图的条目
    const feature = recent.filter((i) => i.type === 'movie' || i.type === 'series');
    const withArt = feature.filter((i) => i.images && Array.isArray(i.images.backdrops) && i.images.backdrops.length);
    const base = withArt.length ? withArt : (feature.length ? feature : recent);
    const withPlot = base.filter((i) => i.plot);
    const hero = (withPlot.length ? withPlot : base).slice(0, 5).map((i) => this.decorate(i, { keepPaths: this.isAdmin(req) }));
    sendJson(res, { rows, hero, recent: recent.map((i) => this.decorateCard(i)), serverName: this.ctx.cfg.serverName });
  }

  async search(req, res) {
    const q = parseQuery(new URL(req.url, 'http://x'));
    const key = String(q.q || '').trim();
    const tag = String(q.tag || '').trim();
    const actor = String(q.actor || '').trim();
    if (!key && !tag && !actor) return sendJson(res, { items: [], total: 0, q: '', tag: '', actor: '' });
    const filter = { sort: 'title', limit: 100000 };
    if (tag) { filter.type = ['movie', 'series', 'episode']; filter.tag = tag; }
    else if (actor) { filter.type = ['movie', 'series', 'episode']; filter.actor = actor; }
    else filter.q = key;
    const all = this.ctx.store.listItems(filter).items;
    const visible = this._filterVisible(all, req);
    const offset = Math.max(0, Number(q.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 80));
    const items = visible.slice(offset, offset + limit);
    sendJson(res, {
      q: key, tag, actor, total: visible.length, offset, limit,
      items: items.map((i) => this.decorate(i, { keepPaths: this.isAdmin(req) })),
    });
  }

  // ---------- 图片 ----------

  /** 音乐目录没有 cover.jpg 时，从音轨内嵌封面抽一张图缓存，供封面接口兜底。 */
  async embeddedCoverPath(item) {
    const ffmpeg = this.ctx.cfg && this.ctx.cfg.ffmpeg;
    if (!ffmpeg || !item) return null;
    let track = item.type === 'track' ? item : null;
    if (!track) {
      const listed = this.ctx.store.listItems({ parentId: item.id, type: 'track', sort: 'episode', limit: 1 });
      track = ((listed && listed.items) || [])[0] || null;
    }
    if (!track || !track.path) return null;
    const dir = path.join(this.ctx.cfg.dataDir, 'covers');
    const out = path.join(dir, track.id + '.jpg');
    if (fs.existsSync(out)) return out;
    if (this.coverPending.has(track.id)) return this.coverPending.get(track.id);
    const task = (async () => {
      try {
        await ensureDir(dir);
        const r = await runProcess(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', track.path, '-map', '0:v:0', '-frames:v', '1', '-q:v', '3', out], 20000);
        if (r.code !== 0 || !fs.existsSync(out)) return null;
        return out;
      } catch (e) {
        this.ctx.log.debug && this.ctx.log.debug('抽取内嵌封面失败', track.path, e.message);
        return null;
      } finally {
        this.coverPending.delete(track.id);
      }
    })();
    this.coverPending.set(track.id, task);
    return task;
  }

  async image(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const kind = IMAGE_KINDS.has(req.params.kind) ? req.params.kind : 'poster';
    const q = parseQuery(new URL(req.url, 'http://x'));
    const width = safeInt(q.w, 0, 0, 3840);
    const index = safeInt(q.n, 0, 0, 8);
    let result = await this.ctx.cache.imagePath(item, kind, { width, index });
    if (!result && kind === 'poster' && item.parentId) {
      // 集/季没有海报时向上找剧集海报
      const parent = this.ctx.store.getItem(item.parentId);
      if (parent) result = await this.ctx.cache.imagePath(parent, 'poster', { width, index });
    }
    if (!result && kind === 'backdrop') {
      result = await this.ctx.cache.imagePath(item, 'thumb', { width, index });
    }
    if (!result && (kind === 'poster' || kind === 'backdrop') && (item.type === 'track' || item.type === 'album')) {
      const cover = await this.embeddedCoverPath(item);
      if (cover) {
        result = { path: cover, mime: 'image/jpeg', etag: 'embedded-' + item.id, width: null, color: null };
      }
    }
    if (!result) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('no image');
    }
    let st;
    try { st = await fsp.stat(result.path); } catch { res.writeHead(404); return res.end(); }
    const etag = `"${result.etag}-${st.size.toString(16)}"`;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
    res.writeHead(200, {
      'Content-Type': result.mime,
      'Content-Length': st.size,
      'ETag': etag,
      'Cache-Control': 'public, max-age=604800',
      'X-Image-Color': result.color || '',
    });
    if (req.method === 'HEAD') return res.end();
    const s = fs.createReadStream(result.path);
    s.on('error', () => res.destroy());
    return s.pipe(res);
  }

  /** 下载原始照片/视频（查看器“下载原图”使用）。 */
  async download(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item || !item.path) return sendError(res, 404, '文件不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '文件不存在');
    let st;
    try { st = await fsp.stat(item.path); } catch { return sendError(res, 404, '文件不存在'); }
    if (!st.isFile()) return sendError(res, 404, '文件不存在');
    const name = item.originalName || item.baseName || path.basename(item.path) || 'download';
    const escaped = encodeURIComponent(name).replace(/['()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    res.writeHead(200, {
      'Content-Type': PHOTO_MIME[path.extname(item.path).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Content-Disposition': `attachment; filename="download${path.extname(item.path) || ''}"; filename*=UTF-8''${escaped}`,
      'Cache-Control': 'private, no-store',
    });
    if (req.method === 'HEAD') return res.end();
    const s = fs.createReadStream(item.path);
    s.on('error', () => res.destroy());
    return s.pipe(res);
  }

  /**
   * 家庭视频/照片预览：照片按需缩放，视频按需抽帧，统一落到条目缓存目录。
   * 这样网格不需要加载原始大图，也不会把照片塞进影视图片缓存结构。
   */
  async preview(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item || !['photo', 'homevideo'].includes(item.type)) return sendError(res, 404, '预览不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '预览不存在');
    const q = parseQuery(new URL(req.url, 'http://x'));
    const width = safeInt(q.w, 0, 0, 3840);
    const original = item.path;
    let st;
    try { st = await fsp.stat(original); } catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('source missing'); }
    if (!st.isFile()) { res.writeHead(404); return res.end(); }

    let file = original;
    let mime = PHOTO_MIME[path.extname(original).toLowerCase()] || 'application/octet-stream';
    if (item.type === 'homevideo') {
      const w = Math.max(320, Math.min(1280, width || 640));
      const dest = path.join(this.ctx.cache.itemDir(item.libId, item.id), 'preview', `video@${w}.jpg`);
      let need = true;
      try {
        const pst = await fsp.stat(dest);
        need = !pst.isFile() || pst.size < 1024 || pst.mtimeMs < (item.mtimeMs || 0);
      } catch { /* 首次生成 */ }
      if (need) {
        let ok = await this.ctx.thumbs.frame(original, dest, 1, w).catch(() => false);
        if (!ok) ok = await this.ctx.thumbs.frame(original, dest, 0, w).catch(() => false);
        if (!ok) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('video preview unavailable'); }
      }
      file = dest;
      mime = 'image/jpeg';
    } else if (width) {
      const w = Math.max(160, Math.min(2400, width));
      const dest = path.join(this.ctx.cache.itemDir(item.libId, item.id), 'preview', `photo@${w}.jpg`);
      let need = true;
      try {
        const pst = await fsp.stat(dest);
        need = !pst.isFile() || pst.mtimeMs < (item.mtimeMs || 0);
      } catch { /* 首次生成 */ }
      if (need) {
        const ok = await this.ctx.thumbs.resize(original, dest, w).catch(() => false);
        if (ok) file = dest;
      } else {
        file = dest;
      }
      if (file === dest) mime = 'image/jpeg';
    }

    let fst;
    try { fst = await fsp.stat(file); } catch { res.writeHead(404); return res.end(); }
    const etag = `"pv-${item.id}-${width}-${fst.size.toString(16)}-${Math.round(fst.mtimeMs).toString(16)}"`;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': fst.size,
      'ETag': etag,
      'Last-Modified': new Date(fst.mtimeMs).toUTCString(),
      'Cache-Control': 'public, max-age=604800',
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file);
    stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    req.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
    return stream.pipe(res);
  }

  // ---------- 播放 ----------

  /** 多版本电影：按版本 id 取出实际文件；不传则用主版本 */
  withVersion(item, versionId) {
    if (!versionId || !item || !Array.isArray(item.versions)) return item;
    const v = item.versions.find((x) => x.id === String(versionId));
    if (!v) return null;
    return {
      ...item,
      path: v.path,
      size: v.size || 0,
      mtimeMs: v.mtimeMs || 0,
      tech: v.tech || item.tech,
      versionLabel: v.label || '',
      activeVersionId: v.id,
    };
  }

  /**
   * 详情页的播放选项：实际探测文件里的音轨和字幕，并合并视频目录外挂字幕、
   * 字幕库候选与内封字幕。详情页只负责展示和记忆选择，真正播放仍走 mediaInfo。
   */
  /**
   * 详情页音轨/字幕选项。
   * fast=true 时只读已经存在的 probe 缓存，绝不启动 ffprobe，也不扫外挂字幕目录。
   * 网盘路径上的 ffprobe 单次可能阻塞 4 秒以上，必须放到详情页渲染之后的独立请求里。
   */
  async detailPlayOptions(item, opts = {}) {
    const empty = { audio: [], subtitles: [], pending: false };
    if (!item || !item.path) return empty;
    const fast = opts.fast === true;
    const stat = { size: item.size, mtimeMs: item.mtimeMs };
    const cachedProbe = this.ctx.prober && this.ctx.prober.peek
      ? await this.ctx.prober.peek(item.path, stat).catch(() => null)
      : null;
    if (fast) {
      const embedded = (cachedProbe && cachedProbe.ok && Array.isArray(cachedProbe.subtitles) ? cachedProbe.subtitles : []).map((s) => ({
        index: s.index,
        lang: s.language || 'und',
        label: (s.title || s.language || '内封字幕') + (s.codec ? ` [${s.codec}]` : ''),
        url: `/api/subtitle-embedded/${encodeURIComponent(item.id)}/${s.index}.vtt`,
        default: !!s.default,
      }));
      const audio = cachedProbe && cachedProbe.ok && Array.isArray(cachedProbe.audio) && cachedProbe.audio.length
        ? cachedProbe.audio
        : (item.tech && Array.isArray(item.tech.audioTracks) ? item.tech.audioTracks : []);
      return { audio, subtitles: embedded, pending: true };
    }
    const probeTask = this.ctx.prober
      ? (cachedProbe ? Promise.resolve(cachedProbe) : this.ctx.prober.probe(item.path, stat).catch(() => null))
      : Promise.resolve(null);
    const externalTask = this.ctx.subtitles
      ? this.ctx.subtitles.list(item).catch(() => [])
      : Promise.resolve([]);
    const libraryTask = this.ctx.subtitles && this.ctx.subtitles.library
      ? this.ctx.subtitles.library.itemLibraryCandidates(item, 8).catch(() => [])
      : Promise.resolve([]);
    const [probe, external, library] = await Promise.all([probeTask, externalTask, libraryTask]);
    const librarySubs = library.map((c) => ({
      name: c.name,
      rel: c.file,
      lang: c.lang,
      label: (c.language || '字幕') + ' · 本地字幕库',
      url: `/api/subtitle-library/${encodeURIComponent(item.id)}/${encodeURIComponent(c.file)}.vtt`,
      library: true,
    }));
    const subKey = (s) => String(s.name || s.rel || s.url || '');
    const seenSubs = new Set(external.map(subKey));
    const merged = external.concat(librarySubs.filter((s) => !seenSubs.has(subKey(s))));
    const embedded = (probe && probe.ok && Array.isArray(probe.subtitles) ? probe.subtitles : []).map((s) => ({
      index: s.index,
      lang: s.language || 'und',
      label: (s.title || s.language || '内封字幕') + (s.codec ? ` [${s.codec}]` : ''),
      url: `/api/subtitle-embedded/${encodeURIComponent(item.id)}/${s.index}.vtt`,
      default: !!s.default,
    }));
    const audio = probe && probe.ok && Array.isArray(probe.audio) && probe.audio.length
      ? probe.audio
      : (item.tech && Array.isArray(item.tech.audioTracks) ? item.tech.audioTracks : []);
    return { audio, subtitles: merged.concat(embedded), pending: false };
  }

  /** 详情页渲染后异步补齐音轨/内封字幕/外挂字幕，避免 ffprobe 阻塞首屏。 */
  async itemPlayOptions(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item || item.hidden) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    sendJson(res, await this.detailPlayOptions(item));
  }

  async mediaInfo(req, res) {
    const source = this.ctx.store.getItem(req.params.id);
    if (!source) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, source)) return sendError(res, 404, '条目不存在');
    if (!source.path) return sendError(res, 400, '该条目没有可播放文件');
    const opts = parseQuery(new URL(req.url, 'http://x'));
    const item = this.withVersion(source, opts.version);
    if (!item) return sendError(res, 404, '指定的版本不存在');
    const decide = await this.ctx.streamer.decide(item, {});
    const subtitles = await this.ctx.subtitles.list(item).catch(() => []);
    const library = this.ctx.subtitles && this.ctx.subtitles.library
      ? await this.ctx.subtitles.library.itemLibraryCandidates(item, 8).catch(() => [])
      : [];
    const librarySubs = library.map((c) => ({
      name: c.name,
      rel: c.file,
      lang: c.lang,
      label: (c.language || '字幕') + ' · 本地字幕库',
      url: `/api/subtitle-library/${encodeURIComponent(item.id)}/${encodeURIComponent(c.file)}.vtt`,
      library: true,
    }));
    const subKey = (s) => String(s.name || s.rel || s.url || '');
    const seenSubs = new Set(subtitles.map(subKey));
    const mergedSubtitles = subtitles.concat(librarySubs.filter((s) => !seenSubs.has(subKey(s))));
    const embedded = (decide.subtitles || []).map((s, i) => ({
      index: s.index,
      lang: s.language || 'und',
      label: (s.title || s.language || '内封字幕') + (s.codec ? ` [${s.codec}]` : ''),
      url: `/api/subtitle-embedded/${encodeURIComponent(item.id)}/${s.index}.vtt`,
      default: !!s.default,
    }));
    const vq = opts.version ? `?version=${encodeURIComponent(opts.version)}` : '';
    sendJson(res, {
      item: this.decorate(item, { keepPaths: this.isAdmin(req) }),
      ...decide,
      urls: {
        direct: `/media/direct/${encodeURIComponent(item.id)}${vq}`,
        stream: `/media/stream/${encodeURIComponent(item.id)}${vq}`,
      },
      streamTemplate: `/media/stream/${encodeURIComponent(item.id)}?t={t}&mode=transcode${opts.version ? `&version=${encodeURIComponent(opts.version)}` : ''}`,
      qualities: decide.qualities || [],
      directSupported: !!decide.directSupported,
      subtitles: mergedSubtitles.concat(embedded),
      next: item.type === 'episode' ? (() => {
        const n = this.ctx.store.listItems({ parentId: item.parentId, type: 'episode', sort: 'episode', limit: 1000 }).items;
        const i = n.findIndex((e) => e.id === item.id);
        return i >= 0 && i < n.length - 1 ? this.decorate(n[i + 1]) : (() => {
          const ns = this.findNextSeasonEpisode(item);
          return ns ? this.decorate(ns) : null;
        })();
      })() : null,
      progress: this.ctx.store.getProgress(item.id, this.userId(req)),
      decideMode: opts.mode || decide.mode,
    });
  }

  async direct(req, res) {
    const source = this.ctx.store.getItem(req.params.id);
    if (!source) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, source)) return sendError(res, 404, '条目不存在');
    const q = parseQuery(new URL(req.url, 'http://x'));
    const item = this.withVersion(source, q.version);
    if (!item) return sendError(res, 404, '指定的版本不存在');
    return this.ctx.streamer.serveDirect(req, res, item);
  }

  async stream(req, res) {
    const source = this.ctx.store.getItem(req.params.id);
    if (!source) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, source)) return sendError(res, 404, '条目不存在');
    const q = parseQuery(new URL(req.url, 'http://x'));
    const item = this.withVersion(source, q.version);
    if (!item) return sendError(res, 404, '指定的版本不存在');
    const opts = {
      t: Number(q.t) || 0,
      mode: q.mode || 'transcode',
      height: q.height !== undefined && q.height !== '' ? Number(q.height) : undefined,
      bitrate: q.bitrate !== undefined && q.bitrate !== '' ? Number(q.bitrate) : undefined,
      audio: q.audio !== undefined && q.audio !== '' ? Number(q.audio) : undefined,
    };
    if (opts.audio !== undefined && !Number.isInteger(opts.audio)) delete opts.audio;
    if (opts.height !== undefined && (!Number.isFinite(opts.height) || opts.height <= 0)) delete opts.height;
    if (opts.bitrate !== undefined && (!Number.isFinite(opts.bitrate) || opts.bitrate <= 0)) delete opts.bitrate;
    return this.ctx.streamer.serveStream(req, res, item, opts);
  }

  async subtitleList(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const q = parseQuery(new URL(req.url, 'http://x'));
    const external = await this.ctx.subtitles.list(item, { refresh: q.refresh === '1' }).catch(() => []);
    sendJson(res, { subtitles: external });
  }

  async subtitleFile(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const idx = String(req.params.file).replace(/\.vtt$/i, '');
    return this.ctx.subtitles.serveExternal(req, res, item, Number(idx) || 0);
  }

  async subtitleEmbedded(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const idx = String(req.params.file).replace(/\.vtt$/i, '');
    return this.ctx.subtitles.serveEmbedded(req, res, item, Number(idx) || 0);
  }

  async subtitleSearch(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const q = parseQuery(new URL(req.url, 'http://x'));
    const customQ = String(q.q || '').trim();
    const plan = buildSubtitleQueries(item, customQ);
    const query = customQ || (plan[0] && plan[0].q) || item.title || item.originalTitle || '';
    const queryList = plan.map((p) => ({ q: p.q, label: p.label }));
    try {
      const st = this.ctx.subtitles.librarySettings();
      if (!st.autoSearch && q.manual !== '1') {
        const local = await this.ctx.subtitles.library.searchLibrary(item, plan).catch(() => []);
        sendJson(res, {
          ok: true, query, queries: queryList,
          local: local.map((c) => ({ ...c, url: `/api/subtitle-library/${encodeURIComponent(item.id)}/${encodeURIComponent(c.file)}.vtt` })),
          online: [], errors: [], skipped: true, libraryDir: st.libraryDir,
        });
        return;
      }
      const found = await this.ctx.subtitles.search(item, customQ, { manual: q.manual === '1' });
      const local = (found.local || []).map((c) => ({
        ...c,
        url: `/api/subtitle-library/${encodeURIComponent(item.id)}/${encodeURIComponent(c.file)}.vtt`,
      }));
      const online = (found.online || []).map((c) => ({
        id: c.id,
        provider: c.provider,
        providerName: c.providerName,
        title: c.title,
        release: c.release,
        lang: c.lang,
        language: c.language,
        downloads: c.downloads,
        season: c.season,
        episode: c.episode,
        matchedQuery: c.matchedQuery,
        matchedLabel: c.matchedLabel,
        queryRank: c.queryRank,
      }));
      sendJson(res, {
        ok: true,
        query: found.query || query,
        queries: found.queries || queryList,
        local,
        online,
        errors: found.errors || [],
        libraryDir: this.ctx.subtitles.librarySettings().libraryDir,
      });
    } catch (e) {
      sendError(res, 500, e.message || '字幕搜索失败');
    }
  }

  async subtitleApply(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const body = await readBody(req).catch(() => ({}));
    if (!body.candidateId) return sendError(res, 400, '缺少 candidateId');
    try {
      const sub = await this.ctx.subtitles.applyCandidate(item, body.candidateId);
      sendJson(res, { ok: true, subtitle: sub, libraryDir: this.ctx.subtitles.librarySettings().libraryDir });
    } catch (e) {
      sendError(res, 502, e.message || '字幕下载失败');
    }
  }

  async subtitleLibraryFile(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    return this.ctx.subtitles.serveLibrary(req, res, item, req.params.file);
  }

  // ---------- 重读本地刮削信息 ----------

  async readLocalNfo(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    try {
      const result = await rereadLocalNfo(this.ctx, item);
      sendJson(res, result);
    } catch (e) {
      // 读取期间发生异常也绝不回写或清空元数据
      sendJson(res, {
        ok: false,
        message: '重读本地 NFO 失败：' + (e.message || e) + '；已保留现有刮削信息。',
      });
    }
  }

  async getSubtitleSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      const subtitles = this.ctx.subtitles.librarySettings();
      const status = await this.ctx.subtitles.libraryStatus();
      sendJson(res, { ok: true, subtitles, status });
    } catch (e) {
      sendError(res, 500, e.message || '读取字幕设置失败');
    }
  }

  async updateSubtitleSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    const cfg = this.ctx.cfg;
    if (!cfg.subtitles || typeof cfg.subtitles !== 'object') cfg.subtitles = {};
    const s = cfg.subtitles;
    if (!s.sources || typeof s.sources !== 'object') s.sources = {};
    if (!s.sources.subdl || typeof s.sources.subdl !== 'object') s.sources.subdl = {};
    if (!s.sources.subtitlecat || typeof s.sources.subtitlecat !== 'object') s.sources.subtitlecat = {};
    try {
      if (body.enabled !== undefined) s.enabled = !!body.enabled;
      if (body.autoSearch !== undefined) s.autoSearch = !!body.autoSearch;
      if (body.language !== undefined) {
        const lang = String(body.language || 'zh-CN');
        if (!['zh-CN', 'zh-TW'].includes(lang)) throw Object.assign(new Error('字幕语言目前只支持简体中文 / 繁体中文'), { statusCode: 400 });
        s.language = lang;
      }
      if (body.libraryDir !== undefined) {
        const raw = String(body.libraryDir || '').trim();
        if (raw && !path.isAbsolute(raw)) throw Object.assign(new Error('字幕库必须是绝对路径，例如 D:\\Subtitles'), { statusCode: 400 });
        s.libraryDir = raw;
      }
      if (body.maxResults !== undefined) s.maxResults = Math.max(5, Math.min(50, Number(body.maxResults) || 20));
      if (body.sources && typeof body.sources === 'object') {
        if (body.sources.subdl) {
          if (body.sources.subdl.enabled !== undefined) s.sources.subdl.enabled = !!body.sources.subdl.enabled;
          if (body.sources.subdl.clearApiKey) s.sources.subdl.apiKey = '';
          else if (body.sources.subdl.apiKey !== undefined && String(body.sources.subdl.apiKey).trim()) {
            s.sources.subdl.apiKey = String(body.sources.subdl.apiKey).trim();
          }
        }
        if (body.sources.subtitlecat && body.sources.subtitlecat.enabled !== undefined) {
          s.sources.subtitlecat.enabled = !!body.sources.subtitlecat.enabled;
        }
      }
      await saveConfig(cfg);
      if (this.ctx.subtitles && this.ctx.subtitles.library) this.ctx.subtitles.library.clearCache();
      const subtitles = this.ctx.subtitles.librarySettings();
      const status = await this.ctx.subtitles.libraryStatus();
      sendJson(res, { ok: true, subtitles, status });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || '保存字幕设置失败');
    }
  }

  async testSubtitleSettings(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      const status = await this.ctx.subtitles.libraryStatus();
      const sources = await this.ctx.subtitles.testLibrarySources();
      sendJson(res, { ok: true, status, sources });
    } catch (e) {
      sendError(res, 500, e.message || '字幕源测试失败');
    }
  }

  // ---------- 进度 ----------

  async getProgress(req, res) {
    const q = parseQuery(new URL(req.url, 'http://x'));
    const uid = this.userId(req);
    if (q.ids) {
      const ids = String(q.ids).split(',');
      sendJson(res, { progress: ids.map((id) => this.ctx.store.getProgress(id, uid)).filter(Boolean) });
      return;
    }
    sendJson(res, { progress: this.ctx.store.listProgress(safeInt(q.limit, 40, 1, 200), uid) });
  }

  async setProgress(req, res) {
    const body = await readBody(req);
    if (!body || !body.itemId) return sendError(res, 400, '缺少 itemId');
    const item = this.ctx.store.getItem(body.itemId);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const position = Math.max(0, Number(body.position) || 0);
    const duration = Math.max(0, Number(body.duration) || 0);
    const manual = !!body.manual;
    const played = manual ? !!body.played : (!!body.played || (duration > 0 && position / duration > 0.95));
    // 手动标记必须带一个足够新的时间戳，否则会被已有的 client_at 保护挡住，
    // 出现“点了已看但位置没变 / 点了未看仍留在继续观看”的现象。
    const at = Math.max(0, Number(body.at) || 0) || (manual ? Date.now() : 0);
    const uid = this.userId(req);
    this.ctx.store.setProgress(item.id, { position, duration, played, at, manual }, uid);
    const saved = this.ctx.store.getProgress(item.id, uid) || { position, duration, played };
    sendJson(res, { ok: true, itemId: item.id, position: saved.position, duration: saved.duration, played: !!saved.played });
  }

  async clearProgress(req, res) {
    const item = this.ctx.store.getItem(req.params.id);
    if (!item) return sendError(res, 404, '条目不存在');
    if (!this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    this.ctx.store.deleteProgress(item.id, this.userId(req));
    sendJson(res, { ok: true });
  }

  // ---------- 收藏 ----------

  async listFavorites(req, res) {
    const q = parseQuery(new URL(req.url, 'http://x'));
    const limit = safeInt(q.limit, 1000, 1, 5000);
    const uid = this.userId(req);
    const rows = this.ctx.store.listFavoriteItems(20000, uid);
    const items = [];
    const keepPaths = this.isAdmin(req);
    for (const item of rows) {
      if (!item || !this.canItem(req, item)) continue;
      items.push({ ...this.decorate(item, { keepPaths }), favoritedAt: item.favoritedAt });
    }
    sendJson(res, { items: items.slice(0, limit), total: items.length, ids: items.map((x) => x.id) });
  }

  async setFavorite(req, res) {
    const body = await readBody(req).catch(() => ({}));
    const item = this.ctx.store.getItem(req.params.id);
    if (!item || !this.canItem(req, item)) return sendError(res, 404, '条目不存在');
    const uid = this.userId(req);
    const favorite = typeof body.favorite === 'boolean' ? body.favorite : !this.ctx.store.isFavorite(item.id, uid);
    this.ctx.store.setFavorite(item.id, favorite, uid);
    sendJson(res, { ok: true, itemId: item.id, favorite, count: this.ctx.store.countFavorites(uid) });
  }

  // ---------- 在线影视聚合 ----------

  _aggregator() {
    if (!this.ctx.aggregator) {
      const err = new Error('在线影视模块未启用');
      err.statusCode = 503;
      throw err;
    }
    return this.ctx.aggregator;
  }

  _requestToken(req) {
    const q = parseQuery(new URL(req.url || '/', 'http://localhost'));
    return String((req.headers && req.headers['x-auth-token']) || q.token || '');
  }

  async aggregatorSources(req, res) {
    const agg = this._aggregator();
    sendJson(res, { sources: agg.list(), admin: this.isAdmin(req) });
  }

  async addAggregatorSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const source = await this._aggregator().add({ name: body.name, url: body.url, enabled: body.enabled });
      sendJson(res, { ok: true, source });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || String(e));
    }
  }

  async importAggregatorSources(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const result = await this._aggregator().importTvbox({
        url: body.url,
        text: body.text,
        autoTest: body.autoTest !== false,
        enabled: body.enabled,
        timeout: body.timeout,
      });
      sendJson(res, result);
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || String(e));
    }
  }

  async updateAggregatorSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const source = await this._aggregator().update(req.params.id, body);
      sendJson(res, { ok: true, source });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || String(e));
    }
  }

  async deleteAggregatorSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      await this._aggregator().remove(req.params.id);
      sendJson(res, { ok: true });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || String(e));
    }
  }

  async testAggregatorSources(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const results = await this._aggregator().test(body && body.id ? String(body.id) : '', { autoToggle: !!(body && body.autoToggle) });
      sendJson(res, { ok: true, results });
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || String(e));
    }
  }

  async aggregatorSearch(req, res) {
    const q = parseQuery(new URL(req.url || '/', 'http://localhost'));
    const ids = String(q.sources || '').split(',').map((x) => x.trim()).filter(Boolean);
    try {
      const data = await this._aggregator().search(q.wd || q.q || '', ids, {
        budgetMs: Number(q.budgetMs) || undefined,
        timeout: Number(q.timeout) || undefined,
      });
      sendJson(res, data);
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || String(e));
    }
  }

  async aggregatorDetail(req, res) {
    const q = parseQuery(new URL(req.url || '/', 'http://localhost'));
    try {
      const data = await this._aggregator().detail(String(q.source || q.sourceId || ''), String(q.id || ''), this._requestToken(req));
      sendJson(res, data);
    } catch (e) {
      sendError(res, e.statusCode || 400, e.message || String(e));
    }
  }

  async aggregatorProxy(req, res) {
    const q = parseQuery(new URL(req.url || '/', 'http://localhost'));
    // 代理返回的是视频分片/播放列表，必须直接写响应，不能走 sendJson。
    await this._aggregator().handleProxy(req, res, q.url || '', q.sig || '', q.token || '');
  }

  // ---------- 直播 / IPTV ----------

  _live() {
    if (!this.ctx.live) {
      const err = new Error('直播模块未启用');
      err.statusCode = 503;
      throw err;
    }
    return this.ctx.live;
  }

  async liveSources(req, res) {
    sendJson(res, { sources: this._live().list(), admin: this.isAdmin(req) });
  }

  async addLiveSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const source = await this._live().add(body);
      sendJson(res, { ok: true, source });
    } catch (e) { sendError(res, e.statusCode || 400, e.message || String(e)); }
  }

  async updateLiveSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const source = await this._live().update(req.params.id, body);
      sendJson(res, { ok: true, source });
    } catch (e) { sendError(res, e.statusCode || 400, e.message || String(e)); }
  }

  async deleteLiveSource(req, res) {
    if (!this.requireAdmin(req, res)) return;
    try {
      await this._live().remove(req.params.id);
      sendJson(res, { ok: true });
    } catch (e) { sendError(res, e.statusCode || 400, e.message || String(e)); }
  }

  async testLiveSources(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const results = await this._live().test(body && body.id ? String(body.id) : '', {
        autoToggle: !!(body && body.autoToggle),
        timeout: body && body.timeout,
      });
      sendJson(res, { ok: true, results });
    } catch (e) { sendError(res, e.statusCode || 400, e.message || String(e)); }
  }

  async importLiveTvbox(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const body = await readBody(req).catch(() => ({}));
    try {
      const result = await this._live().importTvbox({
        url: body.url, text: body.text, autoTest: body.autoTest !== false,
        enabled: body.enabled, timeout: body.timeout,
      });
      sendJson(res, result);
    } catch (e) { sendError(res, e.statusCode || 400, e.message || String(e)); }
  }

  async liveChannels(req, res) {
    const q = parseQuery(new URL(req.url || '/', 'http://localhost'));
    const token = this._requestToken(req);
    try {
      const ids = String(q.sources || '').split(',').map((x) => x.trim()).filter(Boolean);
      const data = await this._live().channels({
        refresh: q.refresh === '1' || q.refresh === 'true',
        sourceIds: ids,
        timeout: Number(q.timeout) || undefined,
      });
      data.channels = data.channels.map((c) => ({
        ...c,
        streams: c.streams.map((s) => ({ ...s, proxyUrl: this._live().proxyPath(s.url, token, s.sourceId) })),
        proxyUrl: this._live().proxyPath(c.url, token, c.sourceId),
      }));
      sendJson(res, data);
    } catch (e) { sendError(res, e.statusCode || 500, e.message || String(e)); }
  }

  async liveEpg(req, res) {
    const q = parseQuery(new URL(req.url || '/', 'http://localhost'));
    try {
      const id = String(q.channel || q.id || '');
      if (!id) return sendError(res, 400, '缺少频道参数');
      const data = await this._live().channels({});
      const channel = data.channels.find((c) => c.id === id);
      if (!channel) return sendError(res, 404, '频道不存在或直播源已停用');
      const epg = await this._live().epgFor(channel, q.date || '');
      sendJson(res, { ok: true, ...epg });
    } catch (e) { sendError(res, e.statusCode || 502, e.message || String(e)); }
  }

  async liveStream(req, res) {
    const q = parseQuery(new URL(req.url || '/', 'http://localhost'));
    if (q.sniff === '1') {
      try {
        const info = await this._live().sniffTarget(q.url || '', q.sig || '', q.sid || '');
        sendJson(res, { ok: true, ...info });
      } catch (e) { sendError(res, e.statusCode || 502, e.message || String(e)); }
      return;
    }
    await this._live().handleProxy(req, res, q.url || '', q.sig || '', q.token || '', q.sid || '');
  }

  // ---------- 统计 ----------

  async stats(req, res) {
    if (!this.requireAdmin(req, res)) return;
    const counts = {};
    for (const row of this.ctx.store.countByLib()) {
      counts[row.lib_id] = counts[row.lib_id] || {};
      counts[row.lib_id][row.type] = row.c;
    }
    const cacheInfo = this.ctx.cache.sizeInfo();
    sendJson(res, {
      version: pkg.version,
      platform: process.platform,
      node: process.version,
      uptimeSec: Math.round(process.uptime()),
      ffmpeg: this.ctx.cfg.ffmpeg,
      ffprobe: this.ctx.cfg.ffprobe,
      cacheDir: this.ctx.cfg.cacheDir,
      cacheSize: cacheInfo.size,
      cacheSizePending: cacheInfo.pending,
      cacheSizeAt: cacheInfo.at,
      counts,
      scans: this.ctx.scanner.getAllStates(),
      cacheQueue: this.ctx.cache.stats(),
    });
  }
}

module.exports = { Api };
