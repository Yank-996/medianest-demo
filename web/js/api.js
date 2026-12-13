/* 影栖 MediaNest — API 客户端（无依赖，可在 PC/安卓浏览器/WebView 里直接跑） */
(function () {
  'use strict';

  const TOKEN_KEY = 'mn.token';
  let token = '';
  try { token = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { token = ''; }

  const API = {
    get token() { return token; },
    setToken(t) {
      token = String(t || '');
      try { if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
    },
    withToken(url) {
      if (!token) return url;
      const sep = url.includes('?') ? '&' : '?';
      return url + sep + 'token=' + encodeURIComponent(token);
    },
    async request(path, opts) {
      const method = (opts && opts.method) || 'GET';
      const signal = (opts && opts.signal) || (method === 'GET' ? window.__mnRouteSignal : null);
      const res = await fetch(path, {
        ...opts,
        signal: signal || undefined,
        headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Auth-Token': token } : {}), ...(opts && opts.headers) },
      });
      const ct = res.headers.get('content-type') || '';
      let body = null;
      if (ct.includes('application/json')) {
        try { body = await res.json(); } catch (e) { body = null; }
      } else {
        body = await res.text();
      }
      if (!res.ok) {
        const err = new Error((body && body.error) || ('请求失败 ' + res.status));
        err.status = res.status;
        err.body = body;
        throw err;
      }
      return body;
    },
    get(path) { return this.request(path); },
    post(path, data, opts) { return this.request(path, { method: 'POST', body: JSON.stringify(data || {}), ...(opts || {}) }); },
    patch(path, data) { return this.request(path, { method: 'PATCH', body: JSON.stringify(data || {}) }); },
    delete(path) { return this.request(path, { method: 'DELETE' }); },

    config() { return this.get('/api/config'); },
    login(username, password) { return this.post('/api/auth/login', { username, password }); },
    logout() { return this.post('/api/auth/logout', {}); },
    me() { return this.get('/api/auth/me'); },
    changePassword(body) { return this.post('/api/auth/password', body); },
    authSettings(body) { return this.post('/api/auth/settings', body); },
    users() { return this.get('/api/users'); },
    createUser(body) { return this.post('/api/users', body); },
    updateUser(id, body) { return this.patch('/api/users/' + encodeURIComponent(id), body); },
    deleteUser(id) { return this.delete('/api/users/' + encodeURIComponent(id)); },
    home() { return this.get('/api/home'); },
    libraries() { return this.get('/api/libraries'); },
    items(params) {
      const q = new URLSearchParams();
      Object.keys(params || {}).forEach((k) => {
        const v = params[k];
        if (v !== undefined && v !== null && (v !== '' || k === 'folder')) q.set(k, v);
      });
      return this.get('/api/items?' + q.toString());
    },
    homeFolders(lib) { return this.get('/api/home/folders?lib=' + encodeURIComponent(lib)); },
    item(id) { return this.get('/api/item/' + encodeURIComponent(id)); },
    itemPlayOptions(id) { return this.get('/api/item/' + encodeURIComponent(id) + '/play-options'); },
    scrapeStatus(id) { return this.get('/api/item/' + encodeURIComponent(id) + '/scrape'); },
    scrape(id, force, query) { return this.post('/api/item/' + encodeURIComponent(id) + '/scrape', { force: !!force, query: query || '' }); },
    actor(name) { return this.get('/api/actor/' + encodeURIComponent(name)); },
    scrapeActor(name, force) { return this.post('/api/actor/' + encodeURIComponent(name) + '/scrape', { force: !!force }); },
    scrapeBatch(body) { return this.post('/api/scrape/batch', body || {}); },
    scrapeBatchStatus() { return this.get('/api/scrape/batch/status'); },
    cancelScrapeBatch(kind) { return this.post('/api/scrape/batch/cancel', { kind }); },
    scrapeSources() { return this.get('/api/scrape/sources'); },
    scrapeSettings() { return this.get('/api/scrape/config'); },
    addScrapeSource(body) { return this.post('/api/scrape/sources', body || {}); },
    reorderScrapeSources(kind, ids) { return this.post('/api/scrape/sources/reorder', { kind, ids: ids || [] }); },
    reorderScrapeSourceOrders(orders) { return this.post('/api/scrape/sources/reorder', { orders: orders || {} }); },
    updateScrapeSource(id, body) { return this.patch('/api/scrape/sources/' + encodeURIComponent(id), body || {}); },
    deleteScrapeSource(id) { return this.delete('/api/scrape/sources/' + encodeURIComponent(id)); },
    testScrapeSources(ids) { return this.post('/api/scrape/sources/test', { ids: ids || [] }); },
    scrapeProbeStatus() { return this.get('/api/scrape/sources/test'); },
    testScrapeSource(id) { return this.post('/api/scrape/sources/' + encodeURIComponent(id) + '/test', {}); },
    selfTestScrapeSource(id, number) { return this.post('/api/scrape/sources/' + encodeURIComponent(id) + '/selftest', { number: number || '' }); },
    scrapeTasks() { return this.get('/api/scrape/tasks'); },
    cancelScrapeTask(id) { return this.post('/api/scrape/tasks/' + encodeURIComponent(id) + '/cancel', {}); },
    deleteScrapeTask(id) { return this.delete('/api/scrape/tasks/' + encodeURIComponent(id)); },
    networkSettings() { return this.get('/api/settings/network'); },
    updateNetworkSettings(body) { return this.patch('/api/settings/network', body || {}); },
    testNetwork(body) { return this.post('/api/settings/network/test', body || {}); },
    updateScrapeSettings(body) { return this.patch('/api/settings/scrape', body || {}); },
    serviceSettings() { return this.get('/api/settings/service'); },
    updateServiceSettings(body) { return this.patch('/api/settings/service', body || {}); },
    updateCacheSettings(body) { return this.patch('/api/settings/cache', body || {}); },
    restartService() { return this.post('/api/system/service/restart', {}); },
    stopService() { return this.post('/api/system/service/stop', {}); },
    setAutostart(enabled) { return this.patch('/api/system/service/autostart', { enabled: !!enabled }); },
    versions() { return this.get('/api/admin/versions'); },
    updateVersionSettings(body) { return this.post('/api/admin/versions/settings', body || {}); },
    createBackup(label) { return this.post('/api/admin/versions/backup', { label: label || 'manual' }); },
    backupStatus() { return this.get('/api/admin/versions/backup/status'); },
    recordVersion(message) { return this.post('/api/admin/versions/record', { message: message || '' }); },
    rollbackVersion(tag) { return this.post('/api/admin/versions/rollback', { tag }); },
    rollbackStatus() { return this.get('/api/admin/versions/rollback/status'); },
    scanSettings() { return this.get('/api/settings/scan'); },
    updateScanSettings(body) { return this.patch('/api/settings/scan', body || {}); },
    subtitleSettings() { return this.get('/api/settings/subtitles'); },
    updateSubtitleSettings(body) { return this.patch('/api/settings/subtitles', body || {}); },
    testSubtitleSettings() { return this.post('/api/settings/subtitles/test', {}); },
    readLocalNfo(id) { return this.post('/api/item/' + encodeURIComponent(id) + '/read-local', {}); },
    subtitles(id, refresh) { return this.get('/api/subtitles/' + encodeURIComponent(id) + (refresh ? '?refresh=1' : '')); },
    subtitleSearch(id, q, manual) {
      const p = new URLSearchParams();
      if (q) p.set('q', q);
      if (manual) p.set('manual', '1');
      const qs = p.toString();
      return this.get('/api/subtitles/' + encodeURIComponent(id) + '/search' + (qs ? '?' + qs : ''));
    },
    applySubtitle(id, candidateId) { return this.post('/api/subtitles/' + encodeURIComponent(id) + '/apply', { candidateId }); },
    browseFs(path) { return this.get('/api/fs/browse' + (path ? '?path=' + encodeURIComponent(path) : '')); },
    actorImage(key) { return this.withToken('/api/actor-image/' + encodeURIComponent(key)); },
    children(id, params) {
      const q = new URLSearchParams(params || {});
      return this.get('/api/item/' + encodeURIComponent(id) + '/children?' + q.toString());
    },
    media(id, opts) {
      const q = opts && opts.version ? '?version=' + encodeURIComponent(opts.version) : '';
      return this.get('/api/media/' + encodeURIComponent(id) + q);
    },
    lyrics(id, refresh) {
      const p = '/api/item/' + encodeURIComponent(id) + '/lyrics';
      return refresh ? this.post(p, {}) : this.get(p);
    },
    musicArtists(lib) { return this.get('/api/music/artists?lib=' + encodeURIComponent(lib)); },
    musicScrape(body) { return this.post('/api/music/scrape', body || {}); },
    musicScrapeStatus(lib) { return this.get('/api/music/scrape/status?libId=' + encodeURIComponent(lib)); },
    musicScrapeCancel(lib) { return this.post('/api/music/scrape/cancel', { libId: lib }); },
    search(q) {
      const params = typeof q === 'string' ? { q } : (q || {});
      const query = new URLSearchParams();
      Object.keys(params).forEach((k) => { if (params[k] !== undefined && params[k] !== null && params[k] !== '') query.set(k, params[k]); });
      return this.get('/api/search?' + query.toString());
    },
    progress(body, opts) { return this.post('/api/progress', body, opts); },
    resume(ids) { return this.get('/api/progress?ids=' + encodeURIComponent(ids.join(','))); },
    favorites() { return this.get('/api/favorites'); },
    setFavorite(id, favorite) { return this.post('/api/favorites/' + encodeURIComponent(id), { favorite: !!favorite }); },
    scanStatus() { return this.get('/api/scan/status'); },
    scan(libId, force) { return this.post('/api/libraries/' + encodeURIComponent(libId) + '/scan' + (force ? '?force=1' : ''), {}); },
    pauseScan(id) { return this.post('/api/scan/pause/' + encodeURIComponent(id), {}); },
    resumeScan(id) { return this.post('/api/scan/resume/' + encodeURIComponent(id), {}); },
    stopScan(id) { return this.post('/api/scan/stop/' + encodeURIComponent(id), {}); },
    addLibrary(body) { return this.post('/api/libraries', body); },
    updateLibrary(id, body) { return this.patch('/api/libraries/' + encodeURIComponent(id), body); },
    removeLibrary(id, purge) { return this.delete('/api/libraries/' + encodeURIComponent(id) + (purge ? '?purge=1' : '')); },
    stats() { return this.get('/api/stats'); },

    /** 图片地址（自动带鉴权 token 与尺寸参数） */
    /** 家庭照片/视频预览（服务端按需缩放或抽帧） */
    preview(item, width) {
      if (!item) return '';
      return this.withToken('/api/preview/' + encodeURIComponent(item.id) + (width ? '?w=' + encodeURIComponent(width) : ''));
    },
    /** 下载原始文件 */
    download(item) {
      if (!item) return '';
      return this.withToken('/api/download/' + encodeURIComponent(item.id));
    },
    img(item, kind, opts) {
      if (!item || !item.image) return '';
      let url = item.image[kind] || item.image.poster || '';
      if (!url) return '';
      const parts = [];
      if (opts && opts.w) parts.push('w=' + opts.w);
      if (opts && opts.n) parts.push('n=' + opts.n);
      if (parts.length) url += (url.includes('?') ? '&' : '?') + parts.join('&');
      return this.withToken(url);
    },
    /** 媒体 URL（直连/转码） */
    mediaUrl(url) { return this.withToken(url); },

    // ---------- 在线影视聚合 ----------
    aggregatorSources() { return this.get('/api/aggregator/sources'); },
    addAggregatorSource(body) { return this.post('/api/aggregator/sources', body); },
    updateAggregatorSource(id, body) { return this.patch('/api/aggregator/sources/' + encodeURIComponent(id), body); },
    removeAggregatorSource(id) { return this.delete('/api/aggregator/sources/' + encodeURIComponent(id)); },
    testAggregatorSource(id, autoToggle) { return this.post('/api/aggregator/sources/test', { id: id || '', autoToggle: !!autoToggle }); },
    importTvbox(body) { return this.post('/api/aggregator/import', body); },
    aggregatorSearch(wd, sourceIds, opts = {}) {
      const q = new URLSearchParams({ wd: wd || '' });
      if (sourceIds && sourceIds.length) q.set('sources', sourceIds.join(','));
      if (opts.budgetMs) q.set('budgetMs', String(opts.budgetMs));
      if (opts.timeout) q.set('timeout', String(opts.timeout));
      return this.get('/api/aggregator/search?' + q.toString());
    },
    aggregatorDetail(sourceId, id) {
      const q = new URLSearchParams({ source: sourceId || '', id: id || '' });
      if (token) q.set('token', token);
      return this.get('/api/aggregator/detail?' + q.toString());
    },

    // ---------- 直播 / IPTV ----------
    liveSources() { return this.get('/api/live/sources'); },
    addLiveSource(body) { return this.post('/api/live/sources', body || {}); },
    updateLiveSource(id, body) { return this.patch('/api/live/sources/' + encodeURIComponent(id), body || {}); },
    removeLiveSource(id) { return this.delete('/api/live/sources/' + encodeURIComponent(id)); },
    testLiveSource(id, autoToggle) { return this.post('/api/live/sources/test', { id: id || '', autoToggle: !!autoToggle }); },
    liveSniff(proxyUrl) {
      const u = String(proxyUrl || '');
      return this.get(u + (u.includes('?') ? '&' : '?') + 'sniff=1');
    },
    importLiveTvbox(body) { return this.post('/api/live/import', body || {}); },
    liveChannels(opts = {}) {
      const q = new URLSearchParams();
      if (opts.refresh) q.set('refresh', '1');
      if (opts.sources && opts.sources.length) q.set('sources', opts.sources.join(','));
      if (opts.timeout) q.set('timeout', String(opts.timeout));
      return this.get('/api/live/channels' + (q.toString() ? '?' + q.toString() : ''));
    },
    liveEpg(channelId, date) {
      const q = new URLSearchParams({ channel: channelId || '' });
      if (date) q.set('date', date);
      return this.get('/api/live/epg?' + q.toString());
    },
  };

  window.API = API;
})();
