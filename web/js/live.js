/* 影栖 MediaNest — 直播 / IPTV 页（M3U 订阅、分组、搜索、收藏、EPG、HLS/FLV 站内播放） */
(function () {
  'use strict';

  let D = null;
  let UI = null;
  let API = null;
  let go = null;
  let root = null;
  let data = null;
  let channels = [];
  let groups = [];
  let activeGroup = '__all';
  let query = '';
  let visible = 120;
  let loading = false;
  let loadError = '';
  let player = null;
  let epgSeq = 0;
  let hlsPromise = null;
  let mpegtsPromise = null;
  let tickTimer = null;

  const FAV_KEY = 'mn.live.favorites.v1';

  function init(ctx) {
    D = ctx;
    UI = ctx.UI;
    API = ctx.API;
    go = ctx.go;
  }

  function esc(s) { return UI.esc(s == null ? '' : String(s)); }
  function isAdmin() {
    const u = D && D.State && D.State.user;
    return !u || u.admin !== false;
  }
  function readFavs() {
    try {
      const a = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
      return Array.isArray(a) ? a.filter((x) => x && (x.id || x.name)) : [];
    } catch { return []; }
  }
  function writeFavs(list) {
    try { localStorage.setItem(FAV_KEY, JSON.stringify(list.slice(0, 300))); } catch { /* ignore */ }
  }
  function isFav(ch) {
    const id = ch && (ch.id || ch.name);
    return readFavs().some((x) => x.id === id || (!x.id && x.name === ch.name));
  }
  function toggleFav(ch) {
    const list = readFavs();
    const hit = list.findIndex((x) => x.id === ch.id || (!x.id && x.name === ch.name));
    if (hit >= 0) list.splice(hit, 1);
    else list.unshift({ id: ch.id, key: ch.key || '', name: ch.name, group: ch.group, logo: ch.logo || '' });
    writeFavs(list);
    renderFavCounts();
    renderGrid();
    if (player && player.channel && player.channel.id === ch.id) syncPlayerFav();
    UI.toast(hit >= 0 ? '已取消收藏' : '已收藏该频道');
  }
  function renderFavCounts() {
    const n = readFavs().length;
    document.querySelectorAll('[data-live-fav-count]').forEach((el) => {
      el.textContent = String(n);
      el.hidden = n === 0;
    });
  }

  function hlsUrl(ch) { return ch && ch.protocol === 'hls'; }
  function flvUrl(ch) { return ch && (ch.protocol === 'flv' || ch.protocol === 'ts'); }

  function ensureScript(id, src) {
    if (document.getElementById(id)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.id = id; s.src = src; s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { s.remove(); reject(new Error('播放内核加载失败')); };
      document.head.appendChild(s);
    });
  }
  function ensureHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsPromise) return hlsPromise;
    hlsPromise = ensureScript('mn-hls-lib', '/vendor/hls.min.js')
      .then(() => window.Hls || null)
      .catch((e) => { hlsPromise = null; throw e; });
    return hlsPromise;
  }
  function ensureMpegts() {
    if (window.mpegts) return Promise.resolve(window.mpegts);
    if (mpegtsPromise) return mpegtsPromise;
    mpegtsPromise = ensureScript('mn-mpegts-lib', '/vendor/mpegts.min.js')
      .then(() => window.mpegts || null)
      .catch((e) => { mpegtsPromise = null; throw e; });
    return mpegtsPromise;
  }

  // ---------- 页面 ----------

  async function render(main) {
    root = main;
    closePlayer();
    activeGroup = '__all';
    query = '';
    visible = 120;
    data = null;
    channels = [];
    groups = [];
    loadError = '';
    main.innerHTML = `<div class="page live-page">
      <section class="live-hero">
        <div class="live-hero-copy">
          <div class="live-kicker">LIVE · IPTV</div>
          <h1>直播电视</h1>
          <p>解析 M3U / TXT 订阅，按分组浏览与搜索频道；HLS 与 HTTP-FLV 都经本站长连接代理播放，支持 XMLTV 节目单与频道收藏。</p>
        </div>
        <div class="live-hero-art" aria-hidden="true">${UI.icon('tv')}<span>ON AIR</span></div>
      </section>
      <div class="live-toolbar">
        <div class="live-search">${UI.icon('search')}<input id="live-q" type="search" placeholder="搜索频道，例如 CCTV5、湖南卫视…" autocomplete="off" enterkeyhint="search"></div>
        <button class="btn small" id="live-refresh" title="重新拉取订阅">${UI.icon('refresh')}刷新</button>
        ${isAdmin() ? `<button class="btn small" id="live-manage">${UI.icon('settings')}直播源</button>` : ''}
      </div>
      <div class="live-sourcebar" id="live-sourcebar"></div>
      <div class="live-layout">
        <aside class="live-side">
          <div class="live-side-head">分组 <span id="live-total">—</span></div>
          <div class="live-groups" id="live-groups"></div>
        </aside>
        <section class="live-main">
          <div class="live-result-head" id="live-result-head"></div>
          <div id="live-body">${skeleton()}</div>
        </section>
      </div>
    </div>`;
    D.State.pageCleanup = cleanup;
    const input = main.querySelector('#live-q');
    if (input) {
      input.oninput = () => { query = input.value.trim(); visible = 120; renderGrid(); };
    }
    const refresh = main.querySelector('#live-refresh');
    if (refresh) refresh.onclick = () => load(true, refresh);
    const manage = main.querySelector('#live-manage');
    if (manage) manage.onclick = openSettings;
    renderFavCounts();
    await load(false);
  }

  function skeleton() {
    return `<div class="live-grid">${Array.from({ length: 12 }, () => '<div class="live-card live-skel"><i></i><div><span class="sk-line"></span><span class="sk-line short"></span></div></div>').join('')}</div>`;
  }

  async function load(force, btn) {
    if (loading) return;
    loading = true;
    loadError = '';
    if (btn) { btn.disabled = true; btn.classList.add('spin'); }
    const body = root && root.querySelector('#live-body');
    if (body) body.innerHTML = skeleton();
    try {
      const r = await API.liveChannels({ refresh: !!force });
      data = r;
      channels = Array.isArray(r.channels) ? r.channels : [];
      groups = Array.isArray(r.groups) ? r.groups : [];
      const errs = Array.isArray(r.errors) ? r.errors : [];
      loadError = errs.length ? `部分源拉取失败：${errs.map((x) => x.name + ' ' + x.error).join('；')}` : '';
      if (activeGroup !== '__all' && activeGroup !== '__fav' && !groups.some((g) => g.name === activeGroup)) activeGroup = '__all';
      renderSourcebar();
      renderGroups();
      renderGrid();
    } catch (e) {
      loadError = e.message || String(e);
      if (body) body.innerHTML = `<div class="live-empty">${UI.icon('tv')}<h3>直播源加载失败</h3><p>${esc(loadError)}</p>${isAdmin() ? '<button class="btn primary" id="live-empty-settings">去设置直播源</button>' : ''}</div>`;
      const b = body && body.querySelector('#live-empty-settings');
      if (b) b.onclick = openSettings;
    } finally {
      loading = false;
      if (btn) { btn.disabled = false; btn.classList.remove('spin'); }
    }
  }

  function renderSourcebar() {
    const bar = root && root.querySelector('#live-sourcebar');
    if (!bar) return;
    if (!data) { bar.innerHTML = ''; return; }
    const list = data.sources || [];
    const total = Number(data.total) || channels.length;
    bar.innerHTML = `<div class="live-source-chips">${list.map((s) => `<span class="live-source-chip" title="${esc(s.name)}${s.lastStatus && s.lastStatus.ms ? ` · ${s.lastStatus.ms}ms` : ''}"><i class="online-dot ${s.lastStatus ? (s.lastStatus.ok ? 'ok' : 'bad') : ''}"></i>${esc(s.name)}</span>`).join('') || '<span class="live-muted">没有启用的直播源</span>'}</div>
      <div class="live-source-meta">${total} 个频道 · ${groups.length} 个分组${list.length > 1 ? ` · ${list.length} 个源已合并` : ''}</div>`;
  }

  function renderGroups() {
    const box = root && root.querySelector('#live-groups');
    if (!box) return;
    const total = channels.length;
    const favCount = channels.filter((c) => isFav(c)).length;
    const items = [{ name: '__all', label: '全部频道', count: total }, { name: '__fav', label: '我的收藏', count: favCount }]
      .concat(groups.map((g) => ({ name: g.name, label: g.name, count: g.count })));
    box.innerHTML = items.map((g) => `<button class="live-group ${activeGroup === g.name ? 'on' : ''}" data-group="${esc(g.name)}"><span>${esc(g.label)}</span><i>${g.count}</i></button>`).join('');
    box.querySelectorAll('[data-group]').forEach((b) => {
      b.onclick = () => { activeGroup = b.dataset.group; visible = 120; renderGroups(); renderGrid(); };
    });
    const totalEl = root.querySelector('#live-total');
    if (totalEl) totalEl.textContent = String(total);
  }

  function filtered() {
    const q = query.toLowerCase();
    let list = channels;
    if (activeGroup === '__fav') list = list.filter((c) => isFav(c));
    else if (activeGroup !== '__all') list = list.filter((c) => c.group === activeGroup);
    if (q) list = list.filter((c) => (`${c.name} ${c.tvgName || ''} ${c.group}`).toLowerCase().includes(q));
    return list;
  }

  function logoHtml(c) {
    const t = esc(c.name);
    return `<div class="live-logo">${c.logo ? `<img src="${esc(c.logo)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none';this.parentNode.classList.add('empty')">` : ''}<span>${t.slice(0, 4)}</span></div>`;
  }

  function renderGrid() {
    const body = root && root.querySelector('#live-body');
    const head = root && root.querySelector('#live-result-head');
    if (!body) return;
    const list = filtered();
    if (!channels.length) {
      if (head) head.innerHTML = '';
      const noSources = data && (data.sources || []).length === 0;
      body.innerHTML = `<div class="live-empty">${UI.icon('tv')}<h3>${noSources ? '还没有启用的直播源' : '没有解析到频道'}</h3><p>${noSources ? '在「设置与扫描 → 直播源」添加 M3U / TXT 订阅，或从 TVBox 配置导入 lives。' : esc(loadError || '确认订阅内容为 M3U 或「频道名,地址」TXT。')}</p>${isAdmin() ? '<button class="btn primary" id="live-empty-settings">去设置直播源</button>' : ''}</div>`;
      const b = body.querySelector('#live-empty-settings');
      if (b) b.onclick = openSettings;
      return;
    }
    if (head) {
      const gname = activeGroup === '__all' ? '全部频道' : activeGroup === '__fav' ? '我的收藏' : activeGroup;
      head.innerHTML = `<div><b>${esc(gname)}</b><span>${list.length} 个频道${query ? ` · 搜索「${esc(query)}」` : ''}</span></div>${loadError ? `<span class="live-warn" title="${esc(loadError)}">部分源异常</span>` : ''}`;
    }
    if (!list.length) {
      body.innerHTML = `<div class="live-empty small">${UI.icon('search')}<h3>没有匹配的频道</h3><p>换个关键词，或切回「全部频道」。</p></div>`;
      return;
    }
    const shown = list.slice(0, visible);
    body.innerHTML = `<div class="live-grid">${shown.map((c) => `<div class="live-card" data-ch="${esc(c.id)}" tabindex="0" role="button" aria-label="播放 ${esc(c.name)}">
      ${logoHtml(c)}
      <div class="live-card-main">
        <div class="live-card-title"><span class="live-card-name">${esc(c.name)}</span>${c.quality ? `<span class="live-q">${esc(c.quality)}</span>` : ''}</div>
        <div class="live-card-sub">${esc(c.group)} · ${c.protocol === 'flv' ? 'HTTP-FLV' : c.protocol === 'ts' ? 'MPEG-TS' : c.protocol === 'hls' ? 'HLS' : '直播'}${c.streamCount > 1 ? ` · ${c.streamCount} 路` : ''}</div>
      </div>
      <button class="live-fav ${isFav(c) ? 'on' : ''}" data-fav="${esc(c.id)}" title="${isFav(c) ? '取消收藏' : '收藏频道'}" aria-label="收藏">${UI.icon('heart')}</button>
    </div>`).join('')}</div>
    ${list.length > shown.length ? `<div class="live-more"><button class="btn small" id="live-more">再显示 ${Math.min(120, list.length - shown.length)} 个</button></div>` : ''}`;
    body.querySelectorAll('[data-ch]').forEach((card) => {
      card.onclick = (e) => {
        if (e.target.closest('[data-fav]')) return;
        const c = channels.find((x) => x.id === card.dataset.ch);
        if (c) openPlayer(c);
      };
      card.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); const c = channels.find((x) => x.id === card.dataset.ch); if (c) openPlayer(c); }
      };
    });
    body.querySelectorAll('[data-fav]').forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); const c = channels.find((x) => x.id === b.dataset.fav); if (c) toggleFav(c); };
    });
    const more = body.querySelector('#live-more');
    if (more) more.onclick = () => { visible += 120; renderGrid(); };
  }

  function openSettings() {
    if (!go) return;
    D.State.settingsTab = 'live';
    go('#/settings');
  }

  // ---------- 播放器 ----------

  async function openPlayer(channel, streamIndex = 0) {
    closePlayer();
    const stream = (channel.streams && channel.streams[streamIndex]) || {
      url: channel.url, proxyUrl: channel.proxyUrl, sourceName: channel.sourceName, protocol: channel.protocol,
    };
    const node = document.createElement('div');
    node.className = 'live-player';
    node.id = 'live-player';
    node.innerHTML = `<div class="live-player-head">
      <button class="icon-btn live-player-close" id="live-player-close" title="关闭">${UI.icon('close')}</button>
      <div class="live-player-title"><span class="live-badge"><i></i>LIVE</span><h2>${esc(channel.name)}</h2><p>${esc(channel.group)} · ${esc(stream.sourceName || channel.sourceName || '直播源')}${channel.quality ? ' · ' + esc(channel.quality) : ''}</p></div>
      <button class="icon-btn live-player-fav ${isFav(channel) ? 'on' : ''}" id="live-player-fav" title="收藏">${UI.icon('heart')}</button>
    </div>
    <div class="live-player-stage">
      <video id="live-video" controls autoplay playsinline preload="auto"></video>
      <div class="live-gesture" id="live-gesture" aria-hidden="true"></div>
      <div class="live-player-status" id="live-player-status"><span class="live-loading"></span>正在连接直播线路…</div>
    </div>
    <div class="live-player-foot">
      <div class="live-lines" id="live-lines">${(channel.streams || []).length > 1 ? `<span>线路</span>${channel.streams.map((s, i) => `<button class="live-line ${i === streamIndex ? 'on' : ''}" data-line="${i}" title="${esc(s.name || s.sourceName || '')}">${lineLabel(s, channel)}</button>`).join('')}` : `<span class="live-muted">${esc(stream.sourceName || '')} · ${protocolLabel(channel.protocol)}</span>`}</div>
      <div class="live-epg" id="live-epg"><div class="live-epg-head"><b>节目单</b><span>${new Date().toLocaleDateString('zh-CN')}</span></div><div class="live-epg-empty">节目单加载中…</div></div>
    </div>`;
    document.body.appendChild(node);
    document.body.classList.add('live-player-open');
    player = { node, channel, streamIndex, video: node.querySelector('#live-video'), hls: null, mpegts: null, epg: null, seq: ++epgSeq, failCount: 0 };
    node.querySelector('#live-player-close').onclick = closePlayer;
    node.querySelector('#live-player-fav').onclick = () => toggleFav(channel);
    node.querySelectorAll('[data-line]').forEach((b) => {
      b.onclick = () => {
        const idx = Number(b.dataset.line) || 0;
        node.querySelectorAll('[data-line]').forEach((x) => x.classList.toggle('on', x === b));
        playStream(channel, idx);
      };
    });
    document.addEventListener('keydown', onKey);
    node.querySelector('#live-video').addEventListener('error', () => showPlayerError('当前线路无法播放'));
    bindLiveGesture(node, player.video);
    startPlayback(channel, streamIndex);
    loadEpg(channel, player.seq);
  }

  function bindLiveGesture(node, video) {
    const layer = node.querySelector('#live-gesture');
    const stage = node.querySelector('.live-player-stage');
    if (!layer || !video || !stage) return;
    let pointerId = null, startX = 0, startY = 0, startAt = 0, moved = false;
    let tapTimer = null, lastTapAt = 0, lastTapX = 0, lastTapY = 0;
    const clearTap = () => { if (tapTimer) { clearTimeout(tapTimer); tapTimer = null; } };
    const isCenter = (x, y) => {
      const rect = stage.getBoundingClientRect();
      const rx = (x - rect.left) / Math.max(1, rect.width);
      const ry = (y - rect.top) / Math.max(1, rect.height);
      return rx > 0.32 && rx < 0.68 && ry > 0.25 && ry < 0.75;
    };
    const flashControls = () => {
      try {
        video.controls = false;
        requestAnimationFrame(() => { video.controls = true; });
      } catch { /* ignore */ }
    };
    const togglePlay = () => {
      if (video.paused) { const p = video.play(); if (p && p.catch) p.catch(() => {}); }
      else video.pause();
    };
    const end = (e) => {
      if (pointerId == null || (e.pointerId != null && e.pointerId !== pointerId)) return;
      const wasMoved = moved;
      pointerId = null;
      if (wasMoved || Date.now() - startAt >= 400) return;
      const now = Date.now();
      if (lastTapAt && now - lastTapAt < 300 && Math.abs(e.clientX - lastTapX) < 64 && Math.abs(e.clientY - lastTapY) < 64) {
        clearTap();
        lastTapAt = 0; lastTapX = 0; lastTapY = 0;
        UI.toggleFullscreen(node);
        return;
      }
      lastTapAt = now; lastTapX = e.clientX; lastTapY = e.clientY;
      clearTap();
      const x = e.clientX, y = e.clientY;
      tapTimer = setTimeout(() => {
        tapTimer = null;
        lastTapAt = 0; lastTapX = 0; lastTapY = 0;
        if (!player || player.node !== node) return;
        if (isCenter(x, y)) togglePlay();
        else flashControls();
      }, 280);
    };
    layer.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (pointerId != null) return;
      e.preventDefault();
      e.stopPropagation();
      pointerId = e.pointerId;
      moved = false;
      startX = e.clientX; startY = e.clientY; startAt = Date.now();
      try { layer.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    layer.addEventListener('pointermove', (e) => {
      if (pointerId == null || e.pointerId !== pointerId) return;
      if (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10) {
        moved = true;
        clearTap();
      }
    });
    layer.addEventListener('pointerup', end);
    layer.addEventListener('pointercancel', () => {
      pointerId = null;
      moved = false;
      clearTap();
    });
    layer.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  function protocolLabel(p) {
    return p === 'flv' ? 'HTTP-FLV' : p === 'ts' ? 'MPEG-TS' : p === 'hls' ? 'HLS' : p === 'mp4' ? 'MP4' : '直播';
  }

  function onKey(e) {
    if (!player) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (UI.isFullscreen() || player.node.classList.contains('mn-pseudo-fullscreen')) UI.toggleFullscreen(player.node);
      else closePlayer();
    }
  }

  function destroyPlayerMedia() {
    if (!player) return;
    if (player.hls) { try { player.hls.destroy(); } catch { /* ignore */ } player.hls = null; }
    if (player.mpegts) { try { player.mpegts.destroy(); } catch { /* ignore */ } player.mpegts = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (player.video) {
      try { player.video.pause(); } catch { /* ignore */ }
      try { player.video.removeAttribute('src'); player.video.load(); } catch { /* ignore */ }
    }
  }

  function closePlayer() {
    if (!player) return;
    epgSeq++;
    destroyPlayerMedia();
    document.removeEventListener('keydown', onKey);
    if (player.node && player.node.parentNode) player.node.parentNode.removeChild(player.node);
    document.body.classList.remove('live-player-open');
    player = null;
  }

  function setStatus(text, isError) {
    if (!player) return;
    const el = player.node.querySelector('#live-player-status');
    if (!el) return;
    if (!text) { el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = isError ? `${UI.icon('info')}<span>${esc(text)}</span>` : `<span class="live-loading"></span><span>${esc(text)}</span>`;
    el.classList.toggle('bad', !!isError);
  }

  function showPlayerError(text) {
    setStatus(text || '线路不可用', true);
  }

  /** 线路按钮文案：优先用源文件里的原始频道名（同一条目下多路不同频道时能区分）。 */
  function lineLabel(stream, channel) {
    const raw = String((stream && stream.name) || '').trim();
    const sameAsChannel = !raw || raw === String(channel.name || '').trim();
    let base = sameAsChannel ? (stream.sourceName || '') : raw;
    // 同一频道多条线路、名字完全一样时，用上游主机名区分，否则按钮长得一模一样。
    if (sameAsChannel) {
      let host = '';
      try { host = new URL(stream.url || '').hostname; } catch { /* ignore */ }
      if (host) base = host;
    }
    const q = stream.quality && !base.includes(stream.quality) ? ` · ${stream.quality}` : '';
    const text = (base || '线路') + q;
    return esc(text.length > 18 ? text.slice(0, 17) + '…' : text);
  }

  function markActiveLine(node, index) {
    if (!node) return;
    node.querySelectorAll('[data-line]').forEach((x) => x.classList.toggle('on', Number(x.dataset.line) === index));
  }

  /** 探测单条线路是否可用（服务端替我们取一次上游首包，能识别 502/超时/返回网页）。 */
  async function probeLine(stream, timeoutMs) {
    const url = stream && stream.proxyUrl;
    if (!url) return false;
    const ac = new AbortController();
    const timer = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, timeoutMs);
    try {
      const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'sniff=1', {
        signal: ac.signal, credentials: 'same-origin', headers: { Accept: 'application/json' },
      });
      if (!r.ok) return false;
      const info = await r.json();
      return !!(info && info.ok);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 在候选线路里挑一条真的能连上的：先按原顺序并发小批量探测，命中就返回。
   * IPTV 订阅里靠前的线路经常整批 502，直接开播只能一直转圈。
   */
  async function pickPlayableLine(channel, startIndex) {
    const list = channel.streams || [];
    if (list.length < 2) return startIndex;
    const order = [];
    for (let i = startIndex; i < list.length; i += 1) order.push(i);
    for (let i = 0; i < startIndex; i += 1) order.push(i);
    const batch = 4;
    for (let i = 0; i < order.length; i += batch) {
      if (!player) return -1;
      const group = order.slice(i, i + batch);
      setStatus(`正在检测可用线路 ${Math.min(i + batch, order.length)}/${order.length}…`);
      const results = await Promise.all(group.map((idx) => probeLine(list[idx], 4500)));
      if (!player) return -1;
      const hit = group.filter((idx, k) => results[k]);
      if (hit.length) return hit[0];
    }
    return -1;
  }

  /** 打开频道后的入口：多线路先探测再播，避免逐条卡在失效线路上。 */
  async function startPlayback(channel, startIndex = 0) {
    if (!player) return;
    const list = channel.streams || [];
    if (list.length > 1) {
      const idx = await pickPlayableLine(channel, startIndex);
      if (!player) return;
      if (idx >= 0) {
        if (idx !== startIndex) markActiveLine(player.node, idx);
        await playStream(channel, idx);
        return;
      }
      markActiveLine(player.node, startIndex);
      setStatus(`${list.length} 条线路当前都连不上（上游服务器无响应），可稍后重试或点上方线路按钮强制播放`, true);
      return;
    }
    playStream(channel, startIndex);
  }

  /**
   * 当前线路播放失败时自动切到下一条线路。
   * IPTV 订阅里同一频道常挂多条地址，靠前的经常已失效，不自动切换就只能看到“播放失败”。
   */
  async function failoverStream(channel, index, message) {
    if (!player) return false;
    const list = channel.streams || [];
    const next = index + 1;
    if (next >= list.length) { showPlayerError(message); return false; }
    if ((player.failCount || 0) >= 8) { showPlayerError(message + '（已尝试多条线路）'); return false; }
    player.failCount = (player.failCount || 0) + 1;
    setStatus(`线路 ${index + 1} 不可用，正在切换线路 ${next + 1}/${list.length}…`, true);
    markActiveLine(player.node, next);
    await playStream(channel, next);
    return true;
  }

  async function switchBySniff(channel, index, fromProtocol) {
    const stream = (channel.streams && channel.streams[index]) || channel;
    const proxyUrl = stream.proxyUrl || channel.proxyUrl;
    if (!proxyUrl) return false;
    setStatus('正在识别直播线路格式…');
    try {
      const info = await API.liveSniff(proxyUrl);
      const actual = info && info.protocol;
      if (actual && actual !== 'other' && actual !== 'html' && actual !== fromProtocol) {
        await playStream(channel, index, actual, false);
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  async function playStream(channel, index, forcedProtocol, allowSniff) {
    if (!player) return;
    if (player.hls) { try { player.hls.destroy(); } catch { /* ignore */ } player.hls = null; }
    if (player.mpegts) { try { player.mpegts.destroy(); } catch { /* ignore */ } player.mpegts = null; }
    const stream = (channel.streams && channel.streams[index]) || channel;
    player.streamIndex = index;
    player.epg = null;
    const video = player.video;
    try { video.pause(); } catch { /* ignore */ }
    video.removeAttribute('src');
    try { video.load(); } catch { /* ignore */ }
    const url = stream.proxyUrl || channel.proxyUrl || channel.url;
    const protocol = forcedProtocol || stream.protocol || channel.protocol;
    const canSniff = allowSniff !== false;
    let sniffed = false;
    setStatus('正在连接直播线路…');
    // 线路卡死时（连上但一直缓冲、或重连循环）也要能换线，否则只能看到一直转圈。
    const token = (player.playToken = (player.playToken || 0) + 1);
    const stallTimer = setTimeout(() => {
      if (!player || player.playToken !== token) return;
      if (video.readyState >= 2 && !video.paused) return;
      failoverStream(channel, index, '线路加载超时，可能已失效');
    }, 6000);
    const clearStall = () => clearTimeout(stallTimer);
    video.addEventListener('playing', clearStall, { once: true });
    video.addEventListener('loadeddata', clearStall, { once: true });
    try {
      if (protocol === 'hls') {
        const Hls = await ensureHls();
        if (!Hls) throw new Error('HLS 内核未加载');
        if (Hls.isSupported()) {
          const hls = new Hls({ enableWorker: false, lowLatencyMode: true, backBufferLength: 30, maxBufferLength: 30, liveSyncDurationCount: 3 });
          player.hls = hls;
          let retried = false;
          hls.on(Hls.Events.MANIFEST_PARSED, () => { player.failCount = 0; setStatus(''); video.play().catch(() => {}); });
          hls.on(Hls.Events.ERROR, async (ev, d) => {
            if (!d || !d.fatal) return;
            if (!player || player.streamIndex !== index) return;
            if (d.type === Hls.ErrorTypes.NETWORK_ERROR && !retried) {
              retried = true;
              setStatus('直播线路中断，正在重连…', true);
              try { hls.startLoad(); } catch { /* ignore */ }
              return;
            }
            if (canSniff && !sniffed) {
              sniffed = true;
              const switched = await switchBySniff(channel, index, protocol);
              if (switched) return;
            }
            await failoverStream(channel, index, 'HLS 播放失败：' + (d.details || d.type || '未知错误'));
          });
          hls.loadSource(url);
          hls.attachMedia(video);
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = url;
          video.play().catch(() => {});
          setStatus('');
        } else {
          throw new Error('当前浏览器不支持 HLS');
        }
      } else if (protocol === 'flv' || protocol === 'ts') {
        const mpegts = await ensureMpegts();
        if (!mpegts) throw new Error('FLV 内核未加载');
        if (!mpegts.isSupported()) throw new Error('当前浏览器不支持 HTTP-FLV');
        const p = mpegts.createPlayer({ type: protocol === 'ts' ? 'mpegts' : 'flv', isLive: true, url }, {
          enableWorker: false, lazyLoad: false, liveBufferLatencyChasing: true, liveSync: true,
        });
        player.mpegts = p;
        p.on(mpegts.Events.ERROR, async (type, detail) => {
          if (!player || player.streamIndex !== index) return;
          if (canSniff && !sniffed) {
            sniffed = true;
            const switched = await switchBySniff(channel, index, protocol);
            if (switched) return;
          }
          await failoverStream(channel, index, 'FLV 播放失败：' + (detail || type || '线路不可用'));
        });
        p.on(mpegts.Events.MEDIA_INFO, () => setStatus(''));
        p.attachMediaElement(video);
        p.load();
        p.play().then(() => setStatus('')).catch(() => {});
      } else if (protocol === 'mp4') {
        video.src = url;
        video.play().catch(() => {});
        setStatus('');
      } else {
        if (canSniff && !sniffed) {
          sniffed = true;
          const switched = await switchBySniff(channel, index, protocol);
          if (switched) return;
        }
        throw new Error('暂不支持该直播协议');
      }
    } catch (e) {
      await failoverStream(channel, index, e.message || '播放失败');
    }
  }

  async function loadEpg(channel, seq) {
    const box = player && player.node.querySelector('#live-epg');
    if (!box) return;
    const date = new Date().toISOString().slice(0, 10);
    try {
      const r = await API.liveEpg(channel.id, date);
      if (!player || player.seq !== seq) return;
      const list = Array.isArray(r.programmes) ? r.programmes : [];
      player.epg = list;
      renderEpg(box, list);
    } catch (e) {
      if (!player || player.seq !== seq) return;
      box.innerHTML = `<div class="live-epg-head"><b>节目单</b><span>${esc(date)}</span></div><div class="live-epg-empty">暂无节目单 · ${esc(e.message || 'EPG 不可用')}</div>`;
    }
  }

  function renderEpg(box, list) {
    const now = Date.now();
    const current = list.find((p) => p.current) || null;
    const upcoming = list.filter((p) => p.start > now).slice(0, 8);
    const rows = (current ? [current] : []).concat(upcoming);
    box.innerHTML = `<div class="live-epg-head"><b>节目单</b><span>${current ? `正在播出：${esc(current.title)}` : '今日节目'}</span></div>
      ${rows.length ? `<div class="live-epg-now"><div class="live-epg-current"><span class="live-dot"></span><b>${esc(current ? current.title : rows[0].title)}</b><i>${esc(current ? `${current.startLabel} - ${current.stopLabel}` : `${rows[0].startLabel} - ${rows[0].stopLabel}`)}</i></div><div class="live-epg-list">${rows.slice(1).map((p) => `<div><span>${esc(p.startLabel)}</span><b>${esc(p.title)}</b><i>${esc(p.stopLabel)}</i></div>`).join('') || '<div class="live-muted">暂无后续节目</div>'}</div></div>` : '<div class="live-epg-empty">这个频道暂时没有 EPG 数据</div>'}`;
  }

  function syncPlayerFav() {
    if (!player) return;
    const b = player.node.querySelector('#live-player-fav');
    if (b) b.classList.toggle('on', isFav(player.channel));
  }

  function cleanup() {
    closePlayer();
  }

  window.LivePage = { init, render, cleanup };
})();
