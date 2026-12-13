/* 影栖 MediaNest — UI 组件（纯 DOM，无框架） */
(function () {
  'use strict';

  const ICONS = {
    home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/>',
    film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
    tv: '<rect x="2.5" y="6" width="19" height="13" rx="2"/><path d="M8 2.5 12 6l4-3.5"/>',
    music: '<path d="M9 18V5l10-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="19" cy="16" r="3"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
    settings: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 5 15a1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 9 5a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1A1.7 1.7 0 0 0 15 4.6a1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 19.4 9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    play: '<path d="M7 4.5 19.5 12 7 19.5z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M8 5v14M16 5v14" stroke-width="3"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/>',
    trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6.5 7l1 13h9l1-13"/>',
    back: '<path d="M15 18l-6-6 6-6"/>',
    chevronRight: '<path d="M9 6l6 6-6 6"/>',
    chevronDown: '<path d="M6 9l6 6 6-6"/>',
    check: '<path d="M4 12.5 9.5 18 20 6"/>',
    volume: '<path d="M4 9v6h3.5L13 19V5l-5.5 4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>',
    mute: '<path d="M4 9v6h3.5L13 19V5l-5.5 4H4z"/><path d="M17 9l5 6M22 9l-5 6"/>',
    fullscreen: '<path d="M4 9V4h5M20 15v5h-5M20 9v-5h-5M4 15v5h5"/>',
    exitFullscreen: '<path d="M9 4v5h-5M15 20v-5h5M15 4v5h5M9 20v-5h-5"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
    subtitles: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 12h4M7 15h6M13 12h4M15 15h2"/>',
    next: '<path d="M5 5l9 7-9 7z" fill="currentColor" stroke="none"/><path d="M17 5v14"/>',
    prev: '<path d="M19 5l-9 7 9 7z" fill="currentColor" stroke="none"/><path d="M7 5v14"/>',
    repeat: '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>',
    repeatOne: '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/><path d="M11 10.5l1.5-1v5"/>',
    lyric: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/>',
    queue: '<path d="M4 6h11M4 11h11M4 16h7"/><path d="M17 8v9"/><circle cx="17" cy="18.5" r="2.2"/><path d="M17 8l4-1v3"/>',
    heartFill: '<path d="M12 20.4S3.6 15.1 3.6 9.4A4.6 4.6 0 0 1 12 6.3a4.6 4.6 0 0 1 8.4 3.1c0 5.7-8.4 11-8.4 11z" fill="currentColor"/>',
    rewind: '<path d="M11 5 4 12l7 7z"/><path d="M20 5l-7 7 7 7z"/>',
    forward: '<path d="M13 5l7 7-7 7z"/><path d="M4 5l7 7-7 7z"/>',
    close: '<path d="M6 6l12 12M18 6l-12 12"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    disc: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v5h1"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.8"/><path d="M21 16l-5.5-5.5L7 19"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    cloud: '<path d="M7 18a4 4 0 0 1-.6-8 6 6 0 0 1 11.6 1.5A3.5 3.5 0 0 1 17 18H7z"/>',
    user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
    tag: '<path d="M20 12l-8 8-8-8V4h8z"/><circle cx="8.5" cy="8.5" r="1.2"/>',
    more: '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
    logout: '<path d="M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5"/><path d="M15 8l4 4-4 4"/><path d="M19 12H9"/>',
    userPlus: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20a6 6 0 0 1 12 0"/><path d="M18 8v6M15 11h6"/>',
    lock: '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 6l2 2M14 8l2 2"/>',
    edit: '<path d="M12 20h8"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/>',
    palette: '<circle cx="12" cy="12" r="9"/><circle cx="8.5" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="15.5" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="8.5" cy="15" r="1.1" fill="currentColor" stroke="none"/><circle cx="15.5" cy="15" r="1.1" fill="currentColor" stroke="none"/>',
    shuffle: '<path d="M16 4h4v4"/><path d="M4 20 20 4"/><path d="M4 4l5 5M15 15l5 4"/><path d="M20 16v4h-4"/>',
    path: '<path d="M4 5h16v14H4z"/><path d="M4 9h16"/><circle cx="7" cy="7" r=".8" fill="currentColor"/><path d="M8 14h8M8 17h5"/>',
    checkCircle: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5 11 15.5 16.5 9"/>',
    heart: '<path d="M12 20.4S3.6 15.1 3.6 9.4A4.6 4.6 0 0 1 12 6.3a4.6 4.6 0 0 1 8.4 3.1c0 5.7-8.4 11-8.4 11z"/>',
    eye: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="2.5"/>',
    filter: '<path d="M3 5h18l-7 8v5l-4 2v-7z"/>',
    sort: '<path d="M8 4v16M5 17l3 3 3-3"/><path d="M14 6h6M14 11h4M14 16h2"/>',
    sortAsc: '<path d="M4 6h9M4 12h6M4 18h3"/><path d="M18 20V4M14 8l4-4 4 4"/>',
    sortDesc: '<path d="M4 6h3M4 12h6M4 18h9"/><path d="M18 4v16M14 16l4 4 4-4"/>',
    download: '<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/>',
    zoomIn: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-3.5-3.5M11 8.5v5M8.5 11h5"/>',
    zoomOut: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-3.5-3.5M8.5 11h5"/>',
    rotate: '<path d="M4 4v6h6"/><path d="M20 20v-6h-6"/><path d="M20 8a8 8 0 0 0-14-3L4 10M4 16a8 8 0 0 0 14 3l2-5"/>',
    slideshow: '<rect x="3" y="5" width="14" height="14" rx="2"/><path d="M21 8v8M17 3v18"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c3.2 3.2 3.2 14.8 0 18M12 3c-3.2 3.2-3.2 14.8 0 18"/>',
  };

  function iconFor(type) {
    return ({ movies: 'film', tvshows: 'tv', music: 'music', homevideos: 'image' })[type] || 'folder';
  }

  const UI = {
    icon(name, cls) {
      const d = ICONS[name] || ICONS.info;
      return '<svg class="' + (cls || '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
    },
    esc(s) {
      return String(s === undefined || s === null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    },
    fmtDuration(sec) {
      const s = Math.max(0, Math.floor(Number(sec) || 0));
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const ss = s % 60;
      return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(ss).padStart(2, '0');
    },
    fmtSize(bytes) {
      const n = Number(bytes) || 0;
      const u = ['B', 'KB', 'MB', 'GB', 'TB'];
      let i = 0; let v = n;
      while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
      return (i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)) + ' ' + u[i];
    },
    typeLabel(type) {
      return ({ movie: '电影', series: '剧集', season: '季', episode: '剧集', album: '专辑', track: '音乐', musicvideo: 'MV', photo: '照片', homevideo: '家庭视频' })[type] || '';
    },
    img(item, kind, opts) { return API.img(item, kind, opts); },
    posterInner(item, kind) {
      const src = UI.img(item, kind || 'poster', { w: 400 });
      const color = (item.image && item.image.color) || '#1b2029';
      return '<div class="ph">' + UI.icon('image') + '</div>'
        + (src ? '<img loading="lazy" decoding="async" src="' + UI.esc(src) + '" alt="' + UI.esc(item.title) + '" style="background:' + UI.esc(color) + '" onload="this.classList.add(\'loaded\')" onerror="this.remove()">' : '');
    },
    card(item, opts) {
      opts = opts || {};
      const disp = Object.assign({ title: true, filename: false, year: true, rating: false, runtime: false, type: false, director: false }, opts.display || {});
      const pct = item.progressPercent || 0;
      const badge = opts.badge === false ? '' : (item.type === 'episode' ? `<span class="card-badge">S${item.season || 1}E${item.episode || 0}</span>` : (item.type === 'photo' ? '<span class="card-badge">照片</span>' : item.type === 'homevideo' ? '<span class="card-badge">视频</span>' : (opts.badge ? `<span class="card-badge">${UI.esc(opts.badge)}</span>` : '')));
      const date = item.takenAt ? new Date(item.takenAt).toLocaleDateString('zh-CN') : '';
      const extra = [];
      if (disp.rating && item.rating) extra.push('★ ' + Number(item.rating).toFixed(1));
      if (disp.runtime && item.runtimeMin) extra.push(item.runtimeMin + ' 分钟');
      if (disp.type && item.type) extra.push(UI.typeLabel(item.type));
      if (disp.director && Array.isArray(item.directors) && item.directors.length) {
        const d = item.directors[0];
        extra.push(typeof d === 'string' ? d : (d && d.name) || '');
      }
      const baseSub = item.type === 'episode'
        ? [`${item.seriesTitle || ''} ${item.season ? 'S' + item.season + 'E' + item.episode : ''}`.trim()]
        : item.type === 'photo' ? [date, item.folderName].filter(Boolean)
          : item.type === 'homevideo' ? [date, item.runtimeMin ? item.runtimeMin + ' 分钟' : '', item.folderName].filter(Boolean)
            : [disp.year ? item.year : '', item.type === 'series' ? (item.episodeCount || 0) + ' 集' : ''].filter(Boolean);
      const sub = baseSub.concat(extra.filter(Boolean)).filter(Boolean).join(' · ');
      const titleCls = 'card-title' + (disp.title ? '' : ' hidden');
      const file = disp.filename && item.baseName ? `<div class="card-file">${UI.esc(item.baseName)}</div>` : '';
      const st = typeof UI.cardState === 'function' ? (UI.cardState(item) || {}) : {};
      const canWatch = ['movie', 'episode', 'homevideo', 'musicvideo'].includes(item.type);
      const canSelect = canWatch;
      const inContinue = !!opts.continue;
      const thumb = UI.img(item, 'poster', { w: 300 });
      const actions = `<div class="card-actions">
          ${canSelect ? `<button class="card-act card-select${st.selected ? ' on' : ''}" aria-label="选择视频" aria-pressed="${st.selected ? 'true' : 'false'}" title="${st.selected ? '取消选择' : '选择视频'}"><span class="sel-ring"></span><span class="sel-num">${st.selected ? (st.order || '') : ''}</span></button>` : ''}
          ${canWatch ? (inContinue
            ? `<button class="card-act card-dismiss" aria-label="移出继续观看" title="移出继续观看">${UI.icon('close')}</button>`
            : `<button class="card-act card-watch${st.watched ? ' on' : ''}" aria-label="${st.watched ? '标记为未看' : '标记为已看'}" aria-pressed="${st.watched ? 'true' : 'false'}" title="${st.watched ? '标记为未看' : '标记为已看'}">${UI.icon('checkCircle')}</button>`) : ''}
          <button class="card-act card-fav${st.favorite ? ' on' : ''}" aria-label="${st.favorite ? '取消收藏' : '加入收藏'}" aria-pressed="${st.favorite ? 'true' : 'false'}" title="${st.favorite ? '取消收藏' : '加入收藏'}">${UI.icon('heart')}</button>
          <button class="card-more" aria-label="更多操作" title="更多操作">${UI.icon('more')}</button>
        </div>`;
      const watchedMark = inContinue ? '' : `<span class="card-watched${st.watched ? ' on' : ''}" aria-label="已看" title="已看">${UI.icon('check')}</span>`;
      return `<div class="card${opts.view === 'list' ? ' card-list' : ''}" data-id="${UI.esc(item.id)}" data-type="${UI.esc(item.type || '')}" data-title="${UI.esc(item.title)}" data-runtime="${UI.esc(item.runtimeMin || '')}" data-thumb="${UI.esc(thumb)}" title="${UI.esc(item.title)}">
        <div class="poster">${UI.posterInner(item, opts.kind || ((opts.view === 'landscape' || opts.view === 'list') ? 'backdrop' : 'poster'))}${badge}${watchedMark}${pct ? `<div class="card-progress"><span style="width:${Math.min(100, pct)}%"></span></div>` : ''}${actions}</div>
        <div class="card-body"><div class="${titleCls}">${UI.esc(item.title)}</div>
        <div class="card-sub">${UI.esc(sub)}</div>${file}</div>
      </div>`;
    },
    grid(items, opts) {
      opts = opts || {};
      const cls = ['grid'];
      if (opts.view === 'landscape') cls.push('view-landscape');
      if (opts.view === 'list') cls.push('view-list');
      if (opts.size) cls.push('size-' + opts.size);
      return '<div class="' + cls.join(' ') + '">' + items.map((i) => UI.card(i, opts)).join('') + '</div>';
    },
    row(items, opts) {
      return '<div class="row-scroll">' + items.map((i) => UI.card(i, opts)).join('') + '</div>';
    },
    section(title, sub, more) {
      return `<div class="section-head"><div class="section-title">${UI.esc(title)}</div>${sub ? `<div class="section-sub">${UI.esc(sub)}</div>` : ''}${more ? `<div class="section-more" data-more="${UI.esc(more.link || '')}">${UI.esc(more.text || '查看全部')}</div>` : ''}</div>`;
    },
    /** Emby 风格媒体库拼贴卡：最多 4 张海报叠加 */
    libraryTile(lib, items, countText) {
      const list = (items || []).slice(0, 4);
      const n = list.length;
      const imgs = list.map((it, i) => {
        const src = UI.img(it, 'poster', { w: 300 });
        const pos = n === 1 ? 'lt-single' : n === 2 ? `lt-two-${i}` : n === 3 ? `lt-three-${i}` : `lt-${i}`;
        return src ? `<img class="lt-img ${pos}" loading="lazy" src="${UI.esc(src)}" alt="">` : `<div class="lt-img ${pos} lt-ph">${UI.icon(iconFor(lib.type))}</div>`;
      }).join('');
      const art = imgs || `<div class="lt-img lt-single lt-ph">${UI.icon(iconFor(lib.type))}</div>`;
      return `<div class="lib-tile" data-lib="${UI.esc(lib.id)}" data-name="${UI.esc(lib.name)}">
        <div class="lt-stack">${art}</div>
        <div class="lt-name">${UI.esc(lib.name)}</div>
        <div class="lt-sub">${UI.esc(countText || '')}</div>
        <button class="card-more lib-more" aria-label="媒体库操作" title="媒体库操作">${UI.icon('more')}</button>
      </div>`;
    },
    /** 统一右键/更多菜单 */
    contextMenu(event, groups) {
      let menu = document.getElementById('context-menu');
      if (!menu) {
        menu = document.createElement('div');
        menu.id = 'context-menu';
        menu.className = 'context-menu';
        document.body.appendChild(menu);
      }
      const head = groups.find((g) => g && g.head);
      const rows = groups.filter((g) => g && !g.head).map((g) => {
        if (g.sep) return '<div class="cm-sep"></div>';
        return `<button class="cm-item ${g.danger ? 'danger' : ''} ${g.disabled ? 'disabled' : ''}" data-k="${UI.esc(g.key || '')}" ${g.disabled ? 'disabled' : ''}>${g.icon ? UI.icon(g.icon) : '<span class="cm-dot"></span>'}<span>${UI.esc(g.label)}</span>${g.hint ? `<em>${UI.esc(g.hint)}</em>` : ''}</button>`;
      }).join('');
      menu.innerHTML = (head ? `<div class="cm-head">${head.head}</div>` : '') + rows;
      menu.hidden = false;
      const pad = 8;
      const w = menu.offsetWidth || 240;
      const h = menu.offsetHeight || 300;
      let x = event.clientX || 0;
      let y = event.clientY || 0;
      if (x + w + pad > window.innerWidth) x = Math.max(pad, window.innerWidth - w - pad);
      if (y + h + pad > window.innerHeight) y = Math.max(pad, window.innerHeight - h - pad);
      menu.style.left = x + 'px';
      menu.style.top = y + 'px';
      const close = () => { menu.hidden = true; document.removeEventListener('pointerdown', onDoc, true); document.removeEventListener('keydown', onKey); };
      const onDoc = (e) => { if (!menu.contains(e.target)) close(); };
      const onKey = (e) => { if (e.key === 'Escape') close(); };
      setTimeout(() => { document.addEventListener('pointerdown', onDoc, true); document.addEventListener('keydown', onKey); }, 0);
      menu.querySelectorAll('.cm-item').forEach((btn) => {
        btn.onclick = () => {
          const g = groups.find((x) => x && x.key === btn.dataset.k);
          close();
          if (g && g.action) g.action();
        };
      });
      return menu;
    },
    closeContextMenu() {
      const m = document.getElementById('context-menu');
      if (m) m.hidden = true;
    },
    empty(text, icon) {
      return `<div class="empty">${UI.icon(icon || 'image')}<div>${text}</div></div>`;
    },
    toast(msg, isErr) {
      const el = document.getElementById('toast');
      if (!el) return;
      el.textContent = msg;
      el.className = 'toast show' + (isErr ? ' err' : '');
      clearTimeout(UI._toastTimer);
      UI._toastTimer = setTimeout(() => { el.className = 'toast'; }, isErr ? 4200 : 2400);
    },
    modal(opts) {
      const root = document.getElementById('modal');
      const title = opts.title || '提示';
      const body = opts.body || '';
      const okText = opts.okText || '确定';
      const cancelText = opts.cancelText || '取消';
      root.innerHTML = `<div class="modal-card">
        <div class="modal-title">${UI.esc(title)}</div>
        <div class="modal-body">${body}</div>
        <div class="modal-actions">
          ${opts.hideCancel ? '' : `<button class="btn" data-act="cancel">${UI.esc(cancelText)}</button>`}
          <button class="btn primary" data-act="ok">${UI.esc(okText)}</button>
        </div>
      </div>`;
      root.hidden = false;
      if (opts.onMount) { try { opts.onMount(root); } catch { /* 挂载回调失败不影响弹窗 */ } }
      return new Promise((resolve) => {
        const done = (v) => { root.hidden = true; root.innerHTML = ''; resolve(v); };
        const okBtn = root.querySelector('[data-act="ok"]');
        okBtn.onclick = async () => {
          if (opts.onOk) {
            okBtn.disabled = true;
            try {
              const r = await opts.onOk(root);
              if (r === false) { okBtn.disabled = false; return; }
            } catch (e) {
              okBtn.disabled = false;
              UI.toast(e.message || String(e), true);
              return;
            }
          }
          done(true);
        };
        const c = root.querySelector('[data-act="cancel"]');
        if (c) c.onclick = () => done(false);
        root.onclick = (e) => { if (e.target === root) done(false); };
      });
    },
    confirm(text, title) {
      return UI.modal({ title: title || '确认操作', body: `<div>${UI.esc(text)}</div>`, okText: '确定' });
    },
    promptToken() {
      return UI.modal({
        title: '需要访问令牌',
        body: `<div style="margin-bottom:12px">服务器已开启访问令牌验证，请输入令牌。</div><input id="token-input" style="width:100%;height:42px;border-radius:10px;background:#0b0e12;border:1px solid rgba(255,255,255,.1);color:#fff;padding:0 12px" placeholder="访问令牌">`,
        okText: '进入',
      }).then((ok) => {
        if (!ok) return false;
        const v = document.getElementById('token-input');
        API.setToken(v ? v.value.trim() : '');
        return true;
      });
    },
    isFullscreen() {
      return !!(document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement);
    },
    /** 统一全屏切换：标准 API + WebKit 前缀 + 固定定位伪全屏回退 */
    async toggleFullscreen(el) {
      if (!el) return false;
      const doc = document;
      if (el.classList.contains('mn-pseudo-fullscreen')) {
        el.classList.remove('mn-pseudo-fullscreen');
        document.body.classList.remove('mn-pseudo-fullscreen-open');
        return false;
      }
      const fsEl = doc.fullscreenElement || doc.webkitFullscreenElement || doc.msFullscreenElement;
      if (fsEl) {
        try {
          if (doc.exitFullscreen) await doc.exitFullscreen();
          else if (doc.webkitExitFullscreen) doc.webkitExitFullscreen();
          else if (doc.msExitFullscreen) doc.msExitFullscreen();
        } catch { /* ignore */ }
        return false;
      }
      try {
        if (el.requestFullscreen) { await el.requestFullscreen(); return true; }
        if (el.webkitRequestFullscreen) { el.webkitRequestFullscreen(); return true; }
        if (el.msRequestFullscreen) { el.msRequestFullscreen(); return true; }
      } catch {
        /* 某些 WebView 会拒绝元素全屏，继续走伪全屏 */
      }
      const pseudo = el.classList.toggle('mn-pseudo-fullscreen');
      document.body.classList.toggle('mn-pseudo-fullscreen-open', pseudo);
      return pseudo;
    },
    /** 绑定卡片点击 -> 打开详情；悬停按钮与更多按钮单独处理 */
    bindCards(container, onOpen) {
      container.querySelectorAll('.card').forEach((c) => {
        const fire = (name, e) => {
          e.preventDefault();
          e.stopPropagation();
          c.dispatchEvent(new CustomEvent(name, {
            bubbles: true,
            detail: {
              id: c.dataset.id,
              title: c.dataset.title || '',
              type: c.dataset.type || '',
              runtimeMin: Number(c.dataset.runtime) || 0,
              thumb: c.dataset.thumb || '',
            },
          }));
        };
        c.onclick = (e) => {
          if (e.target.closest('.card-more, .card-act')) return;
          if (document.body.classList.contains('card-selection-mode')) { fire('cardselect', e); return; }
          onOpen(c.dataset.id);
        };
        const more = c.querySelector('.card-more');
        if (more) more.onclick = (e) => { e.stopPropagation(); c.dispatchEvent(new CustomEvent('cardmenu', { bubbles: true, detail: { id: c.dataset.id, x: e.clientX, y: e.clientY } })); };
        const select = c.querySelector('.card-select');
        if (select) select.onclick = (e) => fire('cardselect', e);
        const watch = c.querySelector('.card-watch');
        if (watch) watch.onclick = (e) => fire('cardwatch', e);
        const dismiss = c.querySelector('.card-dismiss');
        if (dismiss) dismiss.onclick = (e) => { e.stopPropagation(); c.dispatchEvent(new CustomEvent('carddismiss', { bubbles: true, detail: { id: c.dataset.id } })); };
        const fav = c.querySelector('.card-fav');
        if (fav) fav.onclick = (e) => fire('cardfavorite', e);
      });
    },
  };

  window.UI = UI;
})();
