/* 影栖 MediaNest — 在线影视聚合页（借鉴 LibreTV 的多源搜索 / HLS 播放思路，无框架） */
(function () {
  'use strict';

  let D = null;
  let UI = null;
  let API = null;
  let root = null;
  let sources = [];
  let selected = new Set();
  let groups = [];
  let statuses = {};
  let query = '';
  let loading = false;
  let searchSeq = 0;
  let pendingLoading = 0;
  let detailState = null;
  let playerState = null;
  let managerEl = null;
  let hlsPromise = null;

  const HIST_KEY = 'mn.online.history.v1';
  const HIST_MAX = 30;
  const RATE_KEY = 'mn.online.rate';
  const EP_ORDER_KEY = 'mn.online.epOrder';
  const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  let preferredRate = (() => {
    const n = Number(localStorage.getItem(RATE_KEY));
    return RATES.includes(n) ? n : 1;
  })();
  let epOrderDesc = (() => {
    try { return localStorage.getItem(EP_ORDER_KEY) === 'desc'; } catch { return false; }
  })();

  function rememberEpOrder(desc) {
    epOrderDesc = !!desc;
    try { localStorage.setItem(EP_ORDER_KEY, epOrderDesc ? 'desc' : 'asc'); } catch { /* ignore */ }
  }

  function orderedEpisodeEntries(episodes) {
    return (Array.isArray(episodes) ? episodes : [])
      .map((ep, index) => ({ ep, index }))
      .sort((a, b) => epOrderDesc ? b.index - a.index : a.index - b.index);
  }

  function epOrderControls() {
    return `<span class="od-sort-group" role="group" aria-label="剧集排序">
      <button type="button" class="od-sort ${epOrderDesc ? '' : 'on'}" data-ep-order="asc" aria-pressed="${!epOrderDesc}">正序</button>
      <button type="button" class="od-sort ${epOrderDesc ? 'on' : ''}" data-ep-order="desc" aria-pressed="${epOrderDesc}">倒序</button>
    </span>`;
  }


  function rateLabel(rate) {
    const n = Number(rate) || 1;
    return (Number.isInteger(n) ? n.toFixed(1) : String(n)) + 'x';
  }
  function rememberRate(rate) {
    preferredRate = RATES.includes(Number(rate)) ? Number(rate) : 1;
    try { localStorage.setItem(RATE_KEY, String(preferredRate)); } catch { /* ignore */ }
  }

  function esc(s) { return UI.esc(s == null ? '' : String(s)); }
  function isAdmin() {
    const u = D && D.State && D.State.user;
    return !u || u.admin !== false;
  }
  function latencyOf(s) {
    const n = Number(s && s.latencyMs);
    if (Number.isFinite(n) && n > 0) return n;
    const t = s && (s.lastStatus || s.lastTest);
    const m = Number(t && t.ms);
    return Number.isFinite(m) && m > 0 ? m : Infinity;
  }
  function byLatency(a, b) {
    if ((a.enabled !== false) !== (b.enabled !== false)) return a.enabled === false ? 1 : -1;
    const la = latencyOf(a);
    const lb = latencyOf(b);
    if (la !== lb) return la - lb;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
  }
  function enabledSources() { return sources.filter((s) => s.enabled !== false); }

  function readHistory() {
    try {
      const a = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
      return Array.isArray(a) ? a.filter((x) => x && x.title && x.sourceId && x.itemId).slice(0, HIST_MAX) : [];
    } catch { return []; }
  }
  function writeHistory(list) {
    try { localStorage.setItem(HIST_KEY, JSON.stringify(list.slice(0, HIST_MAX))); } catch { /* ignore */ }
  }
  function historyKey(sourceId, itemId, lineIndex, epIndex) { return `${sourceId}|${itemId}|${lineIndex}|${epIndex}`; }
  function findHistory(key) { return readHistory().find((x) => x.key === key) || null; }
  function saveHistory(entry) {
    const list = readHistory().filter((x) => x.key !== entry.key);
    list.unshift(entry);
    writeHistory(list);
  }
  function removeHistory(key) {
    writeHistory(readHistory().filter((x) => x.key !== key));
  }

  function posterHtml(url, title, cls) {
    const t = esc(title || '在线影视');
    return `<div class="${cls || 'online-poster'}">${url
      ? `<img src="${esc(url)}" alt="${t}" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'">`
      : ''}<div class="online-poster-ph" style="${url ? 'display:none' : ''}">${UI.icon('film')}<span>${t.slice(0, 12)}</span></div></div>`;
  }

  function statusDot(id) {
    const st = statuses[id] || (sources.find((s) => s.id === id) || {}).lastStatus;
    const lt = (sources.find((s) => s.id === id) || {}).lastTest;
    const ok = st ? st.ok : (lt ? lt.ok : null);
    return `<i class="online-dot ${ok === true ? 'ok' : ok === false ? 'bad' : ''}"></i>`;
  }

  // ---------- 页面骨架 ----------

  async function render(main) {
    root = main;
    closePlayer();
    closeDetail();
    closeManager();
    loading = false;
    query = '';
    groups = [];
    statuses = {};
    selected = new Set();
    main.innerHTML = `<div class="page online-page">
      <section class="online-hero">
        <div class="online-hero-copy">
          <div class="online-kicker">ONLINE · AGGREGATOR</div>
          <h1>在线影视</h1>
          <p>聚合你添加的 Apple CMS 点播源，搜索片名即可跨源比较、换源播放。片源由你自行提供。</p>
        </div>
        <div class="online-hero-art" aria-hidden="true">${UI.icon('globe')}<span>WEB</span></div>
      </section>
      <div class="online-searchbar">
        <div class="online-search-input">${UI.icon('search')}<input id="online-q" type="search" placeholder="搜索电影、剧集、动漫…" autocomplete="off" enterkeyhint="search"></div>
        <button class="btn primary" id="online-go">搜索</button>
      </div>
      <div class="online-sourcebar" id="online-sourcebar"></div>
      <div id="online-body">${skeleton()}</div>
    </div>`;
    D.State.pageCleanup = cleanup;
    const input = main.querySelector('#online-q');
    const go = () => doSearch(input ? input.value : '');
    const btn = main.querySelector('#online-go');
    if (btn) btn.onclick = go;
    if (input) input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
    await loadSources();
  }

  function skeleton() {
    return `<div class="online-grid">${Array.from({ length: 12 }, () => `<div class="online-card online-skel"><div class="online-poster"></div><div class="sk-line"></div><div class="sk-line short"></div></div>`).join('')}</div>`;
  }

  async function loadSources(opts = {}) {
    try {
      const data = await API.aggregatorSources();
      sources = (Array.isArray(data.sources) ? data.sources : []).slice().sort(byLatency);
      const enabled = enabledSources();
      if (!opts.keepSelection) {
        selected = new Set(enabled.map((s) => s.id));
      } else {
        const valid = new Set(enabled.map((s) => s.id));
        selected = new Set([...selected].filter((id) => valid.has(id)));
        if (!selected.size && enabled.length) selected = new Set(enabled.map((s) => s.id));
      }
      renderSourcebar();
      renderBody();
    } catch (e) {
      if (root) root.querySelector('#online-body').innerHTML = UI.empty('点播源加载失败：' + esc(e.message));
    }
  }

  function renderSourcebar() {
    const bar = root && root.querySelector('#online-sourcebar');
    if (!bar) return;
    const enabled = enabledSources();
    if (!enabled.length) {
      bar.innerHTML = `<div class="online-source-empty">还没有启用的点播源${isAdmin() ? '，添加一个开始使用。' : '，请联系管理员添加。'}</div>`;
      return;
    }
    const allOn = selected.size === enabled.length;
    bar.innerHTML = `<div class="online-src-chips">
      <button class="online-chip ${allOn ? 'on' : ''}" data-src="__all">全部源</button>
      ${enabled.map((s) => {
        const ms = latencyOf(s);
        const tip = s.url + (Number.isFinite(ms) ? ` · 延迟 ${Math.round(ms)}ms` : ' · 未测延迟');
        return `<button class="online-chip ${selected.has(s.id) ? 'on' : ''}" data-src="${esc(s.id)}" title="${esc(tip)}">${statusDot(s.id)}<span>${esc(s.name)}</span>${Number.isFinite(ms) ? `<i class="online-chip-ms">${Math.round(ms)}ms</i>` : ''}</button>`;
      }).join('')}
    </div>
    <div class="online-src-side">
      <span class="online-src-count">已选 ${selected.size}/${enabled.length}${pendingLoading ? ` · 补查 ${pendingLoading}` : ''}</span>
      ${isAdmin() ? `<button class="btn small" id="online-manage">${UI.icon('settings')}源设置</button>` : ''}
    </div>`;
    bar.querySelectorAll('[data-src]').forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.src;
        if (id === '__all') {
          selected = new Set(selected.size === enabled.length ? [] : enabled.map((s) => s.id));
        } else if (selected.has(id)) selected.delete(id);
        else selected.add(id);
        renderSourcebar();
        if (groups.length) renderBody();
      };
    });
    const m = bar.querySelector('#online-manage');
    if (m) m.onclick = openSourceSettings;
  }

  function openSourceSettings() {
    if (!D || !D.State || !D.go) return;
    D.State.settingsTab = 'aggregator';
    D.go('#/settings');
  }

  function renderBody() {
    const body = root && root.querySelector('#online-body');
    if (!body) return;
    const enabled = enabledSources();
    if (!enabled.length) {
      body.innerHTML = `<div class="online-empty-card">
        <div class="online-empty-icon">${UI.icon('globe')}</div>
        <h2>把在线片源接进来</h2>
        <p>影栖预置了一批公开的苹果 CMS 接口（<code>api.php/provide/vod</code>），也可以换成你有权访问的接口；配置后即可像 LibreTV 一样跨源搜索与播放。</p>
        <div class="online-empty-actions">
          ${isAdmin() ? `<button class="btn primary" id="online-empty-add">${UI.icon('plus')}去设置添加点播源</button>` : '<span class="online-muted">请联系管理员在「设置与扫描 → 点播源」中添加。</span>'}
        </div>
        <div class="online-note">只添加你拥有合法访问权限的接口；第三方片源的可用性与内容由提供方负责。</div>
      </div>`;
      const b = body.querySelector('#online-empty-add');
      if (b) b.onclick = openSourceSettings;
      return;
    }
    if (loading) { body.innerHTML = skeleton(); return; }
    if (query) {
      if (!groups.length) {
        const bad = Object.entries(statuses).filter(([, v]) => !v.ok);
        body.innerHTML = `${resultHead()}<div class="online-empty-card compact">
          <div class="online-empty-icon">${UI.icon('search')}</div>
          <h2>没有找到「${esc(query)}」</h2>
          <p>换个片名、减少关键词，或在「设置与扫描 → 点播源」里测试一下接口是否可用。</p>
          ${bad.length ? `<div class="online-bad-list">${bad.map(([, v]) => `<span>${esc(v.name || '')}：${esc(v.error || '不可用')}</span>`).join('')}</div>` : ''}
        </div>`;
        bindCards();
        return;
      }
      body.innerHTML = `${resultHead()}<div class="online-grid">${groups.map(cardHtml).join('')}</div>`;
      bindCards();
      return;
    }
    const hist = readHistory();
    body.innerHTML = `${hist.length ? `<section class="online-history"><div class="section-head"><div class="section-title">继续观看</div><div class="section-sub">只保存在这台设备</div></div><div class="online-history-row">${hist.map(historyHtml).join('')}</div></section>` : ''}
      <section class="online-guide">
        <div class="online-guide-card"><b>01</b><h3>添加点播源</h3><p>在「设置与扫描 → 点播源」填入 Apple CMS 接口，只填域名会自动补全标准路径。</p></div>
        <div class="online-guide-card"><b>02</b><h3>跨源搜索</h3><p>同名影片会合并成一张卡片，展开后可以比较不同源并随时换源。</p></div>
        <div class="online-guide-card"><b>03</b><h3>直接播放</h3><p>HLS 分片经服务端代理，支持续播、自动下一集和键盘快捷键。</p></div>
      </section>`;
    bindHistory();
  }

  function resultHead() {
    const ok = Object.values(statuses).filter((x) => x.ok).length;
    const total = Object.keys(statuses).length;
    return `<div class="online-result-head">
      <div><div class="section-title">「${esc(query)}」的结果</div><div class="section-sub">${groups.length} 部影片 · ${ok}/${total} 个源有响应${pendingLoading ? ` · 正在补查 ${pendingLoading} 个慢源` : ''}</div></div>
      <button class="btn small" id="online-reset">清空</button>
    </div>`;
  }

  function mergeGroups(base, extra) {
    const map = new Map((base || []).map((g) => [g.key, g]));
    for (const eg of extra || []) {
      const g = map.get(eg.key);
      if (!g) { map.set(eg.key, eg); continue; }
      if (!g.poster && eg.poster) g.poster = eg.poster;
      if (!g.year && eg.year) g.year = eg.year;
      if (!g.remarks && eg.remarks) g.remarks = eg.remarks;
      if (!g.typeName && eg.typeName) g.typeName = eg.typeName;
      for (const item of eg.items || []) {
        if (!g.items.some((x) => x.sourceId === item.sourceId && x.id === item.id)) g.items.push(item);
      }
      g.items.sort((a, b) => (Number(a.latencyMs) || Infinity) - (Number(b.latencyMs) || Infinity));
      g.sourceCount = new Set(g.items.map((x) => x.sourceId)).size;
    }
    return [...map.values()];
  }

  function cardHtml(g) {
    const count = g.sourceCount || new Set(g.items.map((x) => x.sourceId)).size;
    return `<article class="online-card" data-g="${esc(g.key)}" tabindex="0">
      ${posterHtml(g.poster, g.title)}
      <div class="online-card-body">
        <div class="online-card-title" title="${esc(g.title)}">${esc(g.title)}</div>
        <div class="online-card-sub">${[g.year, g.typeName, g.remarks].filter(Boolean).map(esc).join(' · ') || '&nbsp;'}</div>
        <div class="online-card-meta"><span class="online-badge">${count} 个源</span><span class="online-card-play">${UI.icon('play')}播放</span></div>
      </div>
    </article>`;
  }

  function bindCards() {
    if (!root) return;
    root.querySelectorAll('.online-card[data-g]').forEach((el) => {
      const g = groups.find((x) => x.key === el.dataset.g);
      if (!g) return;
      el.onclick = () => openDetail(g);
      el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(g); } };
    });
    const reset = root.querySelector('#online-reset');
    if (reset) reset.onclick = () => { query = ''; groups = []; const i = root.querySelector('#online-q'); if (i) i.value = ''; renderBody(); };
  }

  function historyHtml(h) {
    const pct = h.duration ? Math.max(2, Math.min(100, Math.round((h.time / h.duration) * 100))) : 0;
    return `<button class="online-history-card" data-h="${esc(h.key)}">
      ${posterHtml(h.poster, h.title, 'online-history-poster')}
      ${pct ? `<i class="online-history-bar"><b style="width:${pct}%"></b></i>` : ''}
      <div class="online-history-info"><b>${esc(h.title)}</b><span>${esc(h.epName || '')}${h.sourceName ? ' · ' + esc(h.sourceName) : ''}</span></div>
      <span class="online-history-x" data-hx="${esc(h.key)}" title="移出继续观看">${UI.icon('close')}</span>
    </button>`;
  }

  function bindHistory() {
    if (!root) return;
    root.querySelectorAll('[data-h]').forEach((el) => {
      el.onclick = (e) => {
        if (e.target.closest('[data-hx]')) return;
        const h = readHistory().find((x) => x.key === el.dataset.h);
        if (h) openDetailIds(h);
      };
    });
    root.querySelectorAll('[data-hx]').forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        removeHistory(el.dataset.hx);
        renderBody();
      };
    });
  }

  // ---------- 搜索 ----------

  async function doSearch(q) {
    const wd = String(q || '').trim();
    if (!wd) { D.UI.toast('先输入片名'); return; }
    if (!enabledSources().length) { D.UI.toast('还没有启用的点播源', true); return; }
    if (!selected.size) { D.UI.toast('至少选择一个点播源', true); return; }
    const seq = ++searchSeq;
    query = wd;
    groups = [];
    statuses = {};
    pendingLoading = 0;
    loading = true;
    const input = root && root.querySelector('#online-q');
    if (input) input.value = wd;
    renderBody();
    try {
      const ids = selected.size === enabledSources().length ? [] : [...selected];
      // 第一轮只等快源；慢源返回 pendingSources，由后台补查后合并。
      const data = await API.aggregatorSearch(wd, ids, { budgetMs: 7000 });
      if (seq !== searchSeq) return;
      groups = Array.isArray(data.groups) ? data.groups : [];
      statuses = data.statuses || {};
      sources = sources.map((s) => statuses[s.id] ? { ...s, latencyMs: statuses[s.id].latencyMs || s.latencyMs, lastStatus: statuses[s.id] } : s);
      pendingLoading = Array.isArray(data.pendingSources) ? data.pendingSources.length : 0;
      loading = false;
      sources.sort(byLatency);
      renderSourcebar();
      renderBody();
      if (pendingLoading) fetchPending(wd, data.pendingSources, seq);
    } catch (e) {
      if (seq !== searchSeq) return;
      loading = false;
      pendingLoading = 0;
      if (root) root.querySelector('#online-body').innerHTML = UI.empty('搜索失败：' + esc(e.message));
    }
  }

  async function fetchPending(wd, ids, seq) {
    try {
      const data = await API.aggregatorSearch(wd, ids, { budgetMs: 15000, timeout: 9000 });
      if (seq !== searchSeq) return;
      groups = mergeGroups(groups, data.groups || []);
      statuses = { ...statuses, ...(data.statuses || {}) };
      sources = sources.map((s) => (data.statuses && data.statuses[s.id]) ? { ...s, latencyMs: data.statuses[s.id].latencyMs || s.latencyMs, lastStatus: data.statuses[s.id] } : s);
      sources.sort(byLatency);
      pendingLoading = 0;
      renderSourcebar();
      renderBody();
    } catch {
      if (seq === searchSeq) { pendingLoading = 0; renderSourcebar(); renderBody(); }
    }
  }

  // ---------- 详情 ----------

  function syncLock() {
    const has = !!(document.getElementById('online-detail') || document.getElementById('online-player') || document.getElementById('online-manage'));
    document.body.classList.toggle('online-lock', has);
  }

  function closeDetail() {
    const el = document.getElementById('online-detail');
    if (el) el.remove();
    detailState = null;
    syncLock();
  }

  function openDetailIds(h) {
    const g = {
      key: h.key,
      title: h.title,
      poster: h.poster || '',
      year: h.year || '',
      remarks: '',
      typeName: '',
      items: [{
        id: h.itemId, sourceId: h.sourceId, sourceName: h.sourceName,
        title: h.title, poster: h.poster || '', year: h.year || '', remarks: '', typeName: '',
      }],
      sourceCount: 1,
    };
    openDetail(g, h.sourceId, Number(h.epIndex) || 0, Number(h.lineIndex) || 0);
  }

  function openDetail(group, preferredSourceId, resumeEpIndex, resumeLineIndex) {
    closePlayer();
    closeDetail();
    if (group && Array.isArray(group.items)) {
      group.items.sort((a, b) => (Number(a.latencyMs) || Infinity) - (Number(b.latencyMs) || Infinity));
    }
    const fastest = group && group.items && group.items[0] ? group.items[0].sourceId : '';
    detailState = {
      group,
      activeSourceId: preferredSourceId || fastest || '',
      data: null,
      lineIndex: 0,
      loadingDetail: false,
      loadingError: '',
      detailReq: 0,
      resumeLineIndex: resumeLineIndex == null ? -1 : Number(resumeLineIndex),
      resumeEpIndex: resumeEpIndex == null ? -1 : Number(resumeEpIndex),
    };
    const el = document.createElement('div');
    el.className = 'online-overlay online-detail';
    el.id = 'online-detail';
    el.innerHTML = `<div class="od-card" role="dialog" aria-label="影片详情">
      <button class="icon-btn od-close" title="关闭">${UI.icon('close')}</button>
      <div class="od-body" id="od-body"><div class="online-loading">${UI.icon('refresh')}正在读取影片详情…</div></div>
    </div>`;
    document.body.appendChild(el);
    syncLock();
    el.onclick = (e) => { if (e.target === el) closeDetail(); };
    el.querySelector('.od-close').onclick = closeDetail;
    renderDetail();
  }

  async function renderDetail() {
    const st = detailState;
    const body = document.getElementById('od-body');
    if (!st || !body) return;
    const g = st.group;
    const item = g.items.find((x) => x.sourceId === st.activeSourceId) || g.items[0];
    if (!item) { body.innerHTML = UI.empty('没有可用的片源'); return; }
    const req = ++st.detailReq;
    st.loadingDetail = true;
    st.loadingError = '';
    // 已经加载过详情时保留片源标签，只把剧集区切到加载态，避免换源时整块内容被清空。
    if (st.data) renderDetailContent();
    else body.innerHTML = `<div class="online-loading">${UI.icon('refresh')}正在读取 ${esc(item.sourceName || '')} 的剧集…</div>`;
    try {
      const data = await API.aggregatorDetail(item.sourceId, item.id);
      if (!detailState || detailState.group !== g || req !== st.detailReq) return;
      st.data = data;
      st.loadingDetail = false;
      st.lineIndex = st.resumeLineIndex >= 0 && st.resumeLineIndex < (data.playGroups || []).length ? st.resumeLineIndex : 0;
      renderDetailContent();
      if (st.resumeEpIndex >= 0) {
        const line = (st.data.playGroups || [])[st.lineIndex];
        if (line && line.episodes && line.episodes.length) {
          const ei = Math.min(st.resumeEpIndex, line.episodes.length - 1);
          st.resumeEpIndex = -1;
          openPlayer(st.data, st.lineIndex, ei);
        }
      }
    } catch (e) {
      if (!detailState || detailState.group !== g || req !== st.detailReq) return;
      st.loadingDetail = false;
      st.loadingError = e.message || '读取失败';
      if (st.data) renderDetailContent();
      else {
        body.innerHTML = `<div class="online-detail-error">${UI.empty('读取失败：' + esc(e.message))}<div class="online-center"><button class="btn" id="od-retry">重试</button></div></div>`;
        const b = document.getElementById('od-retry');
        if (b) b.onclick = renderDetail;
      }
    }
  }

  function renderDetailContent() {
    const st = detailState;
    const body = document.getElementById('od-body');
    if (!st || !st.data || !body) return;
    const d = st.data;
    const it = d.item || {};
    const groups = d.playGroups || [];
    const line = groups[st.lineIndex] || groups[0] || { name: '', episodes: [] };
    const epEntries = orderedEpisodeEntries(line.episodes);
    const tabs = st.group.items.map((x) => `<button class="od-src ${x.sourceId === st.activeSourceId ? 'on' : ''}" data-src="${esc(x.sourceId)}" title="${esc((x.sourceName || '片源') + (Number(x.latencyMs) > 0 ? ' · ' + Math.round(x.latencyMs) + 'ms' : ''))}">${esc(x.sourceName || '片源')}${Number(x.latencyMs) > 0 ? `<i class="od-src-ms">${Math.round(x.latencyMs)}ms</i>` : ''}</button>`).join('');
    let episodesHtml = '';
    if (st.loadingDetail) {
      episodesHtml = `<div class="online-loading">${UI.icon('refresh')}正在读取 ${esc((st.group.items.find((x) => x.sourceId === st.activeSourceId) || {}).sourceName || '')} 的剧集…</div>`;
    } else if (st.loadingError) {
      episodesHtml = `<div class="online-detail-error">${UI.empty('这个源读取失败：' + esc(st.loadingError))}<div class="online-center"><button class="btn small" id="od-retry-source">重试这个源</button></div></div>`;
    } else if (epEntries.length) {
      episodesHtml = `<div class="od-ep-grid">${epEntries.map(({ ep, index }) => `<button class="od-ep" data-ep="${index}" title="${esc(ep.name)}">${esc(ep.name)}</button>`).join('')}</div>`;
    } else {
      episodesHtml = `<div class="online-detail-error">这个源没有解析到播放地址，换一个源试试。</div>`;
    }
    body.innerHTML = `<div class="od-head">
      ${posterHtml(it.poster || st.group.poster, it.title || st.group.title, 'od-poster')}
      <div class="od-info">
        <h2>${esc(it.title || st.group.title)}</h2>
        <div class="od-meta">${[it.year || st.group.year, it.typeName || st.group.typeName, it.area, it.lang, it.remarks || st.group.remarks].filter(Boolean).map(esc).join(' · ') || '&nbsp;'}</div>
        ${it.score ? `<div class="od-score">评分 ${esc(it.score)}</div>` : ''}
        <p class="od-plot">${esc(it.plot || '').replace(/\n/g, '<br>') || '这个源没有提供剧情简介。'}</p>
        <div class="od-srcs"><span class="od-label">片源</span>${tabs}</div>
      </div>
    </div>
    <div class="od-episodes">
      <div class="od-ep-head">
        <div><span class="od-label">选集</span>${groups.length > 1 ? groups.map((g, i) => `<button class="od-line ${i === st.lineIndex ? 'on' : ''}" data-line="${i}">${esc(g.name || ('线路 ' + (i + 1)))}</button>`).join('') : `<span class="online-muted">${esc(line.name || '')} · ${line.episodes.length} 集</span>`}</div>
        <div class="od-ep-meta">
          <span class="online-muted">${st.loadingDetail ? '正在读取…' : `${line.episodes.length} 个播放地址`}</span>
          ${epEntries.length ? epOrderControls() : ''}
        </div>
      </div>
      ${episodesHtml}
    </div>`;
    body.querySelectorAll('[data-src]').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.src === st.activeSourceId) return;
        st.activeSourceId = b.dataset.src;
        st.resumeEpIndex = -1;
        st.lineIndex = 0;
        st.loadingError = '';
        renderDetail();
      };
    });
    body.querySelectorAll('[data-line]').forEach((b) => {
      b.onclick = () => { st.lineIndex = Number(b.dataset.line) || 0; renderDetailContent(); };
    });
    body.querySelectorAll('[data-ep-order]').forEach((b) => {
      b.onclick = () => {
        const desc = b.dataset.epOrder === 'desc';
        if (desc === epOrderDesc) return;
        rememberEpOrder(desc);
        renderDetailContent();
      };
    });
    body.querySelectorAll('[data-ep]').forEach((b) => {
      b.onclick = () => openPlayer(d, st.lineIndex, Number(b.dataset.ep) || 0);
    });
    const retry = body.querySelector('#od-retry-source');
    if (retry) retry.onclick = renderDetail;
  }

  // ---------- HLS 播放 ----------

  function ensureHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsPromise) return hlsPromise;
    hlsPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/vendor/hls.min.js';
      s.async = true;
      s.onload = () => resolve(window.Hls || null);
      s.onerror = () => { hlsPromise = null; reject(new Error('HLS 播放内核加载失败')); };
      document.head.appendChild(s);
    });
    return hlsPromise;
  }

  function isHlsUrl(url) { return /\.m3u8(\?|$)/i.test(String(url || '')); }

  function closePlayer() {
    if (!playerState) return;
    const ps = playerState;
    playerState = null;
    try { saveCurrent(ps); } catch { /* ignore */ }
    if (ps.timer) clearInterval(ps.timer);
    if (ps.tapTimer) clearTimeout(ps.tapTimer);
    if (ps.gesture && ps.gesture.timer) clearTimeout(ps.gesture.timer);
    if (ps.hls) { try { ps.hls.destroy(); } catch { /* ignore */ } }
    if (ps.video) {
      try { ps.video.pause(); ps.video.removeAttribute('src'); ps.video.load(); } catch { /* ignore */ }
    }
    if (ps.el) ps.el.remove();
    document.removeEventListener('keydown', ps.onKey, true);
    syncLock();
  }

  function openPlayer(detail, groupIndex, epIndex) {
    const group = detail.playGroups[groupIndex];
    const ep = group && group.episodes[epIndex];
    if (!ep) { D.UI.toast('这一集没有播放地址', true); return; }
    closePlayer();
    const item = detail.item || {};
    const key = historyKey(detail.source.id, item.id || '', groupIndex, epIndex);
    const old = findHistory(key);
    const startAt = old && old.duration && old.time > 5 && old.time < old.duration - 15 ? old.time : 0;
    const el = document.createElement('div');
    el.className = 'online-overlay online-player';
    el.id = 'online-player';
    el.innerHTML = `<div class="op-card">
      <div class="op-top">
        <div class="op-title"><b>${esc(item.title || '')}</b><span>${esc(ep.name || '')} · ${esc(detail.source.name || '')}</span></div>
        <div class="op-actions">
          <button class="btn small" id="op-episodes">选集</button>
          <button class="btn small" id="op-sources">换源</button>
          <div class="op-rate-wrap">
            <button class="btn small" id="op-rate" title="播放倍速">${rateLabel(preferredRate)}</button>
            <div class="op-rate-menu" id="op-rate-menu" hidden>
              ${RATES.map((r) => `<button class="${r === preferredRate ? 'on' : ''}" data-oprate="${r}">${rateLabel(r)}</button>`).join('')}
            </div>
          </div>
          <button class="btn small" id="op-next">下一集</button>
          <button class="icon-btn" id="op-close" title="关闭">${UI.icon('close')}</button>
        </div>
      </div>
      <div class="op-stage">
        <video id="op-video" controls playsinline preload="metadata"></video>
        <div class="op-resolution" id="op-resolution" hidden></div>
        <div class="op-loading" id="op-loading">${UI.icon('refresh')}正在加载播放地址…</div>
        <div class="op-error" id="op-error" hidden></div>
        <div class="op-gesture" id="op-gesture" aria-hidden="true">
          <div class="op-seek-hint" id="op-seek-hint" hidden></div>
        </div>
      </div>
      <div class="op-drawer" id="op-ep-drawer" hidden></div>
      <div class="op-drawer" id="op-src-drawer" hidden></div>
      <div class="op-foot">
        <span>${esc(group.name || '默认线路')} · 第 ${epIndex + 1}/${group.episodes.length} 集</span>
        <span class="op-tip">空格 播放/暂停 · ← → 快退快进 · F 全屏 · N 下一集</span>
      </div>
    </div>`;
    document.body.appendChild(el);
    syncLock();
    const video = el.querySelector('#op-video');
    const loadingEl = el.querySelector('#op-loading');
    const errorEl = el.querySelector('#op-error');
    const ps = {
      el, video, hls: null, detail, groupIndex, epIndex, key,
      ep, item, group, startAt,
      lastSave: 0,
      ended: false,
      triedProxy: false,
      switchReq: 0,
      onKey: null,
      rate: preferredRate,
      gesture: null,
      tapTimer: null,
      lastTap: null,
      longPressActive: false,
    };
    playerState = ps;
    el.querySelector('#op-close').onclick = closePlayer;
    const epBtn = el.querySelector('#op-episodes');
    const srcBtn = el.querySelector('#op-sources');
    if (epBtn) epBtn.onclick = () => togglePlayerDrawer(ps, 'ep');
    if (srcBtn) srcBtn.onclick = () => togglePlayerDrawer(ps, 'src');
    const rateBtn = el.querySelector('#op-rate');
    const rateMenu = el.querySelector('#op-rate-menu');
    if (rateBtn && rateMenu) {
      rateBtn.onclick = (e) => { e.stopPropagation(); rateMenu.hidden = !rateMenu.hidden; };
      rateMenu.querySelectorAll('[data-oprate]').forEach((b) => {
        b.onclick = (e) => {
          e.stopPropagation();
          setPlayerRate(ps, Number(b.dataset.oprate));
          rateMenu.hidden = true;
        };
      });
    }
    el.addEventListener('click', (e) => {
      if (rateMenu && !e.target.closest('.op-rate-wrap')) rateMenu.hidden = true;
    });
    const nextBtn = el.querySelector('#op-next');
    if (nextBtn) {
      nextBtn.disabled = epIndex >= group.episodes.length - 1;
      nextBtn.onclick = () => playRelative(1);
    }
    el.onclick = (e) => { if (e.target === el) closePlayer(); };
    ps.onKey = (e) => onPlayerKey(e);
    document.addEventListener('keydown', ps.onKey, true);

    video.addEventListener('loadedmetadata', () => {
      if (!ps.longPressActive) { try { video.playbackRate = preferredRate; } catch { /* ignore */ } }
      updatePlayerResolution(ps);
      if (ps.startAt > 0) { try { video.currentTime = ps.startAt; } catch { /* ignore */ } }
      const p = video.play();
      if (p && p.catch) p.catch(() => {});
    });
    video.addEventListener('resize', () => updatePlayerResolution(ps));
    video.addEventListener('playing', () => updatePlayerResolution(ps));
    video.addEventListener('contextmenu', (e) => e.preventDefault());
    bindPlayerGesture(ps);
    setPlayerRate(ps, preferredRate, { silent: true });
    const hideLoading = () => { loadingEl.hidden = true; };
    video.addEventListener('canplay', hideLoading, { once: true });
    video.addEventListener('playing', hideLoading);
    video.addEventListener('timeupdate', () => {
      if (!playerState || playerState !== ps) return;
      const now = Date.now();
      if (now - ps.lastSave < 5000) return;
      ps.lastSave = now;
      saveCurrent(ps);
    });
    video.addEventListener('ended', () => {
      if (!playerState || playerState !== ps) return;
      ps.ended = true;
      saveCurrent(ps);
      if (epIndex < group.episodes.length - 1) playRelative(1);
    });
    video.addEventListener('error', () => {
      if (!playerState || playerState !== ps) return;
      tryProxy(ps, '视频加载失败');
    });

    attachSource(ps);
  }

  function showPlayerResolution(ps, w, h) {
    if (!ps || !ps.el) return;
    const badge = ps.el.querySelector('#op-resolution');
    if (!badge) return;
    const width = Number(w) || 0;
    const height = Number(h) || 0;
    if (!width || !height) { badge.hidden = true; badge.textContent = ''; return; }
    badge.hidden = false;
    badge.textContent = `${width}×${height}`;
    badge.title = `当前视频分辨率 ${width}×${height}`;
  }

  function updatePlayerResolution(ps) {
    if (!ps || !ps.video) return;
    const w = Number(ps.video.videoWidth) || Number(ps.hlsWidth) || 0;
    const h = Number(ps.video.videoHeight) || Number(ps.hlsHeight) || 0;
    if (w && h) { ps.hlsWidth = w; ps.hlsHeight = h; }
    showPlayerResolution(ps, w, h);
  }

  function setPlayerRate(ps, rate, opts = {}) {
    const r = RATES.includes(Number(rate)) ? Number(rate) : 1;
    if (!opts.silent) rememberRate(r);
    if (ps) {
      ps.rate = r;
      if (!ps.longPressActive && ps.video) {
        try { ps.video.playbackRate = r; } catch { /* ignore */ }
      }
      const label = ps.el.querySelector('#op-rate');
      if (label) label.textContent = rateLabel(r);
      ps.el.querySelectorAll('[data-oprate]').forEach((b) => {
        b.classList.toggle('on', Number(b.dataset.oprate) === r);
      });
    }
  }

  function bindPlayerGesture(ps) {
    const layer = ps.el.querySelector('#op-gesture');
    const hint = ps.el.querySelector('#op-seek-hint');
    if (!layer || !hint) return;
    const video = ps.video;
    const clearHint = () => { hint.hidden = true; hint.textContent = ''; };
    const showHint = (text) => { hint.textContent = text; hint.hidden = false; };
    const bookTime = (sec) => {
      const s = Math.max(0, Math.round(Number(sec) || 0));
      const m = Math.floor(s / 60);
      const r = String(s % 60).padStart(2, '0');
      return `${m}:${r}`;
    };
    const stopLong = () => {
      const g = ps.gesture;
      if (g && g.timer) { clearTimeout(g.timer); g.timer = null; }
    };
    const start = (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (ps.gesture) return;
      e.preventDefault();
      ps.gesture = {
        pointerId: e.pointerId,
        x: e.clientX, y: e.clientY,
        startTime: Number(video.currentTime) || 0,
        volume: Number(video.volume),
        moved: false, mode: '', target: 0,
        long: false, wasPaused: video.paused, timer: null,
      };
      const g = ps.gesture;
      try { layer.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      g.timer = setTimeout(() => {
        if (!ps.gesture || ps.gesture !== g || g.moved) return;
        g.long = true;
        ps.longPressActive = true;
        try { video.playbackRate = 1.5; } catch { /* ignore */ }
        if (g.wasPaused) { const p = video.play(); if (p && p.catch) p.catch(() => {}); }
      }, 480);
    };
    const move = (e) => {
      const g = ps.gesture;
      if (!g || g.pointerId !== e.pointerId) return;
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (g.long) return;
      if (!g.moved && Math.hypot(dx, dy) > 12) { g.moved = true; stopLong(); }
      if (!g.moved) return;
      if (!g.mode) g.mode = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'seek' : 'volume';
      e.preventDefault();
      if (g.mode === 'seek') {
        const width = Math.max(1, layer.clientWidth);
        const duration = Number(video.duration) || 0;
        const maxDelta = Math.max(20, Math.min(180, (duration || 120) * 0.5));
        let delta = Math.round((dx / width) * maxDelta);
        if (duration) delta = Math.max(delta, -g.startTime);
        g.target = Math.max(0, g.startTime + delta);
        showHint(`${delta >= 0 ? '快进' : '快退'} ${bookTime(g.target)} / ${bookTime(duration || g.target)}`);
      } else {
        const height = Math.max(1, layer.clientHeight);
        const vol = Math.max(0, Math.min(1, g.volume - dy / height));
        try { video.volume = vol; } catch { /* ignore */ }
        showHint(`音量 ${Math.round(vol * 100)}%`);
      }
    };
    const end = (e) => {
      const g = ps.gesture;
      if (!g || g.pointerId !== e.pointerId) return;
      stopLong();
      ps.gesture = null;
      try { layer.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      if (g.long) {
        ps.longPressActive = false;
        try { video.playbackRate = preferredRate; } catch { /* ignore */ }
        if (g.wasPaused) { try { video.pause(); } catch { /* ignore */ } }
        return;
      }
      if (g.mode === 'seek') {
        try { video.currentTime = g.target; } catch { /* ignore */ }
        clearHint();
        return;
      }
      if (g.mode === 'volume') { clearHint(); return; }
      if (g.moved) return;
      const now = Date.now();
      const last = ps.lastTap;
      if (last && now - last.t < 300 && Math.abs(e.clientX - last.x) < 64 && Math.abs(e.clientY - last.y) < 64) {
        if (ps.tapTimer) { clearTimeout(ps.tapTimer); ps.tapTimer = null; }
        ps.lastTap = null;
        UI.toggleFullscreen(ps.el).then((on) => {
          showHint(on ? '全屏' : '退出全屏');
          setTimeout(clearHint, 500);
        }).catch(() => {});
        return;
      }
      const rect = layer.getBoundingClientRect();
      const rx = (e.clientX - rect.left) / Math.max(1, rect.width);
      const ry = (e.clientY - rect.top) / Math.max(1, rect.height);
      const centered = rx > 0.32 && rx < 0.68 && ry > 0.25 && ry < 0.75;
      ps.lastTap = { t: now, x: e.clientX, y: e.clientY };
      if (ps.tapTimer) clearTimeout(ps.tapTimer);
      ps.tapTimer = setTimeout(() => {
        ps.tapTimer = null;
        ps.lastTap = null;
        if (!playerState || playerState !== ps || !centered) return;
        if (video.paused) { const p = video.play(); if (p && p.catch) p.catch(() => {}); }
        else video.pause();
      }, 280);
    };
    const cancel = () => {
      const g = ps.gesture;
      stopLong();
      ps.gesture = null;
      if (g && g.long) {
        ps.longPressActive = false;
        try { video.playbackRate = preferredRate; } catch { /* ignore */ }
        if (g.wasPaused) { try { video.pause(); } catch { /* ignore */ } }
      }
      clearHint();
    };
    layer.addEventListener('pointerdown', start);
    layer.addEventListener('pointermove', move);
    layer.addEventListener('pointerup', end);
    layer.addEventListener('pointercancel', cancel);
    layer.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  function togglePlayerDrawer(ps, kind) {
    if (!ps || !ps.el) return;
    const epDrawer = ps.el.querySelector('#op-ep-drawer');
    const srcDrawer = ps.el.querySelector('#op-src-drawer');
    if (!epDrawer || !srcDrawer) return;
    const target = kind === 'src' ? srcDrawer : epDrawer;
    const other = kind === 'src' ? epDrawer : srcDrawer;
    const willShow = target.hidden;
    other.hidden = true;
    target.hidden = !willShow;
    if (willShow) renderPlayerDrawer(ps, kind);
  }

  function renderPlayerDrawer(ps, kind) {
    if (!ps || !ps.detail) return;
    const drawer = ps.el.querySelector(kind === 'src' ? '#op-src-drawer' : '#op-ep-drawer');
    if (!drawer) return;
    if (kind === 'src') {
      const group = detailState && detailState.group;
      const items = group && Array.isArray(group.items) ? group.items.slice().sort((a, b) => (Number(a.latencyMs) || Infinity) - (Number(b.latencyMs) || Infinity)) : [ps.item];
      drawer.innerHTML = `<div class="op-drawer-head"><b>切换片源</b><span>按延迟从低到高</span><button class="icon-btn" data-op-drawer-close title="收起">${UI.icon('close')}</button></div>
        <div class="op-src-grid">${items.map((x) => `<button class="op-src ${x.sourceId === ps.detail.source.id ? 'on' : ''}" data-opsrc="${esc(x.sourceId)}" ${x.sourceId === ps.detail.source.id ? 'disabled' : ''}>${esc(x.sourceName || '片源')}${Number(x.latencyMs) > 0 ? `<i>${Math.round(x.latencyMs)}ms</i>` : ''}</button>`).join('')}</div>`;
      drawer.querySelectorAll('[data-opsrc]').forEach((b) => {
        b.onclick = () => switchPlayerSource(ps, b.dataset.opsrc);
      });
    } else {
      const lines = ps.detail.playGroups || [];
      const line = lines[ps.groupIndex] || { episodes: [] };
      const epEntries = orderedEpisodeEntries(line.episodes);
      drawer.innerHTML = `<div class="op-drawer-head"><b>选集</b><span>${esc(line.name || '默认线路')} · ${line.episodes.length} 集</span>${epEntries.length ? epOrderControls() : ''}<button class="icon-btn" data-op-drawer-close title="收起">${UI.icon('close')}</button></div>
        ${lines.length > 1 ? `<div class="op-line-tabs">${lines.map((g, i) => `<button class="od-line ${i === ps.groupIndex ? 'on' : ''}" data-opline="${i}">${esc(g.name || ('线路 ' + (i + 1)))}</button>`).join('')}</div>` : ''}
        <div class="op-ep-grid">${epEntries.map(({ ep, index }) => `<button class="od-ep ${index === ps.epIndex ? 'on' : ''}" data-opep="${index}" title="${esc(ep.name)}">${esc(ep.name)}</button>`).join('')}</div>`;
      drawer.querySelectorAll('[data-opline]').forEach((b) => {
        b.onclick = () => switchEpisode(ps, Number(b.dataset.opline) || 0, 0);
      });
      drawer.querySelectorAll('[data-ep-order]').forEach((b) => {
        b.onclick = () => {
          const desc = b.dataset.epOrder === 'desc';
          if (desc === epOrderDesc) return;
          rememberEpOrder(desc);
          renderPlayerDrawer(ps, 'ep');
        };
      });
      drawer.querySelectorAll('[data-opep]').forEach((b) => {
        b.onclick = () => switchEpisode(ps, ps.groupIndex, Number(b.dataset.opep) || 0);
      });
    }
    const close = drawer.querySelector('[data-op-drawer-close]');
    if (close) close.onclick = () => { drawer.hidden = true; };
    // 让当前集滚到可见位置
    if (kind === 'ep') {
      const active = drawer.querySelector('.od-ep.on');
      if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
    }
  }

  function switchEpisode(ps, groupIndex, epIndex) {
    if (!ps || playerState !== ps) return;
    const group = ps.detail.playGroups[groupIndex];
    const ep = group && group.episodes[epIndex];
    if (!ep) { D.UI.toast('这一集没有播放地址', true); return; }
    if (groupIndex === ps.groupIndex && epIndex === ps.epIndex) {
      const drawer = ps.el.querySelector('#op-ep-drawer');
      if (drawer) drawer.hidden = true;
      return;
    }
    saveCurrent(ps);
    closePlayer();
    openPlayer(ps.detail, groupIndex, epIndex);
  }

  async function switchPlayerSource(ps, sourceId) {
    if (!ps || playerState !== ps) return;
    const group = detailState && detailState.group;
    if (!group || !Array.isArray(group.items) || !group.items.length) { D.UI.toast('没有可切换的片源', true); return; }
    const items = group.items.slice().sort((a, b) => (Number(a.latencyMs) || Infinity) - (Number(b.latencyMs) || Infinity));
    const currentId = ps.detail && ps.detail.source ? ps.detail.source.id : '';
    let target = sourceId ? items.find((x) => x.sourceId === sourceId) : null;
    if (!target) {
      const idx = items.findIndex((x) => x.sourceId === currentId);
      target = items[(idx + 1) % items.length];
    }
    if (!target || target.sourceId === currentId) { D.UI.toast('没有其他可用片源', true); return; }
    const loadingEl = ps.el.querySelector('#op-loading');
    const errorEl = ps.el.querySelector('#op-error');
    if (errorEl) errorEl.hidden = true;
    if (loadingEl) { loadingEl.hidden = false; loadingEl.innerHTML = `${UI.icon('refresh')}正在切换到 ${esc(target.sourceName || '其他片源')}…`; }
    const req = ++ps.switchReq;
    try {
      const data = await API.aggregatorDetail(target.sourceId, target.id);
      if (!playerState || playerState !== ps || req !== ps.switchReq) return;
      const oldLine = ps.group && ps.group.name;
      let lineIndex = (data.playGroups || []).findIndex((g) => g.name === oldLine);
      if (lineIndex < 0) lineIndex = Math.min(ps.groupIndex, Math.max(0, (data.playGroups || []).length - 1));
      const line = (data.playGroups || [])[lineIndex];
      let epIndex = ps.ep && line ? line.episodes.findIndex((ep) => ep.name === ps.ep.name) : -1;
      if (epIndex < 0) epIndex = line && line.episodes.length ? Math.min(ps.epIndex, line.episodes.length - 1) : 0;
      if (!line || !line.episodes.length) throw new Error('该源没有解析到播放地址');
      if (detailState) {
        detailState.activeSourceId = target.sourceId;
        detailState.data = data;
        detailState.lineIndex = lineIndex;
        detailState.loadingDetail = false;
        detailState.loadingError = '';
      }
      saveCurrent(ps);
      closePlayer();
      openPlayer(data, lineIndex, epIndex);
      D.UI.toast(`已切换到 ${target.sourceName || '其他片源'}`);
    } catch (e) {
      if (!playerState || playerState !== ps || req !== ps.switchReq) return;
      showPlayError(ps, '换源失败：' + (e.message || String(e)));
    }
  }

  function saveCurrent(ps) {
    if (!ps || !ps.video) return;
    const t = Number(ps.video.currentTime) || 0;
    const d = Number(ps.video.duration) || 0;
    if (t < 1) return;
    saveHistory({
      key: ps.key,
      title: ps.item.title || '',
      poster: ps.item.poster || '',
      year: ps.item.year || '',
      sourceId: ps.detail.source.id,
      sourceName: ps.detail.source.name || '',
      itemId: ps.item.id || '',
      lineIndex: ps.groupIndex,
      epIndex: ps.epIndex,
      epName: ps.ep.name || '',
      time: t,
      duration: d,
      updatedAt: Date.now(),
    });
  }

  function playRelative(delta) {
    const ps = playerState;
    if (!ps) return;
    const next = ps.epIndex + delta;
    if (next < 0 || next >= ps.group.episodes.length) { D.UI.toast(delta > 0 ? '已经是最后一集' : '已经是第一集'); return; }
    saveCurrent(ps);
    const was = ps;
    closePlayer();
    openPlayer(was.detail, was.groupIndex, next);
  }

  async function attachSource(ps) {
    const video = ps.video;
    const loadingEl = ps.el.querySelector('#op-loading');
    const errorEl = ps.el.querySelector('#op-error');
    errorEl.hidden = true;
    loadingEl.hidden = false;
    loadingEl.innerHTML = `${UI.icon('refresh')}正在加载播放地址…`;
    ps.hlsWidth = 0;
    ps.hlsHeight = 0;
    showPlayerResolution(ps, 0, 0);
    if (isHlsUrl(ps.ep.url)) {
      try {
        const Hls = await ensureHls();
        if (!playerState || playerState !== ps) return;
        if (Hls && Hls.isSupported()) {
          // 站点 CSP 只允许同源 connect-src，HLS 统一走服务端代理，避免 CORS/防盗链。
          const hls = new Hls({ enableWorker: false, lowLatencyMode: true, backBufferLength: 90, maxBufferLength: 30 });
          ps.hls = hls;
          hls.on(Hls.Events.ERROR, (ev, data) => {
            if (!data || !data.fatal) return;
            showPlayError(ps, 'HLS 播放失败：' + (data.details || data.type || '未知错误'));
          });
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            loadingEl.innerHTML = `${UI.icon('refresh')}正在缓冲…`;
            const levels = Array.isArray(hls.levels) ? hls.levels : [];
            const best = levels.reduce((a, b) => ((b.width || 0) * (b.height || 0) > (a.width || 0) * (a.height || 0) ? b : a), {});
            if (best && best.width && best.height) showPlayerResolution(ps, best.width, best.height);
          });
          hls.on(Hls.Events.LEVEL_SWITCHED, (ev, data) => {
            const level = hls.levels && hls.levels[data.level];
            if (level && level.width && level.height) showPlayerResolution(ps, level.width, level.height);
          });
          hls.loadSource(ps.ep.proxyUrl);
          hls.attachMedia(video);
          return;
        }
        if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = ps.ep.proxyUrl;
          video.addEventListener('error', () => {
            video.src = ps.ep.url;
            video.addEventListener('error', () => showPlayError(ps, 'HLS 播放失败'), { once: true });
          }, { once: true });
          return;
        }
        showPlayError(ps, '当前浏览器不支持 HLS');
      } catch (e) {
        showPlayError(ps, e.message || 'HLS 内核加载失败');
      }
      return;
    }
    video.src = ps.ep.url;
  }

  function tryProxy(ps, reason) {
    if (!ps || !playerState || playerState !== ps) return;
    if (!ps.triedProxy) {
      ps.triedProxy = true;
      if (ps.hls) { try { ps.hls.destroy(); } catch { /* ignore */ } ps.hls = null; }
      ps.video.removeAttribute('src');
      ps.video.load();
      const loadingEl = ps.el.querySelector('#op-loading');
      loadingEl.hidden = false;
      loadingEl.innerHTML = `${UI.icon('refresh')}直连受限，正在切换服务端代理…`;
      if (isHlsUrl(ps.ep.url)) {
        ensureHls().then((Hls) => {
          if (!ps || playerState !== ps) return;
          if (Hls && Hls.isSupported()) {
            const hls = new Hls({ enableWorker: false, lowLatencyMode: true, backBufferLength: 90, maxBufferLength: 30 });
            ps.hls = hls;
            hls.on(Hls.Events.MANIFEST_PARSED, () => { loadingEl.innerHTML = `${UI.icon('refresh')}正在缓冲…`; });
            hls.on(Hls.Events.ERROR, (ev, data) => {
              if (data && data.fatal) showPlayError(ps, '代理播放失败：' + (data.details || data.type || '未知错误'));
            });
            hls.loadSource(ps.ep.proxyUrl);
            hls.attachMedia(ps.video);
          } else if (ps.video.canPlayType('application/vnd.apple.mpegurl')) {
            ps.video.src = ps.ep.proxyUrl;
          } else {
            showPlayError(ps, reason);
          }
        }).catch((e) => showPlayError(ps, e.message || reason));
      } else {
        ps.video.src = ps.ep.proxyUrl;
        ps.video.addEventListener('error', () => showPlayError(ps, reason), { once: true });
      }
      return;
    }
    showPlayError(ps, reason);
  }

  function showPlayError(ps, message) {
    if (!ps || !ps.el) return;
    const loadingEl = ps.el.querySelector('#op-loading');
    const errorEl = ps.el.querySelector('#op-error');
    if (loadingEl) loadingEl.hidden = true;
    showPlayerResolution(ps, 0, 0);
    if (errorEl) {
      errorEl.hidden = false;
      errorEl.innerHTML = `<div>${UI.icon('info')}<b>暂时无法播放这一集</b><span>${esc(message || '')}</span></div>
        <div class="op-error-actions">
          <button class="btn small" id="op-retry">重新加载</button>
          <a class="btn small" href="${esc(ps.ep.url)}" target="_blank" rel="noopener noreferrer">浏览器打开原地址</a>
          ${ps.detail && ps.detail.playGroups ? `<button class="btn small" id="op-other-src">换源</button>` : ''}
        </div>`;
      const r = errorEl.querySelector('#op-retry');
      if (r) r.onclick = () => { ps.triedProxy = false; attachSource(ps); };
      const o = errorEl.querySelector('#op-other-src');
      if (o) o.onclick = () => switchPlayerSource(ps);
    }
    D.UI.toast(message || '播放失败', true);
  }

  function onPlayerKey(e) {
    const ps = playerState;
    if (!ps) return;
    const t = e.target;
    if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    if (e.key === 'Escape') {
      if (UI.isFullscreen() || ps.el.classList.contains('mn-pseudo-fullscreen')) { e.preventDefault(); UI.toggleFullscreen(ps.el); return; }
      e.preventDefault(); closePlayer(); return;
    }
    if (!ps.video) return;
    if (e.key === ' ' || e.code === 'Space') { e.preventDefault(); if (ps.video.paused) ps.video.play().catch(() => {}); else ps.video.pause(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); ps.video.currentTime = Math.max(0, ps.video.currentTime - 10); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); ps.video.currentTime = Math.min(ps.video.duration || 0, ps.video.currentTime + 10); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); ps.video.volume = Math.min(1, ps.video.volume + 0.1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); ps.video.volume = Math.max(0, ps.video.volume - 0.1); }
    else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      UI.toggleFullscreen(ps.el);
    } else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); playRelative(1); }
  }

  // ---------- 源管理 ----------

  function closeManager() {
    if (managerEl) managerEl.remove();
    managerEl = null;
    syncLock();
  }

  function openManager() {
    closeManager();
    managerEl = document.createElement('div');
    managerEl.className = 'online-overlay online-manage';
    managerEl.id = 'online-manage';
    managerEl.innerHTML = '<div class="om-card" role="dialog" aria-label="点播源管理"><div class="om-head"><div><h2>点播源管理</h2><p>苹果 CMS 接口，例如 <code>https://example.com/api.php/provide/vod</code></p></div><button class="icon-btn" id="om-close" title="关闭">' + UI.icon('close') + '</button></div><div id="om-body"></div></div>';
    document.body.appendChild(managerEl);
    syncLock();
    managerEl.querySelector('#om-close').onclick = closeManager;
    managerEl.onclick = (e) => { if (e.target === managerEl) closeManager(); };
    renderManager();
  }

  function renderManager() {
    if (!managerEl) return;
    const body = managerEl.querySelector('#om-body');
    if (!body) return;
    const admin = isAdmin();
    const list = sources.slice().sort((a, b) => (Number(a.latencyMs) || Infinity) - (Number(b.latencyMs) || Infinity));
    const testState = managerEl.dataset.testing === '1';
    body.innerHTML = `${admin ? `<div class="om-add">
      <div class="om-add-fields">
        <input id="om-name" placeholder="名称（可选）" autocomplete="off">
        <input id="om-url" placeholder="https://example.com/api.php/provide/vod" autocomplete="off" spellcheck="false">
      </div>
      <button class="btn primary" id="om-add-btn">${UI.icon('plus')}添加</button>
    </div>
    <div class="om-hint">只填域名会自动补全 <code>/api.php/provide/vod</code>。请只添加你有权访问的接口。</div>` : `<div class="om-hint">点播源由管理员维护，这里可以查看当前可用源。</div>`}
    <div class="om-list-head"><span>${list.length} 个源</span><div>
      ${admin && list.length ? `<button class="btn small" id="om-test-all" ${testState ? 'disabled' : ''}>${UI.icon('refresh')}全部测试</button>` : ''}
    </div></div>
    <div class="om-list">${list.length ? list.map((s) => {
      const st = s.lastStatus || s.lastTest;
      const ok = st ? st.ok : null;
      return `<div class="om-row">
        <div class="om-main">
          <div class="om-name">${statusDot(s.id)}<b>${esc(s.name)}</b><span class="om-state ${ok === true ? 'ok' : ok === false ? 'bad' : ''}">${ok === true ? '可用' : ok === false ? '不可用' : '未测试'}</span></div>
          <div class="om-url" title="${esc(s.url)}">${esc(s.url)}</div>
          ${st && st.message ? `<div class="om-msg ${ok ? '' : 'bad'}">${esc(st.message)}${st.ms ? ` · ${st.ms}ms` : ''}</div>` : ''}
        </div>
        <div class="om-actions">
          ${admin ? `<label class="om-switch" title="${s.enabled !== false ? '停用' : '启用'}"><input type="checkbox" data-enable="${esc(s.id)}" ${s.enabled !== false ? 'checked' : ''}><i></i></label>
          <button class="btn small" data-test="${esc(s.id)}" ${testState ? 'disabled' : ''}>测试</button>
          <button class="icon-btn" data-edit="${esc(s.id)}" title="编辑">${UI.icon('edit')}</button>
          <button class="icon-btn danger" data-del="${esc(s.id)}" title="删除">${UI.icon('trash')}</button>` : ''}
        </div>
      </div>`;
    }).join('') : `<div class="om-empty">${UI.empty('还没有点播源')}</div>`}</div>`;
    const add = body.querySelector('#om-add-btn');
    if (add) add.onclick = addSource;
    body.querySelectorAll('[data-test]').forEach((b) => { b.onclick = () => testSource(b.dataset.test); });
    body.querySelectorAll('[data-enable]').forEach((b) => {
      b.onchange = async () => {
        try {
          await API.updateAggregatorSource(b.dataset.enable, { enabled: b.checked });
          D.UI.toast(b.checked ? '已启用' : '已停用');
          await loadSources({ keepSelection: true });
        } catch (e) { D.UI.toast(e.message, true); b.checked = !b.checked; }
      };
    });
    body.querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => editSource(b.dataset.edit); });
    body.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => deleteSource(b.dataset.del); });
    const all = body.querySelector('#om-test-all');
    if (all) all.onclick = () => testSource('');
  }

  async function addSource() {
    const nameEl = managerEl.querySelector('#om-name');
    const urlEl = managerEl.querySelector('#om-url');
    const url = urlEl ? urlEl.value.trim() : '';
    if (!url) { D.UI.toast('请填写接口地址', true); return; }
    const btn = managerEl.querySelector('#om-add-btn');
    if (btn) btn.disabled = true;
    try {
      const r = await API.addAggregatorSource({ name: nameEl ? nameEl.value.trim() : '', url });
      if (nameEl) nameEl.value = '';
      if (urlEl) urlEl.value = '';
      D.UI.toast('已添加，正在测试接口…');
      await loadSources({ keepSelection: true });
      if (r && r.source) await testSource(r.source.id, true);
    } catch (e) {
      D.UI.toast(e.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function testSource(id, silent) {
    if (managerEl) managerEl.dataset.testing = '1';
    renderManager();
    try {
      const r = await API.testAggregatorSource(id);
      const results = (r && r.results) || [];
      const bad = results.filter((x) => !x.ok);
      if (!silent) D.UI.toast(bad.length ? `${bad.length} 个源测试失败` : '测试完成，接口可用');
      sources = sources.map((s) => {
        const hit = results.find((x) => x.id === s.id);
        return hit ? { ...s, lastTest: { ...hit } } : s;
      });
      await loadSources({ keepSelection: true });
    } catch (e) {
      D.UI.toast(e.message, true);
    } finally {
      if (managerEl) { delete managerEl.dataset.testing; renderManager(); }
    }
  }

  async function editSource(id) {
    const s = sources.find((x) => x.id === id);
    if (!s) return;
    const ok = await UI.modal({
      title: '编辑点播源',
      body: `<div class="field"><label>名称</label><input id="om-edit-name" value="${esc(s.name)}" maxlength="60"></div>
        <div class="field" style="margin-top:12px"><label>接口地址</label><input id="om-edit-url" value="${esc(s.url)}" spellcheck="false"></div>`,
      okText: '保存',
      onOk: async (r) => {
        const name = r.querySelector('#om-edit-name').value.trim();
        const url = r.querySelector('#om-edit-url').value.trim();
        if (!url) throw new Error('接口地址不能为空');
        await API.updateAggregatorSource(id, { name, url });
        D.UI.toast('已保存');
        await loadSources({ keepSelection: true });
      },
    });
    return ok;
  }

  async function deleteSource(id) {
    const s = sources.find((x) => x.id === id);
    if (!s) return;
    const ok = await UI.confirm(`删除点播源「${s.name}」？不会删除任何本地媒体。`, '删除点播源');
    if (!ok) return;
    try {
      await API.removeAggregatorSource(id);
      selected.delete(id);
      D.UI.toast('已删除');
      await loadSources({ keepSelection: true });
    } catch (e) { D.UI.toast(e.message, true); }
  }

  // ---------- 清理 ----------

  function cleanup() {
    searchSeq++;
    closePlayer();
    closeDetail();
    closeManager();
    root = null;
    selected = new Set();
    groups = [];
    statuses = {};
    query = '';
    pendingLoading = 0;
  }

  window.OnlinePage = {
    init(deps) { D = deps; UI = deps.UI; API = deps.API; },
    render,
    cleanup,
  };
})();
