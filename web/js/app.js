/* 影栖 MediaNest — 应用与页面路由（零依赖） */
(function () {
  'use strict';

  const State = {
    config: null,
    route: '',
    returnHash: '#/',
    currentHash: '',
    prevHash: '',
    libraryViews: new Map(),
    progressMap: new Map(),
    scanTimer: null,
    libraryTimer: null,
    actorTimer: null,
    actorName: '',
    actorSig: '',
    settingsTab: 'sources',
    aggregatorSort: 'latency',
    liveSources: [],
    liveSort: 'latency',
    probeTimer: null,
    probeSummary: null,
    currentEpisodes: [],
    currentSeasonId: null,
    searchTimer: null,
    user: null,
    itemCache: new Map(),
    homeRows: [],
    theme: 'dark',
    favorites: new Set(),
    favoritesLoaded: false,
    favoriteCount: 0,
    cardSelection: new Map(),
    playQueue: null,
    renderSeq: 0,
    renderAbort: null,
    actorSeq: 0,
    actorInflight: false,
  };

  const TVBOX_PRESETS = [
    ['电视（qist 自用，含 CMS）', 'https://raw.githubusercontent.com/qist/tvbox/master/jsm.json'],
    ['电视（qist 镜像，含 CMS）', 'https://qist.wyfc.qzz.io/jsm.json'],
    ['饭太硬（qist，全 Spider）', 'https://raw.githubusercontent.com/qist/tvbox/master/fty.json'],
    ['潇洒（qist，全 Spider）', 'https://raw.githubusercontent.com/qist/tvbox/master/xiaosa/api.json'],
    ['电视0821（qist，含 CMS）', 'https://raw.githubusercontent.com/qist/tvbox/master/0821.json'],
    ['电视0825（qist，含 CMS）', 'https://raw.githubusercontent.com/qist/tvbox/master/0825.json'],
    ['电视0826（qist，全 Spider）', 'https://raw.githubusercontent.com/qist/tvbox/master/0826.json'],
    ['电视0827（qist，含 CMS）', 'https://raw.githubusercontent.com/qist/tvbox/master/0827.json'],
    ['电视dianshi（qist）', 'https://raw.githubusercontent.com/qist/tvbox/master/dianshi.json'],
    ['电视0707（qist）', 'https://raw.githubusercontent.com/qist/tvbox/master/0707.json'],
    ['饭太硬', 'http://www.饭太硬.top/tv/'],
    ['okjack', 'https://jihulab.com/okcaptain/kko/raw/main/ok.txt'],
    ['王二小放牛娃', 'http://tvbox.王二小放牛娃.xyz'],
    ['摸鱼儿', 'http://我不是.摸鱼儿.top'],
    ['霜辉月明py', 'https://raw.githubusercontent.com/lm317379829/PyramidStore/pyramid/py.json'],
    ['小米小爆脾气', 'http://xhww.fun/小米/DEMO.json'],
    ['南风', 'https://agit.ai/Yoursmile7/TVBox/raw/branch/master/XC.json'],
    ['神器', 'https://神器每日推送.tk/pz.json'],
    ['巧技', 'http://pandown.pro/tvbox/tvbox.json'],
    ['Ray', 'https://100km.top/0'],
    ['俊于', 'http://home.jundie.top:81/top98.json'],
    ['橘子柚', 'https://raw.githubusercontent.com/hackyjso/box/main/jzy.txt'],
    ['Zoo 精选·ok线路1', 'https://raw.liucn.cc/box/m.json'],
    ['Zoo 精选·金鹰', 'http://550.3vcn.work/wdjyys.json'],
  ];

  const THEMES = [
    { id: 'dark', name: '深色', desc: '默认影院黑，适合暗光环境', colors: ['#0a0c0f', '#161a21', '#3ecf8e'] },
    { id: 'light', name: '浅色', desc: '明亮干净，白天使用更轻松', colors: ['#f5f6f8', '#ffffff', '#1f9d68'] },
    { id: 'purple', name: '电光紫', desc: '炭黑 / 银灰 / 电光紫', colors: ['#121318', '#c4c9d2', '#8955ff'] },
    { id: 'healing', name: '治愈风', desc: '奶油白 / 焦糖棕 / 鼠尾草绿', colors: ['#f6f0e4', '#986342', '#9ead8b'] },
  ];

  function applyTheme(id, persist) {
    const theme = THEMES.find((t) => t.id === id) || THEMES[0];
    State.theme = theme.id;
    document.documentElement.dataset.theme = theme.id;
    if (persist) { try { localStorage.setItem('mn.theme', theme.id); } catch { /* 隐私模式下忽略 */ } }
    const btn = $('#theme-btn');
    if (btn) { btn.title = '主题：' + theme.name; btn.setAttribute('aria-label', '主题：' + theme.name); }
  }

  function initTheme() {
    let saved = '';
    try { saved = localStorage.getItem('mn.theme') || ''; } catch { saved = ''; }
    const id = THEMES.some((t) => t.id === saved) ? saved : 'dark';
    applyTheme(id, false);
  }

  function showThemePicker() {
    const body = `<div class="theme-grid">${THEMES.map((t) => `<button class="theme-card ${State.theme === t.id ? 'on' : ''}" data-theme-id="${t.id}">
      <span class="theme-swatches">${t.colors.map((c) => `<i style="background:${c}"></i>`).join('')}</span>
      <span class="theme-name">${t.name}</span>
      <span class="theme-desc">${t.desc}</span>
    </button>`).join('')}</div>`;
    UI.modal({
      title: '主题外观',
      body,
      hideCancel: true,
      okText: '完成',
      onMount(root) {
        root.querySelectorAll('[data-theme-id]').forEach((el) => {
          el.onclick = () => {
            applyTheme(el.dataset.themeId, true);
            root.querySelectorAll('[data-theme-id]').forEach((x) => x.classList.toggle('on', x === el));
          };
        });
      },
    });
  }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const isInViewport = (el) => {
    const r = el && el.getBoundingClientRect();
    return !!r && r.bottom > 0 && r.top < window.innerHeight;
  };

  function iconForLib(type) {
    return { movies: 'film', tvshows: 'tv', music: 'music', homevideos: 'image' }[type] || 'folder';
  }

  function cancelSearchDebounce() {
    if (State.searchTimer) {
      clearTimeout(State.searchTimer);
      State.searchTimer = null;
    }
  }

  function go(hash) {
    // 输入框的延迟搜索不能覆盖用户随后点击的“设置 / 我的”等导航
    cancelSearchDebounce();
    if (location.hash === hash) { renderRoute(); return; }
    location.hash = hash;
  }

  function updateFavoriteCount(total) {
    if (Number.isFinite(Number(total))) State.favoriteCount = Number(total);
    const el = document.getElementById('nav-fav-count');
    if (!el) return;
    const n = Number(State.favoriteCount || 0);
    el.textContent = String(n);
    el.hidden = n <= 0;
  }

  async function loadFavorites(force) {
    if (State.favoritesLoaded && !force) return State.favorites;
    try {
      const r = await API.favorites();
      State.favorites = new Set(r.ids || (r.items || []).map((x) => x.id));
      State.favoritesLoaded = true;
      State.favoriteCount = Number.isFinite(Number(r.total)) ? Number(r.total) : State.favorites.size;
      updateFavoriteCount(State.favoriteCount);
    } catch (e) {
      State.favoritesLoaded = false;
      throw e;
    }
    return State.favorites;
  }

  async function toggleFavorite(item, next) {
    const target = typeof next === 'boolean' ? next : !State.favorites.has(item.id);
    const r = await API.setFavorite(item.id, target);
    if (target) State.favorites.add(item.id); else State.favorites.delete(item.id);
    State.favoritesLoaded = true;
    State.favoriteCount = Number.isFinite(Number(r.count)) ? Number(r.count) : State.favorites.size;
    updateFavoriteCount(State.favoriteCount);
    syncCardActions(item.id);
    UI.toast(target ? '已加入收藏' : '已取消收藏');
    return target;
  }

  // ---------- 卡片悬停操作 / 多选播放 ----------

  const SELECTABLE_CARD_TYPES = new Set(['movie', 'episode', 'homevideo', 'musicvideo']);

  function cardStateFor(item) {
    const id = item && item.id;
    const p = id ? State.progressMap.get(id) : null;
    const order = id && State.cardSelection.has(id)
      ? Array.from(State.cardSelection.keys()).indexOf(id) + 1
      : 0;
    return {
      favorite: !!(id && State.favorites.has(id)),
      watched: !!(p && p.played),
      selected: !!(id && State.cardSelection.has(id)),
      order,
    };
  }
  UI.cardState = cardStateFor;

  function cardNodes(id) {
    return Array.from(document.querySelectorAll('.card')).filter((c) => c.dataset.id === id);
  }

  function syncCardActions(id) {
    if (!id) return;
    const st = cardStateFor({ id });
    cardNodes(id).forEach((c) => {
      c.classList.toggle('selected', st.selected);
      const sel = c.querySelector('.card-select');
      if (sel) {
        sel.classList.toggle('on', st.selected);
        sel.setAttribute('aria-pressed', st.selected ? 'true' : 'false');
        sel.title = st.selected ? '取消选择' : '选择视频';
        const num = sel.querySelector('.sel-num');
        if (num) num.textContent = st.selected ? String(st.order || '') : '';
      }
      const watch = c.querySelector('.card-watch');
      if (watch) {
        watch.classList.toggle('on', st.watched);
        watch.setAttribute('aria-pressed', st.watched ? 'true' : 'false');
        const label = st.watched ? '标记为未看' : '标记为已看';
        watch.title = label;
        watch.setAttribute('aria-label', label);
      }
      const fav = c.querySelector('.card-fav');
      if (fav) {
        fav.classList.toggle('on', st.favorite);
        fav.setAttribute('aria-pressed', st.favorite ? 'true' : 'false');
        const label = st.favorite ? '取消收藏' : '加入收藏';
        fav.title = label;
        fav.setAttribute('aria-label', label);
      }
      const badge = c.querySelector('.card-watched');
      if (badge) badge.classList.toggle('on', st.watched);
    });
  }

  function syncContinueRows(id) {
    const p = State.progressMap.get(id);
    if (p && !p.played && Number(p.position || 0) > 20) return;
    let removed = false;
    document.querySelectorAll('.home-row.continue').forEach((section) => {
      section.querySelectorAll('.card').forEach((card) => {
        if (card.dataset.id !== id) return;
        card.remove();
        removed = true;
      });
      if (!section.querySelector('.card')) section.remove();
    });
    if (!removed || !Array.isArray(State.homeRows)) return;
    const row = State.homeRows.find((r) => r.type === 'continue');
    if (!row) return;
    row.items = (row.items || []).filter((it) => it.id !== id);
    if (!row.items.length) State.homeRows = State.homeRows.filter((r) => r !== row);
  }

  async function toggleWatched(item) {
    const cur = State.progressMap.get(item.id);
    const was = !!(cur && cur.played);
    const duration = Math.max(60, Math.round((Number(cur && cur.duration) || (Number(item.runtimeMin) || 90) * 60)));
    const r = await API.progress({
      itemId: item.id,
      position: was ? 0 : duration,
      duration,
      played: !was,
      manual: true,
      at: Date.now(),
    });
    State.progressMap.set(item.id, {
      ...(cur || {}),
      itemId: item.id,
      position: Number(r.position) || 0,
      duration: Number(r.duration) || duration,
      played: !!r.played,
    });
    State.itemCache.delete(item.id);
    syncCardActions(item.id);
    syncContinueRows(item.id);
    UI.toast(was ? '已标记为未看' : '已标记为已看');
    return !was;
  }

  async function dismissFromContinue(id) {
    if (!id) return;
    await API.delete('/api/progress/' + encodeURIComponent(id));
    State.progressMap.delete(id);
    State.itemCache.delete(id);
    syncCardActions(id);
    syncContinueRows(id);
    UI.toast('已移出继续观看');
  }

  function selectionBar() {
    let bar = document.getElementById('selection-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'selection-bar';
      bar.className = 'selection-bar';
      bar.hidden = true;
      bar.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-sel]');
        if (!btn) return;
        if (btn.dataset.sel === 'clear') { clearCardSelection(); return; }
        playSelection(btn.dataset.sel);
      });
      document.body.appendChild(bar);
    }
    return bar;
  }

  function renderSelectionBar() {
    const bar = selectionBar();
    const n = State.cardSelection.size;
    document.body.classList.toggle('card-selection-mode', n > 0);
    bar.hidden = n === 0;
    if (!n) return;
    bar.innerHTML = `<div class="sel-copy">已选 <b>${n}</b> 个视频</div>
      <div class="sel-actions">
        <button class="primary" data-sel="order" title="按勾选顺序播放">${UI.icon('play')}顺序播放</button>
        <button data-sel="reverse" title="按勾选顺序倒过来播放">倒序播放</button>
        <button data-sel="random" title="打乱后播放">随机播放</button>
        <button class="ghost" data-sel="clear" title="清空已选视频">取消选择</button>
      </div>`;
  }

  function toggleCardSelection(detail) {
    const id = detail && detail.id;
    if (!id) return;
    if (!SELECTABLE_CARD_TYPES.has(detail.type)) {
      UI.toast('剧集、专辑和照片不能加入视频播放队列', true);
      return;
    }
    if (State.cardSelection.has(id)) State.cardSelection.delete(id);
    else {
      State.cardSelection.set(id, {
        id,
        title: detail.title || '',
        type: detail.type || '',
        thumb: detail.thumb || '',
      });
    }
    renderSelectionBar();
    syncCardActions(id);
  }

  function clearCardSelection() {
    State.cardSelection.clear();
    renderSelectionBar();
    document.querySelectorAll('.card.selected').forEach((c) => c.classList.remove('selected'));
    document.querySelectorAll('.card-act.card-select.on').forEach((b) => {
      b.classList.remove('on');
      b.setAttribute('aria-pressed', 'false');
      b.title = '选择视频';
    });
  }

  function shuffled(list) {
    const out = list.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  function playSelection(mode) {
    const picked = Array.from(State.cardSelection.values());
    if (!picked.length) return;
    let queue = picked;
    if (mode === 'reverse') queue = picked.slice().reverse();
    else if (mode === 'random') queue = shuffled(picked);
    clearCardSelection();
    State.playQueue = queue.length > 1 ? queue : null;
    State.noResume = true;
    go('#/play/' + encodeURIComponent(queue[0].id));
  }

  // ---------- 框架 ----------

  /** 触摸拖动滚动：侧栏上下、移动端设置页签左右。原生滚动之外加一层兜底，避免手势被按钮吞掉。 */
  function bindDragScroll(el, axis) {
    if (!el || el._dragScrollBound) return;
    el._dragScrollBound = true;
    el.style.touchAction = axis === 'x' ? 'pan-y' : 'pan-x';
    let sx = 0; let sy = 0; let left = 0; let top = 0; let tracking = false; let dragging = false; let suppressUntil = 0;
    el.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      sx = t.clientX; sy = t.clientY;
      left = el.scrollLeft; top = el.scrollTop;
      tracking = true; dragging = false;
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      if (!tracking || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - sx; const dy = t.clientY - sy;
      const primary = axis === 'x' ? dx : dy;
      const secondary = axis === 'x' ? dy : dx;
      if (!dragging && Math.abs(primary) > 6 && Math.abs(primary) > Math.abs(secondary)) dragging = true;
      if (!dragging) return;
      e.preventDefault();
      if (axis === 'x') el.scrollLeft = left - dx;
      else el.scrollTop = top - dy;
      suppressUntil = Date.now() + 350;
    }, { passive: false });
    const end = () => { tracking = false; dragging = false; };
    el.addEventListener('touchend', end, { passive: true });
    el.addEventListener('touchcancel', end, { passive: true });
    el.addEventListener('click', (e) => {
      if (Date.now() < suppressUntil) { e.preventDefault(); e.stopPropagation(); }
    }, true);
  }

  function showHelp() {
    const body = `
      <div style="line-height:1.85;font-size:13.5px">
        <p style="margin:0 0 10px;color:var(--muted)">第一次使用按这个顺序，几步就能跑起来。</p>
        <ol style="margin:0;padding-left:20px">
          <li><b>添加媒体库</b>：设置与扫描 → 媒体库 → 添加媒体库，选择电影/剧集/音乐/家庭影像/混合，再添加目录。</li>
          <li><b>扫描</b>：保存后点扫描；大库第一次建议手动扫描，不要在启动时全扫。</li>
          <li><b>刮削</b>：设置与扫描 → 刮削接口，启用一个源并检测；扫描后只刮新增。</li>
          <li><b>播放</b>：打开详情页点播放；单击画面中间暂停/播放，双击全屏，长按右侧 1.5 倍速。</li>
          <li><b>在线影视</b>：设置 → 点播源，填 Apple CMS JSON 接口；直播电视填 M3U/M3U8 或 TXT。</li>
          <li><b>账号</b>：先在用户与登录里建管理员，再开启登录；每个账号可单独分配媒体库。</li>
          <li><b>备份</b>：改代码或配置前，在版本与备份里创建版本标签，并复制 data 目录。</li>
        </ol>
        <p style="margin:12px 0 0;color:var(--muted)">更完整的图文教程在项目的 docs/index.html。</p>
      </div>`;
    return UI.modal({ title: '使用指引', body, okText: '开始使用', hideCancel: true });
  }

  function renderShell() {
    const cfg = State.config || {};
    const user = State.user || (cfg.auth && cfg.auth.user) || null;
    const isAdmin = !user || user.admin !== false;
    const libs = (cfg.libraries || []).filter((l) => l.enabled !== false);
    const sidebar = $('#sidebar');
    sidebar.innerHTML = `
      <div class="brand">
        <div class="brand-mark">${UI.icon('play')}</div>
        <div><div class="brand-name">${UI.esc(cfg.serverName || '影栖 MediaNest')}</div><div class="brand-sub">MEDIA NEST</div></div>
      </div>
      <button class="nav-item" data-nav="#/">${UI.icon('home')}<span>首页</span></button>
      <div class="nav-label">媒体库</div>
      ${libs.map((l) => `<button class="nav-item" data-nav="#/library/${encodeURIComponent(l.id)}" data-lib="${UI.esc(l.id)}" data-name="${UI.esc(l.name)}">${UI.icon(iconForLib(l.type))}<span>${UI.esc(l.name)}</span><span class="count">${mainCount(l)}</span></button>`).join('')}
      <div class="nav-label">其它</div>
      <button class="nav-item" data-nav="#/search">${UI.icon('search')}<span>搜索</span></button>
      <button class="nav-item" data-nav="#/online">${UI.icon('globe')}<span>在线影视</span></button>
      <button class="nav-item" data-nav="#/live">${UI.icon('tv')}<span>直播电视</span></button>
      <button class="nav-item" data-nav="#/favorites">${UI.icon('heart')}<span>我的收藏</span><span class="count" id="nav-fav-count" ${Number(cfg.favoriteCount || 0) > 0 ? '' : 'hidden'}>${Number(cfg.favoriteCount || 0)}</span></button>
      <button class="nav-item" data-nav="#/about">${UI.icon('info')}<span>关于</span></button>
      ${isAdmin ? `<button class="nav-item" data-nav="#/settings">${UI.icon('settings')}<span>设置与扫描</span></button>` : ''}
      <button class="nav-item" data-nav="#/account">${UI.icon('user')}<span>${user ? UI.esc(user.username) : '我的账号'}</span></button>
      <div class="sidebar-foot">
        <div class="side-user">
          <div class="avatar-sm">${UI.icon('user')}</div>
          <div class="side-user-info"><b>${UI.esc(user ? user.username : '本地用户')}</b><span>${user && user.admin ? '管理员' : '用户'}${cfg.auth && cfg.auth.loginRequired ? ' · 已登录' : ''}</span></div>
          <button class="icon-btn" id="logout-btn" title="退出登录" style="width:32px;height:32px">${UI.icon('logout')}</button>
        </div>
        <div><span class="dot ${cfg.features && cfg.features.ffmpeg ? '' : 'off'}"></span>${cfg.features && cfg.features.ffmpeg ? '转码引擎就绪' : '未找到 ffmpeg'}</div>
        <div>${UI.esc(cfg.platform || '')} · v${UI.esc(cfg.version || '')}</div>
      </div>`;
    $$('.nav-item', sidebar).forEach((b) => {
      b.onclick = () => { sidebar.classList.remove('open'); go(b.dataset.nav); };
    });
    const lo = $('#logout-btn');
    if (lo) lo.onclick = () => doLogout();
    bindDragScroll(sidebar, 'y');

    const top = $('#topbar');
    top.innerHTML = `
      <button class="icon-btn menu-btn" aria-label="菜单">${UI.icon('menu')}</button>
      <div class="search-box">${UI.icon('search')}<input id="search-input" type="search" placeholder="搜索电影、剧集、专辑..." autocomplete="off" enterkeyhint="search"></div>
      <div class="top-actions">
        <button class="icon-btn" id="help-btn" title="使用指引" aria-label="使用指引">?</button>
        <button class="icon-btn" id="theme-btn" data-act="theme" title="主题" aria-label="主题">${UI.icon('palette')}</button>
        ${isAdmin ? `<button class="icon-btn" data-act="settings" title="设置">${UI.icon('settings')}</button>` : ''}
        <button class="user-chip" data-act="account" title="${UI.esc(user ? user.username : '我的账号')}"><span class="avatar-sm">${UI.icon('user')}</span><span>${UI.esc(user ? user.username : '本地')}</span></button>
      </div>`;
    $('.menu-btn').onclick = () => sidebar.classList.toggle('open');
    const setB = $('[data-act="settings"]');
    if (setB) setB.onclick = () => go('#/settings');
    const themeB = $('#theme-btn');
    if (themeB) themeB.onclick = () => showThemePicker();
    const helpB = $('#help-btn');
    if (helpB) helpB.onclick = () => showHelp();
    $('[data-act="account"]').onclick = () => go('#/account');
    const input = $('#search-input');
    input.oninput = () => {
      clearTimeout(State.searchTimer);
      const v = input.value.trim();
      State.searchTimer = setTimeout(() => {
        State.searchTimer = null;
        // 点击设置/账号后输入框会失焦，迟到的事件不应再把人带去搜索页
        if (document.activeElement !== input) return;
        if (v.length >= 1) go('#/search?q=' + encodeURIComponent(v));
        else if (State.route.startsWith('/search')) go('#/');
      }, 420);
    };
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        clearTimeout(State.searchTimer);
        State.searchTimer = null;
        const v = input.value.trim();
        if (v) go('#/search?q=' + encodeURIComponent(v));
      }
    };

    const bottom = $('#bottom-nav');
    bottom.innerHTML = `
      <button data-nav="#/">${UI.icon('home')}<span>首页</span></button>
      <button data-nav="#/favorites">${UI.icon('heart')}<span>收藏</span></button>
      <button data-nav="#/search">${UI.icon('search')}<span>搜索</span></button>
      <button data-nav="#/online">${UI.icon('globe')}<span>在线</span></button>
      <button data-nav="#/live">${UI.icon('tv')}<span>直播</span></button>
      ${isAdmin ? `<button data-nav="#/settings">${UI.icon('settings')}<span>设置</span></button>` : ''}
      <button data-act="libs">${UI.icon('folder')}<span>媒体库</span></button>
      <button data-nav="#/account">${UI.icon('user')}<span>我的</span></button>`;
    $$('button', bottom).forEach((b) => {
      b.onclick = () => {
        if (b.dataset.act === 'libs') { sidebar.classList.toggle('open'); return; }
        sidebar.classList.remove('open');
        go(b.dataset.nav);
      };
    });
    const main = $('#main');
    main.onpointerdown = () => {
      if (sidebar.classList.contains('open')) sidebar.classList.remove('open');
    };
    if (!State._scrollBound) {
      State._scrollBound = true;
      main.addEventListener('scroll', () => {
        if (main.scrollTop > 10) top.classList.add('scrolled'); else top.classList.remove('scrolled');
      });
      window.addEventListener('scroll', () => {
        if (window.scrollY > 10) top.classList.add('scrolled'); else top.classList.remove('scrolled');
      });
    }
  }

  function mainCount(lib) {
    const c = lib.counts || {};
    if (lib.type === 'tvshows') return c.series || 0;
    if (lib.type === 'music') return c.album || 0;
    if (lib.type === 'movies') return c.movie || 0;
    if (lib.type === 'homevideos') return (c.photo || 0) + (c.homevideo || 0);
    return (c.movie || 0) + (c.series || 0) + (c.album || 0) + (c.photo || 0) + (c.homevideo || 0);
  }

  // ---------- 路由 ----------

  function parseRoute() {
    const raw = (location.hash || '#/').replace(/^#/, '') || '/';
    const qi = raw.indexOf('?');
    const path = qi >= 0 ? raw.slice(0, qi) : raw;
    const query = new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
    return { path, parts: path.split('/').filter(Boolean), query, raw };
  }

  async function renderRoute() {
    const seq = ++State.renderSeq;
    if (State.pageCleanup) { try { State.pageCleanup(); } catch (e) { /* ignore */ } State.pageCleanup = null; }
    if (State.renderAbort) State.renderAbort.abort();
    const ac = new AbortController();
    State.renderAbort = ac;
    window.__mnRouteSignal = ac.signal;
    cancelSearchDebounce();
    const r = parseRoute();
    const fullHash = location.hash || '#/';
    if (State.currentHash && State.currentHash !== fullHash) State.prevHash = State.currentHash;
    State.currentHash = fullHash;
    State.route = r.path;
    pausePolling();
    pauseLibraryPolling();
    pauseActorPolling();
    closePhotoViewer(false);
    const side = $('#sidebar'); if (side) side.classList.remove('open');

    // 播放页：保持底层页面，打开播放器浮层
    if (r.parts[0] === 'play') {
      const id = decodeURIComponent(r.parts[1] || '');
      const version = r.query.get('v') || '';
      if (id) {
        if (Player.open && Player.root.dataset.itemId === id && (Player.root.dataset.version || '') === version) {
          if (State.playQueue) { Player.setQueue(State.playQueue, id); State.playQueue = null; }
          State.noResume = false;
          return;
        }
        if (Player.open) Player.close(true);
        const queue = State.playQueue;
        State.playQueue = null;
        await Player.openItem(id, { resume: !State.noResume, version, queue });
        State.noResume = false;
      }
      if (State.renderAbort === ac) { State.renderAbort = null; window.__mnRouteSignal = null; }
      return;
    }
    if (Player.open) Player.close(true);
    closeMusicBar();

    const main = $('#main');
    main.oncontextmenu = null;
    try {
      if (r.path === '/' || r.path === '') await pageHome(main);
      else if (r.parts[0] === 'library') await pageLibrary(main, decodeURIComponent(r.parts[1] || ''));
      else if (r.parts[0] === 'item') await pageItem(main, decodeURIComponent(r.parts[1] || ''));
      else if (r.parts[0] === 'artist') await pageMusicArtist(main, decodeURIComponent(r.parts.slice(1).join('/') || ''), r.query.get('lib') || '');
      else if (r.parts[0] === 'actor') await pageActor(main, decodeURIComponent(r.parts.slice(1).join('/') || ''));
      else if (r.parts[0] === 'favorites') await pageFavorites(main);
      else if (r.parts[0] === 'search') await pageSearch(main, r.query.get('q') || '', { tag: r.query.get('tag') || '' });
      else if (r.parts[0] === 'online') {
        if (!window.OnlinePage) main.innerHTML = UI.empty('在线影视模块未加载');
        else await window.OnlinePage.render(main);
      }
      else if (r.parts[0] === 'live') {
        if (!window.LivePage) main.innerHTML = UI.empty('直播模块未加载');
        else await window.LivePage.render(main);
      }
      else if (r.parts[0] === 'settings') await pageSettings(main);
      else if (r.parts[0] === 'about') await pageAbout(main);
      else if (r.parts[0] === 'account') await pageAccount(main);
      else main.innerHTML = UI.empty('页面不存在') + `<div style="text-align:center"><button class="btn" onclick="location.hash='#/'">返回首页</button></div>`;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (seq !== State.renderSeq) return;
      console.error(e);
      if (e.status === 401) {
        if (State.config && State.config.auth && State.config.auth.loginRequired) { State.user = null; showLogin('登录已失效，请重新登录'); return; }
        const ok = await UI.promptToken();
        if (ok) return renderRoute();
        main.innerHTML = UI.empty('需要访问令牌才能浏览媒体库');
        return;
      }
      main.innerHTML = `<div class="page">${UI.empty('加载失败：' + UI.esc(e.message) + '<br>请确认服务端仍在运行')}<div style="text-align:center"><button class="btn" id="retry">重试</button></div></div>`;
      const btn = $('#retry');
      if (btn) btn.onclick = () => renderRoute();
    }
    if (seq !== State.renderSeq || ac.signal.aborted) return;
    if (State.renderAbort === ac) { State.renderAbort = null; window.__mnRouteSignal = null; }
    updateActiveNav(r);
  }

  function updateActiveNav(r) {
    const raw = r.raw;
    $$('.nav-item').forEach((b) => {
      const nav = b.dataset.nav || '';
      let on = false;
      if (nav === '#/') on = r.path === '/' || r.path === '';
      else if (nav.startsWith('#/library/')) on = decodeURIComponent(nav) === '#/library/' + (r.parts[1] || '');
      else on = raw === nav;
      b.classList.toggle('active', on);
    });
    $$('#bottom-nav button').forEach((b) => {
      const nav = b.dataset.nav || '';
      const on = (nav === '#/' && (r.path === '/' || r.path === ''))
        || (nav === '#/favorites' && r.path.startsWith('/favorites'))
        || (nav === '#/search' && (r.path.startsWith('/search') || r.path.startsWith('/actor')))
        || (nav === '#/online' && r.path.startsWith('/online'))
        || (nav === '#/live' && r.path.startsWith('/live'))
        || (nav === '#/settings' && r.path.startsWith('/settings'))
        || (nav === '#/account' && r.path.startsWith('/account'));
      b.classList.toggle('on', on);
    });
  }

  // ---------- 首页 ----------

  // 移动端横向拖拽：不依赖浏览器原生横向手势，避免从媒体库返回后被系统返回手势抢占
  function bindMyMediaDrag(el) {
    if (!el || el.dataset.dragBound) return;
    el.dataset.dragBound = '1';
    let pid = null, sx = 0, sy = 0, sl = 0, lastX = 0, lastT = 0, vx = 0;
    let dragging = false, moved = false, suppressUntil = 0, raf = 0;
    const stopGlide = () => { if (raf) cancelAnimationFrame(raf); raf = 0; };
    const reset = () => {
      if (pid != null) { try { el.releasePointerCapture(pid); } catch { /* ignore */ } }
      pid = null; dragging = false; moved = false; el.classList.remove('dragging');
    };
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.target.closest('button, a, input, select, textarea')) return;
      stopGlide();
      pid = e.pointerId; sx = e.clientX; sy = e.clientY; sl = el.scrollLeft;
      lastX = e.clientX; lastT = performance.now(); vx = 0;
      dragging = false; moved = false;
    }, { passive: true });
    el.addEventListener('pointermove', (e) => {
      if (e.pointerId !== pid) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (!dragging) {
        if (Math.abs(dx) < 8 || Math.abs(dx) <= Math.abs(dy) * 1.15) return;
        dragging = true;
        el.classList.add('dragging');
        try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
      if (e.cancelable) e.preventDefault();
      const now = performance.now();
      const dt = Math.max(1, now - lastT);
      vx = (e.clientX - lastX) / dt;
      lastX = e.clientX; lastT = now;
      el.scrollLeft = sl - dx;
      moved = true;
    }, { passive: false });
    const end = (e) => {
      if (pid == null || e.pointerId !== pid) return;
      const wasDrag = dragging;
      if (wasDrag) {
        suppressUntil = Date.now() + 320;
        let v = Math.max(-36, Math.min(36, -vx * 12));
        const glide = () => {
          if (Math.abs(v) < .5) { raf = 0; return; }
          el.scrollLeft += v;
          v *= .92;
          raf = requestAnimationFrame(glide);
        };
        stopGlide();
        raf = requestAnimationFrame(glide);
      }
      reset();
      if (wasDrag) suppressUntil = Date.now() + 320;
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', () => { reset(); });
    el.addEventListener('click', (e) => {
      if (Date.now() < suppressUntil || moved) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  async function pageHome(main) {
    main.innerHTML = `<div class="page"><div class="section-head"><div class="skeleton" style="width:120px;height:22px"></div></div><div class="my-media">${Array.from({ length: 4 }).map(() => '<div class="skeleton" style="width:260px;height:170px"></div>').join('')}</div></div>`;
    const [home, progress] = await Promise.all([API.home(), API.get('/api/progress?limit=200').catch(() => ({ progress: [] }))]);
    State.progressMap = new Map((progress.progress || []).map((p) => [p.itemId, p]));
    State.homeRows = home.rows || [];
    const libs = (State.config.libraries || []).filter((l) => l.enabled !== false);
    if (!home.rows.length && !libs.length) {
      main.innerHTML = `<div class="page">${UI.empty('还没有媒体库内容<br>去「设置」添加一个已经刮削好的文件夹吧', 'film')}<div style="text-align:center"><button class="btn primary" onclick="location.hash='#/settings'">添加媒体库</button></div></div>`;
      return;
    }
    const tiles = libs.map((lib) => {
      const row = home.rows.find((r) => r.libId === lib.id);
      return UI.libraryTile(lib, row ? row.items : [], libCountText(lib));
    }).join('');
    const rowsHtml = home.rows.map((row, idx) => {
      const lib = row.libId ? libs.find((l) => l.id === row.libId) : null;
      const more = row.libId ? { text: '查看全部', link: '#/library/' + encodeURIComponent(row.libId) } : null;
      const isContinue = row.type === 'continue';
      const style = isContinue ? 'continue' : '';
      return `<section class="home-row ${style}" data-row="${idx}">${UI.section(row.title, isContinue ? '' : (row.items.length + ' 项'), more)}${UI.row(row.items, isContinue ? { badge: false, continue: true } : {})}</section>`;
    }).join('');
    main.innerHTML = `<div class="page">
      <div class="section-head my-media-head"><div class="section-title">我的媒体</div><div class="section-sub">${libs.length} 个媒体库</div></div>
      <div class="my-media">${tiles || UI.empty('还没有启用媒体库', 'folder')}</div>
      ${rowsHtml}
      ${!home.rows.length ? UI.empty('媒体库已添加，正在等待扫描完成', 'film') : ''}
    </div>`;
    UI.bindCards(main, (id) => {
      const item = home.rows.flatMap((r) => r.items || []).find((x) => x.id === id);
      if (item && item.type === 'photo') openPhotoViewer(home.rows.flatMap((r) => r.items || []), id);
      else if (item && item.type === 'homevideo') playOrDetail(item);
      else go('#/item/' + encodeURIComponent(id));
    });
    bindMyMediaDrag(main.querySelector('.my-media'));
    $$('[data-more]', main).forEach((m) => { m.onclick = () => go(m.dataset.more); });
    $$('.lib-tile', main).forEach((tile) => {
      const open = () => go('#/library/' + encodeURIComponent(tile.dataset.lib));
      tile.onclick = (e) => {
        if (e.target.closest('.lib-more')) return;
        open();
      };
      const more = tile.querySelector('.lib-more');
      if (more) more.onclick = (e) => { e.stopPropagation(); showLibraryMenu(tile.dataset.lib, tile.dataset.name, e); };
      tile.oncontextmenu = (e) => { e.preventDefault(); showLibraryMenu(tile.dataset.lib, tile.dataset.name, e); };
    });
  }

  function libCountText(lib) {
    const c = lib.counts || {};
    if (lib.type === 'tvshows') return `${c.series || 0} 部剧 · ${c.episode || 0} 集`;
    if (lib.type === 'music') return `${c.album || 0} 张专辑 · ${c.track || 0} 首`;
    if (lib.type === 'movies') return `${c.movie || 0} 部电影`;
    if (lib.type === 'homevideos') return `${c.photo || 0} 张照片 · ${c.homevideo || 0} 个视频`;
    return `${(c.movie || 0) + (c.series || 0) + (c.album || 0) + (c.photo || 0) + (c.homevideo || 0)} 项`;
  }

  function heroHtml(item) {
    const bg = API.img(item, 'backdrop', { w: 1280 });
    const color = (item.image && item.image.color) || '#12161c';
    const tags = [item.year, ...(item.genres || []).slice(0, 3)].filter(Boolean);
    return `<div class="hero" style="background:${UI.esc(color)}">
      ${bg ? `<div class="hero-bg" style="background-image:url('${UI.esc(bg)}')"></div>` : '<div class="hero-bg" style="background:linear-gradient(120deg,#1a2330,#0d1014)"></div>'}
      <div class="hero-shade"></div>
      <div class="hero-inner">
        <div class="hero-tags">${tags.map((t) => `<span class="chip">${UI.esc(t)}</span>`).join('')}${item.rating ? `<span class="chip accent">★ ${Number(item.rating).toFixed(1)}</span>` : ''}${item.type === 'series' ? `<span class="chip">${item.episodeCount || 0} 集</span>` : ''}</div>
        <h1 class="hero-title">${UI.esc(item.title)}</h1>
        <div class="hero-meta">${item.originalTitle && item.originalTitle !== item.title ? `<span>${UI.esc(item.originalTitle)}</span>` : ''}${item.runtimeMin ? `<span>${item.runtimeMin} 分钟</span>` : ''}${item.mpaa ? `<span>${UI.esc(item.mpaa)}</span>` : ''}</div>
        <div class="hero-plot">${UI.esc(item.plot || '')}</div>
        <div class="hero-actions">
          <button class="btn primary" data-act="play">${UI.icon('play')}${item.type === 'series' ? '查看剧集' : (State.progressMap.get(item.id) && State.progressMap.get(item.id).position > 20 ? '继续播放' : '播放')}</button>
          <button class="btn ghost" data-act="detail">${UI.icon('info')}详情</button>
        </div>
      </div>
    </div>`;
  }

  function bindHero(item) {
    const hero = $('.hero');
    if (!hero) return;
    hero.querySelector('[data-act="play"]').onclick = () => playOrDetail(item);
    hero.querySelector('[data-act="detail"]').onclick = () => go('#/item/' + encodeURIComponent(item.id));
    hero.onclick = (e) => { if (e.target === hero || e.target.classList.contains('hero-bg') || e.target.classList.contains('hero-shade')) go('#/item/' + encodeURIComponent(item.id)); };
  }

  async function playOrDetail(item, version) {
    if (item.type === 'series') {
      go('#/item/' + encodeURIComponent(item.id));
      return;
    }
    if (item.type === 'season') {
      go('#/item/' + encodeURIComponent(item.id));
      return;
    }
    if (['movie', 'episode', 'track', 'homevideo'].includes(item.type)) {
      if (item.type === 'track' && window.MusicPlayer) { playTrack(item); return; }
      State.returnHash = location.hash || '#/';
      State.returnHash = State.returnHash.startsWith('#/play') ? '#/' : State.returnHash;
      go('#/play/' + encodeURIComponent(item.id) + (version ? '?v=' + encodeURIComponent(version) : ''));
      return;
    }
    go('#/item/' + encodeURIComponent(item.id));
  }

  /** 音乐曲目统一交给音乐播放器；若专辑曲目列表已在内存里，直接整张排队。 */
  function playTrack(item, queue, index) {
    if (!window.MusicPlayer || !item) return;
    if (Array.isArray(queue) && queue.length) {
      const at = typeof index === 'number' ? index : queue.findIndex((x) => x.id === item.id);
      window.MusicPlayer.play(queue, at >= 0 ? at : 0);
      return;
    }
    window.MusicPlayer.openItem(item.id);
  }

  // ---------- 媒体库 ----------

  const LIB_DISPLAY_FIELDS = [
    ['title', '标题'], ['filename', '文件名'], ['year', '年份'], ['rating', '评分'],
    ['runtime', '播放时长'], ['type', '类型'], ['director', '导演'],
  ];
  const LIB_DISPLAY_DEFAULTS = { title: true, filename: false, year: true, rating: false, runtime: false, type: false, director: false };
  const LIB_PAGE_SIZES = [20, 50, 100, 200, 500];
  const LIB_PAGE_SIZE_DEFAULT = 100;
  const LIB_PREFS_DEFAULTS = { view: 'poster', size: 'default', groupFolders: false, pageSize: LIB_PAGE_SIZE_DEFAULT, display: LIB_DISPLAY_DEFAULTS };

  function normalizeLibPageSize(value) {
    const n = Number(value);
    return LIB_PAGE_SIZES.includes(n) ? n : LIB_PAGE_SIZE_DEFAULT;
  }

  function loadLibPrefs(libId) {
    try {
      const raw = JSON.parse(localStorage.getItem('mn.libprefs.' + libId) || '{}');
      return {
        ...LIB_PREFS_DEFAULTS,
        ...raw,
        display: { ...LIB_DISPLAY_DEFAULTS, ...(raw.display || {}) },
      };
    } catch {
      return { ...LIB_PREFS_DEFAULTS, display: { ...LIB_DISPLAY_DEFAULTS } };
    }
  }

  function saveLibPrefs(libId, prefs) {
    try { localStorage.setItem('mn.libprefs.' + libId, JSON.stringify(prefs)); } catch { /* ignore */ }
  }

  function libPlaybackStatus(item) {
    const p = State.progressMap && State.progressMap.get(item.id);
    if (!p) return 'unwatched';
    if (p.played) return 'watched';
    return Number(p.position || 0) > 20 ? 'inprogress' : 'unwatched';
  }

  function libResolutionKey(item) {
    const h = item.tech && Number(item.tech.height);
    if (!h) return '';
    if (h >= 2000) return '4k';
    if (h >= 1000) return '1080';
    if (h >= 700) return '720';
    return 'sd';
  }

  function libFolderName(item) {
    if (item.folderName) return item.folderName;
    const dir = String(item.sourceDir || '').replace(/[\\/]+$/, '');
    return dir ? dir.split(/[\\/]/).filter(Boolean).pop() || '未分类' : '未分类';
  }

  const LIB_PAGE_SIZE = 500;
  const LIB_LOAD_MAX = 2000;

  async function fetchLibraryItems(libId, mainType) {
    const first = await API.items({ lib: libId, type: mainType, sort: 'added', limit: LIB_PAGE_SIZE, compact: 1 });
    let items = first.items || [];
    const total = Number(first.total) || items.length;
    const target = Math.min(total, LIB_LOAD_MAX);
    const offsets = [];
    for (let offset = items.length; offset < target; offset += LIB_PAGE_SIZE) offsets.push(offset);
    if (offsets.length) {
      const pages = await Promise.all(offsets.map((offset) => API.items({
        lib: libId,
        type: mainType,
        sort: 'added',
        limit: Math.min(LIB_PAGE_SIZE, target - offset),
        offset,
        compact: 1,
      }).catch(() => ({ items: [] }))));
      for (const page of pages) items = items.concat(page.items || []);
    }
    return { items, total };
  }

  async function pageLibrary(main, libId) {
    const lib = (State.config.libraries || []).find((l) => l.id === libId);
    if (!lib) { main.innerHTML = UI.empty('媒体库不存在'); return; }
    if (lib.type === 'homevideos' || lib.type === 'mixed') { await pageHomeLibrary(main, lib); return; }
    const mainType = lib.type === 'tvshows' ? 'series' : lib.type === 'music' ? 'album' : lib.type === 'movies' ? 'movie' : 'all';
    const libKindText = { movies: '电影', tvshows: '剧集', music: '音乐' }[lib.type] || '媒体库';
    const isMusic = lib.type === 'music';
    const allTabLabel = lib.type === 'tvshows' ? '剧集' : lib.type === 'music' ? '专辑' : lib.type === 'mixed' ? '全部' : '影片';
    const prefs = loadLibPrefs(libId);
    const savedView = State.libraryViews.get(libId) || {};
    let items = [];
    let total = 0;
    let trackItems = [];
    let tracksTotal = 0;
    let tracksLoaded = false;
    let tracksLoading = null;
    let artistRows = [];
    let artistsLoaded = false;
    let artistsLoading = null;
    let page = Math.max(1, Number(savedView.page) || 1);
    let pageSize = normalizeLibPageSize(prefs.pageSize);
    let sort = savedView.sort || 'added';
    const sortDefaultDir = (key) => (key === 'title' ? 'asc' : 'desc');
    let sortDir = (savedView.sortDir === 'asc' || savedView.sortDir === 'desc')
      ? savedView.sortDir : sortDefaultDir(sort);
    let tab = savedView.tab || 'all';
    let folderOpen = savedView.folderOpen || '';
    let anchorId = savedView.anchorId || '';
    let restoreScrollY = Math.max(0, Number(savedView.scrollY) || 0);
    let viewReady = false;
    let panelEl = null;
    let panelPrevOverflow = '';
    const filters = {
      status: 'all', fav: false, type: '', year: '', genre: '', tag: '', studio: '', mpaa: '', res: '',
      ...(savedView.filters || {}),
    };

    function saveView(scrollY) {
      if (!viewReady) return;
      State.libraryViews.set(libId, {
        tab, folderOpen, sort, sortDir, filters: { ...filters }, anchorId,
        page, pageSize,
        scrollY: scrollY === undefined ? Math.max(0, window.scrollY || 0) : scrollY,
      });
    }

    function syncSortDirBtn() {
      const btn = $('#lib-sort-dir', main);
      if (!btn) return;
      const desc = sortDir === 'desc';
      btn.innerHTML = UI.icon(desc ? 'sortDesc' : 'sortAsc');
      btn.title = desc ? '排序方向：倒序（点击切换正序）' : '排序方向：正序（点击切换倒序）';
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-pressed', String(desc));
    }

    function rememberItem(id) {
      anchorId = id || '';
      saveView();
    }

    main.innerHTML = `<div class="page"><div class="section-head"><div class="section-title">${UI.esc(lib.name)}</div><div class="section-sub">加载中...</div></div><div class="grid">${Array.from({ length: 12 }).map(() => '<div class="skeleton" style="aspect-ratio:2/3"></div>').join('')}</div></div>`;
    const [data, progress] = await Promise.all([
      fetchLibraryItems(libId, mainType),
      API.get('/api/progress?limit=500').catch(() => ({ progress: [] })),
      loadFavorites(false).catch(() => null),
    ]);
    items = data.items || [];
    total = Number(data.total) || items.length;
    State.progressMap = new Map([
      ...[...(State.progressMap || new Map()).entries()],
      ...(progress.progress || []).map((p) => [p.itemId, p]),
    ]);

    function uniqueValues(values) {
      return [...new Set((values || []).filter((v) => v !== undefined && v !== null && String(v).trim() !== ''))];
    }

    function collect(key) {
      const out = [];
      for (const it of items) {
        const v = it[key];
        if (Array.isArray(v)) out.push(...v.map((x) => (typeof x === 'string' ? x : (x && x.name) || '')));
        else if (v !== undefined && v !== null && v !== '') out.push(v);
      }
      return uniqueValues(out);
    }

    function optionsHtml(values, selected, labelFn) {
      return '<option value="">全部</option>' + values.map((v) => {
        const value = String(v);
        const label = labelFn ? labelFn(v) : value;
        return `<option value="${UI.esc(value)}"${value === selected ? ' selected' : ''}>${UI.esc(label)}</option>`;
      }).join('');
    }

    function plainOptionsHtml(values, selected, labelFn) {
      return values.map((v) => {
        const value = String(v);
        const label = labelFn ? labelFn(v) : value;
        return `<option value="${UI.esc(value)}"${value === selected ? ' selected' : ''}>${UI.esc(label)}</option>`;
      }).join('');
    }

    function currentVisible() {
      const favSet = State.favorites || new Set();
      const source = isMusic && tab === 'songs' ? trackItems : items;
      const list = source.filter((it) => {
        if (folderOpen && libFolderName(it) !== folderOpen) return false;
        if (tab === 'photos' && it.type !== 'photo') return false;
        if (tab === 'videos' && !['movie', 'episode', 'series', 'homevideo'].includes(it.type)) return false;
        if (tab === 'unwatched' && libPlaybackStatus(it) !== 'unwatched') return false;
        if (tab === 'favorites' && !favSet.has(it.id)) return false;
        if (filters.fav && !favSet.has(it.id)) return false;
        if (filters.status !== 'all' && libPlaybackStatus(it) !== filters.status) return false;
        if (filters.type && it.type !== filters.type) return false;
        if (filters.year && String(it.year || '') !== filters.year) return false;
        if (filters.genre && !(it.genres || []).includes(filters.genre)) return false;
        if (filters.tag && ![...(it.tags || []), ...(it.genres || [])].includes(filters.tag)) return false;
        if (filters.studio && !(it.studios || []).map((x) => (typeof x === 'string' ? x : (x && x.name) || '')).includes(filters.studio)) return false;
        if (filters.mpaa && String(it.mpaa || '') !== filters.mpaa) return false;
        if (filters.res && libResolutionKey(it) !== filters.res) return false;
        return true;
      });
      const dir = sortDir === 'asc' ? 1 : -1;
      if (sort === 'title') list.sort((a, b) => dir * String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN'));
      else if (sort === 'year') list.sort((a, b) => dir * ((Number(a.year) || 0) - (Number(b.year) || 0)));
      else if (sort === 'rating') list.sort((a, b) => dir * ((Number(a.rating) || 0) - (Number(b.rating) || 0)));
      else list.sort((a, b) => dir * ((Number(a.addedAt) || 0) - (Number(b.addedAt) || 0)));
      return list;
    }

    function ensureTracks() {
      if (tracksLoaded) return Promise.resolve(trackItems);
      if (!tracksLoading) {
        tracksLoading = fetchLibraryItems(libId, 'track')
          .then((d) => {
            trackItems = d.items || [];
            tracksTotal = Number(d.total) || trackItems.length;
            tracksLoaded = true;
            return trackItems;
          })
          .finally(() => { tracksLoading = null; });
      }
      return tracksLoading;
    }

    function ensureArtists() {
      if (artistsLoaded) return Promise.resolve(artistRows);
      if (!artistsLoading) {
        artistsLoading = API.musicArtists(libId)
          .then((d) => {
            artistRows = d.artists || [];
            artistsLoaded = true;
            return artistRows;
          })
          .finally(() => { artistsLoading = null; });
      }
      return artistsLoading;
    }

    function sortedMusicQueue(dir) {
      const base = (tab === 'songs' ? currentVisible() : trackItems.slice());
      const list = base.filter((x) => x && x.id);
      list.sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN'));
      if (dir === 'desc') list.reverse();
      if (dir === 'random') {
        for (let i = list.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [list[i], list[j]] = [list[j], list[i]];
        }
      }
      return list;
    }

    async function playAllMusic(dir) {
      await ensureTracks();
      const list = sortedMusicQueue(dir);
      if (!list.length) { UI.toast('音乐库里还没有歌曲', true); return; }
      if (!window.MusicPlayer) { UI.toast('音乐播放器未加载', true); return; }
      State.noResume = false;
      window.MusicPlayer.play(list, 0);
      const label = dir === 'random' ? '随机' : dir === 'desc' ? '倒序' : '顺序';
      UI.toast(`${label}播放 ${list.length} 首歌曲`);
    }

    function folderGroups(source) {
      const map = new Map();
      for (const it of (source || currentVisible())) {
        const name = libFolderName(it);
        if (!map.has(name)) map.set(name, []);
        map.get(name).push(it);
      }
      return [...map.entries()]
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'zh-CN'))
        .map(([name, group]) => ({ name, items: group }));
    }

    function folderCoverHtml(group) {
      const covers = group.items
        .slice()
        .sort((a, b) => Number(Boolean(API.img(b, 'poster'))) - Number(Boolean(API.img(a, 'poster'))))
        .slice(0, 4);
      return covers.map((it) => {
        const img = API.img(it, 'poster', { w: 300 });
        return `<span class="lib-folder-shot">${img ? `<img loading="lazy" src="${UI.esc(img)}" alt="">` : UI.icon(iconForLib(it.type))}</span>`;
      }).join('');
    }

    function folderTileHtml(group) {
      const types = [...new Set(group.items.map((it) => UI.typeLabel(it.type)).filter(Boolean))];
      const meta = `${group.items.length} 项${types.length ? ' · ' + types.slice(0, 2).join(' / ') : ''}`;
      const cls = group.items.length === 1 ? ' single' : group.items.length === 2 ? ' two' : '';
      return `<button type="button" class="lib-folder-tile" data-folder="${UI.esc(group.name)}" title="${UI.esc(group.name)}">
        <span class="lib-folder-cover${cls}"><span class="lib-folder-shots">${folderCoverHtml(group)}</span><span class="lib-folder-count">${group.items.length}</span></span>
        <span class="lib-folder-name">${UI.esc(group.name)}</span>
        <span class="lib-folder-meta">${UI.esc(meta)}</span>
      </button>`;
    }

    function renderFolderCrumb() {
      const crumb = $('#lib-folder-crumb', main);
      if (!crumb) return;
      crumb.hidden = !folderOpen;
      if (!folderOpen) { crumb.innerHTML = ''; return; }
      crumb.innerHTML = `<button type="button" class="lib-folder-back" data-folder-back>${UI.icon('back')}全部文件夹</button><span class="lib-folder-current">${UI.esc(folderOpen)}</span>`;
      crumb.querySelector('[data-folder-back]').onclick = () => {
        folderOpen = '';
        anchorId = '';
        page = 1;
        saveView(0);
        renderAll();
        window.scrollTo(0, 0);
      };
    }

    function filterActiveCount() {
      let n = 0;
      if (filters.status !== 'all') n++;
      if (filters.fav) n++;
      for (const key of ['type', 'year', 'genre', 'tag', 'studio', 'mpaa', 'res']) if (filters[key]) n++;
      return n;
    }

    function tabsHtml() {
      const isMusic = lib.type === 'music';
      const tabs = isMusic
        ? [['all', '专辑'], ['songs', '全部歌曲'], ['artists', '歌手'], ['favorites', '收藏'], ['folders', '文件夹']]
        : [
          ['all', allTabLabel],
          ...(lib.type === 'mixed' ? [['photos', '照片'], ['videos', '视频']] : []),
          ['unwatched', '未看'],
          ['favorites', '收藏'],
          ['genres', '类型'],
          ['tags', '标签'],
          ['folders', '文件夹'],
        ];
      return tabs.map(([key, label]) => `<button class="lib-tab${tab === key ? ' active' : ''}" data-tab="${key}" role="tab" aria-selected="${tab === key}">${label}</button>`).join('');
    }

    function filterPanelHtml() {
      const years = collect('year').map(String).sort((a, b) => Number(b) - Number(a));
      const types = uniqueValues(items.map((x) => x.type));
      const status = optionsHtml([
        { value: 'unwatched', label: '未看' },
        { value: 'inprogress', label: '观看中' },
        { value: 'watched', label: '已看' },
      ].map((x) => x.value), filters.status, (v) => ({ unwatched: '未看', inprogress: '观看中', watched: '已看' }[v] || v));
      const field = (label, key, options) => `<div class="lib-field"><label>${label}</label><select data-filter="${key}">${options}</select></div>`;
      return `<div class="lib-panel-body">
        ${field('播放状态', 'status', status)}
        <div class="lib-field"><label>收藏</label><button type="button" class="lib-switch${filters.fav ? ' on' : ''}" data-toggle-filter="fav" role="switch" aria-checked="${filters.fav}"><span></span></button></div>
        ${field('类型', 'type', optionsHtml(types, filters.type, (v) => UI.typeLabel(v) || v))}
        ${field('媒体信息', 'res', optionsHtml(['4k', '1080', '720', 'sd'], filters.res, (v) => ({ '4k': '4K', '1080': '1080p', '720': '720p', sd: 'SD' }[v] || v)))}
        ${field('类型标签', 'genre', optionsHtml(collect('genres'), filters.genre))}
        ${field('标签', 'tag', optionsHtml(collect('tags'), filters.tag))}
        ${field('工作室', 'studio', optionsHtml(collect('studios'), filters.studio))}
        ${field('分级', 'mpaa', optionsHtml(collect('mpaa'), filters.mpaa))}
        ${field('年份', 'year', optionsHtml(years, filters.year))}
        ${field('排序', 'sort', plainOptionsHtml(['added', 'title', 'year', 'rating'], sort, (v) => ({ added: '加入日期', title: '名称', year: '年份', rating: '评分' }[v] || v)))}
        ${field('排序方向', 'sortDir', `<option value="asc"${sortDir === 'asc' ? ' selected' : ''}>正序</option><option value="desc"${sortDir === 'desc' ? ' selected' : ''}>倒序</option>`)}
        <div class="lib-panel-actions"><button type="button" class="btn ghost" data-reset>重置</button><button type="button" class="btn primary" data-close>完成</button></div>
      </div>`;
    }

    function settingsPanelHtml() {
      const field = (label, key, options, hint) => `<div class="lib-field"><label>${label}</label><div><select data-pref="${key}">${options}</select>${hint ? `<div class="lib-field-hint">${hint}</div>` : ''}</div></div>`;
      const display = LIB_DISPLAY_FIELDS.map(([key, label]) => `<div class="lib-field lib-display-field"><label>${label}</label><button type="button" class="lib-switch${prefs.display[key] ? ' on' : ''}" data-display="${key}" role="switch" aria-checked="${prefs.display[key]}"><span></span></button></div>`).join('');
      return `<div class="lib-panel-body">
        ${field('视图', 'view', `<option value="poster"${prefs.view === 'poster' ? ' selected' : ''}>主图</option><option value="landscape"${prefs.view === 'landscape' ? ' selected' : ''}>横图</option><option value="list"${prefs.view === 'list' ? ' selected' : ''}>列表</option>`)}
        ${field('图像大小', 'size', `<option value="small"${prefs.size === 'small' ? ' selected' : ''}>小</option><option value="default"${prefs.size === 'default' ? ' selected' : ''}>默认</option><option value="large"${prefs.size === 'large' ? ' selected' : ''}>大</option>`, '设置图像网格的首选尺寸。')}
        <div class="lib-field"><label>将项目分组到文件夹</label><button type="button" class="lib-switch${prefs.groupFolders ? ' on' : ''}" data-pref-toggle="groupFolders" role="switch" aria-checked="${prefs.groupFolders}"><span></span></button></div>
        <h3 class="lib-panel-subtitle">显示字段</h3>
        <div class="lib-display-grid">${display}</div>
        <div class="lib-panel-actions"><button type="button" class="btn primary" data-close>完成</button></div>
      </div>`;
    }

    function closePanel() {
      if (!panelEl) return;
      const keyHandler = panelEl._keyHandler;
      if (keyHandler) document.removeEventListener('keydown', keyHandler);
      panelEl.remove();
      panelEl = null;
      document.body.style.overflow = panelPrevOverflow || '';
    }

    function openPanel(kind) {
      closePanel();
      const isFilter = kind === 'filter';
      const mask = document.createElement('div');
      mask.className = 'lib-panel-mask';
      mask.innerHTML = `<section class="lib-panel" role="dialog" aria-modal="true" aria-label="${isFilter ? '筛选' : '设置'}">
        <div class="lib-panel-head"><button type="button" class="lib-panel-close" data-close title="关闭">${UI.icon('close')}</button><h2>${isFilter ? '筛选' : '设置'}</h2></div>
        ${isFilter ? filterPanelHtml() : settingsPanelHtml()}
      </section>`;
      document.body.appendChild(mask);
      panelEl = mask;
      panelPrevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      const keyHandler = (e) => { if (e.key === 'Escape') closePanel(); };
      mask._keyHandler = keyHandler;
      document.addEventListener('keydown', keyHandler);
      mask.addEventListener('click', (e) => {
        if (e.target === mask || e.target.closest('[data-close]')) { closePanel(); return; }
        const reset = e.target.closest('[data-reset]');
        if (reset) {
          Object.assign(filters, { status: 'all', fav: false, type: '', year: '', genre: '', tag: '', studio: '', mpaa: '', res: '' });
          sort = 'added';
          sortDir = 'desc';
          page = 1;
          closePanel();
          openPanel('filter');
          renderAll();
          return;
        }
        const toggleFilter = e.target.closest('[data-toggle-filter]');
        if (toggleFilter) {
          const key = toggleFilter.dataset.toggleFilter;
          filters[key] = !filters[key];
          page = 1;
          saveView(0);
          toggleFilter.classList.toggle('on', !!filters[key]);
          toggleFilter.setAttribute('aria-checked', String(!!filters[key]));
          renderAll();
          return;
        }
        const prefToggle = e.target.closest('[data-pref-toggle]');
        if (prefToggle) {
          const key = prefToggle.dataset.prefToggle;
          prefs[key] = !prefs[key];
          prefToggle.classList.toggle('on', !!prefs[key]);
          prefToggle.setAttribute('aria-checked', String(!!prefs[key]));
          saveLibPrefs(libId, prefs);
          renderAll();
          return;
        }
        const displayToggle = e.target.closest('[data-display]');
        if (displayToggle) {
          const key = displayToggle.dataset.display;
          prefs.display[key] = !prefs.display[key];
          displayToggle.classList.toggle('on', !!prefs.display[key]);
          displayToggle.setAttribute('aria-checked', String(!!prefs.display[key]));
          saveLibPrefs(libId, prefs);
          renderAll();
        }
      });
      mask.querySelectorAll('[data-filter]').forEach((sel) => {
        sel.onchange = () => {
          if (sel.dataset.filter === 'sort') {
            sort = sel.value;
            sortDir = sortDefaultDir(sort);
            const dirSel = mask.querySelector('[data-filter="sortDir"]');
            if (dirSel) dirSel.value = sortDir;
          }
          else if (sel.dataset.filter === 'sortDir') { sortDir = sel.value === 'asc' ? 'asc' : 'desc'; }
          else filters[sel.dataset.filter] = sel.value;
          page = 1;
          saveView(0);
          renderAll();
          syncSortDirBtn();
        };
      });
      mask.querySelectorAll('[data-pref]').forEach((sel) => {
        sel.onchange = () => {
          prefs[sel.dataset.pref] = sel.value;
          saveLibPrefs(libId, prefs);
          renderAll();
        };
      });
    }

    function renderChips() {
      const chips = $('#lib-chips', main);
      if (!chips) return;
      if (tab !== 'genres' && tab !== 'tags') { chips.hidden = true; chips.innerHTML = ''; return; }
      const key = tab === 'genres' ? 'genres' : 'tags';
      const active = tab === 'genres' ? filters.genre : filters.tag;
      const counts = new Map();
      for (const it of items) for (const v of (it[key] || [])) counts.set(v, (counts.get(v) || 0) + 1);
      const values = [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'zh-CN'));
      chips.hidden = false;
      chips.innerHTML = `<span class="lib-chips-label">${tab === 'genres' ? '类型' : '标签'}</span>` + (values.length
        ? values.map(([v, n]) => `<button type="button" class="lib-chip${active === v ? ' active' : ''}" data-chip="${UI.esc(v)}">${UI.esc(v)}<em>${n}</em></button>`).join('')
        : '<span class="lib-hint">这个库里还没有可用的' + (tab === 'genres' ? '类型' : '标签') + '</span>');
      chips.querySelectorAll('[data-chip]').forEach((btn) => {
        btn.onclick = () => {
          const v = btn.dataset.chip;
          if (tab === 'genres') filters.genre = filters.genre === v ? '' : v;
          else filters.tag = filters.tag === v ? '' : v;
          page = 1;
          saveView(0);
          renderAll();
        };
      });
    }

    function pageCountFor(count) {
      return Math.max(1, Math.ceil(count / pageSize));
    }

    function pageNumbers(current, totalPages) {
      if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
      const picked = new Set([1, totalPages, current - 1, current, current + 1]);
      if (current <= 4) for (const n of [2, 3, 4, 5]) picked.add(n);
      if (current >= totalPages - 3) for (let n = totalPages - 4; n < totalPages; n++) picked.add(n);
      const nums = [...picked].filter((n) => n >= 1 && n <= totalPages).sort((a, b) => a - b);
      const out = [];
      let prev = 0;
      for (const n of nums) {
        if (prev && n - prev > 1) out.push('...');
        out.push(n);
        prev = n;
      }
      return out;
    }

    function pagerHtml(count) {
      if (!count) return '';
      const totalPages = pageCountFor(count);
      const start = (page - 1) * pageSize + 1;
      const end = Math.min(count, page * pageSize);
      const numbers = pageNumbers(page, totalPages).map((n) => n === '...'
        ? '<span class="lib-page-gap" aria-hidden="true">…</span>'
        : `<button type="button" class="lib-page-btn${n === page ? ' active' : ''}" data-page="${n}"${n === page ? ' aria-current="page"' : ''}>${n}</button>`).join('');
      return `<nav class="lib-pager" aria-label="媒体库分页">
        <span class="lib-pager-summary">第 ${page} / ${totalPages} 页 · ${start}-${end} / ${count} 项</span>
        <div class="lib-pager-btns">
          <button type="button" class="lib-page-btn" data-page="1"${page === 1 ? ' disabled' : ''}>首页</button>
          <button type="button" class="lib-page-btn" data-page="${page - 1}"${page === 1 ? ' disabled' : ''}>上一页</button>
          ${numbers}
          <button type="button" class="lib-page-btn" data-page="${page + 1}"${page === totalPages ? ' disabled' : ''}>下一页</button>
          <button type="button" class="lib-page-btn" data-page="${totalPages}"${page === totalPages ? ' disabled' : ''}>末页</button>
        </div>
      </nav>`;
    }

    function renderPager(count) {
      const hosts = $$('.lib-pager-host', main);
      for (const host of hosts) host.innerHTML = pagerHtml(count);
      for (const host of hosts) {
        host.querySelectorAll('[data-page]').forEach((btn) => {
          btn.onclick = () => goPage(Number(btn.dataset.page));
        });
      }
    }

    function goPage(nextPage) {
      const count = currentVisible().length;
      const target = Math.max(1, Math.min(pageCountFor(count), Number(nextPage) || 1));
      if (target === page) return;
      page = target;
      saveView(0);
      renderAll();
      const head = $('.lib-page-head', main);
      if (head) head.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }

    function imgUrl(id, w) {
      if (!id) return '';
      return API.withToken(`/api/img/${encodeURIComponent(id)}/poster?w=${Number(w) || 300}`);
    }

    function musicSongListHtml(rows, fullList) {
      return `<div class="lib-song-list">
        <div class="lib-song-head"><span>#</span><span>歌曲</span><span>专辑</span><span>时长</span></div>
        ${rows.map((t, i) => {
          const idx = fullList.findIndex((x) => x.id === t.id);
          return `<button type="button" class="lib-song-row" data-song="${UI.esc(t.id)}" data-at="${idx >= 0 ? idx : i}">
            <span class="lib-song-no">${t.trackNumber || i + 1}</span>
            <span class="lib-song-main"><span class="lib-song-title">${UI.esc(t.title || '未知歌曲')}${t.hasLyrics ? '<em class="lib-song-lrc">歌词</em>' : ''}</span><span class="lib-song-artist">${UI.esc(t.artist || t.albumArtist || '未知歌手')}</span></span>
            <span class="lib-song-album">${UI.esc(t.album || '')}</span>
            <span class="lib-song-dur">${t.durationSeconds ? UI.fmtDuration(t.durationSeconds) : ''}</span>
          </button>`;
        }).join('')}
      </div>`;
    }

    function musicArtistGridHtml(rows) {
      return `<div class="music-artist-grid">${rows.map((a) => `
        <button type="button" class="music-artist-card" data-artist="${UI.esc(a.name)}">
          <span class="music-artist-avatar">${a.coverId ? `<img loading="lazy" src="${UI.esc(imgUrl(a.coverId, 300))}" alt="">` : UI.icon('music')}</span>
          <span class="music-artist-name">${UI.esc(a.name)}</span>
          <span class="music-artist-meta">${a.trackCount} 首 · ${a.albumCount} 张专辑</span>
        </button>`).join('')}</div>`;
    }

    function renderAll() {
      const folderMode = tab === 'folders' || prefs.groupFolders;
      if (!folderMode) folderOpen = '';
      const list = currentVisible();
      const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
      if (page > totalPages) page = totalPages;
      if (page < 1) page = 1;
      const pageStart = (page - 1) * pageSize;
      const pageItems = list.slice(pageStart, pageStart + pageSize);
      const tabs = $('#lib-tabs', main);
      if (tabs) tabs.innerHTML = tabsHtml();
      if (tabs) tabs.querySelectorAll('[data-tab]').forEach((btn) => {
        btn.onclick = async () => {
          tab = btn.dataset.tab;
          folderOpen = '';
          anchorId = '';
          page = 1;
          if (tab !== 'genres') filters.genre = '';
          if (tab !== 'tags') filters.tag = '';
          if (isMusic && tab === 'songs' && sort === 'added') { sort = 'title'; sortDir = 'asc'; }
          if (isMusic && tab === 'songs') await ensureTracks().catch((e) => UI.toast(e.message, true));
          if (isMusic && tab === 'artists') await ensureArtists().catch((e) => UI.toast(e.message, true));
          saveView(0);
          renderAll();
        };
      });
      renderChips();
      renderFolderCrumb();
      const grid = $('#lib-grid', main);
      if (!grid) return;
      const isArtistTab = isMusic && tab === 'artists';
      const isSongTab = isMusic && tab === 'songs';
      const groups = folderMode && !folderOpen ? folderGroups(list) : [];
      const count = $('#lib-count', main);
      const sortControl = $('#lib-sort', main);
      if (sortControl) sortControl.value = sort;
      syncSortDirBtn();
      const narrowed = tab !== 'all' || !!folderOpen || filterActiveCount() > 0;
      if (count) {
        if (isArtistTab) {
          count.textContent = `共 ${artistRows.length} 位歌手`;
        } else if (isSongTab) {
          count.textContent = filterActiveCount() > 0
            ? `筛选 ${list.length} 首 / 共 ${tracksTotal} 首歌曲`
            : `共 ${tracksTotal} 首歌曲`;
        } else if (folderMode && !folderOpen) {
          count.textContent = filterActiveCount() > 0
            ? `筛选 ${list.length} 项 / ${groups.length} 个文件夹`
            : `共 ${total} 项 · ${groups.length} 个文件夹`;
        } else if (folderOpen) {
          count.textContent = `文件夹 · ${list.length} 项`;
        } else {
          count.textContent = narrowed ? `筛选 ${list.length} 项 / 共 ${total} 项` : `共 ${total} 项`;
        }
      }
      const filterBtn = $('#lib-filter', main);
      if (filterBtn) {
        filterBtn.classList.toggle('active', filterActiveCount() > 0);
        filterBtn.title = filterActiveCount() ? `筛选（已启用 ${filterActiveCount()} 项）` : '筛选';
      }
      const playBtn = $('#lib-play', main);
      const randomBtn = $('#lib-random', main);
      if (playBtn) playBtn.disabled = !list.length;
      if (randomBtn) randomBtn.disabled = !list.length;
      const musicPlayBtns = ['#music-play-order', '#music-play-reverse', '#music-play-shuffle'].map((sel) => $(sel, main)).filter(Boolean);
      for (const btn of musicPlayBtns) btn.disabled = isArtistTab || !(tracksTotal || trackItems.length || list.length);
      if (isArtistTab) {
        grid.dataset.sig = 'artists';
        grid.innerHTML = artistRows.length
          ? musicArtistGridHtml(artistRows)
          : UI.empty('还没有识别到歌手，先扫描音乐库试试', 'music');
        grid.querySelectorAll('[data-artist]').forEach((card) => {
          card.onclick = () => go(`#/artist/${encodeURIComponent(card.dataset.artist)}?lib=${encodeURIComponent(libId)}`);
        });
        renderPager(0);
        return;
      }
      const gridOpts = { view: prefs.view, size: prefs.size, display: prefs.display, badge: false };
      if (folderMode && !folderOpen) {
        const sig = JSON.stringify({ tab, folderMode, folderOpen, sort, filters, prefs, ids: groups.map((x) => x.name) });
        if (grid.dataset.sig === sig) { renderPager(0); return; }
        grid.dataset.sig = sig;
        grid.innerHTML = groups.length
          ? `<div class="lib-folder-grid">${groups.map(folderTileHtml).join('')}</div>`
          : UI.empty(narrowed ? '没有符合筛选条件的文件夹' : '这个库里还没有识别到文件夹', iconForLib(lib.type));
        grid.querySelectorAll('[data-folder]').forEach((tile) => {
          tile.onclick = () => {
            folderOpen = tile.dataset.folder || '';
            anchorId = '';
            page = 1;
            saveView(0);
            renderAll();
            window.scrollTo({ top: 0, behavior: 'smooth' });
          };
        });
        renderPager(0);
        return;
      }
      const sig = JSON.stringify({ tab, folderMode, folderOpen, sort, sortDir, filters, prefs, page, pageSize, ids: pageItems.map((x) => x.id) });
      if (grid.dataset.sig !== sig) {
        grid.dataset.sig = sig;
        if (!list.length) {
          grid.innerHTML = UI.empty(narrowed ? '没有符合筛选条件的内容' : (isSongTab ? '音乐库里还没有歌曲' : '这个库里还没有识别到内容'), isSongTab ? 'music' : iconForLib(lib.type));
        } else if (isSongTab) {
          grid.innerHTML = musicSongListHtml(pageItems, list);
          grid.querySelectorAll('[data-song]').forEach((row) => {
            row.onclick = () => {
              const at = Number(row.dataset.at) || 0;
              const song = list[at];
              if (song) {
                rememberItem(song.id);
                playTrack(song, list, at);
              }
            };
          });
        } else {
          grid.innerHTML = UI.grid(pageItems, gridOpts);
        }
        if (!isSongTab) UI.bindCards(grid, (id) => {
          const item = pageItems.find((x) => x.id === id);
          if (!item) return;
          rememberItem(item.id);
          if (item.type === 'photo') { openPhotoViewer(pageItems, id); return; }
          if (item.type === 'homevideo') { playOrDetail(item); return; }
          go('#/item/' + encodeURIComponent(id));
        });
      }
      renderPager(list.length);
    }

    const sortOptions = `<option value="added">加入日期</option><option value="title">名称</option><option value="year">年份</option><option value="rating">评分</option>`;
    const pageSizeOptions = LIB_PAGE_SIZES.map((n) => `<option value="${n}"${n === pageSize ? ' selected' : ''}>${n}</option>`).join('');
    main.innerHTML = `<div class="page lib-page">
      <div class="section-head lib-page-head"><div><div class="section-title">${UI.esc(lib.name)}</div><div class="section-sub">${UI.esc(libKindText)} · ${total} 项</div></div></div>
      <nav class="lib-tabs" id="lib-tabs" role="tablist">${tabsHtml()}</nav>
      <div class="lib-toolbar">
        <span class="lib-count" id="lib-count">共 ${total} 项</span>
        ${isMusic ? `
        <button type="button" class="lib-btn primary" id="music-play-order" title="按歌曲名称正序播放全部歌曲">${UI.icon('sortAsc')}顺序播放</button>
        <button type="button" class="lib-btn" id="music-play-reverse" title="按歌曲名称倒序播放全部歌曲">${UI.icon('sortDesc')}倒序播放</button>
        <button type="button" class="lib-btn" id="music-play-shuffle" title="随机播放全部歌曲">${UI.icon('shuffle')}随机播放</button>
        <button type="button" class="lib-btn" id="music-scrape" title="刮削缺失的音乐信息并补充歌词">${UI.icon('refresh')}刮削</button>
        ` : `
        <button type="button" class="lib-btn primary" id="lib-play" title="播放当前列表第一项">${UI.icon('play')}播放</button>
        <button type="button" class="lib-btn" id="lib-random" title="随机播放当前筛选结果">${UI.icon('shuffle')}随机播放</button>
        `}
        <label class="lib-sort">${UI.icon('sort')}<select id="lib-sort" aria-label="排序">${sortOptions}</select></label>
        <button type="button" class="lib-icon-btn lib-sort-dir" id="lib-sort-dir"></button>
        <label class="lib-page-size" title="每页显示数量">每页<select id="lib-page-size" aria-label="每页数量">${pageSizeOptions}</select></label>
        <button type="button" class="lib-icon-btn" id="lib-filter" title="筛选">${UI.icon('filter')}</button>
        <button type="button" class="lib-icon-btn" id="lib-settings" title="设置">${UI.icon('settings')}</button>
        <button type="button" class="lib-icon-btn" id="lib-more" title="更多">${UI.icon('more')}</button>
      </div>
      <div class="lib-chips" id="lib-chips" hidden></div>
      <div class="lib-folder-crumb" id="lib-folder-crumb" hidden></div>
      <div id="lib-pager-top" class="lib-pager-host"></div>
      <div id="lib-grid"></div>
      <div id="lib-pager-bottom" class="lib-pager-host"></div>
      <div class="lib-limit-hint" id="lib-limit-hint"></div>
    </div>`;
    const sortSel = $('#lib-sort', main);
    sortSel.value = sort;
    sortSel.onchange = () => {
      sort = sortSel.value;
      sortDir = sortDefaultDir(sort);
      anchorId = '';
      page = 1;
      saveView(0);
      renderAll();
      syncSortDirBtn();
    };
    syncSortDirBtn();
    $('#lib-sort-dir', main).onclick = () => {
      sortDir = sortDir === 'desc' ? 'asc' : 'desc';
      anchorId = '';
      page = 1;
      saveView(0);
      renderAll();
      syncSortDirBtn();
    };
    const pageSizeSel = $('#lib-page-size', main);
    pageSizeSel.value = String(pageSize);
    pageSizeSel.onchange = () => {
      pageSize = normalizeLibPageSize(pageSizeSel.value);
      pageSizeSel.value = String(pageSize);
      prefs.pageSize = pageSize;
      saveLibPrefs(libId, prefs);
      page = 1;
      anchorId = '';
      saveView(0);
      renderAll();
      updateLimitHint();
      const head = $('.lib-page-head', main);
      if (head) head.scrollIntoView({ block: 'start', behavior: 'smooth' });
    };
    const libPlay = $('#lib-play', main);
    if (libPlay) libPlay.onclick = () => {
      const list = currentVisible();
      if (!list.length) return;
      State.noResume = false;
      rememberItem(list[0].id);
      playOrDetail(list[0]);
    };
    const libRandom = $('#lib-random', main);
    if (libRandom) libRandom.onclick = () => {
      const list = currentVisible();
      if (!list.length) return;
      const pick = list[Math.floor(Math.random() * list.length)];
      State.noResume = false;
      rememberItem(pick.id);
      playOrDetail(pick);
    };
    const musicOrder = $('#music-play-order', main);
    if (musicOrder) musicOrder.onclick = () => playAllMusic('asc').catch((e) => UI.toast(e.message, true));
    const musicReverse = $('#music-play-reverse', main);
    if (musicReverse) musicReverse.onclick = () => playAllMusic('desc').catch((e) => UI.toast(e.message, true));
    const musicShuffle = $('#music-play-shuffle', main);
    if (musicShuffle) musicShuffle.onclick = () => playAllMusic('random').catch((e) => UI.toast(e.message, true));
    const musicScrapeBtn = $('#music-scrape', main);
    if (musicScrapeBtn) musicScrapeBtn.onclick = async () => {
      musicScrapeBtn.disabled = true;
      try {
        const r = await API.musicScrape({ libId, force: false });
        const running = r && r.status && r.status.running;
        UI.toast(running ? '已开始刮削缺失的音乐信息，完成后会自动补齐歌词' : '音乐信息已是最新');
        if (running) {
          const timer = setInterval(async () => {
            if (!document.body.contains(musicScrapeBtn)) { clearInterval(timer); return; }
            try {
              const st = await API.musicScrapeStatus(libId);
              const s = st && st.scrape;
              if (s && !s.running) {
                clearInterval(timer);
                musicScrapeBtn.disabled = false;
                UI.toast(`音乐刮削完成：更新 ${s.matched || 0}，跳过 ${s.skipped || 0}，失败 ${s.failed || 0}`);
                renderAll();
              }
            } catch { /* 下个周期再试 */ }
          }, 3000);
        } else {
          musicScrapeBtn.disabled = false;
        }
      } catch (e) {
        musicScrapeBtn.disabled = false;
        UI.toast(e.message, true);
      }
    };
    $('#lib-filter', main).onclick = () => openPanel('filter');
    $('#lib-settings', main).onclick = () => openPanel('settings');
    $('#lib-more', main).onclick = (e) => showLibraryMenu(lib.id, lib.name, e);
    function updateLimitHint() {
      const el = $('#lib-limit-hint', main);
      if (!el) return;
      if (isMusic) { el.textContent = ''; return; }
      if (total <= items.length) { el.textContent = ''; return; }
      el.innerHTML = `已加载 ${items.length} / ${total} 项（筛选和翻页作用于已加载条目） <button type="button" class="btn ghost" id="lib-load-more">加载更多</button>`;
      const more = $('#lib-load-more', el);
      if (more) more.onclick = async () => {
        more.disabled = true;
        try {
          const data = await API.items({ lib: libId, type: mainType, sort: 'added', limit: LIB_PAGE_SIZE, offset: items.length, compact: 1 });
          const add = data.items || [];
          if (add.length) items = items.concat(add);
          total = Number(data.total) || total;
        } catch { /* 保留已加载内容 */ }
        updateLimitHint();
        renderAll();
      };
    }
    updateLimitHint();
    main.oncontextmenu = (e) => {
      if (e.target.closest('.card') || e.target.closest('.lib-toolbar') || e.target.closest('.lib-tabs')) return;
      e.preventDefault();
      showLibraryMenu(lib.id, lib.name, e);
    };
    const refresh = async () => {
      const d = await fetchLibraryItems(libId, mainType);
      items = d.items || [];
      total = Number(d.total) || items.length;
      const genres = new Set(collect('genres'));
      const tags = new Set(collect('tags'));
      const studios = new Set(collect('studios'));
      const years = new Set(collect('year').map(String));
      if (filters.genre && !genres.has(filters.genre)) filters.genre = '';
      if (filters.tag && !tags.has(filters.tag)) filters.tag = '';
      if (filters.studio && !studios.has(filters.studio)) filters.studio = '';
      if (filters.year && !years.has(filters.year)) filters.year = '';
      updateLimitHint();
      const sub = $('.lib-page-head .section-sub', main);
      if (sub) sub.textContent = `${libKindText} · ${total} 项`;
      renderAll();
      return d;
    };
    if (isMusic && tab === 'songs' && sort === 'added') { sort = 'title'; sortDir = 'asc'; }
    if (isMusic && tab === 'songs') await ensureTracks().catch((e) => UI.toast(e.message, true));
    if (isMusic && tab === 'artists') await ensureArtists().catch((e) => UI.toast(e.message, true));
    renderAll();
    const findLibCard = (id) => id ? $$('#lib-grid .card[data-id]').find((el) => el.dataset.id === id) || null : null;
    const restoreViewPosition = async () => {
      if (viewReady) return;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const card = findLibCard(anchorId);
      window.scrollTo(0, restoreScrollY || 0);
      if (card && !isInViewport(card)) card.scrollIntoView({ block: 'center' });
      viewReady = true;
      anchorId = '';
      restoreScrollY = 0;
    };
    let libScrollTick = 0;
    const onLibScroll = () => {
      if (libScrollTick) return;
      libScrollTick = requestAnimationFrame(() => { libScrollTick = 0; saveView(); });
    };
    window.addEventListener('scroll', onLibScroll, { passive: true });
    State.pageCleanup = () => {
      saveView();
      window.removeEventListener('scroll', onLibScroll);
    };
    await restoreViewPosition();
    startLibraryPolling(libId, refresh);
  }

  // ---------- 收藏 ----------

  async function pageFavorites(main) {
    main.innerHTML = '<div class="page"><div class="section-head"><div class="section-title">我的收藏</div><div class="section-sub">加载中...</div></div><div class="grid">' + Array.from({ length: 8 }).map(() => '<div class="skeleton" style="aspect-ratio:2/3"></div>').join('') + '</div></div>';
    let data;
    try {
      const r = await API.favorites();
      State.favorites = new Set(r.ids || (r.items || []).map((x) => x.id));
      State.favoritesLoaded = true;
      State.favoriteCount = Number.isFinite(Number(r.total)) ? Number(r.total) : State.favorites.size;
      updateFavoriteCount(State.favoriteCount);
      data = r;
    } catch (e) {
      main.innerHTML = `<div class="page">${UI.empty('收藏加载失败：' + UI.esc(e.message), 'heart')}</div>`;
      return;
    }
    if (!State.route.startsWith('/favorites')) return;
    const items = data.items || [];
    const total = Number.isFinite(Number(data.total)) ? Number(data.total) : items.length;
    main.innerHTML = `<div class="page favorites-page">
      <div class="section-head"><div class="section-title">我的收藏</div><div class="section-sub">${total ? '共 ' + total + ' 项' : '还没有收藏内容'}</div></div>
      ${items.length ? `<div class="fav-hint">${UI.icon('heart')}<span>按收藏时间从新到旧排列；在详情页或影片右键菜单可以随时取消收藏。${total > items.length ? ' 当前显示最近 ' + items.length + ' 项。' : ''}</span></div>${UI.grid(items)}` : UI.empty('还没有收藏。打开喜欢的影片或剧集，点详情页的心形按钮即可收藏。', 'heart')}
    </div>`;
    if (items.length) UI.bindCards($('#main .grid'), (id) => go('#/item/' + encodeURIComponent(id)));
  }

  /** 媒体库页只在“本库正在扫描”时增量刷新；扫描结束后刷新一次就停，不再定时重建页面 */
  // ---------- 家庭视频与照片 ----------

  function homeDateValue(item) {
    const t = Number(item.takenAt || item.addedAt || 0);
    return t > 0 ? t : 0;
  }

  function homeDayKey(item) {
    const t = homeDateValue(item);
    if (!t) return 'unknown';
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function homeDayLabel(key) {
    if (key === 'unknown') return '未知日期';
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
  }

  function homeItemMeta(item) {
    const parts = [];
    const t = homeDateValue(item);
    if (t) parts.push(new Date(t).toLocaleDateString('zh-CN'));
    if (item.folderName) parts.push(item.folderName);
    return parts.join(' · ');
  }

  let photoViewerItems = [];
  let photoViewerIndex = 0;
  let photoViewerOverflow = '';
  let photoViewerZoom = 1;
  let photoViewerRotate = 0;
  let photoViewerX = 0;
  let photoViewerY = 0;
  let photoViewerSlideTimer = null;
  let photoViewerPointers = new Map();
  let photoViewerPinch = null;
  let photoViewerPan = null;
  let photoViewerLastTap = 0;
  let photoViewerLastTapX = 0;
  let photoViewerLastTapY = 0;
  let photoViewerReturn = null;

  function photoViewerApply() {
    const el = $('#photo-viewer');
    if (!el) return;
    const img = el.querySelector('.pv-img');
    if (!img) return;
    img.style.transform = `translate3d(${photoViewerX}px, ${photoViewerY}px, 0) scale(${photoViewerZoom}) rotate(${photoViewerRotate}deg)`;
    img.classList.toggle('zoomed', photoViewerZoom > 1.01);
    const label = el.querySelector('[data-pv-zoomval]');
    if (label) label.textContent = Math.round(photoViewerZoom * 100) + '%';
    const out = el.querySelector('[data-pv-zoomout]');
    const inBtn = el.querySelector('[data-pv-zoomin]');
    if (out) out.disabled = photoViewerZoom <= 1.001;
    if (inBtn) inBtn.disabled = photoViewerZoom >= 5.999;
  }

  function photoViewerReset() {
    photoViewerZoom = 1;
    photoViewerRotate = 0;
    photoViewerX = 0;
    photoViewerY = 0;
    photoViewerPointers = new Map();
    photoViewerPinch = null;
    photoViewerPan = null;
    photoViewerLastTap = 0;
    const el = $('#photo-viewer');
    if (el) el.classList.remove('gesturing');
    photoViewerApply();
  }

  function photoViewerZoomBy(delta) {
    photoViewerZoom = Math.max(1, Math.min(6, photoViewerZoom + delta));
    if (photoViewerZoom === 1) { photoViewerX = 0; photoViewerY = 0; }
    photoViewerApply();
  }

  function photoViewerSetPlaying(on) {
    clearInterval(photoViewerSlideTimer);
    photoViewerSlideTimer = null;
    if (on) {
      photoViewerSlideTimer = setInterval(() => {
        if (!$('#photo-viewer') || $('#photo-viewer').hidden) return photoViewerSetPlaying(false);
        photoViewerStep(1);
      }, 4200);
    }
    const btn = $('#photo-viewer [data-pv-play]');
    if (btn) {
      btn.innerHTML = on ? UI.icon('pause') : UI.icon('play');
      btn.title = on ? '暂停幻灯片' : '播放幻灯片';
      btn.classList.toggle('on', on);
    }
  }

  function photoViewerDownload() {
    const item = photoViewerItems[photoViewerIndex];
    if (!item) return;
    const a = document.createElement('a');
    a.href = API.download(item);
    a.download = item.originalName || item.title || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function photoViewerMore(e) {
    e.stopPropagation();
    const item = photoViewerItems[photoViewerIndex];
    UI.contextMenu(e, [
      { key: 'download', label: '下载原图', icon: 'download', action: photoViewerDownload },
      { key: 'zoomin', label: '放大', icon: 'zoomIn', action: () => photoViewerZoomBy(0.5) },
      { key: 'zoomout', label: '缩小', icon: 'zoomOut', action: () => photoViewerZoomBy(-0.5) },
      { key: 'rotate', label: '旋转 90°', icon: 'rotate', action: () => { photoViewerRotate = (photoViewerRotate + 90) % 360; photoViewerApply(); } },
      { key: 'actual', label: '适应屏幕', icon: 'image', action: photoViewerReset },
      { sep: true },
      { key: 'slideshow', label: photoViewerSlideTimer ? '暂停幻灯片' : '播放幻灯片', icon: 'slideshow', action: () => photoViewerSetPlaying(!photoViewerSlideTimer) },
      { key: 'full', label: '全屏', icon: 'fullscreen', action: () => { const el = $('#photo-viewer'); if (el && !document.fullscreenElement) el.requestFullscreen && el.requestFullscreen(); else if (document.exitFullscreen) document.exitFullscreen(); } },
      { key: 'info', label: item ? `${item.title || ''} · ${homeItemMeta(item)}` : '', disabled: true },
    ].filter(Boolean));
  }

  function ensurePhotoViewer() {
    let el = $('#photo-viewer');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'photo-viewer';
    el.className = 'photo-viewer';
    el.hidden = true;
    el.innerHTML = `<div class="pv-topbar">
        <button class="pv-close" data-pv-close title="关闭（Esc）" aria-label="关闭">${UI.icon('close')}</button>
        <div class="pv-topmeta"><span class="pv-title"></span><span class="pv-count"></span></div>
        <div class="pv-zoomctl" role="group" aria-label="图片缩放">
          <button class="pv-tool" data-pv-zoomout title="缩小（-）" aria-label="缩小">${UI.icon('zoomOut')}</button>
          <span class="pv-zoomval" data-pv-zoomval>100%</span>
          <button class="pv-tool" data-pv-zoomin title="放大（+）" aria-label="放大">${UI.icon('zoomIn')}</button>
        </div>
        <button class="pv-more" data-pv-more title="更多" aria-label="更多">${UI.icon('more')}</button>
      </div>
      <button class="pv-nav pv-prev" data-pv-prev title="上一张（←）" aria-label="上一张">${UI.icon('back')}</button>
      <button class="pv-nav pv-next" data-pv-next title="下一张（→）" aria-label="下一张">${UI.icon('chevronRight')}</button>
      <div class="pv-stage"><div class="pv-frame"><img class="pv-img" alt="" draggable="false"></div></div>
      <div class="pv-bottom">
        <div class="pv-caption"><div class="pv-meta"></div></div>
        <button class="pv-play" data-pv-play title="播放幻灯片">${UI.icon('play')}</button>
        <div class="pv-strip" data-pv-strip></div>
      </div>`;
    document.body.appendChild(el);
    el.querySelector('[data-pv-close]').onclick = closePhotoViewer;
    el.querySelector('[data-pv-prev]').onclick = () => photoViewerStep(-1);
    el.querySelector('[data-pv-next]').onclick = () => photoViewerStep(1);
    el.querySelector('[data-pv-more]').onclick = photoViewerMore;
    el.querySelector('[data-pv-zoomout]').onclick = () => photoViewerZoomBy(-0.25);
    el.querySelector('[data-pv-zoomin]').onclick = () => photoViewerZoomBy(0.25);
    el.querySelector('[data-pv-play]').onclick = () => photoViewerSetPlaying(!photoViewerSlideTimer);
    el.querySelector('[data-pv-strip]').onclick = (e) => {
      const thumb = e.target.closest('[data-pv-index]');
      if (!thumb) return;
      photoViewerIndex = Number(thumb.dataset.pvIndex) || 0;
      photoViewerReset();
      photoViewerShow();
    };
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target.classList.contains('pv-stage') || e.target.classList.contains('pv-frame')) closePhotoViewer();
    });

    const stage = el.querySelector('.pv-stage');
    ['gesturestart', 'gesturechange'].forEach((type) => {
      stage.addEventListener(type, (e) => e.preventDefault(), { passive: false });
    });
    stage.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        photoViewerZoomBy(e.deltaY > 0 ? -0.25 : 0.25);
        return;
      }
      if (Math.abs(e.deltaY) < 2) return;
      e.preventDefault();
      photoViewerStep(e.deltaY > 0 ? 1 : -1);
    }, { passive: false });

    stage.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.pv-nav')) return;
      try { stage.setPointerCapture(e.pointerId); } catch { /* 某些浏览器不支持 */ }
      photoViewerPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (photoViewerPointers.size === 1) {
        photoViewerPan = { x0: e.clientX, y0: e.clientY, px: photoViewerX, py: photoViewerY, moved: false, t0: Date.now() };
      } else if (photoViewerPointers.size === 2) {
        const [a, b] = [...photoViewerPointers.values()];
        photoViewerPinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: photoViewerZoom };
        photoViewerPan = null;
        el.classList.add('gesturing');
      }
    });
    stage.addEventListener('pointermove', (e) => {
      const p = photoViewerPointers.get(e.pointerId);
      if (!p) return;
      p.x = e.clientX; p.y = e.clientY;
      if (photoViewerPointers.size === 2 && photoViewerPinch) {
        const [a, b] = [...photoViewerPointers.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        photoViewerZoom = Math.max(1, Math.min(6, photoViewerPinch.zoom * (dist / Math.max(1, photoViewerPinch.dist))));
        if (photoViewerZoom === 1) { photoViewerX = 0; photoViewerY = 0; }
        photoViewerApply();
        return;
      }
      if (!photoViewerPan) return;
      const dx = e.clientX - photoViewerPan.x0;
      const dy = e.clientY - photoViewerPan.y0;
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) photoViewerPan.moved = true;
      if (photoViewerZoom > 1) {
        photoViewerX = photoViewerPan.px + dx;
        photoViewerY = photoViewerPan.py + dy;
        photoViewerApply();
      }
    });
    const endPointer = (e) => {
      const p = photoViewerPointers.get(e.pointerId);
      if (!p) return;
      photoViewerPointers.delete(e.pointerId);
      if (photoViewerPointers.size < 2) {
        photoViewerPinch = null;
        el.classList.remove('gesturing');
      }
      if (photoViewerPointers.size === 0 && photoViewerPan) {
        const dx = e.clientX - photoViewerPan.x0;
        const dy = e.clientY - photoViewerPan.y0;
        const tap = !photoViewerPan.moved && Date.now() - photoViewerPan.t0 < 320;
        if (photoViewerZoom <= 1.01 && Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          photoViewerStep(dx > 0 ? -1 : 1);
        } else if (photoViewerZoom <= 1.01 && photoViewerPan.moved) {
          photoViewerX = 0; photoViewerY = 0; photoViewerApply();
        } else if (tap) {
          const now = Date.now();
          const near = Math.hypot(e.clientX - photoViewerLastTapX, e.clientY - photoViewerLastTapY) < 40;
          if (now - photoViewerLastTap < 340 && near) {
            photoViewerLastTap = 0;
            if (photoViewerZoom > 1.01) photoViewerReset();
            else { photoViewerZoom = 2.5; photoViewerX = 0; photoViewerY = 0; photoViewerApply(); }
          } else {
            photoViewerLastTap = now;
            photoViewerLastTapX = e.clientX;
            photoViewerLastTapY = e.clientY;
          }
        }
        photoViewerPan = null;
      }
    };
    stage.addEventListener('pointerup', endPointer);
    stage.addEventListener('pointercancel', endPointer);
    return el;
  }

  function photoViewerStep(delta) {
    if (!photoViewerItems.length) return;
    photoViewerIndex = (photoViewerIndex + delta + photoViewerItems.length) % photoViewerItems.length;
    photoViewerReset();
    photoViewerShow();
  }

  function photoViewerShow() {
    const el = ensurePhotoViewer();
    const item = photoViewerItems[photoViewerIndex];
    if (!item) return;
    const img = el.querySelector('.pv-img');
    img.src = API.preview(item, 3840);
    img.alt = item.title || '';
    el.querySelector('.pv-title').textContent = item.title || '';
    el.querySelector('.pv-meta').textContent = homeItemMeta(item);
    el.querySelector('.pv-count').textContent = `${photoViewerIndex + 1} / ${photoViewerItems.length}`;
    const many = photoViewerItems.length > 1;
    el.querySelector('[data-pv-prev]').hidden = !many;
    el.querySelector('[data-pv-next]').hidden = !many;
    const strip = el.querySelector('[data-pv-strip]');
    const stripRadius = 3;
    const stripSize = Math.min(photoViewerItems.length, stripRadius * 2 + 1);
    const circular = photoViewerItems.length >= stripSize && stripSize === stripRadius * 2 + 1;
    const stripItems = [];
    for (let offset = 0; offset < stripSize; offset++) {
      const i = circular
        ? (photoViewerIndex - stripRadius + offset + photoViewerItems.length) % photoViewerItems.length
        : offset;
      stripItems.push({ i, it: photoViewerItems[i] });
    }
    const stripKey = photoViewerItems.length + ':' + stripItems.map((x) => x.i).join(',');
    if (strip.dataset.key !== stripKey) {
      strip.dataset.key = stripKey;
      strip.innerHTML = stripItems.map(({ i, it }) => {
        return `<button class="pv-thumb${i === photoViewerIndex ? ' active' : ''}" data-pv-index="${i}" title="${UI.esc(it.title || '')}"><img loading="lazy" decoding="async" src="${UI.esc(API.preview(it, 180))}" alt=""></button>`;
      }).join('');
    }
    strip.querySelectorAll('[data-pv-index]').forEach((x) => x.classList.toggle('active', Number(x.dataset.pvIndex) === photoViewerIndex));
    photoViewerApply();
    for (const delta of [1, -1]) {
      const next = photoViewerItems[(photoViewerIndex + delta + photoViewerItems.length) % photoViewerItems.length];
      if (next) { const pre = new Image(); pre.src = API.preview(next, 1600); }
    }
  }

  function photoViewerKey(e) {
    if (e.key === 'Escape') closePhotoViewer();
    else if (e.key === 'ArrowLeft') photoViewerStep(-1);
    else if (e.key === 'ArrowRight') photoViewerStep(1);
    else if (e.key === '+' || e.key === '=') photoViewerZoomBy(0.5);
    else if (e.key === '-') photoViewerZoomBy(-0.5);
    else if (e.key === '0') photoViewerReset();
    else if (e.key.toLowerCase() === 'r') { photoViewerRotate = (photoViewerRotate + 90) % 360; photoViewerApply(); }
    else if (e.key === ' ') { e.preventDefault(); photoViewerSetPlaying(!photoViewerSlideTimer); }
    else if (e.key.toLowerCase() === 'f') { const el = $('#photo-viewer'); if (el && !document.fullscreenElement) el.requestFullscreen && el.requestFullscreen(); else if (document.exitFullscreen) document.exitFullscreen(); }
  }

  function openPhotoViewer(items, id) {
    const photos = (items || []).filter((x) => x.type === 'photo');
    if (!photos.length) return;
    photoViewerItems = photos;
    photoViewerIndex = Math.max(0, photos.findIndex((x) => x.id === id));
    const el = ensurePhotoViewer();
    if (el.hidden) photoViewerReturn = { id, y: Math.max(0, window.scrollY || 0) };
    if (el.hidden) photoViewerOverflow = document.body.style.overflow;
    el.hidden = false;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', photoViewerKey);
    photoViewerReset();
    photoViewerShow();
  }

  function closePhotoViewer(restorePosition) {
    const el = $('#photo-viewer');
    if (!el || el.hidden) return;
    photoViewerSetPlaying(false);
    el.hidden = true;
    document.body.style.overflow = photoViewerOverflow || '';
    document.removeEventListener('keydown', photoViewerKey);
    photoViewerReset();
    const img = el.querySelector('.pv-img');
    if (img) img.removeAttribute('src');
    const back = photoViewerReturn;
    photoViewerReturn = null;
    if (restorePosition !== false && back) {
      requestAnimationFrame(() => {
        window.scrollTo(0, back.y || 0);
      });
    }
  }


  async function pageHomeLibrary(main, lib) {
    const isMixed = lib.type === 'mixed';
    const PAGE_SIZE = 120;
    const isPhoto = (item) => item.type === 'photo';
    const isVideo = (item) => ['movie', 'episode', 'homevideo', 'musicvideo', 'track'].includes(item.type) || item.type === 'video';
    main.innerHTML = `<div class="page"><div class="section-head"><div class="section-title">${UI.esc(lib.name)}</div><div class="section-sub">加载中...</div></div><div class="home-grid">${Array.from({ length: 12 }).map(() => '<div class="skeleton home-skeleton"></div>').join('')}</div></div>`;

    let items = [];
    let folders = [];
    let total = 0;
    const savedView = State.libraryViews.get(lib.id) || {};
    let folder = savedView.folder || '';
    let folderOpen = !!savedView.folderOpen;
    let tab = savedView.tab || 'folders';
    let sort = savedView.sort || 'new';
    let filterKind = savedView.filterKind || 'all';
    let activeType = savedView.activeType || '';
    let activeTag = savedView.activeTag || '';
    let anchorId = savedView.anchorId || '';
    let restoreScrollY = Math.max(0, Number(savedView.scrollY) || 0);
    let viewReady = false;
    let loadingMore = false;
    let done = false;
    let loadSeq = 0;
    let scrollTick = 0;
    let alive = true;

    function saveView(scrollY) {
      if (!viewReady) return;
      State.libraryViews.set(lib.id, {
        folder, folderOpen, tab, sort, filterKind, activeType, activeTag, anchorId,
        scrollY: scrollY === undefined ? Math.max(0, window.scrollY || 0) : scrollY,
      });
    }

    function rememberItem(id) {
      anchorId = id || '';
      saveView();
    }

    function playHomeItem(item) {
      if (!item) return;
      rememberItem(item.id);
      playOrDetail(item);
    }

    function sortParam() {
      return { new: 'taken', old: 'takenAsc', name: 'filename', nameDesc: 'filenameDesc' }[sort] || 'taken';
    }

    function queryType() {
      if (filterKind === 'photo') return 'photo';
      if (filterKind === 'video') return isMixed ? 'video' : 'homevideo';
      if (tab === 'photos') return 'photo';
      if (tab === 'videos') return isMixed ? 'video' : 'homevideo';
      return isMixed ? 'all' : 'home';
    }

    function loadPage(offset, limit) {
      const params = { lib: lib.id, sort: sortParam(), limit, offset, type: queryType() };
      if (folderOpen) params.folder = folder;
      return API.items(params);
    }

    function thumbSrc(item, width) {
      if (!item) return '';
      if (item.type === 'photo' || item.type === 'homevideo') return API.preview(item, width || 520);
      return API.img(item, 'poster', { w: width || 520 })
        || API.img(item, 'landscape', { w: width || 520 })
        || API.img(item, 'thumb', { w: width || 520 });
    }
    const folderLabel = (key) => String(key || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || '根目录';

    function folderRows() {
      const map = new Map();
      for (const row of folders) {
        const key = String(row.folder || '');
        let group = map.get(key);
        if (!group) {
          group = { folder: key, total: 0, photos: 0, videos: 0, latest: 0, cover: null };
          map.set(key, group);
        }
        group.total += Number(row.total) || 0;
        group.photos += Number(row.photos) || 0;
        group.videos += Number(row.videos) || 0;
        if (row.cover && (!group.cover || (Number(row.latest) || 0) >= group.latest)) group.cover = row.cover;
        group.latest = Math.max(group.latest, Number(row.latest) || 0);
      }
      return [...map.values()];
    }

    main.innerHTML = `<div class="page home-page">
      <div class="section-head lib-page-head">
        <div class="home-title-wrap"><button class="icon-btn home-back" id="home-back" hidden title="返回文件夹">${UI.icon('back')}</button><div><div class="section-title" id="home-title">${UI.esc(lib.name)}</div><div class="section-sub" id="home-sub"></div></div></div>
        <button class="btn small" id="lib-page-menu">${UI.icon('more')}媒体库操作</button>
      </div>
      <nav class="lib-tabs home-tabs" id="home-tabs" role="tablist">
        <button class="lib-tab" data-htab="videos">视频</button>
        <button class="lib-tab" data-htab="photos">照片</button>
        <button class="lib-tab" data-htab="types">类型</button>
        <button class="lib-tab" data-htab="tags">标签</button>
        <button class="lib-tab active" data-htab="folders">文件夹</button>
      </nav>
      <div id="home-content"></div>
      <div class="lib-limit-hint" id="home-limit"></div>
    </div>`;

    const content = $('#home-content', main);
    const sub = $('#home-sub', main);
    const title = $('#home-title', main);
    const tabsEl = $('#home-tabs', main);
    const backBtn = $('#home-back', main);
    tabsEl.querySelectorAll('[data-htab]').forEach((b) => b.classList.toggle('active', b.dataset.htab === tab));

    function valuesFor(key) {
      const out = [];
      for (const it of items) for (const v of (it[key] || [])) if (v && !out.includes(v)) out.push(v);
      return out.sort((a, b) => String(a).localeCompare(String(b), 'zh-CN'));
    }

    function currentList() {
      let list = items.slice();
      if (filterKind === 'photo') list = list.filter((x) => isPhoto(x));
      else if (filterKind === 'video') list = list.filter((x) => isVideo(x));
      if (activeType) list = list.filter((x) => (x.genres || []).includes(activeType));
      if (activeTag) list = list.filter((x) => (x.tags || []).includes(activeTag));
      return list;
    }

    function toolbarHtml(count) {
      return `<div class="home-toolbar home-toolbar2">
        <span class="home-count">共 ${count} 项</span>
        <button class="btn small primary" data-home-play>${UI.icon('play')}播放</button>
        <button class="btn small" data-home-random>${UI.icon('shuffle')}随机播放</button>
        <label class="home-sort"><select class="select" data-home-sort>
          <option value="new"${sort === 'new' ? ' selected' : ''}>最新拍摄</option>
          <option value="old"${sort === 'old' ? ' selected' : ''}>最早拍摄</option>
          <option value="name"${sort === 'name' ? ' selected' : ''}>文件名 A-Z</option>
          <option value="nameDesc"${sort === 'nameDesc' ? ' selected' : ''}>文件名 Z-A</option>
        </select></label>
        <label class="home-sort"><select class="select" data-home-filter>
          <option value="all"${filterKind === 'all' ? ' selected' : ''}>全部类型</option>
          <option value="photo"${filterKind === 'photo' ? ' selected' : ''}>只看照片</option>
          <option value="video"${filterKind === 'video' ? ' selected' : ''}>只看视频</option>
        </select></label>
        <button class="icon-btn" data-home-more title="更多">${UI.icon('more')}</button>
      </div>`;
    }

    function cardHtml(item) {
      const src = thumbSrc(item, 520);
      const video = isVideo(item);
      return `<button class="home-card home-folder-card" data-id="${UI.esc(item.id)}" data-type="${UI.esc(item.type)}" title="${UI.esc(item.title || '')}">
        <div class="home-thumb">${src ? `<img loading="lazy" decoding="async" src="${UI.esc(src)}" alt="${UI.esc(item.title || '')}" onerror="this.closest('.home-card').classList.add('noimg');this.remove()">` : UI.icon('image')}
          <span class="home-kind">${video ? '视频' : '照片'}</span>
          ${video && item.runtimeMin ? `<span class="home-duration">${item.runtimeMin} 分钟</span>` : ''}
        </div>
        <div class="home-card-title">${UI.esc(item.title || folderLabel(item.folderName || ''))}</div>
        <div class="home-card-sub">${UI.esc([homeItemMeta(item), video && item.runtimeMin ? item.runtimeMin + ' 分钟' : ''].filter(Boolean).join(' · '))}</div>
      </button>`;
    }

    function bindCards(list) {
      $$('.home-card', content).forEach((card) => {
        card.onclick = () => {
          const item = list.find((x) => x.id === card.dataset.id) || items.find((x) => x.id === card.dataset.id);
          if (!item) return;
          rememberItem(item.id);
          if (item.type === 'photo') openPhotoViewer(list.filter((x) => x.type === 'photo'), item.id);
          else if (item.type === 'homevideo') playOrDetail(item);
          else go('#/item/' + encodeURIComponent(item.id));
        };
        card.oncontextmenu = (e) => e.preventDefault();
      });
    }

    function playList(list) {
      if (!list.length) return;
      const video = list.find((x) => isVideo(x));
      if (video) playHomeItem(video);
      else { rememberItem(list[0].id); openPhotoViewer(list, list[0].id); }
    }

    async function playOverview(random) {
      const type = filterKind === 'photo' ? 'photo' : filterKind === 'video' ? (isMixed ? 'video' : 'homevideo') : (isMixed ? 'all' : 'home');
      const data = await API.items({ lib: lib.id, type, sort: sortParam(), limit: 60 });
      const list = data.items || [];
      if (!list.length) return;
      const videos = list.filter((x) => isVideo(x));
      if (filterKind === 'photo' || !videos.length) {
        const photos = list.filter((x) => isPhoto(x));
        if (!photos.length) return;
        const pick = random ? photos[Math.floor(Math.random() * photos.length)] : photos[0];
        rememberItem(pick.id);
        openPhotoViewer(photos, pick.id);
        return;
      }
      const pick = random ? videos[Math.floor(Math.random() * videos.length)] : videos[0];
      playHomeItem(pick);
    }

    function displayCount(list) {
      return (activeType || activeTag) ? list.length : total;
    }

    function updateSub(list) {
      const kind = filterKind !== 'all' ? filterKind : tab === 'photos' ? 'photo' : tab === 'videos' ? 'video' : '';
      let text = '';
      if (folderOpen && filterKind === 'all') text = `${total} 项`;
      else if (kind === 'photo') text = `${total} 张照片`;
      else if (kind === 'video') text = `${total} 个视频`;
      else text = `${total} 项`;
      if (items.length < total) text += ` · 已加载 ${items.length}`;
      sub.textContent = text;
    }

    function renderToolbarAndBind(list) {
      const host = $('#home-toolbar-host', content);
      if (!host) return;
      host.innerHTML = toolbarHtml(displayCount(list));
      $('[data-home-play]', host).onclick = () => playList(list);
      $('[data-home-random]', host).onclick = () => {
        if (!list.length) return;
        const pick = list[Math.floor(Math.random() * list.length)];
        if (pick.type === 'photo') { rememberItem(pick.id); openPhotoViewer(list.filter((x) => x.type === 'photo'), pick.id); }
        else playHomeItem(pick);
      };
      $('[data-home-sort]', host).onchange = (e) => { sort = e.target.value; anchorId = ''; saveView(0); loadFirst(); };
      $('[data-home-filter]', host).onchange = (e) => { filterKind = e.target.value; anchorId = ''; saveView(0); loadFirst(); };
      $('[data-home-more]', host).onclick = (e) => showLibraryMenu(lib.id, lib.name, e);
    }

    function renderChips(list) {
      const key = tab === 'types' ? 'genres' : 'tags';
      const active = tab === 'types' ? activeType : activeTag;
      const values = valuesFor(key);
      if (!values.length) return '';
      return `<div class="home-chips">${values.map((v) => `<button class="lib-chip${v === active ? ' active' : ''}" data-home-chip="${UI.esc(v)}">${UI.esc(v)}</button>`).join('')}</div>`;
    }

    function bindChips(list) {
      $$('[data-home-chip]', content).forEach((btn) => {
        btn.onclick = () => {
          const v = btn.dataset.homeChip;
          if (tab === 'types') activeType = activeType === v ? '' : v;
          else activeTag = activeTag === v ? '' : v;
          render();
        };
      });
    }

    function renderFolderView() {
      const source = folderRows().filter((x) => filterKind === 'all' ? true : filterKind === 'photo' ? x.photos > 0 : x.videos > 0);
      const groups = source.slice().sort((a, b) => {
        const nameA = folderLabel(a.folder);
        const nameB = folderLabel(b.folder);
        if (sort === 'name') return nameA.localeCompare(nameB, 'zh-CN');
        if (sort === 'nameDesc') return nameB.localeCompare(nameA, 'zh-CN');
        if (a.latest !== b.latest) return sort === 'old' ? a.latest - b.latest : b.latest - a.latest;
        return nameA.localeCompare(nameB, 'zh-CN');
      });
      const count = groups.reduce((n, x) => n + x.total, 0);
      const photos = groups.reduce((n, x) => n + x.photos, 0);
      const videos = groups.reduce((n, x) => n + x.videos, 0);
      title.textContent = lib.name;
      sub.textContent = `${groups.length} 个文件夹 · ${photos} 张照片 · ${videos} 个视频`;
      tabsEl.hidden = false;
      backBtn.hidden = true;
      content.innerHTML = `${toolbarHtml(count)}<div class="home-view-head"><span>文件夹</span><span>${groups.length} 个</span></div><div class="home-folders">${groups.map((group) => {
        const src = thumbSrc(group.cover, 480);
        return `<button class="home-folder-tile" data-folder="${UI.esc(group.folder)}">
          <span class="home-folder-cover">${src ? `<img loading="lazy" src="${UI.esc(src)}" alt="">` : UI.icon('folder')}<em>${group.total}</em></span>
          <span class="home-folder-name">${UI.esc(folderLabel(group.folder))}</span>
          <span class="home-folder-sub">${group.photos} 张照片 · ${group.videos} 个视频</span>
        </button>`;
      }).join('')}</div>`;
      const host = $('.home-toolbar2', content);
      $('[data-home-play]', host).onclick = () => playOverview(false);
      $('[data-home-random]', host).onclick = () => playOverview(true);
      $('[data-home-sort]', host).onchange = (e) => { sort = e.target.value; anchorId = ''; saveView(0); render(); };
      $('[data-home-filter]', host).onchange = (e) => { filterKind = e.target.value; anchorId = ''; saveView(0); render(); };
      $('[data-home-more]', host).onclick = (e) => showLibraryMenu(lib.id, lib.name, e);
      $$('.home-folder-tile', content).forEach((tile) => {
        tile.onclick = () => {
          folder = tile.dataset.folder || '';
          folderOpen = true;
          tab = 'folders';
          activeType = '';
          activeTag = '';
          filterKind = 'all';
          anchorId = '';
          window.scrollTo(0, 0);
          saveView(0);
          loadFirst();
        };
      });
    }

    function renderDetail() {
      const list = currentList();
      title.textContent = folderLabel(folder);
      const note = items.length < total ? ` · 已加载 ${items.length}` : '';
      sub.textContent = `${total} 项${note}`;
      tabsEl.hidden = true;
      backBtn.hidden = false;
      content.innerHTML = `<div id="home-toolbar-host"></div>${renderChips(list)}<div class="home-folder-grid" id="home-folder-grid">${list.map(cardHtml).join('')}</div>`;
      renderToolbarAndBind(list);
      bindChips(list);
      bindCards(list);
    }

    function renderTabList() {
      const list = currentList();
      title.textContent = lib.name;
      updateSub(list);
      tabsEl.hidden = false;
      backBtn.hidden = true;
      content.innerHTML = `<div id="home-toolbar-host"></div>${renderChips(list)}${list.length ? `<div class="home-folder-grid" id="home-folder-grid">${list.map(cardHtml).join('')}</div>` : UI.empty('这个分类下还没有内容', 'image')}`;
      renderToolbarAndBind(list);
      bindChips(list);
      bindCards(list);
    }

    function render() {
      if (!folderOpen && tab === 'folders') { renderFolderView(); updateLimitHint(); return; }
      if (folderOpen) { renderDetail(); updateLimitHint(); return; }
      renderTabList();
      updateLimitHint();
    }

    function appendLoaded() {
      const list = currentList();
      const grid = $('#home-folder-grid', content);
      if (!grid) { render(); return; }
      const seen = new Set($$('.home-card', grid).map((x) => x.dataset.id));
      const fresh = list.filter((x) => !seen.has(x.id));
      if (fresh.length) grid.insertAdjacentHTML('beforeend', fresh.map(cardHtml).join(''));
      bindCards(list);
      const countEl = $('.home-count', content);
      if (countEl) countEl.textContent = `共 ${displayCount(list)} 项`;
      updateSub(list);
    }

    function updateLimitHint() {
      const el = $('#home-limit', main);
      if (!el) return;
      if (!folderOpen && tab === 'folders') {
        el.textContent = `共 ${folderRows().length} 个文件夹`;
        return;
      }
      if (done || items.length >= total) {
        el.textContent = total ? `已加载全部 ${total} 项` : '';
        return;
      }
      el.innerHTML = `已加载 ${items.length} / ${total} 项 · 下滑自动加载 <button type="button" class="btn ghost" id="home-load-more">加载更多</button>`;
      const more = $('#home-load-more', el);
      if (more) more.onclick = () => loadMore();
    }

    async function loadFirst(opts) {
      opts = opts || {};
      const seq = ++loadSeq;
      loadingMore = true;
      done = false;
      items = [];
      total = 0;
      if (!opts.silent) content.innerHTML = `<div class="home-folder-grid">${Array.from({ length: 12 }).map(() => '<div class="skeleton home-skeleton"></div>').join('')}</div>`;
      try {
        if (!folderOpen && tab === 'folders') {
          const data = await API.homeFolders(lib.id);
          if (seq !== loadSeq) return;
          folders = data.folders || [];
          total = folderRows().reduce((n, x) => n + x.total, 0);
          done = true;
        } else {
          const data = await loadPage(0, PAGE_SIZE);
          if (seq !== loadSeq) return;
          items = data.items || [];
          total = Number(data.total) || items.length;
          done = items.length >= total;
        }
      } catch (e) {
        if (seq !== loadSeq) return;
        loadingMore = false;
        content.innerHTML = UI.empty('加载失败，请稍后重试', 'image');
        return;
      }
      if (seq !== loadSeq) return;
      loadingMore = false;
      render();
      requestAnimationFrame(maybeAutoLoad);
    }

    async function loadMore() {
      if (loadingMore || done || (!folderOpen && tab === 'folders')) return;
      const seq = loadSeq;
      loadingMore = true;
      updateLimitHint();
      try {
        const data = await loadPage(items.length, PAGE_SIZE);
        if (seq !== loadSeq) return;
        const seen = new Set(items.map((x) => x.id));
        const add = (data.items || []).filter((x) => !seen.has(x.id));
        items = items.concat(add);
        const nextTotal = Number(data.total);
        if (Number.isFinite(nextTotal)) total = nextTotal;
        done = !add.length || items.length >= total;
      } catch (e) {
        done = false;
      }
      if (seq !== loadSeq) return;
      loadingMore = false;
      appendLoaded();
      updateLimitHint();
      requestAnimationFrame(maybeAutoLoad);
    }

    function maybeAutoLoad() {
      if (!alive || loadingMore || done) return;
      if (!folderOpen && tab === 'folders') return;
      if (!main.contains(content)) return;
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 600) loadMore();
    }

    function findHomeCard(id) {
      if (!id) return null;
      return $$('#home-content .home-card[data-id]').find((el) => el.dataset.id === id) || null;
    }

    async function restoreViewPosition() {
      if (viewReady) return;
      let guard = 0;
      while (anchorId && !findHomeCard(anchorId) && !done && !loadingMore && guard++ < 30) await loadMore();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const card = anchorId ? findHomeCard(anchorId) : null;
      window.scrollTo(0, restoreScrollY || 0);
      if (card && !isInViewport(card)) card.scrollIntoView({ block: 'center' });
      viewReady = true;
      anchorId = '';
      restoreScrollY = 0;
    }

    function onScroll() {
      if (scrollTick) return;
      scrollTick = requestAnimationFrame(() => {
        scrollTick = 0;
        saveView();
        maybeAutoLoad();
      });
    }

    State.pageCleanup = () => {
      saveView();
      alive = false;
      loadSeq += 1;
      window.removeEventListener('scroll', onScroll);
    };
    window.addEventListener('scroll', onScroll, { passive: true });

    tabsEl.querySelectorAll('[data-htab]').forEach((btn) => {
      btn.onclick = () => {
        tab = btn.dataset.htab;
        folder = '';
        folderOpen = false;
        activeType = '';
        activeTag = '';
        filterKind = 'all';
        anchorId = '';
        tabsEl.querySelectorAll('[data-htab]').forEach((b) => b.classList.toggle('active', b === btn));
        window.scrollTo(0, 0);
        saveView(0);
        loadFirst();
      };
    });
    backBtn.onclick = () => {
      folder = '';
      folderOpen = false;
      tab = 'folders';
      activeType = '';
      activeTag = '';
      filterKind = 'all';
      anchorId = '';
      window.scrollTo(0, 0);
      saveView(0);
      loadFirst();
    };
    $('#lib-page-menu', main).onclick = (e) => showLibraryMenu(lib.id, lib.name, e);

    await loadFirst();
    await restoreViewPosition();
    startLibraryPolling(lib.id, async () => {
      await loadFirst({ silent: true });
    });
  }

  function startLibraryPolling(libId, refresh) {
    pauseLibraryPolling();
    let lastKey = '';
    let wasActive = false;
    let inflight = false;
    State.libraryTimer = setInterval(async () => {
      if (!State.route.startsWith('/library/')) { pauseLibraryPolling(); return; }
      if (document.hidden || inflight) return;
      inflight = true;
      try {
        const s = await API.scanStatus();
        const st = (s.states || []).find((x) => x.libId === libId);
        if (!st) { pauseLibraryPolling(); return; }
        const key = [st.status, st.progress && st.progress.indexed, st.progress && st.progress.items].join('|');
        const active = ['running', 'stopping', 'paused'].includes(st.status);
        if (!active) {
          // 只有“刚扫描完”才补一次最终结果；进入一个空闲库不会触发任何刷新
          if (wasActive && key !== lastKey) { lastKey = key; await refresh(); }
          pauseLibraryPolling();
          return;
        }
        wasActive = true;
        // 扫描过程中只记录进度，不重建网格；等扫描结束补一次最终结果
        lastKey = key;
      } catch { pauseLibraryPolling(); }
      finally { inflight = false; }
    }, 3000);
  }

  function pauseLibraryPolling() {
    if (State.libraryTimer) { clearInterval(State.libraryTimer); State.libraryTimer = null; }
  }

  // ---------- 右键 / 更多菜单 ----------

  async function fetchItemCached(id) {
    if (State.itemCache.has(id)) {
      const hit = State.itemCache.get(id);
      State.itemCache.delete(id);
      State.itemCache.set(id, hit);
      return hit;
    }
    const d = await API.item(id);
    State.itemCache.set(id, d);
    while (State.itemCache.size > 40) State.itemCache.delete(State.itemCache.keys().next().value);
    return d;
  }

  function menuHead(item) {
    const img = API.img(item, 'poster', { w: 120 }) || API.img(item, 'thumb', { w: 160 });
    return `<div class="cm-item-head"><div class="cm-thumb">${img ? `<img src="${UI.esc(img)}" alt="">` : UI.icon('film')}</div><div><div class="cm-name">${UI.esc(item.title)}</div><div class="cm-year">${UI.esc([item.year, UI.typeLabel(item.type)].filter(Boolean).join(' · '))}</div></div></div>`;
  }

  async function showItemMenu(id, event) {
    let d;
    try { d = await fetchItemCached(id); } catch (e) { UI.toast(e.message, true); return; }
    const item = d.item;
    const p = d.progress || State.progressMap.get(item.id);
    const isSeries = item.type === 'series';
    const canPlay = ['movie', 'episode', 'track', 'musicvideo'].includes(item.type);
    const admin = !State.user || State.user.admin !== false;
    const groups = [
      { head: menuHead(item) },
      canPlay ? {
        key: 'play', label: p && p.position > 20 && !p.played ? '继续播放' : '播放', icon: 'play',
        action: () => { State.noResume = false; playOrDetail(item); },
      } : (isSeries ? {
        key: 'detail', label: '打开剧集', icon: 'play', action: () => go('#/item/' + encodeURIComponent(item.id)),
      } : null),
      canPlay && p && p.position > 20 ? {
        key: 'start', label: '从头播放', icon: 'rewind',
        action: () => { State.noResume = true; playOrDetail(item); },
      } : null,
      isSeries ? { key: 'all', label: '播放第一集', icon: 'list', action: () => playFirstEpisode(d) } : null,
      { sep: true },
      {
        key: 'watched', label: p && p.played ? '标记为未看' : '标记为已看', icon: p && p.played ? 'eye' : 'check',
        action: async () => {
          const base = (item.runtimeMin || 90) * 60;
          await API.progress({ itemId: item.id, position: p && p.played ? 0 : base, duration: base, played: !(p && p.played), manual: true, at: Date.now() });
          UI.toast(p && p.played ? '已标记为未看' : '已标记为已看');
          State.itemCache.delete(item.id);
          renderRoute();
        },
      },
      {
        key: 'favorite', label: State.favorites.has(item.id) ? '取消收藏' : '加入收藏', icon: 'heart',
        action: async () => {
          try {
            await toggleFavorite(item);
            if (State.route.startsWith('/favorites')) renderRoute();
          } catch (e) { UI.toast('收藏操作失败：' + e.message, true); }
        },
      },
      ['movie', 'series'].includes(item.type) ? {
        key: 'scrape', label: item.scraped ? '重新识别元数据' : '在线刮削', icon: 'refresh',
        action: async () => {
          try {
            const r = await API.scrape(item.id, true);
            UI.toast(r.mode === 'frame' ? '未匹配到在线资料，已用视频随机一帧生成封面' : '已更新元数据');
            State.itemCache.delete(item.id);
            renderRoute();
          } catch (e) { UI.toast(e.message, true); }
        },
      } : null,
      ['album', 'track'].includes(item.type) ? {
        key: 'music-scrape', label: item.musicScrapedAt ? '重新刮削音乐信息' : '在线刮削音乐信息', icon: 'refresh',
        action: async () => {
          try {
            const r = await API.scrape(item.id, true);
            UI.toast(r.skipped ? (r.reason || '本地信息已完整') : '已更新音乐信息' + (item.type === 'track' ? '与歌词' : ''));
            State.itemCache.delete(item.id);
            if (State.route && State.route.startsWith('/library')) renderRoute();
            else if (State.route && State.route.startsWith('/item')) renderRoute();
            else if (State.route && State.route.startsWith('/artist')) renderRoute();
          } catch (e) { UI.toast(e.message, true); }
        },
      } : null,
      ['movie', 'series'].includes(item.type) ? {
        key: 'customscrape', label: '自定义名称刮削…', icon: 'edit',
        action: () => customScrapeFlow(item),
      } : null,
      ['movie', 'episode', 'series'].includes(item.type) ? {
        key: 'readlocal', label: '重读本地刮削信息', icon: 'folder',
        action: async () => {
          try {
            const r = await API.readLocalNfo(item.id);
            if (r && r.ok) UI.toast(r.message || '已重读本地 NFO');
            else UI.toast((r && r.message) || '没有读到本地 NFO，已保留原刮削信息', true);
            State.itemCache.delete(item.id);
            renderRoute();
          } catch (e) { UI.toast(e.message, true); }
        },
      } : null,
      { sep: true },
      { key: 'detail', label: '查看详情', icon: 'info', action: () => go('#/item/' + encodeURIComponent(item.id)) },
      { key: 'copy', label: '复制文件路径', icon: 'path', action: () => copyText(item.path || '', '路径已复制') },
      admin ? {
        key: 'scan', label: '扫描所在媒体库', icon: 'refresh',
        action: () => scanLibrary(item.libId),
      } : null,
      admin ? {
        key: 'remove', label: '移除媒体库', icon: 'trash', danger: true,
        action: () => removeLibraryFlow(item.libId),
      } : null,
    ];
    UI.contextMenu(event, groups.filter(Boolean));
  }

  /** 用自定义名称重新刮削：文件名识别不准时手动指定片名/番号 */
  async function customScrapeFlow(item) {
    const initial = item.baseName || item.title || '';
    const ok = await UI.modal({
      title: '自定义名称刮削',
      body: `<div class="hint" style="margin-bottom:12px">填入更准确的片名、番号或「片名 + 年份」，系统会用它重新匹配；匹配成功后会覆盖当前标题、简介、演员和封面。只写程序缓存，不改媒体文件。</div>
        <div class="field"><label>用于匹配的名称</label><input id="custom-scrape-input" value="${UI.esc(initial)}" placeholder="例如 SSIS-001 或 流浪地球 2019"></div>
        <div class="hint" style="margin-top:10px">当前标题：${UI.esc(item.title || '')}</div>`,
      okText: '开始刮削',
      onOk: async (root) => {
        const input = root.querySelector('#custom-scrape-input');
        const q = (input && input.value || '').trim();
        if (!q) throw new Error('请输入用于匹配的名称');
        const r = await API.scrape(item.id, true, q);
        if (r.mode === 'frame') UI.toast('没有匹配到在线资料，已用视频随机帧兜底');
        else UI.toast('刮削完成：' + ((r.item && r.item.title) || q));
        if (r.warning) UI.toast(r.warning, true);
        State.itemCache.delete(item.id);
        return true;
      },
    });
    if (ok) renderRoute();
  }

  function showLibraryMenu(libId, name, event) {
    const lib = (State.config.libraries || []).find((l) => l.id === libId) || { id: libId, name };
    const admin = !State.user || State.user.admin !== false;
    const home = lib.type === 'homevideos';
    const groups = [
      { head: `<div class="cm-item-head"><div class="cm-thumb">${UI.icon(iconForLib(lib.type))}</div><div><div class="cm-name">${UI.esc(lib.name)}</div><div class="cm-year">${UI.esc(lib.kind === 'cloud' ? '云盘媒体库' : '本地媒体库')}</div></div></div>` },
      { key: 'open', label: '打开媒体库', icon: 'folder', action: () => go('#/library/' + encodeURIComponent(lib.id)) },
      { key: 'playrandom', label: '随机播放视频', icon: 'shuffle', action: () => randomPlayLibrary(lib.id) },
      { sep: true },
      admin ? { key: 'scan', label: '扫描媒体库', icon: 'refresh', action: () => scanLibrary(lib.id) } : null,
      admin && !home ? { key: 'force', label: '强制重扫 NFO', icon: 'refresh', action: () => scanLibrary(lib.id, true) } : null,
      admin ? { key: 'edit', label: '编辑媒体库', icon: 'edit', action: () => editLibraryFlow(lib.id) } : null,
      admin && !home ? { sep: true } : null,
      admin && !home ? { key: 'scrape-new', label: '仅刮削新增视频', icon: 'film', action: () => scrapeLibraryItems(lib.id, false) } : null,
      admin && !home ? { key: 'scrape-all', label: '全部重新刮削', icon: 'refresh', action: () => scrapeLibraryItems(lib.id, true) } : null,
      admin ? { sep: true } : null,
      admin ? { key: 'remove', label: '移除媒体库', icon: 'trash', danger: true, action: () => removeLibraryFlow(lib.id) } : null,
    ];
    UI.contextMenu(event, groups.filter(Boolean));
  }

  async function copyText(text, okMsg) {
    if (!text) return UI.toast('没有可复制的路径', true);
    try {
      await navigator.clipboard.writeText(text);
      UI.toast(okMsg || '已复制');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); UI.toast(okMsg || '已复制'); } catch { UI.toast('复制失败', true); }
      ta.remove();
    }
  }

  async function randomPlayLibrary(libId) {
    const lib = (State.config.libraries || []).find((l) => l.id === libId);
    if (!lib) return;
    const type = lib.type === 'tvshows' ? 'series' : lib.type === 'music' ? 'album' : lib.type === 'movies' ? 'movie' : lib.type === 'homevideos' ? 'homevideo' : 'all';
    const d = await API.items({ lib: libId, type, sort: 'title', limit: 300 });
    if (!d.items.length) return UI.toast('这个媒体库还没有内容', true);
    const it = d.items[Math.floor(Math.random() * d.items.length)];
    if (['movie', 'homevideo'].includes(it.type)) playOrDetail(it);
    else go('#/item/' + encodeURIComponent(it.id));
  }

  async function removeLibraryFlow(libId) {
    const lib = (State.config.libraries || []).find((l) => l.id === libId);
    if (!lib) return;
    const ok = await UI.confirm(`移除「${lib.name}」？索引会删除，缓存图片会一起清理；网盘里的原始电影不会被删除。`);
    if (!ok) return;
    const wasSettings = State.route.startsWith('/settings');
    try {
      await API.removeLibrary(lib.id, true);
      UI.toast('已移除媒体库');
      State.config = await API.config();
      renderShell();
      if (wasSettings) await pageSettings($('#main'));
      else go('#/');
    } catch (e) { UI.toast(e.message, true); }
  }

  async function editLibraryFlow(libId) {
    const lib = (State.config.libraries || []).find((l) => l.id === libId);
    if (!lib) return;
    const ok = await UI.modal({
      title: '编辑媒体库', okText: '保存',
      body: `<div class="field"><label>名称</label><input id="edit-lib-name" value="${UI.esc(lib.name)}"></div>
        <div class="field"><label>文件夹路径</label><input id="edit-lib-path" value="${UI.esc(lib.path)}"></div>
        <div class="field"><label>类型</label><select id="edit-lib-type">
          <option value="movies" ${lib.type === 'movies' ? 'selected' : ''}>电影</option>
          <option value="tvshows" ${lib.type === 'tvshows' ? 'selected' : ''}>剧集</option>
          <option value="music" ${lib.type === 'music' ? 'selected' : ''}>音乐</option>
          <option value="homevideos" ${lib.type === 'homevideos' ? 'selected' : ''}>家庭视频和照片</option>
          <option value="mixed" ${lib.type === 'mixed' ? 'selected' : ''}>混合</option>
        </select></div>`,
      onOk: async (root) => {
        const body = {
          name: root.querySelector('#edit-lib-name').value.trim(),
          path: root.querySelector('#edit-lib-path').value.trim(),
          type: root.querySelector('#edit-lib-type').value,
        };
        if (!body.name || !body.path) throw new Error('名称和路径不能为空');
        await API.updateLibrary(lib.id, body);
        State.config = await API.config();
        renderShell();
        UI.toast('媒体库已更新');
        if (State.route.startsWith('/settings')) renderRoute(); else go('#/settings');
      },
    });
    return ok;
  }

  function installCardActions() {
    if (State._cardActionsBound) return;
    State._cardActionsBound = true;
    document.addEventListener('cardfavorite', async (e) => {
      const d = e.detail || {};
      if (!d.id) return;
      try {
        await toggleFavorite({ id: d.id, type: d.type, title: d.title });
        if (State.route.startsWith('/favorites')) renderRoute();
      } catch (err) {
        UI.toast('收藏操作失败：' + err.message, true);
      }
    });
    document.addEventListener('cardwatch', async (e) => {
      const d = e.detail || {};
      if (!d.id) return;
      try {
        await toggleWatched({ id: d.id, title: d.title, runtimeMin: d.runtimeMin });
      } catch (err) {
        UI.toast('标记播放状态失败：' + err.message, true);
      }
    });
    document.addEventListener('carddismiss', async (e) => {
      const d = e.detail || {};
      if (!d.id) return;
      try {
        await dismissFromContinue(d.id);
      } catch (err) {
        UI.toast('移出继续观看失败：' + err.message, true);
      }
    });
    document.addEventListener('cardselect', (e) => {
      toggleCardSelection(e.detail || {});
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && State.cardSelection.size && !(Player.open)) clearCardSelection();
    });
  }

  function installGlobalMenus() {
    if (State._menuBound) return;
    State._menuBound = true;
    document.addEventListener('contextmenu', (e) => {
      const tile = e.target.closest('.lib-tile');
      if (tile) { e.preventDefault(); showLibraryMenu(tile.dataset.lib, tile.dataset.name, e); return; }
      const nav = e.target.closest('.nav-item[data-lib]');
      if (nav) { e.preventDefault(); showLibraryMenu(nav.dataset.lib, nav.dataset.name, e); return; }
      const card = e.target.closest('.card');
      if (card) { e.preventDefault(); showItemMenu(card.dataset.id, e); return; }
      const ep = e.target.closest('.episode');
      if (ep) { e.preventDefault(); showItemMenu(ep.dataset.id, e); }
    });
    document.addEventListener('cardmenu', (e) => {
      if (!e.detail || !e.detail.id) return;
      showItemMenu(e.detail.id, { clientX: e.detail.x, clientY: e.detail.y });
    });
  }

  // ---------- 详情 ----------

  // ---------- 详情页播放选项（字幕 / 音轨） ----------
  const AUDIO_PICK_KEY = 'mn.audiopick.v1.';
  const SUB_PICK_KEY = 'mn.subpick.v1.';

  function audioLangLabel(code) {
    const raw = String(code || '').trim().toLowerCase();
    if (!raw || raw === 'und' || raw === 'unknown') return '';
    const key = raw.split(/[-_]/)[0];
    return ({
      zh: '中文', zho: '中文', chi: '中文', cmn: '中文', yue: '粤语',
      en: '英语', eng: '英语', ja: '日语', jpn: '日语', ko: '韩语', kor: '韩语',
      fr: '法语', fre: '法语', fra: '法语', de: '德语', ger: '德语', deu: '德语',
      es: '西语', spa: '西语', ru: '俄语', rus: '俄语', th: '泰语', tha: '泰语',
      it: '意大利语', ita: '意大利语', pt: '葡萄牙语', por: '葡萄牙语',
    })[key] || raw.toUpperCase();
  }

  function audioChannelLabel(ch) {
    const n = Number(ch);
    return ({ 1: '1.0', 2: '2.0', 6: '5.1', 8: '7.1' })[n] || (n > 0 ? n + 'ch' : '');
  }

  function audioTrackLabel(track, i) {
    const t = track || {};
    const title = String(t.title || '').trim();
    const name = title || audioLangLabel(t.language) || ('音轨 ' + (i + 1));
    const meta = [String(t.codec || '').toUpperCase(), audioChannelLabel(t.channels)].filter(Boolean).join(' ');
    return meta ? name + ' · ' + meta : name;
  }

  function readPick(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      try { return JSON.parse(raw); } catch { return { raw }; }
    } catch { return null; }
  }

  function writePick(key, value) {
    try {
      if (value) localStorage.setItem(key, JSON.stringify(value));
      else localStorage.removeItem(key);
    } catch { /* 隐私模式或存储已满时只影响记忆 */ }
  }

  function readSubtitlePick(itemId) {
    return itemId ? readPick(SUB_PICK_KEY + itemId) : null;
  }

  function writeSubtitlePick(itemId, value) {
    if (itemId) writePick(SUB_PICK_KEY + itemId, value);
  }

  function readAudioPick(itemId) {
    return itemId ? readPick(AUDIO_PICK_KEY + itemId) : null;
  }

  function writeAudioPick(itemId, value) {
    if (itemId) writePick(AUDIO_PICK_KEY + itemId, value);
  }

  async function pageItem(main, id) {
    const seq = State.renderSeq;
    main.innerHTML = '<div class="page"><div class="detail-hero skeleton" style="height:320px"></div></div>';
    const [data, prog] = await Promise.all([
      fetchItemCached(id),
      API.get('/api/progress?limit=200').catch(() => ({ progress: [] })),
      loadFavorites(false).catch(() => null),
    ]);
    State.progressMap = new Map((prog.progress || []).map((p) => [p.itemId, p]));
    const item = data.item;
    const p = State.progressMap.get(item.id);
    const favOn = State.favorites.has(item.id);
    // 专辑使用专门的音乐详情页，避免套用影视详情模板后出现两份封面和标题。
    if (item.type === 'album') { renderAlbumPage(main, data, favOn); return; }
    const hasBackdrop = !!(item.image && item.image.backdrop);
    const bg = API.img(item, 'backdrop', { w: 1280 });
    const poster = API.img(item, 'poster', { w: 400 });
    const meta = [
      item.year, item.versionLabel && (item.versions || []).length > 1 ? item.versionLabel : '', item.runtimeMin ? item.runtimeMin + ' 分钟' : '', item.mpaa,
      item.type === 'series' ? (item.seasonCount || 0) + ' 季 · ' + (item.episodeCount || 0) + ' 集' : '',
      item.type === 'season' ? (item.episodeCount || 0) + ' 集' : '',
    ].filter(Boolean);
    const tech = item.tech || {};
    const resLabel = tech.height ? (tech.height >= 2160 ? '4K' : tech.height + 'p') : '';
    const vcodec = tech.videoCodec ? String(tech.videoCodec).toUpperCase() : '';
    const chLabel = tech.audioChannels ? ({ 1: '1.0', 2: '2.0', 6: '5.1', 8: '7.1' }[tech.audioChannels] || tech.audioChannels + 'ch') : '';
    const acodec = tech.audioCodec ? String(tech.audioCodec).toUpperCase() + (chLabel ? ' ' + chLabel : '') : '';
    const techLine = [
      resLabel ? '视频 ' + resLabel + (vcodec ? ' ' + vcodec : '') : '',
      acodec ? '音频 ' + acodec : '',
      tech.aspect ? tech.aspect : '',
    ].filter(Boolean).join(' · ');
    const release = item.premiered ? '发行日期 ' + item.premiered : '';
    const ratingText = item.rating ? '★ ' + Number(item.rating).toFixed(1) : '';
    const cast = (item.actors || []).slice(0, 10);
    const parts = data.parts || [];
    const canPlay = !!item.playable;
    let audioTracks = [];
    let subtitleOptions = [];
    let selectedSub = 'auto';
    let selectedAudio = 'auto';

    function setDetailPlayOptions(poRaw) {
      const po = poRaw || {};
      audioTracks = Array.isArray(po.audio) ? po.audio : [];
      const allSubtitleOptions = Array.isArray(po.subtitles) ? po.subtitles : [];
      const seenSubtitle = new Set();
      subtitleOptions = allSubtitleOptions.filter((s) => {
        const key = String(s.url || s.name || s.rel || '');
        if (!key || seenSubtitle.has(key)) return false;
        seenSubtitle.add(key);
        return true;
      });
      const savedSub = readSubtitlePick(item.id);
      selectedSub = 'auto';
      if (savedSub && savedSub.off) selectedSub = 'off';
      else if (savedSub) {
        const i = subtitleOptions.findIndex((s) => (savedSub.url && s.url === savedSub.url)
          || (savedSub.name && (s.name === savedSub.name || s.rel === savedSub.name)));
        if (i >= 0) selectedSub = 's' + i;
      }
      const savedAudio = readAudioPick(item.id);
      selectedAudio = 'auto';
      if (savedAudio) {
        const i = audioTracks.findIndex((t) => (savedAudio.index !== undefined && Number(t.index) === Number(savedAudio.index))
          || (savedAudio.title && t.title === savedAudio.title)
          || (savedAudio.language && t.language === savedAudio.language && (t.codec || '') === (savedAudio.codec || '')));
        if (i >= 0) selectedAudio = 'a' + i;
      }
    }

    function buildDetailPlayOptionsHtml() {
      const showAudioSelect = canPlay && audioTracks.length > 1;
      const showSubtitleSelect = canPlay && subtitleOptions.length > 0;
      if (!showAudioSelect && !showSubtitleSelect) return '';
      return `<div class="play-options" id="play-options">
      ${showSubtitleSelect ? `<label class="play-option"><span>字幕</span><select class="play-option-select" id="detail-subtitle">
        <option value="auto"${selectedSub === 'auto' ? ' selected' : ''}>自动（默认 / 中文优先）</option>
        <option value="off"${selectedSub === 'off' ? ' selected' : ''}>关闭字幕</option>
        ${subtitleOptions.map((s, i) => `<option value="s${i}"${selectedSub === 's' + i ? ' selected' : ''}>${UI.esc(s.label || s.name || s.rel || ('字幕 ' + (i + 1)))}</option>`).join('')}
      </select></label>` : ''}
      ${showAudioSelect ? `<label class="play-option"><span>音轨</span><select class="play-option-select" id="detail-audio">
        <option value="auto"${selectedAudio === 'auto' ? ' selected' : ''}>自动（默认音轨）</option>
        ${audioTracks.map((t, i) => `<option value="a${i}"${selectedAudio === 'a' + i ? ' selected' : ''}>${UI.esc(audioTrackLabel(t, i) + (t.default ? ' · 默认' : ''))}</option>`).join('')}
      </select></label>` : ''}
      <span class="play-options-note">播放前设置，播放器内也可随时切换</span>
    </div>`;
    }

    setDetailPlayOptions(data.playOptions || {});
    const playOptionHtml = buildDetailPlayOptionsHtml();
    const partArt = bg || poster || '';
    const genreSet = new Set(item.genres || []);
    const castNames = new Set((item.actors || []).map((a) => a.name));
    const extraTags = Array.from(new Set(item.tags || [])).filter((t) => t && !genreSet.has(t) && !castNames.has(t)).slice(0, 12);
    const playBtnText = item.type === 'series' ? '播放第一集' : (p && p.position > 20 && !p.played ? '继续播放' : '播放');
    main.innerHTML = `<div class="page detail-page">
      <div class="detail-hero emby">
        <button class="detail-back" id="detail-back" type="button" title="返回上一级" aria-label="返回上一级">${UI.icon('back')}<span>返回</span></button>
        ${bg ? `<div class="detail-bg${hasBackdrop ? '' : ' poster-bg'}" style="background-image:url('${UI.esc(bg)}')"></div>` : ''}
        <div class="detail-shade"></div>
        <div class="detail-inner">
          <aside class="detail-side">
            <div class="detail-poster">
              ${poster ? `<img src="${UI.esc(poster)}" alt="${UI.esc(item.title)}">` : `<div class="poster-ph">${UI.icon(iconForLib(item.type === 'series' ? 'tvshows' : 'movies'))}</div>`}
              <div class="poster-badges">
                ${resLabel ? `<span class="poster-badge">${UI.esc(resLabel)}</span>` : ''}
                ${item.mpaa ? `<span class="poster-badge warn">${UI.esc(item.mpaa)}</span>` : ''}
              </div>
            </div>
          </aside>
          <div class="detail-main">
            <div class="detail-eyebrow">${UI.esc(UI.typeLabel(item.type) || '影片')}${item.year ? ' · ' + UI.esc(item.year) : ''}</div>
            <h1 class="detail-title">${UI.esc(item.title)}</h1>
            ${item.originalTitle && item.originalTitle !== item.title ? `<div class="detail-original">${UI.esc(item.originalTitle)}</div>` : ''}
            <div class="detail-facts">
              ${ratingText ? `<span class="fact-rating">${UI.esc(ratingText)}</span>` : ''}
              ${item.votes ? `<span class="fact-votes">${UI.esc(item.votes)} 人评分</span>` : ''}
              ${meta.filter((m) => m !== item.mpaa).map((m) => `<span>${UI.esc(m)}</span>`).join('<i class="fact-dot"></i>')}
            </div>
            ${techLine ? `<div class="detail-tech">${UI.esc(techLine)}</div>` : ''}
            <div class="detail-actions emby-actions">
              <button class="round-btn primary" id="play-main" title="${UI.esc(playBtnText)}" aria-label="${UI.esc(playBtnText)}">${UI.icon('play')}</button>
              ${p && p.position > 20 && !p.played ? `<button class="round-btn" id="play-from-start" title="从头播放" aria-label="从头播放">${UI.icon('rewind')}</button>` : ''}
              <button class="round-btn favorite-btn ${favOn ? 'on' : ''}" id="favorite-item" title="${favOn ? '取消收藏' : '加入收藏'}" aria-label="${favOn ? '取消收藏' : '加入收藏'}">${UI.icon('heart')}</button>
              <button class="round-btn" id="mark-watched" title="${p && p.played ? '标记未看' : '标记已看'}" aria-label="${p && p.played ? '标记未看' : '标记已看'}">${UI.icon('check')}</button>
              ${['movie', 'series', 'album'].includes(item.type) ? `<button class="round-btn" id="scrape-item" title="刮削 / 重新匹配" aria-label="刮削 / 重新匹配">${UI.icon('refresh')}</button>` : ''}
              ${item.type === 'series' ? `<button class="round-btn" id="rescan-lib" title="重扫本库" aria-label="重扫本库">${UI.icon('list')}</button>` : ''}
              <button class="round-btn" id="item-menu" title="更多" aria-label="更多">${UI.icon('more')}</button>
            </div>
            <div id="detail-play-options">${playOptionHtml}</div>
            ${p && p.position > 20 && !p.played ? `<div class="detail-progress">上次看到 ${UI.fmtDuration(p.position)}${p.duration ? ' / ' + UI.fmtDuration(p.duration) : ''}</div>` : ''}
            ${release ? `<div class="detail-release">${UI.esc(release)}</div>` : ''}
            <div class="detail-meta detail-genres">${(item.genres || []).map((g) => `<a class="chip chip-link" href="#/search?tag=${encodeURIComponent(g)}" title="查看同类型">${UI.esc(g)}</a>`).join('')}${item.studios && item.studios[0] ? `<span class="chip">${UI.esc(item.studios[0])}</span>` : ''}</div>
            ${extraTags.length ? `<div class="detail-meta detail-tags"><span class="detail-tag-label">标签</span>${extraTags.map((t) => `<a class="chip chip-link" href="#/search?tag=${encodeURIComponent(t)}" title="查看同标签">${UI.esc(t)}</a>`).join('')}</div>` : ''}
            ${item.plot ? `<div class="detail-plot" id="plot">${UI.esc(item.plot)}</div><button class="btn-more" id="plot-more">展开简介</button>` : ''}
          </div>
        </div>
      </div>
      ${parts.length ? `<div class="detail-parts">
        <div class="detail-section-head"><h2>额外部分</h2><span class="detail-parts-count">${parts.length} 个分段</span></div>
        <div class="detail-parts-row">${parts.map((part) => {
          const dur = part.tech && part.tech.durationSeconds ? UI.fmtDuration(part.tech.durationSeconds) : '';
          return `<button type="button" class="detail-part" data-part="${UI.esc(part.id)}" title="播放 ${UI.esc(item.title + (part.partLabel ? ' · ' + part.partLabel : ''))}">
            <span class="detail-part-art" style="${partArt ? `background-image:url('${UI.esc(partArt)}')` : ''}">
              ${partArt ? '' : `<span class="detail-part-ph">${UI.icon('image')}</span>`}
              <span class="detail-part-play">${UI.icon('play')}</span>
              ${part.partLabel ? `<span class="detail-part-badge">${UI.esc(part.partLabel)}</span>` : ''}
            </span>
            <span class="detail-part-name">${UI.esc(item.title)}</span>
            <span class="detail-part-meta">${UI.esc(part.partLabel || '分段')}${dur ? ' · ' + UI.esc(dur) : ''}</span>
          </button>`;
        }).join('')}</div>
      </div>` : ''}
      ${cast.length ? `<div class="detail-cast-strip">
        <div class="detail-section-head"><h2>演职人员</h2></div>
        <div class="detail-cast-list">${cast.map((a) => `<a class="cast-row person-link" href="#/actor/${encodeURIComponent(a.name)}" title="查看 ${UI.esc(a.name)} 的资料和作品">
          <span class="cast-avatar avatar">${a.thumb ? `<img loading="lazy" src="${UI.esc(API.mediaUrl(a.thumb))}" alt="" onerror="this.remove()">` : UI.icon('user')}</span>
          <span class="cast-meta"><b class="pname">${UI.esc(a.name)}</b>${a.role ? `<i>${UI.esc(a.role)}</i>` : ''}</span>
        </a>`).join('')}</div>
      </div>` : ''}
      <div id="item-body"></div>
      <div id="item-related" class="detail-related"></div>
    </div>`;

    const plotBtn = $('#plot-more');
    if (plotBtn) plotBtn.onclick = () => {
      const plot = $('#plot');
      const open = plot.classList.toggle('open');
      plotBtn.textContent = open ? '收起简介' : '展开简介';
    };

    $('#play-main').onclick = () => {
      if (item.type === 'series') return playFirstEpisode(data);
      if (item.type === 'season') return playFirstEpisodeOfSeason(data);
      if (item.type === 'album') return playFirstTrack(data);
      playOrDetail(item);
    };
    const fromStart = $('#play-from-start');
    if (fromStart) fromStart.onclick = () => { State.noResume = true; playOrDetail(item); };
    function bindDetailPlayOptions() {
      const subSelect = $('#detail-subtitle');
      if (subSelect) subSelect.onchange = () => {
        const value = subSelect.value;
        if (value === 'auto') {
          writeSubtitlePick(item.id, null);
          UI.toast('字幕：自动选择');
          return;
        }
        if (value === 'off') {
          writeSubtitlePick(item.id, { off: true });
          UI.toast('字幕：已关闭');
          return;
        }
        const sub = subtitleOptions[Number(value.slice(1))];
        if (!sub) return;
        writeSubtitlePick(item.id, {
          url: sub.url || '',
          name: sub.name || sub.rel || '',
          rel: sub.rel || sub.name || '',
          label: sub.label || sub.name || '字幕',
          lang: sub.lang || sub.language || '',
        });
        UI.toast('字幕：' + (sub.label || sub.name || '已选择'));
      };
      const audioSelect = $('#detail-audio');
      if (audioSelect) audioSelect.onchange = () => {
        const value = audioSelect.value;
        if (value === 'auto') {
          writeAudioPick(item.id, null);
          UI.toast('音轨：自动选择');
          return;
        }
        const track = audioTracks[Number(value.slice(1))];
        if (!track) return;
        writeAudioPick(item.id, {
          index: track.index,
          title: track.title || '',
          language: track.language || '',
          codec: track.codec || '',
          channels: track.channels || null,
        });
        UI.toast('音轨：' + audioTrackLabel(track, Number(value.slice(1))));
      };
    }
    bindDetailPlayOptions();
    document.querySelectorAll('.detail-part').forEach((btn) => {
      btn.onclick = () => {
        const part = parts.find((p) => p.id === btn.dataset.part);
        if (part) playOrDetail(part);
      };
    });
    const favBtn = $('#favorite-item');
    if (favBtn) favBtn.onclick = async () => {
      favBtn.disabled = true;
      try {
        const on = await toggleFavorite(item);
        favBtn.classList.toggle('on', on);
        favBtn.title = on ? '取消收藏' : '加入收藏';
        favBtn.setAttribute('aria-label', favBtn.title);
      } catch (e) {
        UI.toast('收藏操作失败：' + e.message, true);
      } finally { favBtn.disabled = false; }
    };
    $('#mark-watched').onclick = async () => {
      const cur = State.progressMap.get(item.id);
      await API.progress({ itemId: item.id, position: cur && cur.played ? 0 : (item.runtimeMin || 90) * 60, duration: (item.runtimeMin || 90) * 60, played: !(cur && cur.played), manual: true, at: Date.now() });
      State.noResume = true;
      renderRoute();
    };
    const rescan = $('#rescan-lib');
    if (rescan) rescan.onclick = () => { scanLibrary(item.libId); };
    const itemMenuBtn = $('#item-menu');
    if (itemMenuBtn) itemMenuBtn.onclick = (e) => {
      const r = itemMenuBtn.getBoundingClientRect();
      showItemMenu(item.id, { clientX: r.right - 8, clientY: r.bottom + 8 });
    };
    const detailHero = $('.detail-hero');
    if (detailHero) detailHero.oncontextmenu = (e) => { e.preventDefault(); showItemMenu(item.id, e); };

    const backBtn = $('#detail-back');
    if (backBtn) backBtn.onclick = () => {
      const prev = State.prevHash;
      if (prev && prev !== location.hash && !prev.startsWith('#/play')) { go(prev); return; }
      if (item.type === 'episode') {
        const series = data.series || (data.parent && data.parent.type === 'series' ? data.parent : null);
        if (series) { go('#/item/' + encodeURIComponent(series.id)); return; }
      }
      if (item.type === 'season' && data.parent) { go('#/item/' + encodeURIComponent(data.parent.id)); return; }
      go(item.libId ? '#/library/' + encodeURIComponent(item.libId) : '#/');
    };

    const scrapeBtn = $('#scrape-item');
    if (scrapeBtn) scrapeBtn.onclick = async () => {
      scrapeBtn.disabled = true;
      try {
        UI.toast('正在刮削…');
        const r = await API.scrape(item.id, true);
        if (r.mode === 'frame') UI.toast('未匹配到在线资料，已用视频随机一帧生成封面');
        else UI.toast('刮削完成：' + ((r.item && r.item.title) || item.title));
        if (r.warning) UI.toast(r.warning, true);
        State.itemCache.delete(item.id);
        await renderRoute();
      } catch (e) {
        UI.toast('刮削失败：' + e.message, true);
        scrapeBtn.disabled = false;
      }
    };

    // 子内容
    const bodyEl = $('#item-body');
    if (item.type === 'series') await renderSeries(bodyEl, data);
    else if (item.type === 'season') await renderSeasonEpisodes(bodyEl, item, data.children);
    else if (item.type === 'episode') await renderEpisodeInfo(bodyEl, data);
    else await renderMovieExtra(bodyEl, item);
    // 音轨/内封字幕需要 ffprobe；网盘文件可能耗时数秒，必须在详情页画出来之后再补。
    // 播放器打开时会自行探测，因此这里的失败不影响播放，只是少了下拉选择。
    async function hydrateDetailPlayOptions() {
      if (!canPlay) return;
      try {
        const po = await API.itemPlayOptions(item.id);
        if (seq !== State.renderSeq) return;
        const holder = $('#detail-play-options');
        if (!holder) return;
        setDetailPlayOptions(po);
        const html = buildDetailPlayOptionsHtml();
        if (holder.innerHTML === html) return;
        holder.innerHTML = html;
        bindDetailPlayOptions();
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
    hydrateDetailPlayOptions();
    // 相关推荐是锦上添花，先让首屏和图片请求占满带宽，再慢慢加载。
    setTimeout(() => { if (seq === State.renderSeq) loadItemRelated(item); }, 350);
  }

  /** 在同库内按有效类型/标签推荐影片，优先挑选能给出足够结果的标签，失败静默 */
  async function loadItemRelated(item) {
    const box = $('#item-related');
    if (!box || !item.libId) return;
    const bad = /高畫質|高画质|單體作品|单体作品|DMM獨家|DMM独家|^4K$|^VR$|^独占$|^獨佔$/i;
    const candidates = [];
    [...(item.genres || []), ...(item.tags || [])].forEach((t) => {
      const v = String(t || '').trim();
      if (!v || bad.test(v) || v === item.baseName || /^\d/.test(v) || candidates.includes(v)) return;
      candidates.push(v);
    });
    if (!candidates.length) return;
    try {
      const type = item.type === 'series' ? 'series' : item.type === 'movie' ? 'movie' : 'movie,series';
      let best = null;
      for (const tag of candidates.slice(0, 8)) {
        const r = await API.items({ tag, type, lib: item.libId, limit: 18 });
        const items = (r.items || []).filter((x) => x.id !== item.id && x.id !== item.parentId).slice(0, 12);
        if (!best || items.length > best.items.length) best = { tag, items };
        if (items.length >= 4) break;
      }
      if (!best || !best.items.length) return;
      box.innerHTML = `<div class="detail-section-head"><h2>相关标签 · ${UI.esc(best.tag)}</h2><a href="#/search?tag=${encodeURIComponent(best.tag)}">查看全部</a></div>${UI.row(best.items)}`;
    } catch { /* 推荐失败不影响详情页 */ }
  }

  async function renderSeries(root, data) {
    const item = data.item;
    const seasons = data.children || [];
    if (!seasons.length) {
      root.innerHTML = UI.empty('还没有识别到季/集，检查目录是否符合 tvshow.nfo + Season 01 结构', 'tv');
      return;
    }
    root.innerHTML = `<div class="section-head"><div class="section-title">剧集</div><div class="section-sub">${seasons.length} 季</div></div>
      <div class="season-tabs" id="season-tabs">${seasons.map((s, i) => `<button class="season-tab ${i === 0 ? 'on' : ''}" data-season="${UI.esc(s.id)}">${UI.esc(s.title || '第 ' + (s.season || i + 1) + ' 季')}</button>`).join('')}</div>
      <div id="episode-list"><div class="empty">加载中...</div></div>`;
    const tabs = $$('.season-tab', root);
    const loadSeason = async (sid) => {
      tabs.forEach((t) => t.classList.toggle('on', t.dataset.season === sid));
      const list = $('#episode-list');
      const d = await API.items({ parent: sid, type: 'episode', sort: 'episode', limit: 500 });
      State.currentEpisodes = d.items;
      State.currentSeasonId = sid;
      list.innerHTML = d.items.length ? d.items.map((ep) => epRow(ep, State.progressMap.get(ep.id))).join('') : UI.empty('这一季还没有集');
      $$('.episode', list).forEach((row) => {
        row.onclick = () => {
          const ep = d.items.find((x) => x.id === row.dataset.id);
          if (ep) playOrDetail(ep);
        };
      });
    };
    tabs.forEach((t) => { t.onclick = () => loadSeason(t.dataset.season); });
    await loadSeason(seasons[0].id);
  }

  function epRow(ep, p) {
    const thumb = API.img(ep, 'thumb', { w: 400 }) || API.img(ep, 'poster', { w: 400 });
    const pct = p && p.duration ? Math.min(100, Math.round((p.position / p.duration) * 100)) : 0;
    return `<div class="episode" data-id="${UI.esc(ep.id)}">
      <div class="ep-thumb">${thumb ? `<img loading="lazy" src="${UI.esc(thumb)}" onerror="this.remove()">` : ''}<span class="num">S${ep.season || 1}E${ep.episode || 1}</span></div>
      <div class="ep-body">
        <div class="ep-title"><span class="n">${String(ep.episode || 1).padStart(2, '0')}</span><span>${UI.esc(ep.title)}</span></div>
        <div class="ep-plot">${UI.esc(ep.plot || '')}</div>
        <div class="ep-meta">${ep.runtimeMin ? `<span>${ep.runtimeMin} 分钟</span>` : ''}${ep.aired ? `<span>${UI.esc(ep.aired)}</span>` : ''}${p && p.played ? '<span style="color:#3ecf8e">已看完</span>' : ''}${p && !p.played && p.position > 20 ? `<span style="color:#ffd166">看到 ${UI.fmtDuration(p.position)}</span>` : ''}</div>
        ${pct ? `<div class="ep-progress"><span style="width:${pct}%"></span></div>` : ''}
      </div>
      <div class="ep-play">${UI.icon('play')}</div>
    </div>`;
  }

  async function renderSeasonEpisodes(root, season, episodes) {
    root.innerHTML = `<div class="section-head"><div class="section-title">${UI.esc(season.title || '选集')}</div><div class="section-sub">${episodes.length} 集</div></div>
      <div id="episode-list">${episodes.length ? episodes.map((ep) => epRow(ep, State.progressMap.get(ep.id))).join('') : UI.empty('这一季还没有集')}</div>`;
    $$('.episode', root).forEach((row) => {
      row.onclick = () => {
        const ep = episodes.find((x) => x.id === row.dataset.id);
        if (ep) playOrDetail(ep);
      };
    });
  }

  async function renderEpisodeInfo(root, data) {
    const ep = data.item;
    const p = State.progressMap.get(ep.id);
    root.innerHTML = `<div class="section-head"><div class="section-title">本集信息</div></div>
      <div class="panel-card" style="background:var(--panel)">
        <div style="font-size:14px;font-weight:600;margin-bottom:8px">S${ep.season || 1}E${ep.episode || 1} · ${UI.esc(ep.title)}</div>
        <div style="color:var(--muted);line-height:1.8;font-size:13px">${UI.esc(ep.plot || '暂无简介')}</div>
        <div style="display:flex;gap:14px;margin-top:14px;font-size:12px;color:var(--muted-2)">
          ${ep.aired ? `<span>播出：${UI.esc(ep.aired)}</span>` : ''}${ep.runtimeMin ? `<span>时长：${ep.runtimeMin} 分钟</span>` : ''}${p ? `<span>进度：${UI.fmtDuration(p.position)}</span>` : ''}
        </div>
        ${data.next ? `<div style="margin-top:18px"><button class="btn" id="ep-next">下一集：${UI.esc(data.next.title)}</button></div>` : ''}
      </div>`;
    const nb = $('#ep-next');
    if (nb) nb.onclick = () => playOrDetail(data.next);
  }

  function renderAlbumPage(root, data, favOn) {
    const album = data.item;
    const tracks = data.children || [];
    const totalSec = tracks.reduce((n, t) => n + (Number(t.durationSeconds) || 0), 0);
    const cover = API.img(album, 'poster', { w: 600 });
    const bg = API.img(album, 'backdrop', { w: 1280 }) || cover;
    const albumArtist = album.albumArtist || album.artist || '';
    const totalText = totalSec >= 3600
      ? `${Math.floor(totalSec / 3600)} 小时 ${Math.round((totalSec % 3600) / 60)} 分钟`
      : (totalSec ? Math.round(totalSec / 60) + ' 分钟' : '');
    const metaBits = [album.year, tracks.length ? tracks.length + ' 首' : '', totalText].filter(Boolean);
    const artistHref = albumArtist && album.libId
      ? `#/artist/${encodeURIComponent(albumArtist)}?lib=${encodeURIComponent(album.libId)}`
      : '';
    root.innerHTML = `<div class="page album-page">
        ${bg ? `<div class="album-page-bg" style="background-image:url('${UI.esc(bg)}')"></div>` : ''}
        <button class="detail-back album-back" id="detail-back" type="button" title="返回上一级" aria-label="返回上一级">${UI.icon('back')}<span>返回</span></button>
        <div class="album-hero">
          <div class="album-cover xl">${cover ? `<img src="${UI.esc(cover)}" alt="${UI.esc(album.title)}">` : UI.icon('music')}</div>
          <div class="album-info">
            <div class="album-kicker">专辑</div>
            <h1 class="album-name">${UI.esc(album.title)}</h1>
            <div class="album-artist">${artistHref ? `<a class="album-artist-link" href="${UI.esc(artistHref)}">${UI.esc(albumArtist)}</a>` : UI.esc(albumArtist || '未知艺术家')}</div>
            <div class="album-meta">${metaBits.map((x) => UI.esc(x)).join(' · ')}</div>
            <div class="album-actions">
              ${tracks.length ? `<button class="btn primary" id="album-playall">${UI.icon('play')} 播放全部</button>` : ''}
              ${tracks.length ? `<button class="btn" id="album-playreverse">${UI.icon('sortDesc')} 倒序播放</button>` : ''}
              ${tracks.length ? `<button class="btn" id="album-shuffle">${UI.icon('shuffle')} 随机播放</button>` : ''}
              <button class="btn" id="album-scrape" title="在线补齐专辑信息与缺失歌词">${UI.icon('refresh')} 刮削</button>
              <button class="round-btn favorite-btn ${favOn ? 'on' : ''}" id="album-fav" title="${favOn ? '取消收藏' : '加入收藏'}" aria-label="${favOn ? '取消收藏' : '加入收藏'}">${UI.icon('heart')}</button>
              <button class="round-btn" id="album-more" title="更多" aria-label="更多">${UI.icon('more')}</button>
            </div>
          </div>
        </div>
        ${tracks.length ? `<div class="track-list album-track-list">${tracks.map((t, i) => `<div class="track-row" data-id="${UI.esc(t.id)}" data-index="${i}">
            <div class="track-no">${t.trackNumber || i + 1}</div>
            <div class="track-main"><div class="track-title">${UI.esc(t.title)}</div><div class="track-artist">${UI.esc(t.artist || albumArtist || '')}${t.hasLyrics ? ' · <span class="track-lrc">歌词</span>' : ''}</div></div>
            <div class="track-dur">${t.durationSeconds ? UI.fmtDuration(t.durationSeconds) : (t.runtimeMin ? t.runtimeMin + ' 分钟' : '')}</div>
            <div class="track-play">${UI.icon('play')}</div>
          </div>`).join('')}</div>` : UI.empty('这张专辑还没有可播放的曲目', 'music')}
      </div>`;
    const playAt = (i) => {
      const t = tracks[i];
      if (t) playTrack(t, tracks, i);
    };
    $$('.track-row', root).forEach((row) => {
      row.onclick = () => playAt(Number(row.dataset.index) || 0);
    });
    const all = $('#album-playall', root);
    if (all) all.onclick = () => playAt(0);
    const shuffle = $('#album-shuffle', root);
    if (shuffle) shuffle.onclick = () => {
      const order = tracks.map((t, i) => i).sort(() => Math.random() - 0.5);
      if (window.MusicPlayer) window.MusicPlayer.play(order.map((i) => tracks[i]), 0);
    };
    const reverse = $('#album-playreverse', root);
    if (reverse) reverse.onclick = () => {
      if (window.MusicPlayer && tracks.length) window.MusicPlayer.play(tracks.slice().reverse(), 0);
    };
    const albumScrape = $('#album-scrape', root);
    if (albumScrape) albumScrape.onclick = async () => {
      albumScrape.disabled = true;
      try {
        const r = await API.scrape(album.id, true);
        UI.toast(r.skipped ? (r.reason || '本地信息已完整') : '已更新专辑信息，缺失歌词会在后台补齐');
        State.itemCache.delete(album.id);
        renderRoute();
      } catch (e) {
        albumScrape.disabled = false;
        UI.toast(e.message, true);
      }
    };
    const backBtn = $('#detail-back', root);
    if (backBtn) backBtn.onclick = () => {
      const prev = State.prevHash;
      if (prev && prev !== location.hash && !prev.startsWith('#/play')) { go(prev); return; }
      go(album.libId ? '#/library/' + encodeURIComponent(album.libId) : '#/');
    };
    const favBtn = $('#album-fav', root);
    if (favBtn) favBtn.onclick = async () => {
      favBtn.disabled = true;
      try {
        const on = await toggleFavorite(album);
        favBtn.classList.toggle('on', on);
        favBtn.title = on ? '取消收藏' : '加入收藏';
        favBtn.setAttribute('aria-label', favBtn.title);
      } catch (e) {
        UI.toast('收藏操作失败：' + e.message, true);
      } finally { favBtn.disabled = false; }
    };
    const moreBtn = $('#album-more', root);
    if (moreBtn) moreBtn.onclick = (e) => {
      const r = moreBtn.getBoundingClientRect();
      showItemMenu(album.id, { clientX: r.right - 8, clientY: r.bottom + 8 });
    };
    const page = $('.album-page', root);
    if (page) page.oncontextmenu = (e) => { e.preventDefault(); showItemMenu(album.id, e); };
  }

  async function pageMusicArtist(main, name, libId) {
    const artist = String(name || '').trim();
    const lib = (State.config.libraries || []).find((l) => l.id === libId && l.type === 'music')
      || (State.config.libraries || []).find((l) => l.type === 'music');
    if (!artist || !lib) { main.innerHTML = UI.empty('歌手不存在'); return; }
    main.innerHTML = `<div class="page album-page"><div class="section-head"><div class="section-title">${UI.esc(artist)}</div><div class="section-sub">加载中...</div></div><div class="grid">${Array.from({ length: 8 }).map(() => '<div class="skeleton" style="aspect-ratio:1"></div>').join('')}</div></div>`;
    let tracks = [];
    try {
      let offset = 0;
      for (let i = 0; i < 10; i++) {
        const d = await API.items({ lib: lib.id, type: 'track', artist, sort: 'title', limit: 500, offset, compact: 1 });
        const rows = d.items || [];
        tracks = tracks.concat(rows);
        offset += rows.length;
        if (!rows.length || offset >= (Number(d.total) || 0)) break;
      }
    } catch (e) {
      main.innerHTML = UI.empty('读取歌手歌曲失败：' + e.message, 'music');
      return;
    }
    tracks.sort((a, b) => String(a.album || '').localeCompare(String(b.album || ''), 'zh-CN')
      || (Number(a.discNumber) || 1) - (Number(b.discNumber) || 1)
      || (Number(a.trackNumber) || 0) - (Number(b.trackNumber) || 0)
      || String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN'));
    const totalSec = tracks.reduce((n, t) => n + (Number(t.durationSeconds) || 0), 0);
    const albumCount = new Set(tracks.map((t) => t.album || t.parentId).filter(Boolean)).size;
    const cover = tracks.length ? API.img(tracks[0], 'poster', { w: 600 }) : '';
    const bg = tracks.length ? API.img(tracks[0], 'backdrop', { w: 1280 }) : '';
    const metaBits = [`${tracks.length} 首歌曲`, albumCount ? `${albumCount} 张专辑` : '', totalSec ? Math.round(totalSec / 60) + ' 分钟' : ''].filter(Boolean);
    main.innerHTML = `<div class="page album-page music-artist-page">
      ${bg ? `<div class="album-page-bg" style="background-image:url('${UI.esc(bg)}')"></div>` : ''}
      <button class="detail-back album-back" id="detail-back" type="button" title="返回上一级" aria-label="返回上一级">${UI.icon('back')}<span>返回</span></button>
      <div class="album-hero">
        <div class="music-artist-hero-avatar">${cover ? `<img src="${UI.esc(cover)}" alt="${UI.esc(artist)}">` : UI.icon('music')}</div>
        <div class="album-info">
          <div class="album-kicker">歌手</div>
          <h1 class="album-name">${UI.esc(artist)}</h1>
          <div class="album-meta">${metaBits.map((x) => UI.esc(x)).join(' · ')}</div>
          <div class="album-actions">
            ${tracks.length ? `<button class="btn primary" id="artist-playall">${UI.icon('sortAsc')} 顺序播放全部</button>` : ''}
            ${tracks.length ? `<button class="btn" id="artist-playreverse">${UI.icon('sortDesc')} 倒序播放全部</button>` : ''}
            ${tracks.length ? `<button class="btn" id="artist-shuffle">${UI.icon('shuffle')} 随机播放全部</button>` : ''}
            <button class="btn" id="artist-scrape" title="在线补齐这位歌手缺失的歌曲信息与歌词">${UI.icon('refresh')} 刮削缺失信息</button>
          </div>
        </div>
      </div>
      ${tracks.length ? `<div class="track-list album-track-list music-artist-tracks">${tracks.map((t, i) => `<div class="track-row" data-id="${UI.esc(t.id)}" data-index="${i}">
          <div class="track-no">${t.trackNumber || i + 1}</div>
          <div class="track-main"><div class="track-title">${UI.esc(t.title)}</div><div class="track-artist">${UI.esc(t.album || '')}${t.hasLyrics ? ' · <span class="track-lrc">歌词</span>' : ''}</div></div>
          <div class="track-dur">${t.durationSeconds ? UI.fmtDuration(t.durationSeconds) : ''}</div>
          <div class="track-play">${UI.icon('play')}</div>
        </div>`).join('')}</div>` : UI.empty('这位歌手还没有可播放的歌曲', 'music')}
    </div>`;
    const queue = tracks;
    const playAt = (i) => {
      const t = tracks[i];
      if (!t) return;
      rememberItem(t.id);
      playTrack(t, queue, i);
    };
    $$('.track-row', main).forEach((row) => {
      row.onclick = () => playAt(Number(row.dataset.index) || 0);
    });
    const playAll = $('#artist-playall', main);
    if (playAll) playAll.onclick = () => { if (tracks.length) playTrack(tracks[0], queue, 0); };
    const playReverse = $('#artist-playreverse', main);
    if (playReverse) playReverse.onclick = () => { if (tracks.length && window.MusicPlayer) window.MusicPlayer.play(tracks.slice().reverse(), 0); };
    const shuffle = $('#artist-shuffle', main);
    if (shuffle) shuffle.onclick = () => {
      if (!tracks.length || !window.MusicPlayer) return;
      const order = tracks.map((t, i) => i);
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
      window.MusicPlayer.play(order.map((i) => tracks[i]), 0);
    };
    const scrape = $('#artist-scrape', main);
    if (scrape) scrape.onclick = async () => {
      scrape.disabled = true;
      UI.toast('开始补齐这位歌手的歌曲信息…');
      try {
        const libIdForScrape = lib.id;
        const r = await API.musicScrape({ libId: libIdForScrape, artist, force: false });
        if (r && r.status && r.status.running) {
          const timer = setInterval(async () => {
            if (!document.body.contains(scrape)) { clearInterval(timer); return; }
            const st = await API.musicScrapeStatus(libIdForScrape).catch(() => null);
            const s = st && st.scrape;
            if (s && !s.running) {
              clearInterval(timer);
              scrape.disabled = false;
              UI.toast(`音乐信息补齐完成：更新 ${s.matched || 0}，跳过 ${s.skipped || 0}`);
              renderRoute();
            }
          }, 3000);
        } else {
          scrape.disabled = false;
          UI.toast('音乐信息已是最新');
        }
      } catch (e) {
        scrape.disabled = false;
        UI.toast(e.message, true);
      }
    };
    const back = $('#detail-back', main);
    if (back) back.onclick = () => {
      const prev = State.prevHash;
      if (prev && prev !== location.hash && !prev.startsWith('#/play')) { go(prev); return; }
      go('#/library/' + encodeURIComponent(lib.id));
    };
  }

  async function renderMovieExtra(root, item) {
    const tech = item.tech || {};
    const langs = (arr) => (arr || []).map((x) => (x === 'und' ? '未标注' : x)).join(' / ');
    const fmtDate = (ts) => {
      if (!ts) return '';
      const d = new Date(ts);
      return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    };
    const res = tech.width && tech.height ? `${tech.width}×${tech.height}` : '';
    const video = [res, tech.videoCodec ? String(tech.videoCodec).toUpperCase() : '', tech.aspect || '', tech.durationSeconds ? UI.fmtDuration(tech.durationSeconds) : ''].filter(Boolean).join(' · ');
    const audio = [tech.audioCodec ? String(tech.audioCodec).toUpperCase() : '', tech.audioChannels ? tech.audioChannels + '.0' : '', langs(tech.audioLanguages)].filter(Boolean).join(' · ');
    const subs = langs(tech.subtitleLanguages);
    const external = Object.entries(item.ids || {}).filter(([, v]) => v).map(([k, v]) => `${k.toUpperCase()} ${v}`).join(' · ');
    const rows = [
      ['文件路径', item.path, true],
      ['文件大小', item.size ? UI.fmtSize(item.size) : ''],
      ['添加时间', fmtDate(item.addedAt)],
      ['发行日期', item.premiered || ''],
      ['视频', video],
      ['音频', audio],
      ['字幕', subs || '无'],
      ['片商', (item.studios || []).join(' / ')],
      ['导演', (item.directors || []).join(' / ')],
      ['编剧', (item.writers || []).join(' / ')],
      ['类型', (item.genres || []).join(' / ')],
      ['标签', (item.tags || []).join(' / '), true],
      ['评分', item.rating ? `${Number(item.rating).toFixed(1)} 分${item.votes ? ' · ' + item.votes + ' 人' : ''}` : ''],
      ['外部链接', external],
    ].filter(([, v]) => v);
    let html = '';
    if (item.tagline) {
      html += `<div class="section-head"><div class="section-title">一句话</div></div><div style="color:var(--muted);font-style:italic;margin-bottom:8px">“${UI.esc(item.tagline)}”</div>`;
    }
    if (rows.length) {
      html += `<div class="detail-extra"><div class="detail-section-head"><h2>其他信息</h2></div><div class="info-grid">${rows.map(([k, v, wide]) => `<div class="info-item${wide ? ' info-wide' : ''}"><span>${UI.esc(k)}</span><b>${UI.esc(v)}</b></div>`).join('')}</div></div>`;
    }
    root.innerHTML = html;
    const versions = item.versions || [];
    if (versions.length > 1) {
      root.innerHTML += `<div class="section-head"><div class="section-title">版本</div><div class="section-sub">${versions.length} 个文件</div></div>
        <div class="season-tabs version-tabs">${versions.map((v) => `<button class="season-tab version-tab" data-v="${UI.esc(v.id)}">${UI.esc(v.label || v.id)}${v.id === item.id ? ' · 默认' : ''}</button>`).join('')}</div>`;
      $$('.version-tab', root).forEach((btn) => {
        btn.onclick = () => playOrDetail(item, btn.dataset.v);
      });
    }
  }

  async function playFirstEpisode(data) {
    const seasons = data.children || [];
    if (!seasons.length) return;
    const eps = await API.items({ parent: seasons[0].id, type: 'episode', sort: 'episode', limit: 1 });
    if (eps.items[0]) playOrDetail(eps.items[0]);
  }
  async function playFirstEpisodeOfSeason(data) {
    if (data.children && data.children[0]) playOrDetail(data.children[0]);
  }
  async function playFirstTrack(data) {
    if (!data.children || !data.children.length) return;
    if (window.MusicPlayer) { window.MusicPlayer.play(data.children, 0); return; }
    playOrDetail(data.children[0]);
  }

  // ---------- 搜索 ----------

  async function pageSearch(main, q, opts = {}) {
    const tag = String(opts.tag || '').trim();
    const input = $('#search-input');
    if (input) { input.value = q; }
    if (!q.trim() && !tag) {
      main.innerHTML = `<div class="page">${UI.empty('输入关键词开始搜索', 'search')}</div>`;
      return;
    }
    const label = tag ? `标签 “<b>${UI.esc(tag)}</b>”` : `搜索 “<b>${UI.esc(q)}</b>”`;
    main.innerHTML = `<div class="page"><div class="search-head">${label} ...</div><div class="grid">${Array.from({ length: 8 }).map(() => '<div class="skeleton" style="aspect-ratio:2/3"></div>').join('')}</div></div>`;
    const data = await API.search(tag ? { tag } : { q });
    let artistHits = [];
    if (!tag && q.trim()) {
      const musicLibs = (State.config.libraries || []).filter((l) => l.type === 'music');
      for (const ml of musicLibs.slice(0, 3)) {
        const r = await API.musicArtists(ml.id).catch(() => null);
        const rows = (r && r.artists) || [];
        for (const a of rows) {
          if (a.name && a.name.toLowerCase().includes(q.trim().toLowerCase())) {
            artistHits.push({ ...a, libId: ml.id });
          }
        }
      }
      artistHits = artistHits.sort((a, b) => b.trackCount - a.trackCount).slice(0, 6);
    }
    const artistBar = artistHits.length
      ? `<div class="search-artist-bar"><span class="search-artist-label">歌手</span>${artistHits.map((a) => `<a class="search-artist-chip" href="#/artist/${encodeURIComponent(a.name)}?lib=${encodeURIComponent(a.libId)}">${UI.esc(a.name)}<em>${a.trackCount} 首</em></a>`).join('')}</div>`
      : '';
    const emptyText = tag ? `没有找到标签“${UI.esc(tag)}”的内容` : '没有找到相关内容，换个关键词试试';
    const more = data.total > data.items.length
      ? `<div class="search-more-wrap"><button class="btn" id="search-more">加载更多（已显示 ${data.items.length} / ${data.total}）</button></div>`
      : '';
    main.innerHTML = `<div class="page"><div class="search-head">${label} 找到 <b>${data.total}</b> 个结果</div>${artistBar}<div id="search-grid">${data.items.length ? UI.grid(data.items) : UI.empty(emptyText, 'search')}</div>${more}</div>`;
    UI.bindCards(main, (id) => go('#/item/' + encodeURIComponent(id)));
    const moreBtn = $('#search-more');
    if (moreBtn) {
      let shown = data.items;
      moreBtn.onclick = async () => {
        moreBtn.disabled = true;
        try {
          const next = await API.search(tag ? { tag, offset: shown.length, limit: 80 } : { q, offset: shown.length, limit: 80 });
          shown = shown.concat(next.items);
          const grid = $('#search-grid .grid');
          if (grid) next.items.forEach((item) => grid.insertAdjacentHTML('beforeend', UI.card(item)));
          if (!next.items.length || shown.length >= next.total) moreBtn.remove();
          else moreBtn.textContent = `加载更多（已显示 ${shown.length} / ${next.total}）`;
          UI.bindCards(main, (id) => go('#/item/' + encodeURIComponent(id)));
        } catch (e) {
          UI.toast(e.message, true);
          moreBtn.disabled = false;
        }
      };
    }
  }

  // ---------- 演员 ----------

  async function pageActor(main, name) {
    if (!name) {
      main.innerHTML = `<div class="page">${UI.empty('演员不存在', 'user')}</div>`;
      return;
    }
    pauseActorPolling();
    State.actorName = name;
    State.actorSig = '';
    main.innerHTML = `<div class="page"><div class="actor-hero skeleton" style="height:220px"></div><div class="grid">${Array.from({ length: 8 }).map(() => '<div class="skeleton" style="aspect-ratio:2/3"></div>').join('')}</div></div>`;
    let data;
    try {
      data = await API.actor(name);
    } catch (e) {
      main.innerHTML = `<div class="page">${UI.empty('演员资料加载失败：' + UI.esc(e.message), 'user')}</div>`;
      return;
    }
    renderActorPage(main, name, data);
    State.actorSig = actorSig(data);
    if (data.pending) startActorPolling(name);
  }

  function safeExternalUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
      const u = new URL(raw, location.href);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '';
    } catch { return ''; }
  }

  function actorMetaHtml(profile) {
    const sourceName = {
      tmdb: 'TMDB', wikipedia: '维基百科', douban: '豆瓣', laoshi: '老师图鉴', minnano: 'minnano', gfriends: 'gfriends',
    }[profile.provider] || '本地资料';
    const meta = [
      sourceName,
      profile.birthday ? '生日 ' + profile.birthday : '',
      profile.placeOfBirth ? '出生地 ' + profile.placeOfBirth : '',
      profile.knownFor ? profile.knownFor : '',
    ].filter(Boolean);
    const sourceUrl = safeExternalUrl(profile.sourceUrl);
    const source = sourceUrl
      ? `<a class="actor-source" href="${UI.esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">资料来源</a>`
      : '';
    return meta.map((m) => `<span>${UI.esc(m)}</span>`).join('<span class="sep"></span>') + source;
  }

  /** 结构化演员资料：基础字段、标签、时间线、奖项和公开主页 */
  function actorProfileHtml(profile) {
    const facts = {};
    const add = (key, value) => {
      const k = String(key || '').trim();
      const v = Array.isArray(value) ? value.filter(Boolean).join('、') : String(value || '').trim();
      if (k && v && !facts[k]) facts[k] = v;
    };
    if (profile.facts && typeof profile.facts === 'object' && !Array.isArray(profile.facts)) {
      for (const [key, value] of Object.entries(profile.facts)) add(key, value);
    }
    if (profile.aliases && profile.aliases.length) add('别名', profile.aliases);
    if (profile.country) add('国家 / 地区', profile.country);
    if (profile.role) add('职业', profile.role);
    if (profile.debutYear) add('出道年份', profile.debutYear);
    if (profile.birthday) add('出生日期', profile.birthday);
    if (profile.placeOfBirth) add('出生地', profile.placeOfBirth);
    if (profile.knownFor) add('代表身份', profile.knownFor);
    const tags = Array.isArray(profile.tags) ? profile.tags.filter(Boolean) : [];
    const timeline = Array.isArray(profile.timeline) ? profile.timeline.filter((x) => x && (x.year || x.title || x.text)) : [];
    const awards = Array.isArray(profile.awards) ? profile.awards.filter((x) => x && (x.year || x.title || x.text)) : [];
    const socialLinks = Array.isArray(profile.socialLinks)
      ? profile.socialLinks.filter((x) => x && /^https?:\/\//i.test(String(x.url || '')))
      : [];
    if (!Object.keys(facts).length && !tags.length && !timeline.length && !awards.length && !socialLinks.length) return '';
    const factsHtml = Object.keys(facts).length
      ? `<div class="actor-facts">${Object.entries(facts).map(([k, v]) => `<div class="actor-fact"><span>${UI.esc(k)}</span><b>${UI.esc(v)}</b></div>`).join('')}</div>`
      : '';
    const tagsHtml = tags.length
      ? `<div class="actor-tags">${tags.map((tag) => `<span>${UI.esc(tag)}</span>`).join('')}</div>` : '';
    const timelineHtml = timeline.length
      ? `<ol class="actor-timeline">${timeline.map((item) => `<li><span>${UI.esc(item.year || '')}</span><div><b>${UI.esc(item.title || '')}</b>${item.text ? `<p>${UI.esc(item.text)}</p>` : ''}</div></li>`).join('')}</ol>`
      : '';
    const awardsHtml = awards.length
      ? `<ol class="actor-timeline actor-awards">${awards.map((item) => `<li><span>${UI.esc(item.year || '')}</span><div><b>${UI.esc(item.title || '')}</b>${item.text ? `<p>${UI.esc(item.text)}</p>` : ''}</div></li>`).join('')}</ol>`
      : '';
    const socialHtml = socialLinks.length
      ? `<div class="actor-social">${socialLinks.map((item) => `<a href="${UI.esc(item.url)}" target="_blank" rel="noopener noreferrer">${UI.esc(item.label || item.url)}</a>`).join('')}</div>`
      : '';
    return `<div class="actor-profile">
      ${factsHtml ? `<section class="actor-profile-block"><h3>资料</h3>${factsHtml}</section>` : ''}
      ${tagsHtml ? `<section class="actor-profile-block"><h3>标签</h3>${tagsHtml}</section>` : ''}
      ${timelineHtml ? `<section class="actor-profile-block"><h3>演艺经历</h3>${timelineHtml}</section>` : ''}
      ${awardsHtml ? `<section class="actor-profile-block"><h3>荣誉奖项</h3>${awardsHtml}</section>` : ''}
      ${socialHtml ? `<section class="actor-profile-block"><h3>公开主页</h3>${socialHtml}</section>` : ''}
    </div>`;
  }

  function actorHasProfileDetails(profile) {
    return !!(profile && (
      (profile.facts && Object.keys(profile.facts).length)
      || (profile.aliases && profile.aliases.length)
      || (profile.tags && profile.tags.length)
      || (profile.timeline && profile.timeline.length)
      || (profile.awards && profile.awards.length)
      || (profile.socialLinks && profile.socialLinks.length)
    ));
  }

  /** 内容指纹：只有资料真的变了才更新 DOM，避免轮询导致整页闪动 */
  function actorSig(data) {
    const a = data.actor || {};
    return [a.key || '', a.provider || '', a.biography || '', a.birthday || '', a.placeOfBirth || '', a.knownFor || '',
      JSON.stringify(a.facts || {}), JSON.stringify(a.tags || []), JSON.stringify(a.timeline || []),
      JSON.stringify(a.awards || []), JSON.stringify(a.socialLinks || []),
      data.pending ? 1 : 0, (data.items || []).length, data.total || 0, data.failed ? 1 : 0].join('|');
  }

  function renderActorPage(main, name, data) {
    const profile = data.actor || { name };
    const items = data.items || [];
    const img = profile.key ? API.actorImage(profile.key) : '';
    const profileHtml = actorProfileHtml(profile);
    const bioFallback = actorHasProfileDetails(profile)
      ? '暂无文字简介，以下为已抓取的结构化资料。'
      : '暂无演员简介。日文名演员会优先查老师图鉴，配置 TMDB Key 后也会尝试 TMDB，并可用维基百科补充；没有外部资料时仍可查看本地作品。';
    main.innerHTML = `<div class="page">
      <div class="actor-back-row"><button class="btn ghost actor-back" id="actor-back" type="button">${UI.icon('back')}返回上一级</button></div>
      <div class="actor-hero">
        <div class="actor-avatar">${img ? `<img src="${UI.esc(img)}" alt="${UI.esc(name)}" onerror="this.remove()">` : UI.icon('user')}</div>
        <div class="actor-body">
          <div class="section-head"><div class="section-title actor-title">${UI.esc(profile.name || name)}</div><div class="section-sub actor-sub">参演 ${data.total || items.length} 部作品</div></div>
          <div class="detail-meta actor-meta">${actorMetaHtml(profile)}</div>
          <div class="actor-bio">${profile.biography ? UI.esc(profile.biography) : bioFallback}</div>
          ${profileHtml}
          <div class="detail-actions">
            <button class="btn" id="actor-scrape">${UI.icon('refresh')}手动刮削演员资料</button>
            ${data.pending ? '<span class="actor-pending">正在自动获取演员资料…</span>' : ''}
          </div>
        </div>
      </div>
      <div class="section-head"><div class="section-title">参演作品</div><div class="section-sub">${data.total || items.length} 部</div></div>
      ${items.length ? `<div id="actor-grid" data-count="${items.length}">${UI.grid(items)}</div>` : `<div id="actor-empty">${UI.empty('这个演员还没有可显示的本地作品', 'film')}</div>`}
    </div>`;
    if (items.length) UI.bindCards($('#actor-grid'), (id) => go('#/item/' + encodeURIComponent(id)));
    const backBtn = $('#actor-back');
    if (backBtn) backBtn.onclick = () => {
      const prev = State.prevHash;
      if (prev && prev !== location.hash && !prev.startsWith('#/actor/') && !prev.startsWith('#/play')) { go(prev); return; }
      go('#/');
    };
    const scrapeBtn = $('#actor-scrape');
    if (scrapeBtn) scrapeBtn.onclick = async () => {
      scrapeBtn.disabled = true;
      scrapeBtn.textContent = '正在刮削…';
      try {
        await API.scrapeActor(name, true);
        UI.toast('演员资料已更新');
        State.actorSig = '';
        const data2 = await API.actor(name);
        updateActorPage($('#main'), name, data2);
        State.actorSig = actorSig(data2);
      } catch (e) {
        UI.toast('演员资料刮削失败：' + e.message, true);
        scrapeBtn.disabled = false;
        scrapeBtn.textContent = '手动刮削演员资料';
      }
    };
  }

  /** 原地更新演员页：只改变化的节点，不重建整页 */
  function updateActorPage(main, name, data) {
    if (!main) return;
    const profile = data.actor || { name };
    const title = main.querySelector('.actor-title');
    if (title && profile.name) title.textContent = profile.name;
    const sub = main.querySelector('.actor-sub');
    if (sub) sub.textContent = `参演 ${data.total || (data.items || []).length} 部作品`;
    const meta = main.querySelector('.actor-meta');
    if (meta) meta.innerHTML = actorMetaHtml(profile);
    const bio = main.querySelector('.actor-bio');
    if (bio) {
      const text = profile.biography || (actorHasProfileDetails(profile)
        ? '暂无文字简介，以下为已抓取的结构化资料。'
        : '暂无演员简介。日文名演员会优先查老师图鉴，配置 TMDB Key 后也会尝试 TMDB，并可用维基百科补充；没有外部资料时仍可查看本地作品。');
      if (bio.textContent !== text) bio.textContent = text;
    }
    const profileHtml = actorProfileHtml(profile);
    let profileEl = main.querySelector('.actor-profile');
    if (profileHtml) {
      if (profileEl) profileEl.outerHTML = profileHtml;
      else if (bio) bio.insertAdjacentHTML('afterend', profileHtml);
    } else if (profileEl) {
      profileEl.remove();
    }
    const pendingEl = main.querySelector('.actor-pending');
    if (data.pending && !pendingEl) {
      const actions = main.querySelector('.detail-actions');
      if (actions) actions.insertAdjacentHTML('beforeend', '<span class="actor-pending">正在自动获取演员资料…</span>');
    } else if (!data.pending && pendingEl) {
      pendingEl.remove();
    }
    const avatar = main.querySelector('.actor-avatar');
    if (avatar && profile.key && !avatar.querySelector('img')) {
      avatar.innerHTML = `<img src="${UI.esc(API.actorImage(profile.key))}" alt="${UI.esc(name)}" onerror="this.remove()">`;
    }
    const items = data.items || [];
    let grid = main.querySelector('#actor-grid');
    if (items.length && !grid) {
      const empty = main.querySelector('#actor-empty');
      const html = `<div id="actor-grid" data-count="${items.length}">${UI.grid(items)}</div>`;
      if (empty) empty.outerHTML = html;
      else {
        const head = main.querySelector('.section-head:last-of-type');
        if (head) head.insertAdjacentHTML('afterend', html);
      }
      grid = main.querySelector('#actor-grid');
      if (grid) UI.bindCards(grid, (id) => go('#/item/' + encodeURIComponent(id)));
    } else if (grid && grid.dataset.count !== String(items.length)) {
      grid.dataset.count = items.length;
      grid.innerHTML = UI.grid(items);
      UI.bindCards(grid, (id) => go('#/item/' + encodeURIComponent(id)));
    }
  }

  function startActorPolling(name) {
    if (State.actorTimer && State.actorName === name) return;
    pauseActorPolling();
    const token = ++State.actorSeq;
    State.actorName = name;
    let tries = 0;
    State.actorTimer = setInterval(async () => {
      if (!State.route.startsWith('/actor/') || State.actorName !== name || State.actorSeq !== token) { pauseActorPolling(); return; }
      if (State.actorInflight) return;
      State.actorInflight = true;
      tries++;
      try {
        const data = await API.actor(name);
        if (!State.route.startsWith('/actor/') || State.actorName !== name || State.actorSeq !== token) return;
        const sig = actorSig(data);
        if (sig !== State.actorSig) {
          State.actorSig = sig;
          updateActorPage($('#main'), name, data);
        }
        if (!data.pending || (data.actor && data.actor.key) || data.failed || tries >= 8) pauseActorPolling();
      } catch {
        if (tries >= 8) pauseActorPolling();
      } finally {
        State.actorInflight = false;
      }
    }, 2500);
  }

  function pauseActorPolling() {
    if (State.actorTimer) { clearInterval(State.actorTimer); State.actorTimer = null; }
    State.actorSeq++;
  }

  // ---------- 设置 ----------

  const SETTINGS_TABS = [
    { id: 'sources', label: '刮削接口', icon: 'film' },
    { id: 'aggregator', label: '点播源', icon: 'globe' },
    { id: 'live', label: '直播源', icon: 'tv' },
    { id: 'network', label: '网络与代理', icon: 'cloud' },
    { id: 'libraries', label: '媒体库', icon: 'folder' },
    { id: 'scan', label: '扫描与入库', icon: 'path' },
    { id: 'subtitles', label: '字幕库', icon: 'subtitles' },
    { id: 'tasks', label: '刮削任务', icon: 'refresh' },
    { id: 'users', label: '用户与登录', icon: 'user' },
    { id: 'versions', label: '版本与备份', icon: 'download' },
    { id: 'runtime', label: '运行状态', icon: 'settings' },
  ];

  function settingsTabsHtml(active) {
    return `<div class="settings-tabs">${SETTINGS_TABS.map((t) => `<button class="settings-tab ${t.id === active ? 'active' : ''}" data-tab="${t.id}">${UI.icon(t.icon)}<span>${UI.esc(t.label)}</span></button>`).join('')}</div>`;
  }

  function probeStatusMeta(status) {
    if (status === 'ok') return { cls: 'ok', text: '可访问' };
    if (status === 'blocked') return { cls: 'bad', text: '不可访问' };
    if (status === 'unknown' || status === 'key') return { cls: 'warn', text: '无法探测' };
    if (status) return { cls: 'bad', text: '连接失败' };
    return { cls: 'idle', text: '未检测' };
  }

  function probeSummaryHtml(probe) {
    const s = (probe && probe.summary) || { ok: 0, blocked: 0, unknown: 0, error: 0, total: 0, percent: 0 };
    const running = probe && probe.status === 'running';
    const total = (probe && probe.total) || s.total || 0;
    const done = probe ? probe.done || 0 : 0;
    const last = probe && probe.finishedAt
      ? new Date(probe.finishedAt).toLocaleString('zh-CN', { hour12: false })
      : '尚未检测';
    const pct = total ? Math.round((s.ok / total) * 100) : 0;
    const disabled = (Array.isArray(probe && probe.autoDisabled) ? probe.autoDisabled : []).filter((x) => {
      const src = (State.sources || []).find((s) => s.id === x.id);
      return !!src && src.enabled === false;
    });
    const disabledNames = disabled.slice(0, 6).map((x) => x.name || x.id).join('、') + (disabled.length > 6 ? ' 等' : '');
    return `<div class="probe-summary">
      <div class="probe-ring ${running ? 'running' : ''}" style="--p:${pct}"><b>${running ? Math.round((done / Math.max(1, total)) * 100) : pct}%</b></div>
      <div class="probe-facts">
        <div class="probe-fact"><span class="dot bad"></span>不可访问 <b>${s.blocked || 0}</b></div>
        <div class="probe-fact"><span class="dot warn"></span>无法探测 <b>${s.unknown || 0}</b></div>
        <div class="probe-fact"><span class="dot ok"></span>可访问 <b>${s.ok || 0}</b></div>
        <div class="probe-last">${running ? `正在检测 ${done} / ${total} · ${UI.esc(probe.current || '')}` : `上次检测 ${UI.esc(last)} · 共 ${total || s.total || 0} 个来源`}</div>
        ${!running && disabled.length ? `<div class="probe-auto">已自动关闭 ${disabled.length} 个不可用接口：${UI.esc(disabledNames)}</div>` : ''}
      </div>
    </div>`;
  }

  function sourceRowHtml(src, probe) {
    const health = (probe && probe.results && probe.results[src.id]) || src.health || {};
    const meta = probeStatusMeta(health.status);
    const kind = src.kind === 'actor' ? '演员' : src.kind === 'both' ? '影片/演员' : '影片';
    const domain = src.adapter === 'localframe'
      ? '本机视频，无需联网'
      : String(src.base || src.probe || '').replace(/^https?:\/\//, '').split('/')[0];
    const reason = health.reason || (src.needKey && !src.hasKey ? '缺少凭据' : '—');
    const elapsed = health.elapsedMs ? health.elapsedMs + 'ms' : '—';
    const onlyProbe = src.adapter === 'none';
    const localFrame = src.adapter === 'localframe';
    const parsed = !onlyProbe && !localFrame && src.adapter !== 'html';
    const selfBtn = parsed && !onlyProbe && !['localframe', 'gfriends'].includes(src.adapter)
      ? `<button class="icon-btn" data-src-selftest="${UI.esc(src.id)}" title="刮削自测：用示例番号真实解析一次" style="width:30px;height:30px">${UI.icon('search')}</button>`
      : '';
    const keyBtn = src.needKey
      ? `<button class="icon-btn" data-src-key="${UI.esc(src.id)}" title="设置凭据" style="width:30px;height:30px">${UI.icon('key')}</button>`
      : '';
    const delBtn = src.custom
      ? `<button class="icon-btn" data-src-del="${UI.esc(src.id)}" title="删除接口" style="width:30px;height:30px">${UI.icon('trash')}</button>`
      : '';
    const stats = src.stats ? `<span class="src-stat">命中 ${src.stats.ok || 0} / 失败 ${src.stats.fail || 0}</span>` : '';
    return `<div class="src-row ${src.enabled === false ? 'off' : ''}" data-src="${UI.esc(src.id)}">
      <div class="src-name-cell">
        <label class="switch"><input type="checkbox" data-src-toggle="${UI.esc(src.id)}" ${src.enabled !== false ? 'checked' : ''}><i></i></label>
        <div class="src-name-main">
          <div class="src-name">${UI.esc(src.name)} <span class="chip src-kind">${kind}</span>${onlyProbe ? '<span class="chip">仅检测</span>' : ''}${localFrame ? '<span class="chip">本地功能</span>' : parsed ? '<span class="chip accent">专用解析</span>' : ''}${src.hasKey ? '<span class="chip accent">已配凭据</span>' : ''}</div>
          <div class="src-host">${UI.esc(domain)}${stats}</div>
        </div>
      </div>
      <div class="src-status"><span class="pill ${meta.cls}">${meta.text}</span></div>
      <div class="src-reason" title="${UI.esc(reason)}">${UI.esc(reason)}</div>
      <div class="src-elapsed">${elapsed}</div>
      <div class="src-actions">
        <button class="icon-btn" data-src-test="${UI.esc(src.id)}" title="重新检测该接口（不自动关闭）" style="width:30px;height:30px">${UI.icon('refresh')}</button>
        ${selfBtn}${keyBtn}${delBtn}
      </div>
    </div>`;
  }

  function sourceRowsHtml(sources, probe) {
    const list = sources || [];
    if (!list.length) return '<div class="src-empty">还没有可用的刮削接口</div>';
    return list.map((s) => sourceRowHtml(s, probe)).join('');
  }

  // ---------- 设置：在线影视点播源 ----------

  function aggStatusMeta(st) {
    if (!st) return { cls: 'idle', text: '未测试' };
    return st.ok ? { cls: 'ok', text: '可用' } : { cls: 'bad', text: '不可用' };
  }

  function aggLatency(src) {
    const st = src && (src.lastStatus || src.lastTest);
    const n = Number(st && st.ms || src && src.latencyMs);
    return Number.isFinite(n) && n > 0 ? n : Infinity;
  }

  function aggSourceRowsHtml(list) {
    const rows = (list || []).slice();
    if (!rows.length) return '<div class="src-empty">还没有点播源，点下方「新增点播源」添加 LibreTV / Apple CMS 接口。</div>';
    const mode = State.aggregatorSort || 'latency';
    rows.sort((a, b) => {
      if (mode === 'name') return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
      if (mode === 'status') {
        const sa = (a.lastStatus || a.lastTest || {}).ok;
        const sb = (b.lastStatus || b.lastTest || {}).ok;
        if (sa !== sb) return sa === true ? -1 : sb === true ? 1 : 0;
      }
      if ((a.enabled !== false) !== (b.enabled !== false)) return a.enabled === false ? 1 : -1;
      const la = aggLatency(a);
      const lb = aggLatency(b);
      if (la !== lb) return mode === 'latency-desc' ? lb - la : la - lb;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    });
    return rows.map((src) => {
      const st = src.lastStatus || src.lastTest || null;
      const meta = aggStatusMeta(st);
      const host = String(src.url || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      const delay = aggLatency(src);
      return `<div class="src-row agg-src-row ${src.enabled === false ? 'off' : ''}" data-agg-row="${UI.esc(src.id)}">
        <div class="src-name-cell">
          <label class="switch"><input type="checkbox" data-agg-toggle="${UI.esc(src.id)}" ${src.enabled !== false ? 'checked' : ''}><i></i></label>
          <div class="src-name-main">
            <div class="src-name">${UI.esc(src.name)} <span class="chip">${src.origin === 'tvbox' ? 'TVBox' : '点播'}</span>${src.quality ? `<span class="chip accent">${UI.esc(src.quality)}</span>` : ''}${src.enabled === false ? '<span class="chip">已停用</span>' : ''}</div>
            <div class="src-host" title="${UI.esc(src.url)}">${UI.esc(host)}</div>
          </div>
        </div>
        <div class="src-status"><span class="pill ${meta.cls}">${meta.text}</span></div>
        <div class="src-reason" title="${UI.esc((st && st.message) || '—')}">${UI.esc((st && st.message) || '—')}</div>
        <div class="src-elapsed">${Number.isFinite(delay) ? Math.round(delay) + 'ms' : '—'}</div>
        <div class="src-actions">
          <button class="icon-btn" data-agg-test="${UI.esc(src.id)}" title="检测这个点播源（不自动启停）" style="width:30px;height:30px">${UI.icon('refresh')}</button>
          <button class="icon-btn" data-agg-edit="${UI.esc(src.id)}" title="编辑点播源" style="width:30px;height:30px">${UI.icon('edit')}</button>
          <button class="icon-btn danger" data-agg-del="${UI.esc(src.id)}" title="删除点播源" style="width:30px;height:30px">${UI.icon('trash')}</button>
        </div>
      </div>`;
    }).join('');
  }

  function aggSummaryHtml(list) {
    const rows = list || [];
    const ok = rows.filter((s) => s.enabled !== false && (s.lastStatus ? s.lastStatus.ok : (s.lastTest && s.lastTest.ok))).length;
    const bad = rows.filter((s) => s.enabled !== false && (s.lastStatus ? !s.lastStatus.ok : (s.lastTest && s.lastTest.ok === false))).length;
    const idle = rows.filter((s) => {
      const st = s.lastStatus || s.lastTest;
      return !st;
    }).length;
    const disabled = rows.filter((s) => s.enabled === false).length;
    return `<div class="agg-summary">
      <div class="agg-stat"><b>${rows.length}</b><span>全部点播源</span></div>
      <div class="agg-stat ok"><b>${ok}</b><span>当前可用</span></div>
      <div class="agg-stat bad"><b>${bad}</b><span>不可用</span></div>
      <div class="agg-stat idle"><b>${idle}</b><span>未测试</span></div>
      ${disabled ? `<div class="agg-stat off"><b>${disabled}</b><span>已关闭</span></div>` : ''}
    </div>`;
  }

  function sourcePriorityList(sources, mode) {
    const list = (sources || []).filter((s) => (mode === 'actor' ? (s.kind === 'actor' || s.kind === 'both') : s.kind !== 'actor'));
    const val = (s) => {
      const n = Number(mode === 'actor' ? (s.actorOrder == null ? s.order : s.actorOrder) : (s.order == null ? s.actorOrder : s.order));
      return Number.isFinite(n) ? n : 9999;
    };
    return list.sort((a, b) => val(a) - val(b) || String(a.name || a.id).localeCompare(String(b.name || b.id), 'zh-CN'));
  }

  function sourcePriorityRowsHtml(sources, mode) {
    const list = sourcePriorityList(sources, mode);
    if (!list.length) return '<div class="src-empty">暂无可排序的接口</div>';
    return list.map((src, i) => `<div class="src-order-row ${src.enabled === false ? 'off' : ''}" data-src-order-id="${UI.esc(src.id)}" data-kind="${mode}">
      <span class="src-order-index">${i + 1}</span>
      <span class="src-order-grip" title="按住拖动排序">${UI.icon('menu')}</span>
      <span class="src-order-name">${UI.esc(src.name)}</span>
      <span class="chip src-order-kind">${src.kind === 'both' ? '影片/演员' : mode === 'actor' ? '演员' : '影片'}</span>
      <span class="src-order-state">${src.enabled === false ? '已关闭' : '启用'}</span>
    </div>`).join('');
  }

  function renumberSourceOrder(list) {
    if (!list) return;
    $$('.src-order-row', list).forEach((row, i) => {
      const n = $('.src-order-index', row);
      if (n) n.textContent = String(i + 1);
    });
  }

  function sourceOrderIds(list) {
    return $$('.src-order-row', list).map((row) => row.dataset.srcOrderId);
  }

  function bindSourceOrderPanel() {
    const lists = [$('#item-order-list'), $('#actor-order-list')].filter(Boolean);
    lists.forEach((list) => {
      let drag = null;
      list.addEventListener('pointerdown', (e) => {
        const row = e.target.closest('.src-order-row');
        if (!row || e.target.closest('button')) return;
        drag = { row, pointerId: e.pointerId, startY: e.clientY, moved: false };
        try { row.setPointerCapture(e.pointerId); } catch (_) {}
      });
      list.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.pointerId) return;
        if (!drag.moved && Math.abs(e.clientY - drag.startY) < 4) return;
        drag.moved = true;
        drag.row.classList.add('dragging');
        const rows = $$('.src-order-row', list).filter((x) => x !== drag.row);
        let after = null;
        for (const row of rows) {
          const r = row.getBoundingClientRect();
          if (e.clientY < r.top + r.height / 2) { after = row; break; }
        }
        if (after) list.insertBefore(drag.row, after);
        else list.appendChild(drag.row);
        renumberSourceOrder(list);
      });
      const finish = (e) => {
        if (!drag || (e.pointerId != null && e.pointerId !== drag.pointerId)) return;
        const moved = drag.moved;
        drag.row.classList.remove('dragging');
        drag = null;
        if (moved) scheduleSourceOrderSave();
      };
      list.addEventListener('pointerup', finish);
      list.addEventListener('pointercancel', finish);
    });
  }

  let sourceOrderSaveTimer = null;
  function scheduleSourceOrderSave() {
    const status = $('#src-order-status');
    if (status) status.textContent = '待保存…';
    if (sourceOrderSaveTimer) clearTimeout(sourceOrderSaveTimer);
    sourceOrderSaveTimer = setTimeout(saveSourceOrder, 260);
  }

  async function saveSourceOrder() {
    sourceOrderSaveTimer = null;
    const itemList = $('#item-order-list');
    const actorList = $('#actor-order-list');
    if (!itemList || !actorList) return;
    const orders = { item: sourceOrderIds(itemList), actor: sourceOrderIds(actorList) };
    const status = $('#src-order-status');
    if (status) status.textContent = '正在保存…';
    try {
      const res = await API.reorderScrapeSourceOrders(orders);
      if (Array.isArray(res.sources)) {
        const byId = new Map(res.sources.map((s) => [s.id, s]));
        State.sources = State.sources.map((s) => byId.get(s.id) || s);
      }
      if (status) status.textContent = '已保存';
      UI.toast('刮削优先级已保存');
    } catch (e) {
      if (status) status.textContent = '保存失败';
      UI.toast(e.message || '保存刮削优先级失败', true);
    }
  }

  function taskStatusText(t) {
    return ({
      idle: '空闲', queued: '排队中', running: '进行中', stopping: '正在取消',
      paused: '已暂停', done: '已完成', stopped: '已停止', error: '失败',
    }[t.status] || t.status || '未知');
  }

  function taskRowHtml(t) {
    const label = t.kind === 'items' ? '媒体条目' : '演员资料';
    const total = t.total || 0;
    const done = t.done || 0;
    const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const active = ['running', 'stopping', 'queued'].includes(t.status);
    const started = t.startedAt ? new Date(t.startedAt).toLocaleString('zh-CN', { hour12: false }) : '—';
    const dur = t.startedAt && t.finishedAt ? Math.round((t.finishedAt - t.startedAt) / 1000) + 's' : (active ? '进行中' : '—');
    const detail = `${t.libName || '全部媒体库'}${t.mode ? ' · ' + (t.mode === 'overwrite' ? '覆盖' : t.mode === 'missing' ? '仅未刮削' : '跳过已有') : ''}${t.deep ? ' · 深刮详情' : ''}`;
    const tail = `成功 ${t.ok || 0}${t.frame ? ' · 随机帧 ' + t.frame : ''}${t.skipped ? ' · 跳过 ' + t.skipped : ''}${t.failed ? ' · 失败 ' + t.failed : ''}`;
    const errs = (t.errors || []).map((e) => `${e.name}：${e.error}`).join('；');
    const errHint = errs ? `<div class="task-err" title="${UI.esc(errs)}">${UI.esc((t.errors[0] ? t.errors[0].name + '：' + t.errors[0].error : ''))}${t.errors.length > 1 ? ` 等 ${t.errors.length} 条` : ''}</div>` : '';
    return `<div class="task-row ${t.status}" data-task="${UI.esc(t.id)}">
      <div class="task-main">
        <div class="task-title">${label} <span class="chip">${UI.esc(detail)}</span></div>
        <div class="task-sub">${started} · ${dur} · ${tail}${t.stopReason ? ' · ' + UI.esc(t.stopReason) : ''}</div>
        ${errHint}
        <div class="task-bar"><i style="width:${active ? pct : (t.status === 'done' ? 100 : pct)}%"></i></div>
      </div>
      <div class="task-right">
        <span class="pill ${t.status === 'paused' ? 'warn' : active ? 'busy' : t.status === 'error' ? 'bad' : 'ok'}">${taskStatusText(t)}</span>
        <span class="task-count">${done} / ${total}</span>
        ${active ? `<button class="btn small danger" data-task-cancel="${UI.esc(t.id)}">取消</button>` : `<button class="btn small" data-task-del="${UI.esc(t.id)}">删除记录</button>`}
      </div>
    </div>`;
  }

  function taskListHtml(tasks) {
    const list = tasks || [];
    if (!list.length) return '<div class="src-empty">暂无刮削任务记录</div>';
    return list.map(taskRowHtml).join('');
  }

  function versionDate(v) {
    const d = v ? new Date(v) : null;
    if (!d || Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function versionJobHtml(job) {
    if (!job) return '';
    if (job.status === 'running') return `<div class="version-job running"><span class="dot warn"></span>${UI.esc(job.phase || '处理中')}…</div>`;
    if (job.status === 'error') return `<div class="version-job bad"><span class="dot bad"></span>${UI.esc(job.phase || '失败')}：${UI.esc(job.error || '')}</div>`;
    return `<div class="version-job ok"><span class="dot ok"></span>${UI.esc(job.phase || '完成')}${job.name ? ' · ' + UI.esc(job.name) : ''}${job.size ? ' · ' + UI.fmtSize(job.size) : ''}</div>`;
  }

  function versionsBodyHtml(v) {
    if (!v || v.ok === false) return `<div class="hint">${UI.esc((v && v.error) || '版本管理暂不可用')}</div>`;
    const head = v.head || {};
    const dirty = v.dirty || [];
    const tags = v.tags || [];
    const backups = v.backups || [];
    const bjob = v.backupJob;
    const rjob = v.rollbackJob;
    return `
      <div class="stat-line"><span>当前提交</span><b title="${UI.esc(head.subject || '')}">${UI.esc(head.hash || '—')} · ${UI.esc(head.subject || '')}</b></div>
      <div class="stat-line"><span>提交时间</span><b>${UI.esc(versionDate(head.date))}</b></div>
      <div class="stat-line"><span>本地 Git 仓库目录</span><b style="max-width:66%;word-break:break-all;text-align:right" title="${UI.esc(v.root || '')}">${UI.esc(v.root || '')}</b></div>
      <div class="stat-line"><span>备份保存目录</span><span class="stat-edit"><b id="version-backup-dir" style="max-width:56vw;word-break:break-all;text-align:right" title="${UI.esc(v.backupDir || '')}">${UI.esc(v.backupDir || '')}</b><button class="btn small" id="version-backup-dir-edit">更改</button></span></div>
      <div class="stat-line"><span>Git 程序</span><b style="max-width:66%;word-break:break-all;text-align:right">${UI.esc(v.git || '')}</b></div>
      <div class="stat-line"><span>工作区</span><b class="${dirty.length ? 'warn-text' : ''}">${dirty.length ? dirty.length + ' 个未提交变更' : '干净'}</b></div>
      ${dirty.length ? `<div class="hint">未提交文件：${dirty.slice(0, 8).map((x) => UI.esc(x)).join('、')}${dirty.length > 8 ? ' 等' : ''}</div>` : ''}
      <div class="version-actions">
        <input id="version-message" class="input" placeholder="版本说明，例如：图片浏览与版本备份上线" maxlength="120">
        <button class="btn small primary" id="version-record">${UI.icon('check')}记录版本</button>
        <button class="btn small" id="version-backup">${UI.icon('download')}立即全量备份</button>
      </div>
      ${`<div id="version-inline-jobs">${versionJobHtml(bjob)}${versionJobHtml(rjob)}</div>`}
      <div class="version-note">记录版本会提交并打标签到本地 Git 仓库；全量备份写入上面的「备份保存目录」（不包含可重建的 cache 和测试临时目录），数据库使用在线快照，完成后生成 SHA256 校验文件；回退前会自动再做一次安全备份，然后用 Git 切回所选标签并重启服务。</div>
      <div class="panel-subtitle">历史版本 <span>${tags.length} 个标签</span></div>
      <div class="version-list">
        ${tags.length ? tags.map((t) => `<div class="version-row">
          <div class="version-main"><b>${UI.esc(t.name)}</b><span>${UI.esc(t.message || '')}</span></div>
          <div class="version-meta">${UI.esc(t.hash || '')}<br>${UI.esc(versionDate(t.at))}</div>
          <button class="btn small danger" data-version-rollback="${UI.esc(t.name)}">回退</button>
        </div>`).join('') : '<div class="hint">还没有版本标签。点击「记录版本」创建第一个检查点。</div>'}
      </div>
      <div class="panel-subtitle">全量备份 <span>${backups.length} 份</span></div>
      <div class="version-list">
        ${backups.length ? backups.map((b) => `<div class="version-row">
          <div class="version-main"><b>${UI.esc(b.name)}</b><span>${UI.fmtSize(b.size)}</span></div>
          <div class="version-meta">${UI.esc(versionDate(b.at))}<br>SHA256 校验文件同名 .sha256</div>
        </div>`).join('') : '<div class="hint">备份目录中还没有 zip 备份。</div>'}
      </div>`;
  }

  function bindVersionsPanel() {
    const panel = $('[data-panel="versions"]');
    if (!panel) return;
    const body = $('#versions-body', panel);
    if (!body) return;
    let pollTimer = null;
    const refresh = async () => {
      body.innerHTML = '<div class="hint">正在读取版本信息…</div>';
      try {
        const v = await API.versions();
        body.innerHTML = versionsBodyHtml(v);
        bindVersionsBody(panel);
      } catch (e) {
        body.innerHTML = `<div class="hint">${UI.esc(e.message || '读取失败')}</div>`;
      }
    };
    const poll = async () => {
      clearTimeout(pollTimer);
      if (!document.body.contains(panel)) return;
      try {
        const [b, r] = await Promise.all([API.backupStatus(), API.rollbackStatus()]);
        const running = (b.job && b.job.status === 'running') || (r.job && r.job.status === 'running');
        if (b.job || r.job) {
          const old = $('#version-inline-jobs', panel);
          if (old) old.innerHTML = versionJobHtml(b.job) + versionJobHtml(r.job);
        }
        if (running) pollTimer = setTimeout(poll, 1800);
        else if (r.job && r.job.status === 'done') setTimeout(() => location.reload(), 2200);
        else refresh();
      } catch {
        // 回退成功后进程会短暂重启，轮询失败时等待页面恢复
        pollTimer = setTimeout(poll, 2500);
      }
    };
    const bindVersionsBody = (host) => {
      const rec = $('#version-record', host);
      const bak = $('#version-backup', host);
      const msg = $('#version-message', host);
      if (rec) rec.onclick = async () => {
        rec.disabled = true;
        try {
          const r = await API.recordVersion((msg && msg.value.trim()) || '');
          UI.toast('已记录版本 ' + r.tag);
          await refresh();
        } catch (e) { UI.toast(e.message || '记录失败', true); rec.disabled = false; }
      };
      if (bak) bak.onclick = async () => {
        bak.disabled = true;
        try {
          await API.createBackup('manual');
          UI.toast('已开始全量备份，完成后会显示结果');
          poll();
        } catch (e) { UI.toast(e.message || '备份失败', true); bak.disabled = false; }
      };
      const editBackupDir = $('#version-backup-dir-edit', host);
      if (editBackupDir) editBackupDir.onclick = async () => {
        const dirEl = $('#version-backup-dir', host);
        const current = (dirEl && (dirEl.title || dirEl.textContent) || '').trim();
        await UI.modal({
          title: '修改备份保存目录',
          okText: '保存目录',
          body: `<div class="hint">只修改全量备份 zip 的保存位置，本地 Git 仓库目录不变。同一磁盘上的已有备份会快速迁移；跨磁盘不自动复制，旧备份仍保留在原目录。</div>
            <div class="field"><label>备份保存目录（绝对路径）</label>
              <div class="lib-path-row">
                <input class="lib-path-input" id="version-backup-dir-path" value="${UI.esc(current)}" placeholder="例如 D:\\MediaNestBackup">
                <button type="button" class="btn small" id="version-backup-dir-browse" title="浏览服务器目录" style="height:32px;white-space:nowrap">浏览</button>
              </div>
              <div class="folder-browser" id="version-backup-browser" hidden></div>
            </div>
            <label class="check-row"><input type="checkbox" id="version-backup-migrate" checked><span>把现有备份迁移到新目录（跨磁盘不自动复制）</span></label>
            <div class="hint" id="version-backup-note">备份目录不能放在项目目录内，也不能与新目录互相包含。</div>`,
          onMount: (root) => {
            const input = root.querySelector('#version-backup-dir-path');
            const browse = root.querySelector('#version-backup-dir-browse');
            const box = root.querySelector('#version-backup-browser');
            if (browse && box && input) browse.onclick = () => {
              if (!box.hidden) { box.hidden = true; return; }
              box.hidden = false;
              loadFolderBrowser(box, input.value.trim(), (picked) => {
                input.value = picked;
                box.hidden = true;
              });
            };
          },
          onOk: async (root) => {
            const input = root.querySelector('#version-backup-dir-path');
            const migrate = root.querySelector('#version-backup-migrate');
            const note = root.querySelector('#version-backup-note');
            const target = (input.value || '').trim();
            if (!target) throw new Error('请填写备份保存目录');
            if (note) note.textContent = '正在检查目标目录并迁移旧备份，请稍候…';
            try {
              const r = await API.updateVersionSettings({ backupDir: target, migrate: !!(migrate && migrate.checked) });
              if (dirEl && r.backupDir) { dirEl.textContent = r.backupDir; dirEl.title = r.backupDir; }
              if (r.unchanged) UI.toast('备份保存目录未变化');
              else if (r.crossVolume) UI.toast('备份目录已更新；旧备份在另一磁盘，未自动迁移');
              else if (r.migrated) UI.toast(`备份目录已更新，迁移 ${r.migrated} 个旧备份`);
              else UI.toast('备份目录已更新');
              await refresh();
            } catch (e) {
              if (note) note.textContent = e.message || String(e);
              throw e;
            }
          },
        });
      };
      $$('[data-version-rollback]', host).forEach((btn) => {
        btn.onclick = async () => {
          const tag = btn.dataset.versionRollback;
          const ok = await UI.modal({
            title: '回退到 ' + tag,
            body: `<div style="margin-bottom:10px">将先把当前状态做一次全量安全备份，然后执行 <b>git reset --hard</b> 切到该版本，并重启服务。未提交的修改会丢失。</div><div style="margin-bottom:6px">请输入版本名确认：</div><input id="rollback-confirm" class="input" placeholder="${UI.esc(tag)}">`,
            okText: '确认回退并重启',
            onMount: (root) => { const i = root.querySelector('#rollback-confirm'); if (i) i.focus(); },
            onOk: (root) => {
              const input = root.querySelector('#rollback-confirm');
              if (!input || input.value.trim() !== tag) { UI.toast('输入的版本名不一致', true); return false; }
              return true;
            },
          });
          if (!ok) return;
          btn.disabled = true;
          try {
            await API.rollbackVersion(tag);
            UI.toast('已开始回退，完成后服务会自动重启');
            poll();
          } catch (e) { UI.toast(e.message || '回退失败', true); btn.disabled = false; }
        };
      });
    };
    const first = $('#versions-body', panel);
    if (first && !first.dataset.ready) {
      first.dataset.ready = '1';
      bindVersionsBody(panel);
    }
    const refreshBtn = $('#versions-refresh', panel);
    if (refreshBtn) refreshBtn.onclick = refresh;
    // 初次进入时如果已有后台任务，挂一个轻量轮询
    poll();
  }

  async function pageSettings(main) {
    main.innerHTML = '<div class="page"><div class="section-head"><div class="section-title">设置</div></div><div class="skeleton" style="height:300px"></div></div>';
    const me = await API.me().catch(() => ({ user: State.user }));
    if (me.user && me.user.admin === false) { main.innerHTML = `<div class="page">${UI.empty('设置只对管理员开放，请在「我的账号」里修改密码', 'lock')}</div>`; return; }
    const [libs, usersData, scanData, srcData, aggData, liveData, scData, netData, taskData, scanCfg, subData, serviceData, versionData] = await Promise.all([
      API.libraries(),
      API.users().catch(() => ({ users: [] })),
      API.scanStatus().catch(() => ({ states: [], cache: {} })),
      API.scrapeSources().catch(() => ({ sources: [], probe: null, network: null })),
      API.aggregatorSources().catch(() => ({ sources: [] })),
      API.liveSources().catch(() => ({ sources: [] })),
      API.scrapeSettings().catch(() => ({})),
      API.networkSettings().catch(() => ({ network: {}, status: null })),
      API.scrapeTasks().catch(() => ({ tasks: [] })),
      API.scanSettings().catch(() => ({ schedule: {}, status: null, libraries: [] })),
      API.subtitleSettings().catch(() => ({ subtitles: {}, status: { sources: [] } })),
      API.serviceSettings().catch(() => ({ service: {} })),
      API.versions().catch((e) => ({ ok: false, error: e.message || '版本管理不可用' })),
    ]);
    State.sources = srcData.sources || [];
    State.aggregatorSources = aggData.sources || [];
    State.liveSources = liveData.sources || [];
    State.probeSummary = srcData.probe || null;
    State.settingsLibs = libs.libraries || [];
    const cfg = State.config || {};
    const users = usersData.users || [];
    const counts = {};
    for (const l of (libs.libraries || [])) counts[l.id] = l.counts || {};
    const stateList = (scanData.states && scanData.states.length)
      ? scanData.states
      : (libs.libraries || []).map((l) => ({ ...(l.scan || { libId: l.id, status: 'idle' }), name: l.name }));
    const cache = scanData.cache || {};
    const probe = srcData.probe || null;
    const network = netData.network || {};
    const netStatus = netData.status || srcData.network || {};
    const tasks = (taskData.tasks && taskData.tasks.length) ? taskData.tasks : ((scanData.batch && scanData.batch.tasks) || []);
    const batch = scanData.batch || {};
    const tab = SETTINGS_TABS.some((t) => t.id === State.settingsTab) ? State.settingsTab : 'sources';
    const scanSchedule = scanCfg.schedule || {};
    const scanStatus = scanCfg.status || {};
    const subCfg = subData.subtitles || {};
    const subStatus = subData.status || {};
    const subSources = (subCfg.sources || {});
    const service = serviceData.service || {};
    const enabledCount = State.sources.filter((s) => s.enabled !== false).length;
    const aggEnabledCount = State.aggregatorSources.filter((s) => s.enabled !== false).length;
    const liveEnabledCount = State.liveSources.filter((s) => s.enabled !== false).length;

    main.innerHTML = `<div class="page settings-page">
      <div class="section-head"><div class="section-title">设置</div><div class="section-sub">${UI.esc(cfg.serverName || '')} · <span id="source-enabled-count">${enabledCount} / ${State.sources.length}</span> 个刮削源 · <span id="agg-enabled-count">${aggEnabledCount} / ${State.aggregatorSources.length}</span> 个点播源 · <span id="live-enabled-count">${liveEnabledCount} / ${State.liveSources.length}</span> 个直播源已启用</div></div>
      ${settingsTabsHtml(tab)}

      <section class="settings-panel" data-panel="sources" ${tab !== 'sources' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>刮削接口管理</h3><span class="chip ${probe && probe.status === 'running' ? 'accent' : ''}">${probe && probe.status === 'running' ? '检测中' : '共 ' + State.sources.length + ' 个来源'}</span></div>
          <div class="hint">影片库默认按下方「刮削优先级」逐个尝试，命中即停止；演员资料使用「演员刮削」列表，或在刮削行为里指定单一来源。站点限流或拦截时会自动跳过并在冷却期内不再重试。点击「检测全部接口」完成后，会自动关闭不可访问、缺少凭据或连接失败的接口。</div>
          <div id="probe-summary">${probeSummaryHtml(probe)}</div>
          <div class="src-table">
            <div class="src-head"><span>来源 / 域名</span><span>结果</span><span>原因</span><span>耗时</span><span>操作</span></div>
            <div id="source-rows">${sourceRowsHtml(State.sources, probe)}</div>
          </div>
          <div class="settings-actions">
            <button class="btn small primary" id="probe-all">${UI.icon('refresh')}检测全部接口</button>
            <button class="btn small" id="add-source">${UI.icon('plus')}新增自定义接口</button>
            <span class="hint" style="margin:0">凭据只保存在本地配置中，页面上只显示后四位。</span>
          </div>
        </div>
        <div class="panel-card" style="margin-top:18px">
          <div class="panel-head-inline"><h3>刮削优先级</h3><span class="chip" id="src-order-status">拖动后自动保存</span></div>
          <div class="hint">列表从上到下依次尝试，命中即停止。影片与演员可以分别排序；关闭的接口仍保留位置，重新启用后按原优先级参与。</div>
          <div class="src-priority-grid">
            <section class="src-order-card">
              <div class="src-order-head"><b>影片刮削</b><span>${sourcePriorityList(State.sources, 'item').length} 个接口</span></div>
              <div class="src-order-list" id="item-order-list" data-kind="item">${sourcePriorityRowsHtml(State.sources, 'item')}</div>
            </section>
            <section class="src-order-card">
              <div class="src-order-head"><b>演员刮削</b><span>${sourcePriorityList(State.sources, 'actor').length} 个接口</span></div>
              <div class="src-order-list" id="actor-order-list" data-kind="actor">${sourcePriorityRowsHtml(State.sources, 'actor')}</div>
            </section>
          </div>
        </div>
        <div class="panel-card" style="margin-top:18px">
          <h3>刮削行为</h3>
          <div class="settings-form">
            <label class="check-row"><input type="checkbox" id="scrape-enabled" ${scData.enabled === false ? '' : 'checked'}><span>启用在线刮削</span></label>
            <label class="check-row"><input type="checkbox" id="scrape-scan-auto" ${scData.scanAuto === false ? '' : 'checked'}><span>扫描完成后自动刮削未刮削条目</span></label>
            <label class="check-row"><input type="checkbox" id="scrape-fallback" ${scData.fallbackFrame === false ? '' : 'checked'}><span>匹配失败时截取视频随机帧作封面</span></label>
            <label class="check-row"><input type="checkbox" id="scrape-actor-auto" ${scData.actorAuto === false ? '' : 'checked'}><span>打开演员页时自动补充资料</span></label>
            <div class="field"><label>演员刮削来源</label><select id="actor-provider">
              <option value="auto" ${(scData.actorProvider || 'auto') === 'auto' ? 'selected' : ''}>自动（按下方演员优先级）</option>
              ${State.sources.filter((s) => s.kind === 'actor' || s.kind === 'both').map((s) => `<option value="${UI.esc(s.id)}" ${scData.actorProvider === s.id ? 'selected' : ''}>${UI.esc(s.name)}</option>`).join('')}
            </select></div>
            <div class="hint" style="margin-top:10px">影片条目批量</div>
            <div class="field-row">
              <div class="field"><label>条目并发</label><input type="number" id="scrape-concurrency" min="1" max="4" value="${scData.batchConcurrency || 2}"></div>
              <div class="field"><label>条目间隔（毫秒）</label><input type="number" id="scrape-delay" min="0" max="10000" step="100" value="${scData.batchDelayMs == null ? 300 : scData.batchDelayMs}"></div>
              <div class="field"><label>连续失败暂停（条）</label><input type="number" id="scrape-fail-limit" min="1" max="500" value="${scData.itemBatchFailLimit || 20}"></div>
            </div>
            <div class="hint" style="margin-top:10px">演员资料批量</div>
            <div class="field-row">
              <div class="field"><label>演员并发</label><input type="number" id="actor-concurrency" min="1" max="4" value="${scData.actorBatchConcurrency || 2}"></div>
              <div class="field"><label>演员间隔（毫秒）</label><input type="number" id="actor-delay" min="0" max="5000" step="100" value="${scData.actorBatchDelayMs || 400}"></div>
              <div class="field"><label>连续失败暂停（人）</label><input type="number" id="actor-fail-limit" min="1" max="500" value="${scData.actorBatchFailLimit || 12}"></div>
            </div>
            <button class="btn small" id="save-scrape-settings">${UI.icon('check')}保存刮削设置</button>
          </div>
        </div>
      </section>

      <section class="settings-panel" data-panel="aggregator" ${tab !== 'aggregator' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>在线影视点播源</h3><span class="chip" id="agg-chip-count">${State.aggregatorSources.length} 个源</span></div>
          <div class="hint">「在线影视」会按延迟从低到高查询这些 Apple CMS 接口，快源先返回，慢源在后台补查。点「检测全部并自动启停」会并行测试，可用的自动开启、不可用的自动关闭；单个「检测」只更新状态，不改变开关。默认预置 23 个公开接口，可随时关闭或删除，请只保留你有权访问的接口。</div>
          <div class="agg-sortbar"><label>排序</label><select id="agg-sort">
            <option value="latency" ${State.aggregatorSort === 'latency' ? 'selected' : ''}>延迟从低到高</option>
            <option value="latency-desc" ${State.aggregatorSort === 'latency-desc' ? 'selected' : ''}>延迟从高到低</option>
            <option value="status" ${State.aggregatorSort === 'status' ? 'selected' : ''}>可用优先</option>
            <option value="name" ${State.aggregatorSort === 'name' ? 'selected' : ''}>名称</option>
          </select><span class="hint" style="margin:0">延迟取最近一次搜索或检测的响应毫秒数，越小越快。</span></div>
          <div id="agg-summary">${aggSummaryHtml(State.aggregatorSources)}</div>
          <div class="src-table agg-table">
            <div class="src-head"><span>来源 / 地址</span><span>结果</span><span>原因</span><span>延迟</span><span>操作</span></div>
            <div id="agg-source-rows">${aggSourceRowsHtml(State.aggregatorSources)}</div>
          </div>
          <div class="settings-actions">
            <button class="btn small primary" id="agg-test-all">${UI.icon('refresh')}检测全部并自动启停</button>
            <button class="btn small" id="agg-import">${UI.icon('download')}导入 TVBox 配置</button>
            <button class="btn small" id="agg-add">${UI.icon('plus')}新增点播源</button>
            <span class="hint" style="margin:0">支持只填域名，自动补全 <code>/api.php/provide/vod</code>。</span>
          </div>
        </div>
      </section>

      <section class="settings-panel" data-panel="live" ${tab !== 'live' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>直播 / IPTV 源</h3><span class="chip" id="live-chip-count">${State.liveSources.length} 个源</span></div>
          <div class="hint">支持 M3U / M3U8 与「频道名,地址」TXT 订阅，也可以直接导入本地播放列表文件；多个源会按频道名合并线路。播放统一经本站 <code>/api/live/stream</code> 长连接代理转发，HLS 分片会自动改写，HTTP-FLV 原样流式转发；会按响应内容识别真实协议，兼容「.m3u8 实际是 FLV」的源。EPG 支持 XMLTV 与 112114 风格 JSON（<code>{name}</code>、<code>{date}</code> 模板）。「检测全部并自动启停」会抽样多条流，可用的开启、不可用的关闭。</div>
          <div class="agg-sortbar"><label>排序</label><select id="live-sort">
            <option value="latency" ${State.liveSort === 'latency' ? 'selected' : ''}>延迟从低到高</option>
            <option value="latency-desc" ${State.liveSort === 'latency-desc' ? 'selected' : ''}>延迟从高到低</option>
            <option value="status" ${State.liveSort === 'status' ? 'selected' : ''}>可用优先</option>
            <option value="name" ${State.liveSort === 'name' ? 'selected' : ''}>名称</option>
          </select><span class="hint" style="margin:0">延迟取最近一次频道拉取或检测的响应毫秒数，越小越快。</span></div>
          <div id="live-summary">${liveSummaryHtml(State.liveSources)}</div>
          <div class="src-table agg-table">
            <div class="src-head"><span>来源 / 地址</span><span>结果</span><span>原因</span><span>延迟</span><span>操作</span></div>
            <div id="live-source-rows">${liveSourceRowsHtml(State.liveSources)}</div>
          </div>
          <div class="settings-actions">
            <button class="btn small primary" id="live-test-all">${UI.icon('refresh')}检测全部并自动启停</button>
            <button class="btn small" id="live-import">${UI.icon('download')}导入 TVBox 直播源</button>
            <button class="btn small" id="live-add">${UI.icon('plus')}新增直播源</button>
            <span class="hint" style="margin:0">可省略协议，默认补 https://；地址需指向 M3U / TXT。</span>
          </div>
        </div>
      </section>

      <section class="settings-panel" data-panel="network" ${tab !== 'network' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>代理网络</h3><span class="chip ${network.proxyEnabled === false ? '' : 'accent'}">${network.proxyEnabled === false ? '直连' : '代理已启用'}</span></div>
          <div class="hint">刮削、图片下载与接口检测都会走这里的出口。代理连不上时会自动回退直连，并在日志里提示，不会让整站刮削失效。</div>
          <div class="field"><label>代理地址</label><input id="proxy-url" placeholder="http://127.0.0.1:7890" value="${UI.esc(network.proxy || '')}"></div>
          <label class="check-row"><input type="checkbox" id="proxy-enabled" ${network.proxyEnabled === false ? '' : 'checked'}><span>启用代理（支持 http:// 与 socks5://）</span></label>
          <div class="field-row">
            <div class="field"><label>请求超时（毫秒）</label><input type="number" id="net-timeout" min="2000" max="120000" step="1000" value="${network.timeoutMs || 15000}"></div>
            <div class="field"><label>失败重试</label><input type="number" id="net-retries" min="0" max="3" value="${network.retries == null ? 1 : network.retries}"></div>
            <div class="field"><label>同站最小间隔（毫秒）</label><input type="number" id="net-interval" min="0" max="10000" step="100" value="${network.hostIntervalMs == null ? 900 : network.hostIntervalMs}"></div>
            <div class="field"><label>同站并发</label><input type="number" id="net-concurrency" min="1" max="4" value="${network.perHostConcurrency || 1}"></div>
          </div>
          <div class="settings-actions">
            <button class="btn small primary" id="save-network">${UI.icon('check')}保存网络设置</button>
            <button class="btn small" id="test-network">${UI.icon('refresh')}测试代理连通性</button>
          </div>
          <div class="net-test" id="net-test-result" hidden></div>
          <div class="net-status" id="net-status">
            <div class="stat-line"><span>当前出口</span><b>${UI.esc(netStatus.proxyLabel || '直连')}</b></div>
            <div class="stat-line"><span>请求 / 失败</span><b>${(netStatus.stats && netStatus.stats.requests) || 0} / ${(netStatus.stats && netStatus.stats.failures) || 0}</b></div>
            <div class="stat-line"><span>代理失败回退直连</span><b>${(netStatus.stats && netStatus.stats.proxyFallsBack) || 0} 次</b></div>
            <div class="stat-line"><span>冷却中的站点</span><b>${Object.keys(netStatus.cooldowns || {}).length} 个</b></div>
          </div>
        </div>
      </section>

      <section class="settings-panel" data-panel="libraries" ${tab !== 'libraries' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>媒体库</h3><span class="chip">${(libs.libraries || []).length} 个库</span></div>
          <div class="hint">一个媒体库可以挂多个视频目录，适合「电影」分散在几块硬盘或几个云盘目录的情况。每个库可以单独指定用哪些刮削接口；不指定时跟随全局启用列表。</div>
          <div id="lib-list">${(libs.libraries || []).map(libRowHtml).join('') || '<div class="section-sub">还没有媒体库，点下面的「添加媒体库」开始。</div>'}</div>
          <div class="settings-actions">
            <button class="btn primary small" id="add-lib">${UI.icon('plus')}添加媒体库</button>
            <button class="btn small" id="scan-all">${UI.icon('refresh')}扫描全部</button>
            <button class="btn small" id="force-all">强制重读 NFO</button>
          </div>
        </div>
      </section>

      <section class="settings-panel" data-panel="scan" ${tab !== 'scan' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>入库计划</h3><span class="chip ${scanStatus.running ? 'accent' : ''}">${scanStatus.running ? '正在扫描' : '空闲'}</span></div>
          <div class="hint">控制什么时候去发现新视频：服务启动时扫一次，或按固定间隔 / 每天固定时间检查。扫描只做增量入库，已入库且未变化的条目不会重复读取。</div>
          <label class="check-row"><input type="checkbox" id="plan-onstart" ${scanSchedule.onStart !== false ? 'checked' : ''}><span>服务启动后自动扫描</span></label>
          <div class="field"><label>定时发现新媒体</label><select id="plan-mode">
            <option value="off" ${scanSchedule.mode === 'off' ? 'selected' : ''}>关闭定时扫描</option>
            <option value="interval" ${scanSchedule.mode === 'interval' ? 'selected' : ''}>按间隔扫描</option>
            <option value="daily" ${scanSchedule.mode === 'daily' ? 'selected' : ''}>每天固定时间扫描</option>
          </select></div>
          <div class="field" id="plan-interval-field" ${scanSchedule.mode === 'interval' ? '' : 'hidden'}><label>扫描间隔（分钟，最小 5）</label><input id="plan-interval" type="number" min="5" step="5" value="${Number(scanSchedule.intervalMinutes) || 360}"></div>
          <div class="field" id="plan-daily-field" ${scanSchedule.mode === 'daily' ? '' : 'hidden'}><label>每天扫描时间</label><input id="plan-daily" type="time" value="${UI.esc(scanSchedule.dailyTime || '03:00')}"></div>
          <label class="check-row"><input type="checkbox" id="plan-scanauto" ${scanCfg.scanAuto !== false ? 'checked' : ''}><span>扫描完成后自动刮削新条目</span></label>
          <div class="hint">下次计划扫描：${scanStatus.nextAt ? new Date(scanStatus.nextAt).toLocaleString('zh-CN', { hour12: false }) : '未排期'}${scanStatus.lastRunAt ? ` · 上次：${UI.esc(scanStatus.lastReason || '')} ${new Date(scanStatus.lastRunAt).toLocaleString('zh-CN', { hour12: false })}` : ''}</div>
          <div class="settings-actions"><button class="btn primary small" id="plan-save">保存入库计划</button></div>
        </div>
        <div class="panel-card" style="margin-top:18px">
          <h3>参与启动扫描的媒体库</h3>
          <div class="hint">关闭后，该库只在手动点「扫描」或定时扫描时更新；启动扫描会跳过它。</div>
          <div id="plan-libs">${(libs.libraries || []).map((l) => `<label class="check-row"><input type="checkbox" data-plan-lib="${UI.esc(l.id)}" ${l.scanOnStart !== false ? 'checked' : ''}><span>${UI.esc(l.name)} <span class="section-sub">${(l.paths || [l.path]).length} 个目录</span></span></label>`).join('') || '<div class="section-sub">暂无媒体库</div>'}</div>
        </div>
      </section>

      <section class="settings-panel" data-panel="subtitles" ${tab !== 'subtitles' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>字幕库</h3><span class="chip ${subStatus.writable ? 'ok' : 'warn'}">${subStatus.writable ? '可写 · ' + (subStatus.count || 0) + ' 个文件' : '路径不可写'}</span></div>
          <div class="hint">在线匹配到的中文字幕只下载到这个目录，不会改动媒体文件所在目录。播放器字幕面板会按当前标题模糊列出这里的字幕，也会列出视频目录 / Subs 子目录里的外挂字幕。</div>
          <label class="check-row"><input type="checkbox" id="sub-enabled" ${subCfg.enabled === false ? '' : 'checked'}><span>启用字幕库与在线中文字幕匹配</span></label>
          <label class="check-row"><input type="checkbox" id="sub-autosearch" ${subCfg.autoSearch === false ? '' : 'checked'}><span>打开播放器字幕面板时自动按标题搜索相似中文字幕</span></label>
          <div class="field-row">
            <div class="field"><label>字幕语言</label><select id="sub-language">
              <option value="zh-CN" ${(subCfg.language || 'zh-CN') === 'zh-CN' ? 'selected' : ''}>简体中文优先</option>
              <option value="zh-TW" ${subCfg.language === 'zh-TW' ? 'selected' : ''}>繁体中文优先</option>
            </select></div>
            <div class="field"><label>每次最多候选</label><input id="sub-max" type="number" min="5" max="50" value="${Number(subCfg.maxResults) || 20}"></div>
          </div>
          <div class="field"><label>字幕库保存位置</label>
            <div class="lib-path-row">
              <input class="lib-path-input" id="sub-library-dir" value="${UI.esc(subCfg.libraryDir || '')}" placeholder="例如 D:\\Subtitles">
              <button type="button" class="icon-btn" id="sub-library-browse" title="浏览服务器目录" style="width:32px;height:32px">${UI.icon('folder')}</button>
              <div class="folder-browser" id="sub-folder-browser" hidden></div>
            </div>
          </div>
          <div class="settings-actions">
            <button class="btn primary small" id="sub-save">保存字幕设置</button>
            <button class="btn small" id="sub-test">测试字幕源与目录</button>
            <span class="hint" style="margin:0">${UI.esc(subStatus.error || (subStatus.writable ? '目录可写，字幕文件保存后立即可用' : '请先在服务器上创建目录或换一个可写路径'))}</span>
          </div>
          <div id="sub-test-result" class="hint"></div>
        </div>
        <div class="panel-card" style="margin-top:18px">
          <h3>字幕源管理</h3>
          <div class="hint">只保留中文字幕结果。SubDL 需要免费 API Key；SubtitleCat 不需要 Key，但只能抓取站内已有中文文件。Zimuku / SubHD 目前没有稳定公开 API，且下载有反爬或人机验证，暂不接入自动下载。</div>
          <label class="check-row"><input type="checkbox" id="sub-src-subdl" ${subSources.subdl && subSources.subdl.enabled === false ? '' : 'checked'}><span>SubDL <span class="chip">免费 API Key</span><span class="section-sub">支持简繁中文、季集筛选，免费额度约 2000 次/天</span></span></label>
          <div class="field"><label>SubDL API Key</label><input id="sub-subdl-key" type="password" placeholder="${subSources.subdl && subSources.subdl.hasKey ? '已保存；留空表示不修改' : '粘贴 API Key，留空则只使用 SubtitleCat'}"></div>
          <label class="check-row"><input type="checkbox" id="sub-src-cat" ${subSources.subtitlecat && subSources.subtitlecat.enabled === false ? '' : 'checked'}><span>SubtitleCat <span class="chip">免 Key</span><span class="section-sub">按标题搜索，仅返回站内已有中文文件</span></span></label>
          <label class="check-row"><input type="checkbox" checked disabled><span>本地字幕库 <span class="chip">始终启用</span><span class="section-sub">按文件名模糊匹配，播放时零延迟</span></span></label>
          <div id="sub-source-status" class="hint">${(subStatus.sources || []).map((s) => `${UI.esc(s.name)}：${s.configured ? '已配置' : '未配置'}（${UI.esc(s.note || '')}）`).join(' · ')}</div>
        </div>
      </section>

      <section class="settings-panel" data-panel="tasks" ${tab !== 'tasks' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>刮削任务</h3><span class="chip">${tasks.filter((t) => ['running', 'stopping'].includes(t.status)).length} 个进行中</span></div>
          <div class="hint">条目与演员批量都会在这里留下记录；演员连续失败会自动暂停，避免在站点限流时白白消耗时间。</div>
          <div id="task-list">${taskListHtml(tasks)}</div>
          <div id="batch-status" class="batch-status" ${tasks.length ? 'hidden' : ''}>${tasks.length ? '' : batchPanelHtml(batch)}</div>
        </div>
        <div class="panel-card" style="margin-top:18px">
          <h3>发起批量刮削</h3>
          <div class="hint">影片批量按库处理电影/剧集；“仅新增”只处理未刮削条目，“全部重新刮削”会覆盖已有资料与封面。演员批量会汇总所选库所有演员。</div>
          <div class="field"><label>影片目标媒体库</label><select id="batch-item-lib">
            <option value="">请选择媒体库</option>
            ${(libs.libraries || []).map((l) => `<option value="${UI.esc(l.id)}">${UI.esc(l.name)}</option>`).join('')}
          </select></div>
          <div class="settings-actions">
            <button class="btn small primary" id="batch-items">仅刮削新增视频</button>
            <button class="btn small" id="batch-force-items">全部重新刮削</button>
          </div>
          <div class="hint" style="margin-top:12px">演员批量默认只读索引，勾选「深刮详情页」会逐人抓详情，速度慢且更容易被限流。</div>
          <div class="field"><label>演员目标媒体库</label><select id="batch-lib">
            <option value="">全部媒体库</option>
            ${(libs.libraries || []).map((l) => `<option value="${UI.esc(l.id)}">${UI.esc(l.name)}</option>`).join('')}
          </select></div>
          <div class="field"><label>演员已有资料</label><select id="batch-actor-mode">
            <option value="skip">跳过已刮削演员</option>
            <option value="overwrite">覆盖已刮削演员</option>
          </select></div>
          <label class="check-row"><input type="checkbox" id="batch-deep"><span>深刮详情页（逐人读取生日/出生地，较慢）</span></label>
          <div class="settings-actions">
            <button class="btn small" id="batch-actors">批量刮削演员</button>
            <button class="btn small danger" id="batch-cancel">取消进行中的批量</button>
          </div>
        </div>
      </section>

      <section class="settings-panel" data-panel="users" ${tab !== 'users' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>用户与登录</h3><span class="chip ${cfg.auth && cfg.auth.usersEnabled ? 'accent' : ''}">${cfg.auth && cfg.auth.usersEnabled ? '登录已开启' : '免登录模式'}</span></div>
          <div class="hint">像 Emby 一样为家人创建账号，每个账号有独立密码、独立观看进度，并可选择能看哪些媒体库。关闭登录后所有人可直接访问。</div>
          <div id="user-list">${userListHtml(users)}</div>
          <div class="settings-actions">
            <button class="btn small" id="add-user">${UI.icon('userPlus')}添加用户</button>
            <button class="btn small ${cfg.auth && cfg.auth.usersEnabled ? 'danger' : ''}" id="auth-toggle">${cfg.auth && cfg.auth.usersEnabled ? '关闭用户登录' : '开启用户登录'}</button>
          </div>
          ${!users.some((u) => u.admin && !u.disabled) ? '<div class="hint" style="color:#ffd166;margin-top:10px">还没有管理员账号：先添加一个管理员，才能开启用户登录。</div>' : ''}
        </div>
      </section>

      <section class="settings-panel" data-panel="runtime" ${tab !== 'runtime' ? 'hidden' : ''}>
        <div class="panel-card">
          <h3>网络信息</h3>
          <div class="hint">局域网内其他设备可用下面的地址访问；广域网访问需要在路由器或反向代理上放行当前端口。</div>
          <div class="stat-line"><span>主机名</span><b>${UI.esc(service.hostname || '—')}</b></div>
          <div class="stat-line"><span>版本</span><b>${UI.esc(service.version || cfg.version || '—')}</b></div>
          <div class="stat-line"><span>运行于 HTTP 端口</span><b>${Number(service.port) || '—'}</b></div>
          <div class="stat-line"><span>本机访问</span><span class="stat-links"><a href="${UI.esc(service.localUrl || ('http://127.0.0.1:' + (service.port || 8099)))}" target="_blank" rel="noopener">${UI.esc(service.localUrl || ('http://127.0.0.1:' + (service.port || 8099)))}</a></span></div>
          <div class="stat-line"><span>家庭（局域网）访问</span><span class="stat-links">${(service.lan || []).length
            ? service.lan.map((x) => `<a href="${UI.esc(x.url)}" target="_blank" rel="noopener">${UI.esc(x.url)}</a>`).join('')
            : '<span class="section-sub">未检测到局域网 IPv4 地址</span>'}</span></div>
          <div class="stat-line"><span>当前访问地址</span><span class="stat-links"><span>${UI.esc(location.origin)}</span></span></div>
          <div class="stat-line"><span>远程（广域网）访问</span><span class="stat-links">${service.publicUrl
            ? `<a href="${UI.esc(service.publicUrl)}" target="_blank" rel="noopener">${UI.esc(service.publicUrl)}</a>`
            : '<span class="section-sub">未配置（端口映射或反向代理后可在 config.json 设置 publicUrl）</span>'}</span></div>
        </div>
        <div class="panel-card" style="margin-top:18px">
          <h3>运行状态</h3>
          <div class="stat-line"><span>版本 / 平台</span><b>${UI.esc(cfg.version || '')} · ${UI.esc(cfg.platform || '')}</b></div>
          <div class="stat-line"><span>ffmpeg</span><b>${cfg.features && cfg.features.ffmpeg ? '已就绪' : '未找到'}</b></div>
          <div class="stat-line"><span>ffprobe</span><b>${cfg.features && cfg.features.ffprobe ? '已就绪' : '未找到'}</b></div>
          <div class="stat-line"><span>缓存占用</span><b id="stat-cache-size">${cache && cache.size ? UI.fmtSize(cache.size) : '统计中…'}</b></div>
          <div class="stat-line"><span>图片缓存队列</span><b id="stat-cache-queue">${(cache.active || 0)} 进行 / ${(cache.queuedLeft || 0)} 排队 / ${(cache.failed || 0)} 失败</b></div>
          <div class="stat-line"><span>缓存目录</span><span class="stat-edit"><b id="stat-cache-dir" title="${UI.esc(cfg.cacheDir || '')}">${UI.esc(cfg.cacheDir || '')}</b><button class="btn small" id="edit-cache-dir">更改</button></span></div>
          <div class="stat-line"><span>媒体条目</span><b id="stat-total">${totalCount(counts)}</b></div>
          <div class="stat-line"><span>已运行</span><b id="stat-uptime">—</b></div>
        </div>
        <div class="panel-card" style="margin-top:18px">
          <h3>服务控制</h3>
          <div class="hint">端口修改后需要重启服务生效；关闭服务后当前页面会断开，可重新运行启动脚本或开机自启动恢复。开机自启动使用当前 Windows 登录用户的启动目录，登录后以隐藏窗口运行。</div>
          <div class="field-row">
            <div class="field"><label>服务端口</label><input type="number" id="service-port" min="1" max="65535" value="${Number(service.port) || 8099}"></div>
            <div class="field"><label>监听地址</label><input id="service-bind" value="${UI.esc(service.bind || '0.0.0.0')}" readonly></div>
            <div class="field"><label>进程 PID</label><input id="service-pid" value="${Number(service.pid) || 0}" readonly></div>
          </div>
          <label class="check-row"><input type="checkbox" id="service-autostart" ${service.autostart ? 'checked' : ''} ${service.platform && service.platform !== 'win32' ? 'disabled' : ''}><span>开机 / 登录后自动启动服务${service.platform && service.platform !== 'win32' ? '（仅支持 Windows）' : ''}</span></label>
          <div class="settings-actions">
            <button class="btn small" id="save-service">${UI.icon('check')}保存端口</button>
            <button class="btn small primary" id="restart-service">${UI.icon('refresh')}重启服务</button>
            <button class="btn small danger" id="stop-service">${UI.icon('logout')}关闭服务</button>
          </div>
          <div id="service-note" class="hint">当前地址：${UI.esc(location.host)} · 配置文件：${UI.esc(service.configFile || '')}</div>
        </div>
        <div class="panel-card" style="margin-top:18px">
          <h3>扫描任务</h3>
          <div class="hint">每个云盘库的扫描状态、已扫描条目和当前目录都会显示在这里；任务即使不在当前页面也会继续。</div>
          <div id="scan-states">${stateList.map(scanStateHtml).join('') || '<div class="section-sub">暂无扫描记录</div>'}</div>
          <div class="hint" style="margin-top:12px">云盘建议：首次扫描只读取目录与 NFO，图片在后台按并发 ${(cache.concurrency || 3)} 个任务预取；默认 24 小时内重扫不会重复请求网盘。</div>
        </div>
      </section>

      <section class="settings-panel" data-panel="versions" ${tab !== 'versions' ? 'hidden' : ''}>
        <div class="panel-card">
          <div class="panel-head-inline"><h3>版本记录与全量备份</h3><button class="btn small" id="versions-refresh">${UI.icon('refresh')}刷新</button></div>
          <div class="hint">把当前代码和配置记录成一个 Git 版本标签；需要时先安全备份再回退，回退后服务会自动重启加载旧代码。</div>
          <div id="versions-body">${versionsBodyHtml(versionData)}</div>
        </div>
      </section>
    </div>`;

    bindVersionsPanel();

    // 标签切换
    $$('.settings-tab').forEach((btn) => {
      btn.onclick = () => {
        State.settingsTab = btn.dataset.tab;
        $$('.settings-tab').forEach((b) => b.classList.toggle('active', b === btn));
        $$('.settings-panel').forEach((p) => { p.hidden = p.dataset.panel !== State.settingsTab; });
        try { btn.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); } catch { /* ignore */ }
      };
    });

    // 字幕库设置
    const subBrowse = $('#sub-library-browse');
    const subBox = $('#sub-folder-browser');
    const subDirInput = $('#sub-library-dir');
    if (subBrowse && subBox && subDirInput) {
      subBrowse.onclick = () => {
        if (!subBox.hidden) { subBox.hidden = true; return; }
        subBox.hidden = false;
        loadFolderBrowser(subBox, subDirInput.value.trim(), (picked) => {
          subDirInput.value = picked;
          subBox.hidden = true;
        });
      };
    }
    const subSave = $('#sub-save');
    if (subSave) {
      subSave.onclick = async () => {
        subSave.disabled = true;
        try {
          const body = {
            enabled: !!($('#sub-enabled') && $('#sub-enabled').checked),
            autoSearch: !!($('#sub-autosearch') && $('#sub-autosearch').checked),
            language: ($('#sub-language') && $('#sub-language').value) || 'zh-CN',
            libraryDir: subDirInput ? subDirInput.value.trim() : '',
            maxResults: Number(($('#sub-max') && $('#sub-max').value) || 20),
            sources: {
              subdl: {
                enabled: !!($('#sub-src-subdl') && $('#sub-src-subdl').checked),
                apiKey: ($('#sub-subdl-key') && $('#sub-subdl-key').value.trim()) || '',
              },
              subtitlecat: { enabled: !!($('#sub-src-cat') && $('#sub-src-cat').checked) },
            },
          };
          const r = await API.updateSubtitleSettings(body);
          State.config = await API.config().catch(() => State.config);
          UI.toast(r.status && r.status.writable ? '字幕设置已保存，目录可写' : '字幕设置已保存，但目录不可写');
          await pageSettings($('#main'));
        } catch (e) {
          UI.toast(e.message, true);
        } finally {
          subSave.disabled = false;
        }
      };
    }
    const subTest = $('#sub-test');
    if (subTest) {
      subTest.onclick = async () => {
        const box = $('#sub-test-result');
        subTest.disabled = true;
        if (box) box.textContent = '正在测试字幕源与字幕库目录…';
        try {
          const r = await API.testSubtitleSettings();
          if (box) {
            const st = r.status || {};
            const lines = [`字幕库：${st.writable ? '可写' : '不可写'} · ${st.count || 0} 个文件 · ${st.libraryDir || ''}`];
            for (const s of (r.sources || [])) lines.push(`${s.id}：${s.ok ? '正常' : '失败'}${s.message ? ' · ' + s.message : ''}`);
            box.textContent = lines.join('　|　');
          }
          UI.toast('字幕源测试完成');
        } catch (e) {
          if (box) box.textContent = e.message;
          UI.toast(e.message, true);
        } finally {
          subTest.disabled = false;
        }
      };
    }

    $('#scan-all').onclick = () => scanAll();
    $('#force-all').onclick = () => scanAll(true);
    const batchLib = () => ($('#batch-lib') && $('#batch-lib').value) || '';
    const batchItemLib = () => ($('#batch-item-lib') && $('#batch-item-lib').value) || '';
    $('#batch-actors').onclick = async () => {
      const btn = $('#batch-actors');
      btn.disabled = true;
      try {
        const r = await API.scrapeBatch({ kind: 'actors', libId: batchLib(), overwrite: $('#batch-actor-mode').value === 'overwrite', deep: !!($('#batch-deep') && $('#batch-deep').checked) });
        if (r.ok === false) UI.toast(r.busy ? '已有演员批量任务正在运行' : '批量刮削演员启动失败', true);
        else UI.toast(r.queued ? '已加入队列，前面的任务完成后开始' : '已开始批量刮削演员');
        startPolling();
        if (r.batch) { renderTaskArea(r.batch.tasks, r.batch); }
      } catch (e) { UI.toast(e.message, true); }
      btn.disabled = false;
    };
    const startItemBatch = async (force) => {
      const libId = batchItemLib();
      if (!libId) { UI.toast('请先选择影片目标媒体库', true); return; }
      if (force) {
        const ok = await UI.confirm('会重新刮削该库全部电影/剧集，并覆盖已有标题、简介和封面。确定继续？');
        if (!ok) return;
      }
      const btn = force ? $('#batch-force-items') : $('#batch-items');
      btn.disabled = true;
      try {
        const r = await API.scrapeBatch({ kind: 'items', libId, force, overwrite: force });
        if (r.ok === false) UI.toast(r.busy ? '已有条目批量任务正在运行' : '批量刮削条目启动失败', true);
        else UI.toast(r.total ? (force ? `已开始重新刮削 ${r.total} 个条目` : `已开始刮削 ${r.total} 个新增条目`) : (force ? '这个库没有可刮削的影视条目' : '这个库没有新增待刮削条目'));
        startPolling();
        if (r.batch) renderTaskArea(r.batch.tasks, r.batch);
      } catch (e) { UI.toast(e.message, true); }
      btn.disabled = false;
    };
    $('#batch-items').onclick = () => startItemBatch(false);
    $('#batch-force-items').onclick = () => startItemBatch(true);
    $('#batch-cancel').onclick = async () => {
      try {
        const results = await Promise.allSettled([API.cancelScrapeBatch('items'), API.cancelScrapeBatch('actors')]);
        const ok = results.some((r) => r.status === 'fulfilled' && r.value && r.value.ok);
        UI.toast(ok ? '已请求取消批量任务' : '当前没有正在运行的批量任务', !ok);
        startPolling();
      } catch (e) { UI.toast(e.message, true); }
    };
    $('#add-lib').onclick = () => openLibEditor(null);
    const planMode = $('#plan-mode');
    if (planMode) {
      planMode.onchange = () => {
        $('#plan-interval-field').hidden = planMode.value !== 'interval';
        $('#plan-daily-field').hidden = planMode.value !== 'daily';
      };
    }
    const planSave = $('#plan-save');
    if (planSave) planSave.onclick = () => saveScanPlan();
    bindLibActions();
    bindScanStateActions();
    bindUserPanel(users);
    bindSourcePanel();
    bindAggregatorPanel();
    bindLivePanel();
    bindDragScroll($('.settings-tabs'), 'x');
    const activeTab = $('.settings-tab.active');
    if (activeTab && activeTab.scrollIntoView) {
      try { activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* ignore */ }
    }
    bindNetworkPanel();
    bindScrapeSettings();
    bindServicePanel();
    bindCacheDirPanel();
    bindTaskPanel();
    const batchActive = ['items', 'actors'].some((k) => scanData.batch && scanData.batch[k] && ['running', 'stopping'].includes(scanData.batch[k].status));
    const active = stateList.some((s) => ['running', 'stopping'].includes(s.status)) || (cache && cache.queuedLeft > 0) || batchActive;
    if (active) startPolling();
    if (probe && probe.status === 'running') startProbePolling();
    loadSettingsStats();
  }

  /** 设置页内的刮削接口面板 */
  function bindSourcePanel() {
    const all = $('#probe-all');
    if (all) all.onclick = () => runProbe([]);
    const add = $('#add-source');
    if (add) add.onclick = () => openSourceEditor();
    bindSourceRowActions();
    bindSourceOrderPanel();
  }

  /** 设置页内的在线影视点播源面板 */
  function bindAggregatorPanel() {
    const all = $('#agg-test-all');
    if (all) all.onclick = () => testAllAggregatorSources();
    const add = $('#agg-add');
    if (add) add.onclick = () => openAggregatorEditor();
    const imp = $('#agg-import');
    if (imp) imp.onclick = () => openTvboxImporter();
    const sort = $('#agg-sort');
    if (sort) {
      sort.onchange = () => {
        State.aggregatorSort = sort.value;
        const box = $('#agg-source-rows');
        if (box) box.innerHTML = aggSourceRowsHtml(State.aggregatorSources);
        bindAggregatorRowActions();
      };
    }
    bindAggregatorRowActions();
  }

  function bindAggregatorRowActions() {
    $$('#agg-source-rows [data-agg-test]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        btn.classList.add('spin');
        try {
          const r = await API.testAggregatorSource(btn.dataset.aggTest, false);
          const hit = (r.results || [])[0];
          if (hit) {
            const src = (State.aggregatorSources || []).find((s) => s.id === hit.id);
            if (src) { src.lastStatus = hit; src.lastTest = hit; }
            await refreshAggregatorSources({ keepScroll: true });
            UI.toast(`${hit.name || '点播源'}：${hit.ok ? '可用' : '不可用'}${hit.message ? ' · ' + hit.message : ''}`, !hit.ok);
          }
        } catch (e) { UI.toast(e.message, true); }
        finally { btn.disabled = false; btn.classList.remove('spin'); }
      };
    });
    $$('#agg-source-rows [data-agg-toggle]').forEach((box) => {
      box.onchange = async () => {
        try {
          await API.updateAggregatorSource(box.dataset.aggToggle, { enabled: box.checked });
          const src = (State.aggregatorSources || []).find((s) => s.id === box.dataset.aggToggle);
          if (src) src.enabled = box.checked;
          const row = box.closest('.agg-src-row');
          if (row) row.classList.toggle('off', !box.checked);
          updateAggregatorCounts();
          UI.toast(box.checked ? '已启用该点播源' : '已停用该点播源');
        } catch (e) { box.checked = !box.checked; UI.toast(e.message, true); }
      };
    });
    $$('#agg-source-rows [data-agg-edit]').forEach((btn) => {
      btn.onclick = () => openAggregatorEditor(btn.dataset.aggEdit);
    });
    $$('#agg-source-rows [data-agg-del]').forEach((btn) => {
      btn.onclick = async () => {
        const src = (State.aggregatorSources || []).find((s) => s.id === btn.dataset.aggDel);
        if (!src) return;
        const ok = await UI.confirm(`删除点播源「${src.name}」？不会删除任何本地媒体。`, '删除点播源');
        if (!ok) return;
        try {
          await API.removeAggregatorSource(src.id);
          UI.toast('点播源已删除');
          await refreshAggregatorSources({ keepScroll: true });
        } catch (e) { UI.toast(e.message, true); }
      };
    });
  }

  function updateAggregatorCounts() {
    const list = State.aggregatorSources || [];
    const enabled = list.filter((s) => s.enabled !== false).length;
    const chip = $('#agg-chip-count');
    if (chip) chip.textContent = `${list.length} 个源`;
    const head = $('#agg-enabled-count');
    if (head) head.textContent = `${enabled} / ${list.length}`;
  }

  async function refreshAggregatorSources(opts = {}) {
    const box = $('#agg-source-rows');
    const scroll = opts.keepScroll && box ? box.closest('.main')?.scrollTop : null;
    const data = await API.aggregatorSources();
    State.aggregatorSources = data.sources || [];
    if (box) box.innerHTML = aggSourceRowsHtml(State.aggregatorSources);
    const summary = $('#agg-summary');
    if (summary) summary.innerHTML = aggSummaryHtml(State.aggregatorSources);
    updateAggregatorCounts();
    bindAggregatorRowActions();
    if (scroll != null) {
      const main = $('.main');
      if (main) main.scrollTop = scroll;
    }
  }

  async function testAllAggregatorSources() {
    const btn = $('#agg-test-all');
    const list = State.aggregatorSources || [];
    if (!list.length) { UI.toast('还没有点播源，先新增一个', true); return; }
    if (btn) { btn.disabled = true; btn.classList.add('spin'); btn.dataset.label = btn.textContent; btn.textContent = '正在检测全部点播源…'; }
    try {
      const r = await API.testAggregatorSource('', true);
      const results = r.results || [];
      await refreshAggregatorSources({ keepScroll: true });
      const ok = results.filter((x) => x.ok).length;
      const bad = results.length - ok;
      UI.toast(`检测完成：${ok} 个可用已启用${bad ? `，${bad} 个不可用已关闭` : ''}`);
    } catch (e) {
      UI.toast(e.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.classList.remove('spin'); btn.textContent = btn.dataset.label || '检测全部并自动启停'; }
    }
  }

  async function openAggregatorEditor(id) {
    const src = id ? (State.aggregatorSources || []).find((s) => s.id === id) : null;
    await UI.modal({
      title: src ? '编辑点播源' : '新增点播源',
      okText: src ? '保存' : '添加并检测',
      body: `<div class="field"><label>名称（可选）</label><input id="agg-edit-name" placeholder="例如 量子资源" maxlength="60" value="${src ? UI.esc(src.name) : ''}"></div>
        <div class="field" style="margin-top:12px"><label>Apple CMS 接口地址</label><input id="agg-edit-url" placeholder="https://example.com/api.php/provide/vod" spellcheck="false" value="${src ? UI.esc(src.url) : ''}"></div>
        <div class="hint">只填域名会自动补全 <code>/api.php/provide/vod</code>。请只添加你有权访问的接口。</div>`,
      onOk: async (root) => {
        const name = root.querySelector('#agg-edit-name').value.trim();
        const url = root.querySelector('#agg-edit-url').value.trim();
        if (!url) throw new Error('接口地址不能为空');
        if (src) {
          await API.updateAggregatorSource(src.id, { name, url });
          UI.toast('点播源已保存');
          await refreshAggregatorSources({ keepScroll: true });
        } else {
          const r = await API.addAggregatorSource({ name, url });
          await refreshAggregatorSources({ keepScroll: true });
          if (r && r.source) {
            try {
              const t = await API.testAggregatorSource(r.source.id, true);
              const hit = (t.results || [])[0];
              await refreshAggregatorSources({ keepScroll: true });
              UI.toast(hit && hit.ok ? '点播源已添加并启用' : '点播源已添加，但接口暂不可用，已自动关闭', !(hit && hit.ok));
            } catch {
              UI.toast('点播源已添加，请稍后检测');
            }
          } else {
            UI.toast('点播源已添加');
          }
        }
      },
    });
  }

  function tvboxSkipReasonLabel(reason) {
    return ({
      'Spider/外链': 'TVBox Spider（type 3）',
      '不可搜索': '不可搜索',
      '不是 Apple CMS JSON 接口': '不是 Apple CMS JSON',
      '非 JSON 类型': '非 JSON 类型',
      '没有 HTTP 接口': '没有 HTTP 接口',
      '成人内容': '成人内容',
      '不是对象': '格式无效',
    })[reason] || reason;
  }

  async function showTvboxImportReport(r) {
    const candidates = Number(r.candidates) || 0;
    const added = Number(r.added) || 0;
    const duplicates = Number(r.duplicates) || 0;
    const skipped = Number(r.skipped) || 0;
    const tested = Number(r.tested) || 0;
    const available = Number(r.available) || 0;
    let headline;
    if (added) headline = `已新增 ${added} 个可直接使用的 CMS 点播源。`;
    else if (candidates && duplicates) headline = `识别到 ${candidates} 个 CMS 点播源，但它们都已经在库里，本次没有新增。`;
    else if (candidates) headline = `识别到 ${candidates} 个 CMS 点播源，本次没有新增。`;
    else headline = '没有识别到可直接导入的 Apple CMS 点播源。';

    const reasonRows = Object.entries(r.skippedByReason || {})
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `<div style="display:flex;justify-content:space-between;gap:12px;padding:3px 0"><span>${UI.esc(tvboxSkipReasonLabel(reason))}</span><b>${count}</b></div>`)
      .join('');
    const samples = (r.skippedSites || []).slice(0, 12);
    const sampleHtml = samples.length
      ? `<div class="hint" style="margin-top:8px">跳过样例（前 ${samples.length} 个）：${samples.map((s) => `${UI.esc(s.name || '未命名')}（${UI.esc(tvboxSkipReasonLabel(s.reason))}）`).join('、')}${skipped > samples.length ? ` 等 ${skipped} 个` : ''}</div>`
      : '';
    const errorHtml = (r.errors && r.errors.length)
      ? `<div class="hint" style="margin-top:8px;color:#ffb4a8">${r.errors.length} 个子配置读取失败：${r.errors.slice(0, 3).map((e) => UI.esc((e.name ? e.name + '：' : '') + e.error)).join('；')}</div>`
      : '';
    const testHtml = tested
      ? `<div class="hint" style="margin-top:8px">已检测 ${tested} 个新增源，可用 ${available} 个；不可用的已自动停用。</div>`
      : (added ? '<div class="hint" style="margin-top:8px">未做可用性检测，可在源列表中手动点“检测”。</div>' : '');

    const body = `<div style="line-height:1.8">
      <div><b>${headline}</b></div>
      <div class="hint" style="margin-top:6px">配置 ${r.configs || 0} 个 · 识别 CMS ${candidates} 个 · 新增 ${added} 个 · 已存在 ${duplicates} 个 · 跳过 ${skipped} 个</div>
      ${reasonRows ? `<div style="margin-top:10px"><div style="font-weight:600;margin-bottom:2px">跳过原因</div>${reasonRows}</div>` : ''}
      ${sampleHtml}
      ${skipped ? '<div class="hint" style="margin-top:10px">TVBox Spider / JAR / JS / Python / csp_* 源需要 TVBox 或 OK 影视的私有运行时。MediaNest 不执行第三方代码，因此只能跳过；这不是接口临时故障。</div>' : ''}
      ${testHtml}
      ${errorHtml}
    </div>`;
    await UI.modal({ title: 'TVBox 导入结果', body, okText: '知道了', hideCancel: true });
  }

  async function openTvboxImporter() {
    const options = TVBOX_PRESETS.map(([name, url]) => `<option value="${UI.esc(url)}">${UI.esc(name)}</option>`).join('');
    let report = null;
    await UI.modal({
      title: '导入 TVBox / OK影视 配置',
      okText: '开始导入',
      body: `<div class="field"><label>配置地址</label><input id="agg-import-url" placeholder="https://example.com/tvbox.json" spellcheck="false"></div>
        <div class="field" style="margin-top:10px"><label>README 预设</label><select id="agg-import-preset"><option value="">选择后自动填入地址</option>${options}</select></div>
        <div class="field" style="margin-top:12px"><label>或粘贴配置内容（可选）</label><textarea id="agg-import-text" rows="5" placeholder='{"sites":[{"name":"...","type":1,"api":"https://.../api.php/provide/vod"}]}' spellcheck="false"></textarea></div>
        <label class="check-line" style="margin-top:10px"><input type="checkbox" id="agg-import-autotest" checked> 导入后立即检测，只启用可用源</label>
        <div class="hint" style="margin-top:10px">只吸收可直接请求的 Apple CMS JSON 接口（<code>type:1</code>、URL 明确的 <code>type:0</code>，以及少数误标成 <code>type:3</code> 的 CMS）；TVBox Spider（<code>type:3</code>、<code>csp_*.js</code>、<code>.jar</code>、<code>.py</code>）需要 TVBox 运行时，当前服务不会执行第三方代码，会跳过。多仓 <code>urls</code> 会展开一层，最多 20 个子配置。</div>`,
      onMount: (root) => {
        const preset = root.querySelector('#agg-import-preset');
        if (preset) preset.onchange = () => {
          const input = root.querySelector('#agg-import-url');
          if (input && preset.value) input.value = preset.value;
        };
      },
      onOk: async (root) => {
        const url = root.querySelector('#agg-import-url').value.trim();
        const text = root.querySelector('#agg-import-text').value.trim();
        const autoTest = root.querySelector('#agg-import-autotest').checked;
        if (!url && !text) throw new Error('请填写配置地址或粘贴配置内容');
        const r = await API.importTvbox({ url, text, autoTest });
        await refreshAggregatorSources({ keepScroll: true });
        report = r;
        const bits = [`识别 ${r.candidates || 0} 个 CMS 源`];
        if (r.added) bits.push(`新增 ${r.added} 个`);
        if (r.duplicates) bits.push(`已存在 ${r.duplicates} 个`);
        if (r.skipped) bits.push(`跳过 ${r.skipped} 个 Spider/非 CMS 源`);
        UI.toast('TVBox 导入完成：' + bits.join('，'), !(r.candidates || r.added));
      },
    });
    if (report) await showTvboxImportReport(report);
  }

  // ---------- 设置：直播 / IPTV 源 ----------

  function liveSourceRowsHtml(list) {
    const rows = (list || []).slice();
    if (!rows.length) return '<div class="src-empty">还没有直播源，点下方「新增直播源」添加 M3U / TXT 订阅，或从 TVBox 配置导入 lives。</div>';
    const mode = State.liveSort || 'latency';
    rows.sort((a, b) => {
      if (mode === 'name') return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
      if (mode === 'status') {
        const sa = (a.lastStatus || a.lastTest || {}).ok;
        const sb = (b.lastStatus || b.lastTest || {}).ok;
        if (sa !== sb) return sa === true ? -1 : sb === true ? 1 : 0;
      }
      if ((a.enabled !== false) !== (b.enabled !== false)) return a.enabled === false ? 1 : -1;
      const la = aggLatency(a);
      const lb = aggLatency(b);
      if (la !== lb) return mode === 'latency-desc' ? lb - la : la - lb;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    });
    return rows.map((src) => {
      const st = src.lastStatus || src.lastTest || null;
      const meta = aggStatusMeta(st);
      const host = src.local ? `本地播放列表 · ${Number(src.channelCount) || 0} 个频道` : String(src.url || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      const delay = aggLatency(src);
      const sample = st && st.sampleTotal ? ` · 抽样 ${st.sampleOk || 0}/${st.sampleTotal} 可播` : '';
      const count = st && st.count ? ` · ${st.count} 个频道` : '';
      return `<div class="src-row agg-src-row ${src.enabled === false ? 'off' : ''}" data-live-row="${UI.esc(src.id)}">
        <div class="src-name-cell">
          <label class="switch"><input type="checkbox" data-live-toggle="${UI.esc(src.id)}" ${src.enabled !== false ? 'checked' : ''}><i></i></label>
          <div class="src-name-main">
            <div class="src-name">${UI.esc(src.name)} <span class="chip">${src.local ? '本地' : src.origin === 'tvbox' ? 'TVBox' : '直播'}</span>${src.quality ? `<span class="chip accent">${UI.esc(src.quality)}</span>` : ''}${src.epg ? '<span class="chip">EPG</span>' : ''}${src.enabled === false ? '<span class="chip">已停用</span>' : ''}</div>
            <div class="src-host" title="${UI.esc(src.local ? host : src.url)}">${UI.esc(host)}${src.epg ? ` · EPG ${UI.esc(String(src.epg).replace(/^https?:\/\//, '').slice(0, 46))}` : ''}</div>
          </div>
        </div>
        <div class="src-status"><span class="pill ${meta.cls}">${meta.text}</span></div>
        <div class="src-reason" title="${UI.esc((st && st.message) || '—')}">${UI.esc(((st && st.message) || '—') + count + sample)}</div>
        <div class="src-elapsed">${Number.isFinite(delay) ? Math.round(delay) + 'ms' : '—'}</div>
        <div class="src-actions">
          <button class="icon-btn" data-live-test="${UI.esc(src.id)}" title="检测这个直播源（不自动启停）" style="width:30px;height:30px">${UI.icon('refresh')}</button>
          <button class="icon-btn" data-live-edit="${UI.esc(src.id)}" title="编辑直播源" style="width:30px;height:30px">${UI.icon('edit')}</button>
          <button class="icon-btn danger" data-live-del="${UI.esc(src.id)}" title="删除直播源" style="width:30px;height:30px">${UI.icon('trash')}</button>
        </div>
      </div>`;
    }).join('');
  }

  function liveSummaryHtml(list) {
    const rows = list || [];
    const ok = rows.filter((s) => s.enabled !== false && (s.lastStatus ? s.lastStatus.ok : (s.lastTest && s.lastTest.ok))).length;
    const bad = rows.filter((s) => s.enabled !== false && (s.lastStatus ? !s.lastStatus.ok : (s.lastTest && s.lastTest.ok === false))).length;
    const idle = rows.filter((s) => !(s.lastStatus || s.lastTest)).length;
    const disabled = rows.filter((s) => s.enabled === false).length;
    return `<div class="agg-summary">
      <div class="agg-stat"><b>${rows.length}</b><span>全部直播源</span></div>
      <div class="agg-stat ok"><b>${ok}</b><span>当前可用</span></div>
      <div class="agg-stat bad"><b>${bad}</b><span>不可用</span></div>
      <div class="agg-stat idle"><b>${idle}</b><span>未测试</span></div>
      ${disabled ? `<div class="agg-stat off"><b>${disabled}</b><span>已关闭</span></div>` : ''}
    </div>`;
  }

  // ---------- 设置：直播源交互 ----------

  function bindLivePanel() {
    const all = $('#live-test-all');
    if (all) all.onclick = () => testAllLiveSources();
    const add = $('#live-add');
    if (add) add.onclick = () => openLiveEditor();
    const imp = $('#live-import');
    if (imp) imp.onclick = () => openLiveImporter();
    const sort = $('#live-sort');
    if (sort) {
      sort.onchange = () => {
        State.liveSort = sort.value;
        const box = $('#live-source-rows');
        if (box) box.innerHTML = liveSourceRowsHtml(State.liveSources);
        bindLiveRowActions();
      };
    }
    bindLiveRowActions();
  }

  function bindLiveRowActions() {
    $$('#live-source-rows [data-live-test]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        btn.classList.add('spin');
        try {
          const r = await API.testLiveSource(btn.dataset.liveTest, false);
          const hit = (r.results || [])[0];
          if (hit) {
            const src = (State.liveSources || []).find((s) => s.id === hit.id);
            if (src) { src.lastStatus = hit; src.lastTest = hit; }
            await refreshLiveSources({ keepScroll: true });
            UI.toast(`${hit.name || '直播源'}：${hit.ok ? '可用' : '不可用'}${hit.message ? ' · ' + hit.message : ''}`, !hit.ok);
          }
        } catch (e) { UI.toast(e.message, true); }
        finally { btn.disabled = false; btn.classList.remove('spin'); }
      };
    });
    $$('#live-source-rows [data-live-toggle]').forEach((box) => {
      box.onchange = async () => {
        try {
          await API.updateLiveSource(box.dataset.liveToggle, { enabled: box.checked });
          const src = (State.liveSources || []).find((s) => s.id === box.dataset.liveToggle);
          if (src) src.enabled = box.checked;
          const row = box.closest('.agg-src-row');
          if (row) row.classList.toggle('off', !box.checked);
          updateLiveCounts();
          UI.toast(box.checked ? '已启用该直播源' : '已停用该直播源');
        } catch (e) { box.checked = !box.checked; UI.toast(e.message, true); }
      };
    });
    $$('#live-source-rows [data-live-edit]').forEach((btn) => {
      btn.onclick = () => openLiveEditor(btn.dataset.liveEdit);
    });
    $$('#live-source-rows [data-live-del]').forEach((btn) => {
      btn.onclick = async () => {
        const src = (State.liveSources || []).find((s) => s.id === btn.dataset.liveDel);
        if (!src) return;
        const ok = await UI.confirm(`删除直播源「${src.name}」？不会删除任何本地媒体或收藏。`, '删除直播源');
        if (!ok) return;
        try {
          await API.removeLiveSource(src.id);
          UI.toast('直播源已删除');
          await refreshLiveSources({ keepScroll: true });
        } catch (e) { UI.toast(e.message, true); }
      };
    });
  }

  function updateLiveCounts() {
    const list = State.liveSources || [];
    const enabled = list.filter((s) => s.enabled !== false).length;
    const chip = $('#live-chip-count');
    if (chip) chip.textContent = `${list.length} 个源`;
    const head = $('#live-enabled-count');
    if (head) head.textContent = `${enabled} / ${list.length}`;
  }

  async function refreshLiveSources(opts = {}) {
    const box = $('#live-source-rows');
    const main = $('.main');
    const scroll = opts.keepScroll && main ? main.scrollTop : null;
    const data = await API.liveSources();
    State.liveSources = data.sources || [];
    if (box) box.innerHTML = liveSourceRowsHtml(State.liveSources);
    const summary = $('#live-summary');
    if (summary) summary.innerHTML = liveSummaryHtml(State.liveSources);
    updateLiveCounts();
    bindLiveRowActions();
    if (scroll != null && main) main.scrollTop = scroll;
  }

  async function testAllLiveSources() {
    const btn = $('#live-test-all');
    const list = State.liveSources || [];
    if (!list.length) { UI.toast('还没有直播源，先新增一个', true); return; }
    if (btn) { btn.disabled = true; btn.classList.add('spin'); btn.dataset.label = btn.textContent; btn.textContent = '正在抽样检测全部直播源…'; }
    try {
      const r = await API.testLiveSource('', true);
      const results = r.results || [];
      await refreshLiveSources({ keepScroll: true });
      const ok = results.filter((x) => x.ok).length;
      const bad = results.length - ok;
      UI.toast(`检测完成：${ok} 个可用已启用${bad ? `，${bad} 个不可用已关闭` : ''}`);
    } catch (e) {
      UI.toast(e.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.classList.remove('spin'); btn.textContent = btn.dataset.label || '检测全部并自动启停'; }
    }
  }

  async function readPlaylistFileText(file) {
    if (file.size > 8 * 1024 * 1024) throw new Error('文件超过 8MB');
    const buf = await file.arrayBuffer();
    let text = new TextDecoder('utf-8').decode(buf);
    const bad = (text.match(/\uFFFD/g) || []).length;
    if (bad > 3) {
      try { text = new TextDecoder('gbk').decode(buf); } catch { /* ignore */ }
    }
    return text.replace(/^\uFEFF/, '');
  }

  async function openLiveEditor(id) {
    const src = id ? (State.liveSources || []).find((s) => s.id === id) : null;
    const isLocal = !!(src && src.local);
    await UI.modal({
      title: src ? '编辑直播源' : '新增直播源',
      okText: src ? '保存' : '添加并检测',
      body: `<div class="field"><label>名称（可选）</label><input id="live-edit-name" placeholder="例如 VBSKY 高清直播" maxlength="60" value="${src ? UI.esc(src.name) : ''}"></div>
        <div class="field" style="margin-top:12px"><label>M3U / TXT 订阅地址</label><input id="live-edit-url" placeholder="https://example.com/iptv.m3u" spellcheck="false" value="${UI.esc(src && !isLocal ? src.url : '')}" ${isLocal ? 'disabled' : ''}></div>
        <div class="field" style="margin-top:12px"><label>或导入本地 M3U / TXT 文件</label><input id="live-edit-file" type="file" accept=".m3u,.m3u8,.txt,text/plain,audio/x-mpegurl,application/vnd.apple.mpegurl"><div class="hint" id="live-edit-file-tip" style="margin:6px 0 0">${isLocal ? `当前：本地播放列表 · ${Number(src.channelCount) || 0} 个频道；选择新文件可整体替换。` : '选择本地文件后无需填写订阅地址，文件内容会保存到数据目录。'}</div></div>
        <div class="field" style="margin-top:12px"><label>EPG 节目单地址（可选）</label><input id="live-edit-epg" placeholder="https://epg.pw/xmltv/epg_CN.xml" spellcheck="false" value="${src ? UI.esc(src.epg || '') : ''}"></div>
        <div class="field" style="margin-top:12px"><label>UA（可选，部分源需要）</label><input id="live-edit-ua" placeholder="留空使用默认 UA" spellcheck="false" value="${src ? UI.esc(src.ua || '') : ''}"></div>
        <div class="hint">订阅地址可省略协议，默认补 <code>https://</code>。本地文件支持 M3U/M3U8 与「频道名,地址」TXT，最大 8MB；解析后直接保存在 <code>data/live-sources.json</code>，不需要额外搭建 HTTP 服务。EPG 支持 XMLTV 与 <code>{name}</code>、<code>{date}</code> 模板。</div>`,
      onMount: (root) => {
        const input = root.querySelector('#live-edit-file');
        const tip = root.querySelector('#live-edit-file-tip');
        const name = root.querySelector('#live-edit-name');
        root._localContent = '';
        if (!input) return;
        input.onchange = async () => {
          const file = input.files && input.files[0];
          if (!file) return;
          try {
            const text = await readPlaylistFileText(file);
            root._localContent = text;
            const lines = text.split(/\r?\n/).filter((x) => x.trim() && !x.trim().startsWith('#')).length;
            if (tip) tip.textContent = `已读取 ${file.name} · ${(file.size / 1024).toFixed(0)}KB · 约 ${lines} 行`;
            if (name && !name.value.trim()) name.value = file.name.replace(/\.(m3u8?|txt)$/i, '').slice(0, 60);
          } catch (e) {
            root._localContent = '';
            if (tip) tip.textContent = '文件读取失败：' + (e.message || e);
          }
        };
      },
      onOk: async (root) => {
        const name = root.querySelector('#live-edit-name').value.trim();
        const url = root.querySelector('#live-edit-url').value.trim();
        const content = root._localContent || '';
        const epg = root.querySelector('#live-edit-epg').value.trim();
        const ua = root.querySelector('#live-edit-ua').value.trim();
        if (src) {
          if (src.local) {
            if (content) await API.updateLiveSource(src.id, { name, content, epg, ua });
            else await API.updateLiveSource(src.id, { name, epg, ua });
            UI.toast(content ? '本地播放列表已替换' : '直播源已保存');
            await refreshLiveSources({ keepScroll: true });
            return;
          }
          if (!url) throw new Error('订阅地址不能为空');
          await API.updateLiveSource(src.id, { name, url, epg, ua });
          UI.toast('直播源已保存');
          await refreshLiveSources({ keepScroll: true });
          return;
        }
        if (!content && !url) throw new Error('请填写订阅地址，或选择一个本地 M3U / TXT 文件');
        if (content) {
          const r = await API.addLiveSource({ name, content, epg, ua });
          await refreshLiveSources({ keepScroll: true });
          UI.toast(`本地直播源已添加：${(r && r.source && r.source.channelCount) || 0} 个频道`);
          return;
        }
        const r = await API.addLiveSource({ name, url, epg, ua });
        await refreshLiveSources({ keepScroll: true });
        if (r && r.source) {
          try {
            const t = await API.testLiveSource(r.source.id, true);
            const hit = (t.results || [])[0];
            await refreshLiveSources({ keepScroll: true });
            UI.toast(hit && hit.ok ? '直播源已添加并启用' : '直播源已添加，但暂不可用，已自动关闭', !(hit && hit.ok));
          } catch {
            UI.toast('直播源已添加，请稍后检测');
          }
        } else {
          UI.toast('直播源已添加');
        }
      },
    });
  }

  async function openLiveImporter() {
    const options = TVBOX_PRESETS.map(([name, url]) => `<option value="${UI.esc(url)}">${UI.esc(name)}</option>`).join('');
    await UI.modal({
      title: '从 TVBox 配置导入直播源',
      okText: '开始导入',
      body: `<div class="field"><label>TVBox 配置地址</label><input id="live-import-url" placeholder="https://example.com/tvbox.json" spellcheck="false"></div>
        <div class="field" style="margin-top:10px"><label>README 预设</label><select id="live-import-preset"><option value="">选择后自动填入地址</option>${options}</select></div>
        <div class="field" style="margin-top:12px"><label>或粘贴配置内容（可选）</label><textarea id="live-import-text" rows="5" placeholder='{"lives":[{"name":"live","type":0,"url":"https://.../iptv.m3u"}]}' spellcheck="false"></textarea></div>
        <label class="check-line" style="margin-top:10px"><input type="checkbox" id="live-import-autotest" checked> 导入后立即抽样检测，只启用可用源</label>
        <div class="hint" style="margin-top:10px">读取 TVBox 顶层与一层子配置的 <code>lives[]</code>，只吸收 <code>type:0</code> 的 M3U/TXT 订阅；<code>type:1</code> 的接口文件、Spider（<code>type:3</code>/JAR/JS/Python）需要 TVBox 运行时，本服务不执行第三方代码，会跳过。相对地址按配置地址解析，EPG / logo 模板保留。</div>`,
      onMount: (root) => {
        const preset = root.querySelector('#live-import-preset');
        if (preset) preset.onchange = () => {
          const input = root.querySelector('#live-import-url');
          if (input && preset.value) input.value = preset.value;
        };
      },
      onOk: async (root) => {
        const url = root.querySelector('#live-import-url').value.trim();
        const text = root.querySelector('#live-import-text').value.trim();
        const autoTest = root.querySelector('#live-import-autotest').checked;
        if (!url && !text) throw new Error('请填写配置地址或粘贴配置内容');
        const r = await API.importLiveTvbox({ url, text, autoTest });
        await refreshLiveSources({ keepScroll: true });
        const bits = [`新增 ${r.added || 0} 个`];
        if (r.duplicates) bits.push(`重复 ${r.duplicates} 个`);
        if (r.candidates != null && r.added === 0 && r.duplicates === 0) bits.push('未发现 type:0 直播源');
        if (r.tested) bits.push(`检测 ${r.tested} 个，可用 ${r.available || 0} 个`);
        if (r.errors && r.errors.length) bits.push(`${r.errors.length} 个子配置读取失败`);
        UI.toast('直播源导入完成：' + bits.join('，'), !(r.added || r.available));
      },
    });
  }

  function bindSourceRowActions() {
    $$('#source-rows [data-src-test]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        btn.classList.add('spin');
        try {
          const r = await API.testScrapeSource(btn.dataset.srcTest);
          if (State.probeSummary && State.probeSummary.results) State.probeSummary.results[btn.dataset.srcTest] = r.result;
          else State.probeSummary = { status: 'done', results: { [btn.dataset.srcTest]: r.result }, summary: null };
          const src = (State.sources || []).find((s) => s.id === btn.dataset.srcTest);
          const row = btn.closest('.src-row');
          if (row && src) row.outerHTML = sourceRowHtml(src, State.probeSummary);
          bindSourceRowActions();
          UI.toast(`${src ? src.name : '接口'}：${r.result.reason || ''}`, r.result.status !== 'ok');
        } catch (e) { UI.toast(e.message, true); }
        finally { btn.disabled = false; btn.classList.remove('spin'); }
      };
    });
    $$('#source-rows [data-src-toggle]').forEach((box) => {
      box.onchange = async () => {
        try {
          await API.updateScrapeSource(box.dataset.srcToggle, { enabled: box.checked });
          const src = (State.sources || []).find((s) => s.id === box.dataset.srcToggle);
          if (src) src.enabled = box.checked;
          const row = box.closest('.src-row');
          if (row) row.classList.toggle('off', !box.checked);
          $$('.src-order-row').filter((x) => x.dataset.srcOrderId === box.dataset.srcToggle).forEach((x) => {
            x.classList.toggle('off', !box.checked);
            const state = $('.src-order-state', x);
            if (state) state.textContent = box.checked ? '启用' : '已关闭';
          });
          UI.toast(box.checked ? '已启用该接口' : '已停用该接口');
        } catch (e) { box.checked = !box.checked; UI.toast(e.message, true); }
      };
    });
    $$('#source-rows [data-src-key]').forEach((btn) => {
      btn.onclick = () => openSourceKeyEditor(btn.dataset.srcKey);
    });
    $$('#source-rows [data-src-selftest]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        btn.classList.add('spin');
        const src = (State.sources || []).find((s) => s.id === btn.dataset.srcSelftest);
        try {
          const r = await API.selfTestScrapeSource(btn.dataset.srcSelftest);
          const x = r.result || {};
          if (x.skipped) UI.toast(x.reason || '该源暂不支持自测', true);
          else if (x.ok) UI.toast(`${src ? src.name : '接口'} 可刮削：${String(x.title || '').slice(0, 22)}… ${x.elapsedMs}ms`);
          else UI.toast(`${src ? src.name : '接口'} 刮削失败：${x.reason || '未命中'}`, true);
        } catch (e) {
          UI.toast(e.message, true);
        } finally {
          btn.disabled = false;
          btn.classList.remove('spin');
        }
      };
    });
    $$('#source-rows [data-src-del]').forEach((btn) => {
      btn.onclick = async () => {
        const ok = await UI.confirm('删除这个自定义接口？内置接口只能停用，不能删除。');
        if (!ok) return;
        try {
          await API.deleteScrapeSource(btn.dataset.srcDel);
          UI.toast('接口已删除');
          await pageSettings($('#main'));
        } catch (e) { UI.toast(e.message, true); }
      };
    });
  }

  async function openSourceEditor() {
    await UI.modal({
      title: '新增自定义接口',
      okText: '添加',
      body: `<div class="field"><label>接口标识（英文/数字）</label><input id="src-id" placeholder="例如 mysite"></div>
        <div class="field"><label>显示名称</label><input id="src-name" placeholder="例如 MySite"></div>
        <div class="field"><label>站点主页</label><input id="src-base" placeholder="https://example.com"></div>
        <div class="field"><label>检测地址</label><input id="src-probe" placeholder="https://example.com/ 或检索地址"></div>
        <div class="field"><label>检索地址（可选，{qEnc} 会替换为关键词）</label><input id="src-search" placeholder="https://example.com/search?q={qEnc}"></div>
        <div class="field"><label>类型</label><select id="src-kind"><option value="item">影片</option><option value="actor">演员</option><option value="both">影片与演员</option></select></div>
        <div class="hint">自定义接口默认只参与管理与连通性检测；检索地址填写后，具备通用 HTML 解析能力的站点可参与刮削。</div>`,
      onOk: async (root) => {
        const body = {
          id: root.querySelector('#src-id').value.trim(),
          name: root.querySelector('#src-name').value.trim(),
          base: root.querySelector('#src-base').value.trim(),
          probe: root.querySelector('#src-probe').value.trim(),
          search: root.querySelector('#src-search').value.trim(),
          kind: root.querySelector('#src-kind').value,
        };
        if (!body.id) throw new Error('请填写接口标识');
        if (!body.probe && !body.base) throw new Error('请填写检测地址');
        await API.addScrapeSource(body);
        UI.toast('接口已添加');
        await pageSettings($('#main'));
      },
    });
  }

  async function openSourceKeyEditor(id) {
    const src = (State.sources || []).find((s) => s.id === id);
    if (!src) return;
    await UI.modal({
      title: '设置 ' + src.name + ' 凭据',
      okText: '保存',
      body: `<div class="field"><label>${src.id === 'theporndb' ? 'api_token' : 'API Key'}</label><input id="src-key" placeholder="${src.hasKey ? '已保存，留空则不修改' : '粘贴凭据'}"></div>
        <div class="hint">凭据只保存在本地 config.json，不会下发到浏览器；留空表示保持原值。</div>`,
      onOk: async (root) => {
        const v = root.querySelector('#src-key').value.trim();
        if (!v) return;
        await API.updateScrapeSource(id, { apiKey: v, enabled: true });
        UI.toast('凭据已保存，接口已启用');
        await pageSettings($('#main'));
      },
    });
  }

  async function runProbe(ids) {
    try {
      const r = await API.testScrapeSources(ids || []);
      State.probeSummary = r.probe;
      const changed = applyProbeAutoDisabled(r.probe);
      renderProbeArea(r.probe);
      if (changed) UI.toast(`已自动关闭 ${changed} 个不可用刮削接口`);
      startProbePolling();
    } catch (e) { UI.toast(e.message, true); }
  }

  function renderProbeArea(probe) {
    const box = $('#probe-summary');
    if (box) box.innerHTML = probeSummaryHtml(probe);
    const rows = $('#source-rows');
    if (rows) rows.innerHTML = sourceRowsHtml(State.sources || [], probe);
    bindSourceRowActions();
  }

  /** 检测完成后同步后端自动停用的接口，避免页面开关仍显示为开启。 */
  function applyProbeAutoDisabled(probe) {
    const list = Array.isArray(probe && probe.autoDisabled) ? probe.autoDisabled : [];
    if (!list.length) return 0;
    const ids = new Set(list.map((x) => x.id));
    let changed = 0;
    for (const src of State.sources || []) {
      if (ids.has(src.id) && src.enabled !== false) { src.enabled = false; changed++; }
    }
    if (!changed) return 0;
    $$('#source-rows [data-src-toggle]').forEach((box) => {
      if (!ids.has(box.dataset.srcToggle)) return;
      box.checked = false;
      const row = box.closest('.src-row');
      if (row) row.classList.add('off');
    });
    $$('.src-order-row').forEach((row) => {
      if (!ids.has(row.dataset.srcOrderId)) return;
      row.classList.add('off');
      const stateEl = $('.src-order-state', row);
      if (stateEl) stateEl.textContent = '已关闭';
    });
    const countEl = $('#source-enabled-count');
    if (countEl) countEl.textContent = `${(State.sources || []).filter((s) => s.enabled !== false).length} / ${(State.sources || []).length}`;
    return changed;
  }

  function startProbePolling() {
    if (State.probeTimer) return;
    State.probeTimer = setInterval(async () => {
      if (!State.route.startsWith('/settings')) { pauseProbePolling(); return; }
      try {
        const r = await API.scrapeProbeStatus();
        State.probeSummary = r.probe;
        const changed = applyProbeAutoDisabled(r.probe);
        renderProbeArea(r.probe);
        if (changed) UI.toast(`已自动关闭 ${changed} 个不可用刮削接口`);
        if (!r.probe || r.probe.status !== 'running') pauseProbePolling();
      } catch {
        pauseProbePolling();
      }
    }, 1200);
  }

  function pauseProbePolling() {
    if (State.probeTimer) { clearInterval(State.probeTimer); State.probeTimer = null; }
  }

  function bindNetworkPanel() {
    const save = $('#save-network');
    if (save) save.onclick = async () => {
      save.disabled = true;
      try {
        const r = await API.updateNetworkSettings({
          proxy: $('#proxy-url').value.trim(),
          proxyEnabled: $('#proxy-enabled').checked,
          timeoutMs: Number($('#net-timeout').value) || 15000,
          retries: Number($('#net-retries').value) || 0,
          hostIntervalMs: Number($('#net-interval').value) || 0,
          perHostConcurrency: Number($('#net-concurrency').value) || 1,
        });
        UI.toast('网络设置已保存');
        const st = r.status || {};
        const box = $('#net-status');
        if (box) box.innerHTML = `<div class="stat-line"><span>当前出口</span><b>${UI.esc(st.proxyLabel || '直连')}</b></div>
          <div class="stat-line"><span>请求 / 失败</span><b>${(st.stats && st.stats.requests) || 0} / ${(st.stats && st.stats.failures) || 0}</b></div>
          <div class="stat-line"><span>代理失败回退直连</span><b>${(st.stats && st.stats.proxyFallsBack) || 0} 次</b></div>
          <div class="stat-line"><span>冷却中的站点</span><b>${Object.keys(st.cooldowns || {}).length} 个</b></div>`;
      } catch (e) { UI.toast(e.message, true); }
      finally { save.disabled = false; }
    };
    const test = $('#test-network');
    if (test) test.onclick = async () => {
      const label = test.innerHTML;
      test.disabled = true;
      test.textContent = '测试中…';
      const box = $('#net-test-result');
      try {
        const r = await API.testNetwork({
          proxy: ($('#proxy-url').value || '').trim(),
          proxyEnabled: $('#proxy-enabled').checked,
          timeoutMs: Number($('#net-timeout').value) || 15000,
        });
        const result = r.result || {};
        const checks = (result.checks || []).map((c) => `<div class="stat-line"><span>${UI.esc(c.url)}</span><b>${c.ok ? '可达' : '失败'} · ${c.httpStatus || '-'} · ${c.elapsedMs || 0}ms${c.ok ? '' : ' · ' + UI.esc(c.reason || '')}</b></div>`).join('');
        if (box) {
          box.hidden = false;
          box.className = 'net-test' + (result.ok ? '' : ' net-test-fail');
          box.innerHTML = `<div class="stat-line"><span>代理测试</span><b>${result.ok ? '通过' : '未通过'} · ${result.elapsedMs || 0}ms</b></div>
            <div class="stat-line"><span>结果</span><b>${UI.esc(result.reason || '')}</b></div>${checks}`;
        }
        UI.toast(result.ok ? `代理连通正常：${result.elapsedMs || 0}ms` : `代理未通过：${result.reason || '请检查地址或代理是否启动'}`, !result.ok);
      } catch (e) { UI.toast(e.message, true); }
      finally { test.disabled = false; test.innerHTML = label; }
    };
  }

  function bindCacheDirPanel() {
    const btn = $('#edit-cache-dir');
    if (!btn) return;
    btn.onclick = async () => {
      const current = ($('#stat-cache-dir')?.title || $('#stat-cache-dir')?.textContent || '').trim();
      const sizeText = ($('#stat-cache-size')?.textContent || '').trim();
      await UI.modal({
        title: '修改缓存目录',
        okText: '保存并应用',
        body: `<div class="hint">封面、剧照和演员头像会写到新目录；媒体文件、字幕库和数据库不会被移动。保存后立即生效，无需重启。</div>
          <div class="field"><label>缓存目录（绝对路径）</label>
            <div class="lib-path-row">
              <input class="lib-path-input" id="cache-dir-path" value="${UI.esc(current)}" placeholder="例如 D:\\MediaNestCache">
              <button type="button" class="icon-btn" id="cache-dir-browse" title="浏览服务器目录" style="width:32px;height:32px">${UI.icon('folder')}</button>
            </div>
            <div class="folder-browser" id="cache-folder-browser" hidden></div>
          </div>
          <label class="check-row"><input type="checkbox" id="cache-dir-migrate" checked><span>把现有缓存合并复制到新目录（推荐${sizeText && sizeText !== '统计中…' ? '；当前约 ' + sizeText : ''}）</span></label>
          <div class="hint" id="cache-dir-note">不勾选迁移时，新目录为空，封面会在浏览时重新生成；旧目录不会被删除，可确认无误后自行清理。</div>`,
        onMount: (root) => {
          const input = root.querySelector('#cache-dir-path');
          const browse = root.querySelector('#cache-dir-browse');
          const box = root.querySelector('#cache-folder-browser');
          if (browse && box && input) browse.onclick = () => {
            if (!box.hidden) { box.hidden = true; return; }
            box.hidden = false;
            loadFolderBrowser(box, input.value.trim(), (picked) => {
              input.value = picked;
              box.hidden = true;
            });
          };
        },
        onOk: async (root) => {
          const input = root.querySelector('#cache-dir-path');
          const migrate = root.querySelector('#cache-dir-migrate');
          const note = root.querySelector('#cache-dir-note');
          const target = (input.value || '').trim();
          if (!target) throw new Error('请填写缓存目录');
          if (note) note.textContent = '正在检查目标目录并迁移缓存，请稍候…';
          try {
            const r = await API.updateCacheSettings({ cacheDir: target, migrate: !!(migrate && migrate.checked) });
            const pathEl = $('#stat-cache-dir');
            if (pathEl && r.cacheDir) { pathEl.textContent = r.cacheDir; pathEl.title = r.cacheDir; }
            const sizeEl = $('#stat-cache-size');
            if (sizeEl) sizeEl.textContent = '统计中…';
            UI.toast(r.unchanged ? '缓存目录未变化' : '缓存目录已更新');
            loadSettingsStats();
          } catch (e) {
            if (note) note.textContent = e.message || String(e);
            throw e;
          }
        },
      });
    };
  }

  function bindServicePanel() {
    const portEl = $('#service-port');
    if (!portEl) return;
    const note = $('#service-note');
    const autostart = $('#service-autostart');
    if (autostart) autostart.onchange = async () => {
      autostart.disabled = true;
      try {
        const r = await API.setAutostart(autostart.checked);
        autostart.checked = !!r.enabled;
        UI.toast(r.enabled ? '已开启开机/登录后自启动' : '已关闭开机自启动');
      } catch (e) {
        autostart.checked = !autostart.checked;
        UI.toast(e.message, true);
      } finally { autostart.disabled = false; }
    };
    const save = $('#save-service');
    if (save) save.onclick = async () => {
      save.disabled = true;
      try {
        const port = Number(portEl.value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1–65535 之间的整数');
        const r = await API.updateServiceSettings({ port });
        UI.toast('端口已保存' + (r.restartRequired ? '，重启服务后生效' : ''));
        if (note) note.textContent = '端口 ' + port + ' 已保存；点「重启服务」后使用新端口访问。';
      } catch (e) { UI.toast(e.message, true); }
      finally { save.disabled = false; }
    };
    const restart = $('#restart-service');
    if (restart) restart.onclick = async () => {
      const port = Number(portEl.value);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return UI.toast('端口必须是 1–65535 之间的整数', true);
      const ok = await UI.confirm('重启服务会中断当前播放和正在运行的扫描/刮削任务，确定继续？');
      if (!ok) return;
      restart.disabled = true;
      try {
        await API.updateServiceSettings({ port });
        await API.restartService();
        UI.toast('服务正在重启，页面将在几秒后自动刷新');
        if (note) note.textContent = '服务重启中… 目标端口 ' + port;
        const proto = location.protocol;
        const host = location.hostname;
        const hash = location.hash || '#/settings';
        const target = proto + '//' + host + ':' + port + location.pathname + hash;
        setTimeout(() => { location.href = target; }, 2800);
      } catch (e) {
        restart.disabled = false;
        UI.toast(e.message, true);
      }
    };
    const stop = $('#stop-service');
    if (stop) stop.onclick = async () => {
      const ok = await UI.confirm('关闭服务后所有正在播放、扫描和刮削都会停止，需要手动重新启动。确定关闭？');
      if (!ok) return;
      stop.disabled = true;
      try {
        await API.stopService();
        UI.toast('服务已停止');
        if (note) note.textContent = '服务已停止。可重新运行启动脚本，或开启开机自启动后重新登录系统。';
        setTimeout(() => { document.body.classList.add('service-stopped'); }, 400);
      } catch (e) {
        stop.disabled = false;
        UI.toast(e.message, true);
      }
    };
  }

  function bindScrapeSettings() {
    const save = $('#save-scrape-settings');
    if (!save) return;
    save.onclick = async () => {
      save.disabled = true;
      try {
        await API.updateScrapeSettings({
          enabled: $('#scrape-enabled').checked,
          scanAuto: $('#scrape-scan-auto').checked,
          fallbackFrame: $('#scrape-fallback').checked,
          actorAuto: $('#scrape-actor-auto').checked,
          actorProvider: $('#actor-provider').value,
          batchConcurrency: Number($('#scrape-concurrency').value) || 2,
          batchDelayMs: Number($('#scrape-delay').value) || 0,
          itemBatchFailLimit: Number($('#scrape-fail-limit').value) || 20,
          actorBatchConcurrency: Number($('#actor-concurrency').value) || 2,
          actorBatchDelayMs: Number($('#actor-delay').value) || 0,
          actorBatchFailLimit: Number($('#actor-fail-limit').value) || 12,
        });
        UI.toast('刮削设置已保存');
      } catch (e) { UI.toast(e.message, true); }
      finally { save.disabled = false; }
    };
  }

  function bindTaskPanel() {
    $$('#task-list [data-task-cancel]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          await API.cancelScrapeTask(btn.dataset.taskCancel);
          UI.toast('已请求取消该任务');
          const r = await API.scrapeTasks();
          renderTaskArea(r.tasks, r.batch);
        } catch (e) { UI.toast(e.message, true); }
      };
    });
    $$('#task-list [data-task-del]').forEach((btn) => {
      btn.onclick = async () => {
        const ok = await UI.confirm('删除这条刮削任务记录？已刮削的资料和缓存不会受影响。');
        if (!ok) return;
        try {
          const r = await API.deleteScrapeTask(btn.dataset.taskDel);
          renderTaskArea(r.tasks, r.batch);
          UI.toast('已删除任务记录');
        } catch (e) { UI.toast(e.message, true); }
      };
    });
  }

  function renderTaskArea(tasks, batch) {
    const list = $('#task-list');
    if (list) { list.innerHTML = taskListHtml(tasks || []); bindTaskPanel(); }
    const box = $('#batch-status');
    if (box && batch) box.innerHTML = batchPanelHtml(batch);
  }

  async function saveScanPlan() {
    const btn = $('#plan-save');
    if (btn) btn.disabled = true;
    try {
      const libraries = $$('#plan-libs [data-plan-lib]').map((box) => ({ id: box.dataset.planLib, scanOnStart: box.checked }));
      const r = await API.updateScanSettings({
        onStart: !!$('#plan-onstart').checked,
        mode: $('#plan-mode').value,
        intervalMinutes: Number($('#plan-interval').value) || 360,
        dailyTime: $('#plan-daily').value || '03:00',
        scanAuto: !!$('#plan-scanauto').checked,
        libraries,
      });
      UI.toast('入库计划已保存');
      if (r.status) State.scanPlan = r.status;
      await pageSettings($('#main'));
    } catch (e) {
      UI.toast(e.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function libPathRowHtml(value) {
    return `<div class="lib-path-row">
      <input class="lib-path-input" value="${UI.esc(value || '')}" placeholder="D:\\Media\\Movies 或 Z:\\Cloud\\TV">
      <button type="button" class="icon-btn" data-lib-browse title="浏览服务器目录" style="width:32px;height:32px">${UI.icon('folder')}</button>
      <button type="button" class="icon-btn" data-lib-rm title="移除这个目录" style="width:32px;height:32px">${UI.icon('trash')}</button>
      <div class="folder-browser" hidden></div>
    </div>`;
  }

  async function openLibEditor(lib) {
    const isEdit = !!lib;
    const paths = lib ? (Array.isArray(lib.paths) && lib.paths.length ? lib.paths : [lib.path]) : [''];
    const type = (lib && lib.type) || 'movies';
    const body = `<div class="field"><label>名称</label><input id="lib-edit-name" value="${UI.esc((lib && lib.name) || '')}" placeholder="例如：电影 / 剧集 / 音乐"></div>
      <div class="field"><label>类型</label><select id="lib-edit-type">
        <option value="movies" ${type === 'movies' ? 'selected' : ''}>电影</option>
        <option value="tvshows" ${type === 'tvshows' ? 'selected' : ''}>剧集</option>
        <option value="music" ${type === 'music' ? 'selected' : ''}>音乐</option>
        <option value="homevideos" ${type === 'homevideos' ? 'selected' : ''}>家庭视频和照片</option>
        <option value="mixed" ${type === 'mixed' ? 'selected' : ''}>混合（自动识别）</option>
      </select></div>
      <div class="field"><label>存储位置</label><select id="lib-edit-kind">
        <option value="local" ${(!lib || lib.kind !== 'cloud') ? 'selected' : ''}>本地硬盘</option>
        <option value="cloud" ${(lib && lib.kind === 'cloud') ? 'selected' : ''}>挂载的云盘（启用本地缓存）</option>
      </select></div>
      <label class="check-row"><input type="checkbox" id="lib-edit-onstart" ${(!lib || lib.scanOnStart !== false) ? 'checked' : ''}><span>服务启动时扫描这个库</span></label>
      <div class="field"><label>媒体目录（视频/照片，可添加多个）</label><div id="lib-path-list">${paths.map(libPathRowHtml).join('')}</div>
        <button type="button" class="btn small" id="lib-path-add" style="margin-top:8px">${UI.icon('plus')}添加目录</button>
      </div>
      <div class="hint">目录需要是服务器本机可见路径；云盘请填挂载后的盘符目录。保存后如果目录有变化会自动重新扫描。</div>`;
    const p = UI.modal({
      title: isEdit ? '编辑媒体库' : '添加媒体库',
      okText: isEdit ? '保存' : '添加并扫描',
      body,
      onOk: async (root) => {
        const inputs = [...root.querySelectorAll('.lib-path-input')].map((i) => i.value.trim()).filter(Boolean);
        const name = root.querySelector('#lib-edit-name').value.trim();
        if (!inputs.length) throw new Error('至少填写一个视频目录');
        const payload = {
          name: name || inputs[0].split(/[\\/]/).filter(Boolean).pop() || '媒体库',
          paths: inputs,
          type: root.querySelector('#lib-edit-type').value,
          kind: root.querySelector('#lib-edit-kind').value,
          scanOnStart: root.querySelector('#lib-edit-onstart').checked,
        };
        if (isEdit) await API.updateLibrary(lib.id, payload);
        else await API.addLibrary(payload);
        UI.toast(isEdit ? '媒体库已更新' : '媒体库已添加，正在后台扫描');
        State.config = await API.config();
        renderShell();
        await pageSettings($('#main'));
        startPolling();
      },
    });
    // 弹窗渲染后立刻绑定目录增删与浏览
    bindLibPathRows(document.getElementById('modal'));
    await p;
  }

  function bindLibPathRows(root) {
    if (!root) return;
    const list = root.querySelector('#lib-path-list');
    const add = root.querySelector('#lib-path-add');
    if (add && list) {
      add.onclick = () => {
        list.insertAdjacentHTML('beforeend', libPathRowHtml(''));
        bindLibPathRows(root);
      };
    }
    [...root.querySelectorAll('.lib-path-row')].forEach((row) => {
      const rm = row.querySelector('[data-lib-rm]');
      if (rm) rm.onclick = () => {
        if (root.querySelectorAll('.lib-path-row').length <= 1) { UI.toast('至少保留一个目录', true); return; }
        row.remove();
      };
      const browse = row.querySelector('[data-lib-browse]');
      const box = row.querySelector('.folder-browser');
      const input = row.querySelector('.lib-path-input');
      if (browse && box) browse.onclick = () => {
        if (!box.hidden) { box.hidden = true; return; }
        box.hidden = false;
        loadFolderBrowser(box, input.value.trim(), (picked) => {
          input.value = picked;
          box.hidden = true;
        });
      };
    });
  }

  async function loadFolderBrowser(box, startPath, onPick) {
    box.innerHTML = '<div class="section-sub" style="padding:8px">读取目录中…</div>';
    let data;
    try {
      data = await API.browseFs(startPath || '');
    } catch (e) {
      box.innerHTML = `<div class="section-sub" style="padding:8px">${UI.esc(e.message)}</div>`;
      return;
    }
    const dirs = data.dirs || [];
    box.innerHTML = `<div class="fb-head">
        <input class="fb-path" value="${UI.esc(data.path || '')}" placeholder="盘符，如 D:\\">
        <button type="button" class="btn small" data-fb-go>前往</button>
        ${data.parent ? '<button type="button" class="btn small" data-fb-up>上一级</button>' : ''}
        <button type="button" class="btn small primary" data-fb-pick>${data.path ? '选此目录' : '先进入目录'}</button>
      </div>
      <div class="fb-list">${dirs.map((d) => `<button type="button" class="fb-item" data-fb-dir="${UI.esc(d.path)}">${UI.icon('folder')}<span>${UI.esc(d.name)}</span></button>`).join('') || '<div class="section-sub" style="padding:8px">没有子目录</div>'}</div>`;
    const go = async (p) => loadFolderBrowser(box, p, onPick);
    box.querySelector('[data-fb-go]').onclick = () => go(box.querySelector('.fb-path').value.trim());
    const up = box.querySelector('[data-fb-up]');
    if (up) up.onclick = () => go(data.parent);
    box.querySelector('[data-fb-pick]').onclick = () => { if (data.path) onPick(data.path); };
    box.querySelectorAll('[data-fb-dir]').forEach((btn) => { btn.onclick = () => go(btn.dataset.fbDir); });
  }

  async function openLibSourcesEditor(libId) {
    const fresh = await API.libraries().catch(() => ({ libraries: [] }));
    const lib = (fresh.libraries || []).find((l) => l.id === libId) || (State.config.libraries || []).find((l) => l.id === libId);
    const current = (lib && Array.isArray(lib.scrapeSources)) ? lib.scrapeSources : [];
    const options = (State.sources || []).filter((s) => s.kind === 'item' || s.kind === 'both');
    const ok = await UI.modal({
      title: '为「' + (lib ? lib.name : libId) + '」指定刮削接口',
      okText: '保存',
      body: `<div class="hint">不勾选任何接口 = 跟随全局启用列表（当前 ${options.filter((s) => s.enabled !== false).length} 个）。勾选后只按勾选顺序尝试。</div>
        <div class="check-list">${options.map((s) => `<label class="check-row"><input type="checkbox" name="lib-src" value="${UI.esc(s.id)}" ${current.includes(s.id) ? 'checked' : ''}><span>${UI.esc(s.name)} <span class="chip" style="font-size:10px;padding:1px 5px">${s.kind === 'actor' ? '演员' : '影片'}</span></span></label>`).join('')}</div>`,
      onOk: async (root) => {
        const ids = $$('input[name="lib-src"]', root).filter((x) => x.checked).map((x) => x.value);
        await API.updateLibrary(libId, { scrapeSources: ids });
        State.config = await API.config();
        UI.toast(ids.length ? '已指定 ' + ids.length + ' 个刮削接口' : '已恢复为跟随全局');
        await pageSettings($('#main'));
      },
    });
    return ok;
  }

  /** 缓存大小等统计不阻塞设置页，渲染后再补 */
  async function loadSettingsStats(attempt = 0) {
    const s = await API.stats().catch(() => null);
    if (!s || !State.route.startsWith('/settings')) return;
    const set = (id, text, color) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = text;
      if (color) el.style.color = color;
    };
    set('stat-cache-size', s.cacheSizePending ? '统计中…' : UI.fmtSize(s.cacheSize));
    set('stat-cache-queue', `${(s.cacheQueue && s.cacheQueue.active) || 0} 进行 / ${(s.cacheQueue && s.cacheQueue.queuedLeft) || 0} 排队 / ${(s.cacheQueue && s.cacheQueue.failed) || 0} 失败`);
    set('stat-cache-dir', s.cacheDir || '');
    set('stat-total', totalCount(s.counts));
    set('stat-uptime', Math.floor((s.uptimeSec || 0) / 60) + ' 分钟');
    if (s.cacheSizePending && attempt < 3) {
      setTimeout(() => { if (State.route.startsWith('/settings')) loadSettingsStats(attempt + 1); }, 1500);
    }
  }

  function userListHtml(users) {
    if (!users.length) return '<div class="section-sub">还没有账号，添加一个管理员即可开启登录。</div>';
    return users.map((u) => `<div class="user-row" data-user="${UI.esc(u.id)}">
      <div class="avatar-sm">${UI.icon(u.admin ? 'lock' : 'user')}</div>
      <div class="user-row-main"><div class="lib-name">${UI.esc(u.username)} ${u.admin ? '<span class="chip accent" style="font-size:10px;padding:2px 6px">管理员</span>' : ''}${u.disabled ? '<span class="chip" style="font-size:10px;padding:2px 6px;color:#ff8e8e">已停用</span>' : ''}</div><div class="lib-path">${u.libraryIds === null ? '可访问全部媒体库' : '可访问 ' + (u.libraryIds || []).length + ' 个媒体库'}${u.lastLoginAt ? ' · 最近登录 ' + new Date(u.lastLoginAt).toLocaleDateString('zh-CN') : ''}</div></div>
      <div class="lib-actions"><button class="icon-btn" data-user-act="edit" title="编辑" style="width:32px;height:32px">${UI.icon('edit')}</button>${State.user && u.id === State.user.id ? '' : `<button class="icon-btn" data-user-act="del" title="删除" style="width:32px;height:32px">${UI.icon('trash')}</button>`}</div>
    </div>`).join('');
  }

  function bindUserPanel(users) {
    const add = $('#add-user');
    if (add) add.onclick = () => openUserEditor(null);
    $$('#user-list .user-row').forEach((row) => {
      const u = users.find((x) => x.id === row.dataset.user);
      const edit = row.querySelector('[data-user-act="edit"]');
      const del = row.querySelector('[data-user-act="del"]');
      if (edit) edit.onclick = () => openUserEditor(u);
      if (del) del.onclick = async () => {
        const ok = await UI.confirm(`删除账号「${u.username}」？该账号的观看进度会保留在索引中，但无法再登录。`);
        if (!ok) return;
        try { await API.deleteUser(u.id); UI.toast('账号已删除'); await pageSettings($('#main')); } catch (e) { UI.toast(e.message, true); }
      };
    });
    const toggle = $('#auth-toggle');
    if (toggle) toggle.onclick = async () => {
      const on = !(State.config.auth && State.config.auth.usersEnabled);
      if (on && !users.some((u) => u.admin && !u.disabled)) return UI.toast('请先添加一个管理员账号', true);
      const ok = await UI.confirm(on ? '开启后所有设备都需要用账号登录；本地匿名访问将关闭。确定开启？' : '关闭后所有人无需登录即可访问媒体库。确定关闭？', on ? '开启用户登录' : '关闭用户登录');
      if (!ok) return;
      try {
        const r = await API.authSettings({ usersEnabled: on });
        State.config = await API.config();
        UI.toast(on ? '用户登录已开启' : '用户登录已关闭');
        if (on) { API.setToken(''); State.user = null; setTimeout(() => boot(), 500); }
        else { API.setToken(''); State.user = null; await boot(); }
      } catch (e) { UI.toast(e.message, true); }
    };
  }

  async function openUserEditor(user) {
    const libs = State.config.libraries || [];
    const targetIds = user ? (user.libraryIds === null ? libs.map((l) => l.id) : (user.libraryIds || [])) : libs.map((l) => l.id);
    const all = user && user.libraryIds === null;
    const ok = await UI.modal({
      title: user ? '编辑用户' : '添加用户',
      okText: user ? '保存' : '创建',
      body: `<div class="field"><label>用户名</label><input id="user-name" value="${UI.esc(user ? user.username : '')}" placeholder="例如：admin"></div>
        <div class="field"><label>${user ? '新密码（留空不修改）' : '密码'}</label><input id="user-pass" type="password" autocomplete="new-password" placeholder="至少 4 个字符"></div>
        <div class="field"><label>媒体库权限</label><div class="check-list">${libs.map((l) => `<label class="check-row"><input type="checkbox" name="user-lib" value="${UI.esc(l.id)}" ${all || targetIds.includes(l.id) ? 'checked' : ''}><span>${UI.esc(l.name)}</span></label>`).join('') || '<span class="section-sub">还没有媒体库</span>'}</div></div>
        <label class="check-row" style="margin-top:6px"><input type="checkbox" id="user-admin" ${user && user.admin ? 'checked' : ''}><span>管理员（可管理媒体库和用户）</span></label>`,
      onOk: async (root) => {
        const username = root.querySelector('#user-name').value.trim();
        const password = root.querySelector('#user-pass').value;
        const admin = root.querySelector('#user-admin').checked;
        const libraryIds = $$('input[name="user-lib"]', root).filter((x) => x.checked).map((x) => x.value);
        if (!username) throw new Error('请输入用户名');
        if (!user && password.length < 4) throw new Error('密码至少 4 个字符');
        const body = { username, admin, libraryIds };
        if (password) body.password = password;
        if (user) await API.updateUser(user.id, body); else await API.createUser(body);
        UI.toast(user ? '用户已更新' : '用户已创建');
        await pageSettings($('#main'));
      },
    });
    return ok;
  }

  function totalCount(counts) {
    let n = 0;
    Object.keys(counts || {}).forEach((k) => Object.keys(counts[k]).forEach((t) => { if (t !== 'season') n += counts[k][t]; }));
    return n;
  }

  function scanStatusText(s) {
    const p = (s && s.progress) || {};
    const n = p.items || 0;
    switch (s && s.status) {
      case 'running': return `扫描中 · ${n} 项`;
      case 'paused': return `已暂停 · ${n} 项`;
      case 'stopping': return `正在停止 · ${n} 项`;
      case 'stopped': return `已停止 · ${n} 项`;
      case 'done': return `已完成 · ${n} 项`;
      case 'error': return '扫描失败';
      default: return '未扫描';
    }
  }

  function batchPanelHtml(batch) {
    const b = batch || {};
    const stateText = (s) => ({ idle: '暂无任务', running: '进行中', stopping: '正在取消', paused: '已自动暂停', done: '已完成', stopped: '已停止', error: '失败' }[s] || s || '暂无任务');
    const line = (kind, x) => {
      if (!x || x.status === 'idle') return '';
      const label = kind === 'items' ? '媒体条目' : '演员资料';
      const progress = x.total ? `${x.done || 0} / ${x.total}` : (x.status === 'done' || x.status === 'stopped' || x.status === 'error' ? '0 项' : '准备中');
      const extra = x.current ? ` · ${x.current}` : '';
      const tail = x.status === 'done' || x.status === 'stopped' || x.status === 'error' || x.status === 'paused'
        ? ` · 成功 ${x.ok || 0}${x.frame ? ` · 随机帧 ${x.frame}` : ''}${x.skipped ? ` · 跳过 ${x.skipped}` : ''}${x.failed ? ` · 失败 ${x.failed}` : ''}`
        : '';
      const reason = x.stopReason ? ` · ${UI.esc(x.stopReason)}` : '';
      return `<div class="batch-line"><span>${label}</span><b>${stateText(x.status)} · ${progress}${UI.esc(extra)}${tail}${reason}</b></div>`;
    };
    const lines = [line('items', b.items), line('actors', b.actors)].filter(Boolean);
    return lines.length ? lines.join('') : '<div class="batch-empty">暂无批量刮削任务</div>';
  }

  function libRowHtml(lib) {
    const c = lib.counts || {};
    const count = lib.type === 'tvshows' ? `${c.series || 0} 部剧 / ${c.episode || 0} 集`
      : lib.type === 'music' ? `${c.album || 0} 张专辑 / ${c.track || 0} 首`
        : lib.type === 'movies' ? `${c.movie || 0} 部电影`
          : `${(c.movie || 0) + (c.series || 0) + (c.album || 0)} 项`;
    const st = lib.scan || { status: 'idle' };
    const active = ['running', 'paused', 'stopping'].includes(st.status);
    const canPause = st.status === 'running';
    const canResume = st.status === 'paused';
    const canStop = ['running', 'paused'].includes(st.status);
    const dotClass = st.status === 'error' ? 'err' : (st.status === 'running' || st.status === 'paused') ? 'busy' : '';
    const meta = active
      ? `${scanStatusText(st)}${st.progress && st.progress.indexed ? ` · 已入库 ${st.progress.indexed}` : ''}`
      : count;
    const extra = active && st.progress && st.progress.currentDir ? `<div class="lib-current" title="${UI.esc(st.progress.currentDir)}">${UI.esc(st.progress.currentDir)}</div>` : '';
    const paths = (Array.isArray(lib.paths) && lib.paths.length ? lib.paths : [lib.path]).filter(Boolean);
    const pathLines = paths.map((p, i) => `<div class="lib-path" title="${UI.esc(p)}">${paths.length > 1 ? `<span class="lib-path-idx">${i + 1}</span> ` : ''}${UI.esc(p)}</div>`).join('');
    const buttons = [];
    buttons.push(`<button class="icon-btn" data-act="edit" style="width:30px;height:30px" title="编辑媒体库">${UI.icon('edit')}</button>`);
    const srcCount = Array.isArray(lib.scrapeSources) ? lib.scrapeSources.length : 0;
    buttons.push(`<button class="icon-btn" data-act="sources" style="width:30px;height:30px" title="${srcCount ? '已指定 ' + srcCount + ' 个刮削接口' : '指定刮削接口'}">${UI.icon('film')}</button>`);
    if (canPause) buttons.push(`<button class="icon-btn" data-act="pause" style="width:30px;height:30px" title="暂停扫描">${UI.icon('pause')}</button>`);
    else if (canResume) buttons.push(`<button class="icon-btn" data-act="resume" style="width:30px;height:30px" title="继续扫描">${UI.icon('play')}</button>`);
    else if (st.status !== 'stopping') buttons.push(`<button class="icon-btn" data-act="scan" style="width:30px;height:30px" title="扫描">${UI.icon('refresh')}</button>`);
    if (canStop) buttons.push(`<button class="icon-btn" data-act="stop" style="width:30px;height:30px" title="停止扫描">${UI.icon('stop')}</button>`);
    buttons.push(`<button class="icon-btn" data-act="del" style="width:30px;height:30px" title="${active ? '请先停止扫描再移除' : '移除'}" ${active ? 'disabled' : ''}>${UI.icon('trash')}</button>`);
    return `<div class="lib-row" data-lib="${UI.esc(lib.id)}">
      <span class="lib-dot ${dotClass}"></span>
      <div style="min-width:0"><div class="lib-name">${UI.esc(lib.name)} ${lib.kind === 'cloud' ? '<span class="chip" style="font-size:10px;padding:2px 6px">云盘</span>' : ''}${paths.length > 1 ? `<span class="chip" style="font-size:10px;padding:2px 6px">${paths.length} 个目录</span>` : ''}</div>${pathLines}${extra}</div>
      <div class="lib-meta ${active ? 'busy' : ''}">${meta}${st.durationMs && !active ? `<br>${(st.durationMs / 1000).toFixed(1)}s` : ''}</div>
      <div class="lib-actions">${buttons.join('')}</div>
    </div>`;
  }

  function scanStateHtml(s) {
    const st = s.status || 'idle';
    const color = st === 'running' ? '#ffd166' : st === 'paused' ? '#ffb86b' : st === 'stopping' ? '#ffb86b' : st === 'error' ? '#ff6b6b' : st === 'stopped' ? '#9aa4b2' : '#3ecf8e';
    const prog = s.progress || {};
    const dir = prog.currentDir ? String(prog.currentDir) : '';
    const dirText = dir ? `<div class="scan-task-dir" title="${UI.esc(dir)}">${UI.esc(dir)}</div>` : '';
    const err = st === 'error' && s.error ? `<div class="scan-task-dir err">${UI.esc(s.error)}</div>` : '';
    const canPause = st === 'running';
    const canResume = st === 'paused';
    const canStop = ['running', 'paused'].includes(st);
    const canStart = ['idle', 'done', 'error', 'stopped'].includes(st);
    return `<div class="scan-task" data-task-lib="${UI.esc(s.libId)}">
      <div class="scan-task-main">
        <div class="scan-task-name">${UI.esc(s.name || s.libId)} <span style="color:${color};font-weight:600">${scanStatusText(s)}</span></div>
        <div class="scan-task-meta">已扫描 ${prog.items || 0} 项${['running', 'paused', 'stopping'].includes(st) && prog.indexed !== undefined ? ` · 已入库 ${prog.indexed} 项` : ''} · ${prog.dirs || 0} 个目录${st === 'paused' && s.pausedAt ? ' · 已暂停' : ''}</div>
        ${dirText}${err}
      </div>
      <div class="scan-task-actions">
        ${canPause ? `<button class="btn small" data-scan-act="pause" data-scan-lib="${UI.esc(s.libId)}">${UI.icon('pause')}暂停</button>` : ''}
        ${canResume ? `<button class="btn small" data-scan-act="resume" data-scan-lib="${UI.esc(s.libId)}">${UI.icon('play')}继续</button>` : ''}
        ${canStop ? `<button class="btn small danger" data-scan-act="stop" data-scan-lib="${UI.esc(s.libId)}">${UI.icon('stop')}停止</button>` : ''}
        ${canStart ? `<button class="btn small" data-scan-act="scan" data-scan-lib="${UI.esc(s.libId)}">${UI.icon('refresh')}扫描</button>` : ''}
      </div>
    </div>`;
  }

  function bindScanStateActions() {
    $$('#scan-states [data-scan-act]').forEach((btn) => {
      btn.onclick = () => runScanAction(btn.dataset.scanLib, btn.dataset.scanAct);
    });
  }

  async function runScanAction(id, action) {
    try {
      if (action === 'pause') await API.pauseScan(id);
      else if (action === 'resume') await API.resumeScan(id);
      else if (action === 'stop') await API.stopScan(id);
      else await API.scan(id);
      UI.toast(action === 'pause' ? '扫描已暂停' : action === 'resume' ? '扫描已继续' : action === 'stop' ? '正在停止扫描' : '已开始扫描');
      await refreshSettingsLibs();
      startPolling();
    } catch (e) { UI.toast(e.message, true); }
  }

  function bindLibActions() {
    $$('.lib-row').forEach((row) => {
      const id = row.dataset.lib;
      const scan = row.querySelector('[data-act="scan"]');
      const pause = row.querySelector('[data-act="pause"]');
      const resume = row.querySelector('[data-act="resume"]');
      const stop = row.querySelector('[data-act="stop"]');
      const del = row.querySelector('[data-act="del"]');
      const editBtn = row.querySelector('[data-act="edit"]');
      const srcBtn = row.querySelector('[data-act="sources"]');
      if (editBtn) editBtn.onclick = () => openLibEditor((State.settingsLibs || []).find((l) => l.id === id));
      if (srcBtn) srcBtn.onclick = () => openLibSourcesEditor(id);
      if (scan) scan.onclick = () => scanLibrary(id);
      if (pause) pause.onclick = () => runScanAction(id, 'pause');
      if (resume) resume.onclick = () => runScanAction(id, 'resume');
      if (stop) stop.onclick = () => runScanAction(id, 'stop');
      if (del) del.onclick = () => removeLibraryFlow(id);
    });
  }

  async function scrapeLibraryItems(libId, force) {
    const lib = (State.config.libraries || []).find((l) => l.id === libId);
    if (!lib) return UI.toast('媒体库不存在', true);
    if (force) {
      const ok = await UI.confirm(`会重新刮削「${lib.name}」全部电影/剧集，并覆盖已有标题、简介和封面。确定继续？`);
      if (!ok) return false;
    }
    try {
      const r = await API.scrapeBatch({ kind: 'items', libId, force, overwrite: force });
      if (r.ok === false) {
        UI.toast(r.busy ? '已有条目批量任务正在运行' : '批量刮削启动失败', true);
        return false;
      }
      UI.toast(r.total ? (force ? `已开始重新刮削 ${r.total} 个条目` : `已开始刮削 ${r.total} 个新增条目`) : (force ? '这个库没有可刮削的影视条目' : '这个库没有新增待刮削条目'));
      startPolling();
      if (State.settingsTab === 'tasks' && $('#task-list') && r.batch) renderTaskArea(r.batch.tasks, r.batch);
      return true;
    } catch (e) { UI.toast(e.message, true); return false; }
  }

  async function scanLibrary(id, force) {
    try {
      await API.scan(id, force);
      UI.toast('已开始扫描，进度可在设置页查看');
      setTimeout(() => refreshSettingsLibs().catch(() => {}), 500);
      startPolling();
      // 正在看这个媒体库页时重新挂上增量轮询，让新条目逐步出现
      if (State.route.startsWith('/library/') && State.route.endsWith('/' + encodeURIComponent(id))) renderRoute();
    } catch (e) { UI.toast(e.message, true); }
  }

  async function scanAll(force) {
    const started = [];
    const skipped = [];
    for (const l of (State.config.libraries || []).filter((x) => x.enabled !== false)) {
      const status = l.scan && l.scan.status;
      if (['running', 'paused', 'stopping'].includes(status)) { skipped.push(l.name); continue; }
      try { await API.scan(l.id, force); started.push(l.name); } catch (e) { skipped.push(l.name); }
    }
    if (skipped.length) UI.toast(`已开始 ${started.length} 个，跳过 ${skipped.length} 个正在扫描的库`);
    else UI.toast(force ? '已开始强制重扫全部媒体库' : '已开始扫描全部媒体库');
    startPolling();
  }

  async function refreshSettingsLibs(data, states, batch) {
    const list = $('#lib-list');
    if (!list) return;
    try {
      const d = data && data.libraries ? data : await API.libraries();
      list.innerHTML = d.libraries.map(libRowHtml).join('');
      bindLibActions();
      let batchStatus = batch;
      const box = $('#scan-states');
      if (box) {
        const s = states ? { states, batch } : await API.scanStatus();
        if (batchStatus === undefined) batchStatus = s.batch;
        box.innerHTML = (s.states || []).map(scanStateHtml).join('');
        bindScanStateActions();
      }
      const bstatus = $('#batch-status');
      if (bstatus && batchStatus) bstatus.innerHTML = batchPanelHtml(batchStatus);
      const tlist = $('#task-list');
      if (tlist && batchStatus && batchStatus.tasks) {
        tlist.innerHTML = taskListHtml(batchStatus.tasks);
        bindTaskPanel();
      }
    } catch { /* keep old content */ }
  }

  function startPolling() {
    pausePolling();
    State.scanTimer = setInterval(async () => {
      try {
        const s = await API.scanStatus();
        const d = State.route.startsWith('/settings') ? await API.libraries() : null;
        const batch = s.batch || {};
        const batchBusy = ['items', 'actors'].some((k) => batch[k] && ['running', 'stopping'].includes(batch[k].status));
        const busy = (s.states || []).some((x) => ['running', 'stopping'].includes(x.status)) || (s.cache && s.cache.queuedLeft > 0) || batchBusy;
        if (d) await refreshSettingsLibs(d, s.states, batch);
        if (!busy) {
          pausePolling();
          State.config = await API.config();
          // 原地刷新媒体库行，绝不整页重渲染，否则正在填写的表单会被定时清空
          if (State.route.startsWith('/settings')) await refreshSettingsLibs(undefined, undefined, batch);
        }
      } catch (e) { pausePolling(); }
    }, 2500);
  }

  function pausePolling() {
    if (State.scanTimer) { clearInterval(State.scanTimer); State.scanTimer = null; }
  }

  function closeMusicBar() {
    const bar = $('#mini-player');
    if (bar) bar.remove();
  }

  // ---------- 登录与账号 ----------

  function showLogin(message) {
    const app = document.getElementById('app');
    app.classList.add('login-mode');
    $('#sidebar').innerHTML = '';
    $('#topbar').innerHTML = '';
    $('#bottom-nav').innerHTML = '';
    const cfg = State.config || {};
    $('#main').innerHTML = `<div class="login-wrap">
      <div class="login-card">
        <div class="login-brand"><div class="brand-mark">${UI.icon('play')}</div><div><div class="brand-name">${UI.esc(cfg.serverName || '影栖 MediaNest')}</div><div class="brand-sub">MEDIA NEST</div></div></div>
        <h2>登录</h2>
        <div class="login-sub">${cfg.auth && cfg.auth.usersEnabled ? '请输入管理员为你创建的账号' : '本机媒体库'}</div>
        ${message ? `<div class="login-err">${UI.esc(message)}</div>` : ''}
        <form id="login-form" autocomplete="on">
          <div class="field"><label>用户名</label><input id="login-user" autocomplete="username" placeholder="用户名" required></div>
          <div class="field"><label>密码</label><input id="login-pass" type="password" autocomplete="current-password" placeholder="密码" required></div>
          <button class="btn primary login-submit" type="submit">${UI.icon('key')}登录</button>
        </form>
        <div class="login-foot">${cfg.auth && cfg.auth.usersEnabled ? '没有账号？请联系管理员在「设置 → 用户与登录」中创建。' : '当前未开启用户登录。'}</div>
      </div>
    </div>`;
    const form = $('#login-form');
    form.onsubmit = async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button');
      btn.disabled = true;
      const username = $('#login-user').value.trim();
      const password = $('#login-pass').value;
      try {
        const r = await API.login(username, password);
        API.setToken(r.token);
        State.user = r.user;
        await boot(true);
      } catch (err) {
        showLogin(err.message || '登录失败');
      } finally { btn.disabled = false; }
    };
    setTimeout(() => { const el = $('#login-user'); if (el) el.focus(); }, 60);
  }

  async function doLogout() {
    try { await API.logout(); } catch { /* ignore */ }
    API.setToken('');
    State.user = null;
    State.config = null;
    State.favorites = new Set();
    State.favoritesLoaded = false;
    State.favoriteCount = 0;
    document.getElementById('app').classList.remove('login-mode');
    await boot();
  }

  async function pageAccount(main) {
    const cfg = State.config || {};
    const user = State.user || (cfg.auth && cfg.auth.user) || {};
    const admin = user.admin !== false;
    main.innerHTML = `<div class="page account-page">
      <div class="section-head"><div class="section-title">我的账号</div><div class="section-sub">${admin ? '管理员' : '普通用户'}</div></div>
      <div class="settings-grid">
        <div class="panel-card">
          <h3>${UI.esc(user.username || '本地用户')}</h3>
          <div class="hint">${cfg.auth && cfg.auth.usersEnabled ? '登录后可同步自己的观看进度；不同账号的进度互相独立。' : '当前未开启用户登录，设置里的「用户与登录」可以创建账号。'}</div>
          <div class="stat-line"><span>账号类型</span><b>${admin ? '管理员' : '普通用户'}</b></div>
          <div class="stat-line"><span>可访问媒体库</span><b>${admin || user.libraryIds === null || user.libraryIds === undefined ? '全部' : (user.libraryIds || []).length + ' 个'}</b></div>
        </div>
        <div class="panel-card">
          <h3>修改密码</h3>
          <div class="hint">修改后当前账号的所有登录会失效，需要用新密码重新登录。</div>
          ${cfg.auth && cfg.auth.usersEnabled ? `<div class="field"><label>当前密码</label><input id="pw-old" type="password" autocomplete="current-password"></div>
          <div class="field"><label>新密码</label><input id="pw-new" type="password" autocomplete="new-password" placeholder="至少 4 个字符"></div>
          <div class="field"><label>确认新密码</label><input id="pw-new2" type="password" autocomplete="new-password"></div>
          <button class="btn primary" id="pw-save">${UI.icon('lock')}保存新密码</button>` : '<div class="section-sub">未开启用户登录，暂不需要密码。</div>'}
        </div>
      </div>
      <div style="margin-top:18px"><button class="btn" id="account-logout">${UI.icon('logout')}退出登录</button></div>
    </div>`;
    const save = $('#pw-save');
    if (save) save.onclick = async () => {
      const oldPassword = $('#pw-old').value;
      const p1 = $('#pw-new').value;
      const p2 = $('#pw-new2').value;
      if (p1.length < 4) return UI.toast('新密码至少 4 个字符', true);
      if (p1 !== p2) return UI.toast('两次输入的新密码不一致', true);
      try {
        await API.changePassword({ oldPassword, newPassword: p1 });
        UI.toast('密码已修改，请重新登录');
        API.setToken('');
        setTimeout(() => boot(), 900);
      } catch (e) { UI.toast(e.message, true); }
    };
    const out = $('#account-logout');
    if (out) out.onclick = () => doLogout();
  }

  // ---------- 关于 ----------

  const ABOUT_FEATURES = [
    { icon: 'film', name: '媒体库', desc: '电影、剧集、写真、家庭视频、音乐分库管理；支持多目录、文件夹模式、CD1/CD2 拆分堆叠合并。' },
    { icon: 'music', name: '音乐库', desc: '按专辑/歌手聚合，读取音频标签与封面；支持内嵌、本地、网易云、LRCLIB 歌词与双语歌词，可顺序、倒序或随机播放。' },
    { icon: 'cloud', name: '云盘挂载', desc: 'CloudDrive2、WebDAV 等挂载出来的目录按普通路径扫描，云盘上只读索引、不动原文件。' },
    { icon: 'search', name: '在线刮削', desc: '豆瓣、TMDB、javbus、javdb 等多源刮削，支持成人验证 Cookie、单源超时与失败熔断，可读写 NFO。' },
    { icon: 'subtitles', name: '字幕', desc: '外挂字幕自动识别，在线中文字幕搜索与本地字幕库，字号、颜色、描边、位置可调。' },
    { icon: 'play', name: '播放', desc: '直连优先，HEVC 等不能直连时自动转码；多音轨切换、倍速、手势、断点续播。' },
    { icon: 'tv', name: '直播电视', desc: 'IPTV 源导入与管理、频道收藏、EPG 节目单，手机和电视上都能看。' },
    { icon: 'globe', name: '在线影视', desc: 'TVBox 订阅配置兼容导入，点播源测速排序、播放器内换源。' },
    { icon: 'user', name: '多用户', desc: '账号登录、媒体库可见权限、每个账号独立的观看进度与收藏。' },
    { icon: 'folder', name: '整理归档', desc: '按「标题 (年份)/」建目录并移动文件，云盘上是秒级改名；搬完自动迁移播放进度。' },
  ];

  const ABOUT_REFS = [
    { name: 'Jellyfin', url: 'https://github.com/jellyfin/jellyfin', lic: 'GPL-2.0', note: '媒体库组织、刮削元数据字段、继续观看与多用户权限的设计参考。' },
    { name: 'Emby', url: 'https://github.com/MediaBrowser/Emby', lic: 'GPL-2.0', note: '界面结构、播放器设置菜单与媒体库交互方式的参考对象。' },
    { name: 'Amane', url: 'https://github.com/sqzw-x/amane', lic: 'GPL-3.0', note: '影片多源刮削、按番号聚合元数据与站点专用解析的设计参考。' },
    { name: 'LibreTV', url: 'https://github.com/LibreSpark/LibreTV', lic: 'AGPL-3.0', note: '在线点播源的聚合方式与换源交互参考。' },
    { name: 'TVBoxOSC', url: 'https://github.com/o0HalfLife0o/TVBoxOSC', lic: '开源', note: 'TVBox 订阅配置格式的兼容参考。' },
    { name: 'hls.js', url: 'https://github.com/video-dev/hls.js', lic: 'Apache-2.0', note: 'HLS 播放内核，已内置在 web/vendor 目录。' },
    { name: 'mpegts.js', url: 'https://github.com/xqq/mpegts.js', lic: 'Apache-2.0', note: 'FLV / TS 低延迟播放内核，已内置在 web/vendor 目录。' },
  ];

  function pageAbout(main) {
    const cfg = State.config || {};
    const libs = (cfg.libraries || []).filter((l) => l.enabled !== false);
    const total = libs.reduce((n, l) => n + Object.values(l.counts || {}).reduce((a, b) => a + (Number(b) || 0), 0), 0);
    const ff = !!(cfg.features && cfg.features.transcode);
    const login = !!(cfg.auth && cfg.auth.usersEnabled);
    const platform = cfg.platform === 'win32' ? 'Windows' : cfg.platform === 'darwin' ? 'macOS' : (cfg.platform || '未知平台');
    main.innerHTML = `<div class="page about-page">
      <div class="about-hero">
        <div class="about-mark">${UI.icon('play')}</div>
        <div class="about-hero-main">
          <h1>${UI.esc(cfg.serverName || '影栖 MediaNest')}</h1>
          <p class="about-slogan">自托管的家庭媒体库：本地磁盘、云盘挂载、在线点播、直播电视与音乐库，用一套界面统一浏览和播放。</p>
          <div class="about-tags">
            <span class="chip accent">v${UI.esc(cfg.version || '1.0.0')}</span>
            <span class="chip">${UI.esc(platform)} · Node ${UI.esc(cfg.node || '')}</span>
            <span class="chip">${ff ? '转码引擎就绪' : '未启用转码'}</span>
            <span class="chip">${login ? '多用户已开启' : '单用户模式'}</span>
          </div>
        </div>
      </div>

      <div class="settings-grid about-grid">
        <div class="panel-card">
          <h3>这是什么</h3>
          <div class="hint">影栖 MediaNest 是一套自建、自用的媒体库服务端：把一个或多个磁盘目录（包括 CloudDrive2、WebDAV 挂载出来的云盘）索引成电影、剧集、写真、家庭视频、音乐等媒体库，再通过网页在电脑、手机、平板上浏览、刮削和播放。所有数据都保存在本机的 data 目录，删除或迁移只涉及这一个文件夹。</div>
          <div class="stat-line"><span>媒体库</span><b>${libs.length} 个</b></div>
          <div class="stat-line"><span>已索引条目</span><b>${total} 条</b></div>
          <div class="stat-line"><span>账号体系</span><b>${login ? '已开启（多用户 + 权限）' : '未开启'}</b></div>
          <div class="stat-line"><span>转码</span><b>${ff ? '可用（ffmpeg / ffprobe）' : '不可用'}</b></div>
        </div>
        <div class="panel-card">
          <h3>设计取向</h3>
          <ul class="about-points">
            <li>服务端零第三方依赖，只用 Node 内置模块和内置 SQLite，升级、迁移不需要重装依赖。</li>
            <li>只索引、不搬家：扫描和刮削都不会动你的原文件，移动文件只有在你显式执行「整理」时发生。</li>
            <li>直连优先：能直连就不转码，只有容器/编码不支持时才起 ffmpeg。</li>
            <li>云盘友好：改名、移动走服务端秒级操作；删除在挂载层不可靠，所以程序从不删除云盘文件。</li>
            <li>刮削可控：只在扫描后自动排队或你手动触发，失败不会覆盖已有元数据。</li>
          </ul>
        </div>
      </div>

      <div class="panel-card about-block">
        <h3>主要功能</h3>
        <div class="feature-grid">
          ${ABOUT_FEATURES.map((f) => `<div class="feature-item"><div class="feature-ico">${UI.icon(f.icon)}</div><div><b>${UI.esc(f.name)}</b><span>${UI.esc(f.desc)}</span></div></div>`).join('')}
        </div>
      </div>

      <div class="panel-card about-block">
        <h3>技术栈</h3>
        <div class="about-tags">
          ${['Node.js 22（仅内置模块）', 'node:sqlite 索引库', 'FFmpeg / FFprobe', '原生 JavaScript 前端', 'hls.js', 'mpegts.js', 'CloudDrive2 / WebDAV', 'IPTV m3u', '音乐标签 / 歌词匹配'].map((t) => `<span class="chip">${UI.esc(t)}</span>`).join('')}
        </div>
        <div class="hint" style="margin:12px 0 0">前端不依赖框架和打包工具，直接由服务端托管静态文件；播放器内核 hls.js、mpegts.js 已随程序内置，离线也能播。</div>
      </div>

      <div class="panel-card about-block">
        <h3>参考与致谢</h3>
        <div class="hint">界面与功能设计参考了下面这些项目，播放器内核直接使用了其中的开源库。项目地址均为 GitHub 官方仓库：</div>
        <div class="ref-list">
          ${ABOUT_REFS.map((r) => `<a class="ref-item" href="${r.url}" target="_blank" rel="noopener noreferrer"><div class="ref-head">${UI.esc(r.name)}<span class="ref-lic">${UI.esc(r.lic)}</span></div><div class="ref-note">${UI.esc(r.note)}</div><span class="ref-url">${UI.esc(r.url.replace(/^https:\/\//, ''))}</span></a>`).join('')}
        </div>
      </div>

      <div class="about-note">本程序只在本机运行，仅索引你自有或有权访问的媒体文件；刮削简介、海报、评分等元数据与直播、点播内容均来自第三方站点，版权归原权利人所有。请遵守所在地法律法规，不要用本程序分发或传播无授权的影视内容。</div>
    </div>`;
  }



  async function boot(reload) {
    initTheme();
    let cfg;
    try {
      cfg = await API.config();
    } catch (e) {
      if (e.status === 401) {
        const ok = await UI.promptToken();
        if (ok) cfg = await API.config().catch(() => null);
      }
    }
    if (!cfg) {
      const main = $('#main');
      main.innerHTML = UI.empty('无法连接服务端<br>请确认程序已启动，并且手机和电脑在同一个局域网', 'info')
        + `<div style="text-align:center;margin-top:10px"><button class="btn" id="retry-boot">重试</button></div>`;
      const b = $('#retry-boot');
      if (b) b.onclick = () => boot();
      return;
    }
    State.config = cfg;
    if (cfg.auth && cfg.auth.legacyToken && !API.token) {
      const ok = await UI.promptToken();
      if (ok) { cfg = await API.config().catch(() => cfg); State.config = cfg; }
    }
    if (cfg.auth && cfg.auth.loginRequired) {
      const me = await API.me().catch(() => ({ user: null }));
      if (!me.user) { State.user = null; showLogin(); return; }
      State.user = me.user;
      cfg = await API.config().catch(() => cfg);
      State.config = cfg;
    } else {
      State.user = cfg.auth && cfg.auth.user ? cfg.auth.user : null;
    }
    try { await loadFavorites(true); } catch { State.favorites = new Set(); State.favoritesLoaded = false; }
    document.getElementById('app').classList.remove('login-mode');
    installGlobalMenus();
    installCardActions();
    renderShell();
    window.removeEventListener('hashchange', renderRoute);
    window.addEventListener('hashchange', renderRoute);
    if (reload) {
      State.route = '';
      await renderRoute();
    } else if (!State.route) {
      await renderRoute();
    } else {
      await renderRoute();
    }
    try {
      if (!localStorage.getItem('medianest-help-seen')) {
        localStorage.setItem('medianest-help-seen', '1');
        setTimeout(() => { showHelp(); }, 600);
      }
    } catch { /* ignore private mode */ }
  }

  // 播放器关闭后回到之前的页面
  Player.onClose = () => {
    if (location.hash.startsWith('#/play')) {
      // 用 replace 避免历史里堆积播放页
      const target = State.returnHash || '#/';
      State.returnHash = target;
      if (location.hash !== target) location.hash = target;
      else renderRoute();
    }
  };

  if (window.OnlinePage) window.OnlinePage.init({ State, go, UI, API });
  if (window.LivePage) window.LivePage.init({ State, go, UI, API });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
