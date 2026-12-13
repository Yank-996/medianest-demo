/* 影栖 MediaNest — 音乐播放器（网易云风格：黑胶封面 + 滚动歌词 + 底部控制条） */
(function () {
  'use strict';

  const LS_VOL = 'mn.music.volume';
  const LS_REPEAT = 'mn.music.repeat';

  const S = {
    open: false,
    queue: [],
    index: -1,
    item: null,
    media: null,
    lyrics: null,
    lineIndex: -1,
    repeat: 'list',
    shuffle: false,
    volume: 0.8,
    muted: false,
    loading: false,
    triedStream: false,
    userScrollAt: 0,
  };

  let root = null;
  let audio = null;
  let mini = null;
  let els = {};
  let built = false;

  try { S.volume = Math.max(0, Math.min(1, Number(localStorage.getItem(LS_VOL)) || 0.8)); } catch { /* ignore */ }
  try { S.repeat = localStorage.getItem(LS_REPEAT) || 'list'; } catch { /* ignore */ }
  if (!['list', 'one', 'off'].includes(S.repeat)) S.repeat = 'list';

  function esc(v) { return UI.esc(v == null ? '' : String(v)); }
  function icon(name) { return UI.icon(name); }

  function fmt(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(n / 60);
    const s = n % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function coverOf(item, w) {
    if (!item) return '';
    try { return API.img(item, 'poster', { w: w || 800 }) || ''; } catch { return ''; }
  }

  function sourceLabel(source) {
    return ({ embedded: '内嵌歌词', local: '本地歌词', netease: '网易云歌词', lrclib: 'LRCLIB 歌词' })[source] || '';
  }

  function ensure() {
    if (built) return;
    built = true;
    root = document.createElement('div');
    root.id = 'music-root';
    root.className = 'music-root';
    root.hidden = true;
    root.innerHTML = `
      <audio id="music-audio" preload="metadata"></audio>
      <div class="music-bg"><img id="music-bg-img" alt=""><div class="music-bg-mask"></div></div>
      <header class="music-top">
        <button class="music-icon" data-act="close" title="收起">${icon('chevronDown')}</button>
        <div class="music-top-mid"><span class="music-top-kicker">正在播放</span><span class="music-top-album" id="music-top-album"></span></div>
        <button class="music-icon" data-act="queue" title="播放列表">${icon('queue')}</button>
      </header>
      <main class="music-main">
        <section class="music-left">
          <div class="music-stage">
            <div class="music-disc" id="music-disc">
              <div class="music-vinyl"></div>
              <img id="music-cover" alt="">
              <span class="music-disc-hole"></span>
            </div>
            <div class="music-needle" id="music-needle"><span></span></div>
          </div>
          <div class="music-meta">
            <h1 id="music-title">未在播放</h1>
            <p id="music-artist"></p>
            <div class="music-sub" id="music-sub"></div>
          </div>
          <div class="music-tools">
            <button class="music-heart" data-act="like" title="收藏">${icon('heart')}</button>
            <button class="music-heart" data-act="refresh-lyric" title="重新匹配歌词">${icon('refresh')}</button>
          </div>
        </section>
        <section class="music-right" id="music-right">
          <div class="music-lyric-head"><span>歌词</span><em id="music-lyric-source"></em></div>
          <div class="music-lyrics" id="music-lyrics"></div>
        </section>
      </main>
      <footer class="music-bottom">
        <div class="music-progress-row">
          <span id="music-cur">00:00</span>
          <div class="music-progress" id="music-progress"><div class="music-progress-bg"><div class="music-progress-fill" id="music-fill"></div><span class="music-progress-dot" id="music-dot"></span></div></div>
          <span id="music-dur">00:00</span>
        </div>
        <div class="music-controls">
          <div class="music-ctl-side">
            <button class="music-ctl" data-act="repeat" id="music-repeat" title="循环模式">${icon('repeat')}</button>
            <button class="music-ctl music-ctl-hide-sm" data-act="shuffle" id="music-shuffle" title="随机播放">${icon('shuffle')}</button>
          </div>
          <div class="music-ctl-main">
            <button class="music-ctl" data-act="prev" title="上一首">${icon('prev')}</button>
            <button class="music-play" data-act="toggle" id="music-toggle" title="播放/暂停">${icon('play')}</button>
            <button class="music-ctl" data-act="next" title="下一首">${icon('next')}</button>
          </div>
          <div class="music-ctl-side music-volume-wrap">
            <button class="music-ctl" data-act="mute" id="music-mute" title="静音">${icon('volume')}</button>
            <div class="music-volume" id="music-volume"><div class="music-volume-bg"><div class="music-volume-fill" id="music-vol-fill"></div></div></div>
            <button class="music-ctl music-queue-btn" data-act="queue" title="播放列表">${icon('list')}</button>
          </div>
        </div>
      </footer>
      <aside class="music-queue" id="music-queue" hidden>
        <div class="music-queue-head"><span>播放列表</span><span id="music-queue-count"></span><button class="music-icon" data-act="queue-close">${icon('close')}</button></div>
        <div class="music-queue-list" id="music-queue-list"></div>
      </aside>
      <div class="music-loading" id="music-loading" hidden><div class="music-spinner"></div></div>`;
    document.body.appendChild(root);

    els = {
      audio: root.querySelector('#music-audio'),
      bg: root.querySelector('#music-bg-img'),
      cover: root.querySelector('#music-cover'),
      disc: root.querySelector('#music-disc'),
      needle: root.querySelector('#music-needle'),
      title: root.querySelector('#music-title'),
      artist: root.querySelector('#music-artist'),
      sub: root.querySelector('#music-sub'),
      topAlbum: root.querySelector('#music-top-album'),
      lyricBox: root.querySelector('#music-lyrics'),
      lyricSource: root.querySelector('#music-lyric-source'),
      cur: root.querySelector('#music-cur'),
      dur: root.querySelector('#music-dur'),
      progress: root.querySelector('#music-progress'),
      fill: root.querySelector('#music-fill'),
      dot: root.querySelector('#music-dot'),
      toggle: root.querySelector('#music-toggle'),
      repeat: root.querySelector('#music-repeat'),
      shuffle: root.querySelector('#music-shuffle'),
      mute: root.querySelector('#music-mute'),
      volume: root.querySelector('#music-volume'),
      volFill: root.querySelector('#music-vol-fill'),
      queue: root.querySelector('#music-queue'),
      queueList: root.querySelector('#music-queue-list'),
      queueCount: root.querySelector('#music-queue-count'),
      loading: root.querySelector('#music-loading'),
    };
    audio = els.audio;
    audio.volume = S.volume;
    bind();
    renderRepeat();
    renderShuffle();
    renderVolume();
  }

  function bind() {
    root.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn || !root.contains(btn)) return;
      const act = btn.dataset.act;
      if (act === 'close') close();
      else if (act === 'toggle') toggle();
      else if (act === 'next') advance(false, 'next');
      else if (act === 'prev') prev();
      else if (act === 'queue') toggleQueue();
      else if (act === 'queue-close') toggleQueue(false);
      else if (act === 'repeat') cycleRepeat();
      else if (act === 'shuffle') toggleShuffle();
      else if (act === 'mute') toggleMute();
      else if (act === 'like') likeCurrent();
      else if (act === 'refresh-lyric') refreshLyric();
    });

    audio.addEventListener('timeupdate', onTime);
    audio.addEventListener('durationchange', onDuration);
    audio.addEventListener('play', () => { setPlaying(true); });
    audio.addEventListener('pause', () => { setPlaying(false); });
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onAudioError);
    audio.addEventListener('volumechange', renderVolume);

    bindBar(els.progress, (ratio) => {
      const d = audio.duration || (S.media && S.media.duration) || 0;
      if (!d) return;
      audio.currentTime = Math.max(0, Math.min(d - 0.2, d * ratio));
      onTime();
    });
    bindBar(els.volume, (ratio) => {
      S.volume = Math.max(0, Math.min(1, ratio));
      S.muted = false;
      audio.muted = false;
      audio.volume = S.volume;
      try { localStorage.setItem(LS_VOL, String(S.volume)); } catch { /* ignore */ }
      renderVolume();
    });

    els.lyricBox.addEventListener('scroll', () => { S.userScrollAt = Date.now(); });
    els.queueList.addEventListener('click', (e) => {
      const row = e.target.closest('[data-index]');
      if (!row) return;
      playIndex(Number(row.dataset.index));
    });

    document.addEventListener('keydown', (e) => {
      if (!S.open || e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.code === 'Space') { e.preventDefault(); toggle(); }
      else if (e.code === 'ArrowRight') { e.preventDefault(); seekBy(5); }
      else if (e.code === 'ArrowLeft') { e.preventDefault(); seekBy(-5); }
      else if (e.code === 'ArrowUp') { e.preventDefault(); setVolume(S.volume + 0.05); }
      else if (e.code === 'ArrowDown') { e.preventDefault(); setVolume(S.volume - 0.05); }
      else if (e.code === 'Escape') { e.preventDefault(); close(); }
    });
  }

  function bindBar(el, onRatio) {
    let dragging = false;
    const ratioOf = (e) => {
      const r = el.getBoundingClientRect();
      return Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
    };
    el.addEventListener('pointerdown', (e) => {
      dragging = true;
      try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      onRatio(ratioOf(e));
    });
    el.addEventListener('pointermove', (e) => { if (dragging) onRatio(ratioOf(e)); });
    const stop = (e) => {
      if (!dragging) return;
      dragging = false;
      try { el.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
    el.addEventListener('click', (e) => e.stopPropagation());
  }

  function setPlaying(playing) {
    if (!root) return;
    root.classList.toggle('is-playing', !!playing);
    els.toggle.innerHTML = icon(playing ? 'pause' : 'play');
    els.needle.classList.toggle('on', !!playing);
    if (mini) mini.classList.toggle('is-playing', !!playing);
    if (navigator.mediaSession) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  }

  function onDuration() {
    const d = audio.duration || (S.media && S.media.duration) || 0;
    els.dur.textContent = fmt(d);
  }

  function onTime() {
    const d = audio.duration || (S.media && S.media.duration) || 0;
    const t = audio.currentTime || 0;
    const pct = d ? Math.max(0, Math.min(100, (t / d) * 100)) : 0;
    els.fill.style.width = pct + '%';
    els.dot.style.left = pct + '%';
    els.cur.textContent = fmt(t);
    els.dur.textContent = fmt(d);
    updateLyric(t);
  }

  function seekBy(delta) {
    const d = audio.duration || (S.media && S.media.duration) || 0;
    if (!d) return;
    audio.currentTime = Math.max(0, Math.min(d - 0.2, (audio.currentTime || 0) + delta));
  }

  function setVolume(v) {
    S.volume = Math.max(0, Math.min(1, v));
    S.muted = false;
    audio.muted = false;
    audio.volume = S.volume;
    try { localStorage.setItem(LS_VOL, String(S.volume)); } catch { /* ignore */ }
    renderVolume();
  }

  function toggleMute() {
    S.muted = !S.muted;
    audio.muted = S.muted;
    renderVolume();
  }

  function renderVolume() {
    if (!els.volume) return;
    const v = audio && audio.muted ? 0 : S.volume;
    els.volFill.style.width = Math.round(v * 100) + '%';
    els.mute.innerHTML = icon(v === 0 ? 'mute' : 'volume');
  }

  function cycleRepeat() {
    S.repeat = S.repeat === 'list' ? 'one' : S.repeat === 'one' ? 'off' : 'list';
    if (S.repeat === 'off' && S.shuffle) S.shuffle = false;
    try { localStorage.setItem(LS_REPEAT, S.repeat); } catch { /* ignore */ }
    renderRepeat();
    renderShuffle();
  }

  function renderRepeat() {
    if (!els.repeat) return;
    els.repeat.innerHTML = icon(S.repeat === 'one' ? 'repeatOne' : 'repeat');
    els.repeat.classList.toggle('active', S.repeat !== 'off');
    els.repeat.title = S.repeat === 'one' ? '单曲循环' : S.repeat === 'off' ? '不循环' : '列表循环';
  }

  function toggleShuffle() {
    S.shuffle = !S.shuffle;
    renderShuffle();
  }

  function renderShuffle() {
    if (!els.shuffle) return;
    els.shuffle.classList.toggle('active', S.shuffle);
  }

  function setLoading(on) {
    S.loading = !!on;
    if (els.loading) els.loading.hidden = !on;
  }

  function setTrackUI(item, media) {
    const cover = coverOf(media && media.item ? media.item : item, 900);
    const bg = coverOf(media && media.item ? media.item : item, 300);
    els.cover.src = cover || '';
    els.cover.style.visibility = cover ? '' : 'hidden';
    els.bg.src = bg || cover || '';
    els.title.textContent = item.title || '未知曲目';
    els.artist.textContent = item.artist || item.albumArtist || '未知艺术家';
    const bits = [];
    if (item.album) bits.push(item.album);
    if (item.year) bits.push(String(item.year));
    if (media && media.item && media.item.tech && media.item.tech.audioCodec) bits.push(String(media.item.tech.audioCodec).toUpperCase());
    if (item.durationSeconds) bits.push(fmt(item.durationSeconds));
    els.sub.textContent = bits.join(' · ');
    els.topAlbum.textContent = item.album || '';
    document.title = `${item.title || '音乐'} - ${item.artist || '影栖'}`;
    renderLike(item);
    updateMini();
    updateMediaSession(item, cover);
  }

  function updateMediaSession(item, cover) {
    if (!navigator.mediaSession || typeof MediaMetadata === 'undefined') return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: item.title || '',
        artist: item.artist || '',
        album: item.album || '',
        artwork: cover ? [{ src: new URL(cover, location.href).href, sizes: '512x512', type: 'image/jpeg' }] : [],
      });
    } catch { /* ignore */ }
  }

  function renderLyrics(data) {
    S.lyrics = data || null;
    S.lineIndex = -1;
    if (!data || !data.ok) {
      els.lyricSource.textContent = '';
      els.lyricBox.innerHTML = `<div class="music-lyric-empty"><p>暂无歌词</p><button class="music-lyric-retry" data-act="refresh-lyric">重新匹配</button></div>`;
      return;
    }
    els.lyricSource.textContent = sourceLabel(data.source) + (data.bilingual ? ' · 双语' : '');
    const lines = data.lines || [];
    if (lines.length) {
      els.lyricBox.innerHTML = lines.map((l, i) => `<div class="music-lyric-line" data-line="${i}" data-time="${l.time}"><span class="music-lyric-text">${esc(l.text)}</span>${l.trans ? `<span class="music-lyric-trans">${esc(l.trans)}</span>` : ''}</div>`).join('');
      els.lyricBox.querySelectorAll('[data-line]').forEach((node) => {
        node.onclick = () => {
          const t = Number(node.dataset.time) || 0;
          audio.currentTime = Math.max(0, t - 0.15);
          onTime();
        };
      });
    } else {
      const text = String(data.lrc || '').trim();
      els.lyricBox.innerHTML = text
        ? `<div class="music-lyric-plain">${esc(text)}</div>`
        : `<div class="music-lyric-empty"><p>暂无歌词</p></div>`;
    }
    els.lyricBox.scrollTop = 0;
    updateLyric(audio.currentTime || 0, true);
  }

  function updateLyric(t, force) {
    if (!S.lyrics || !S.lyrics.lines || !S.lyrics.lines.length) return;
    const lines = S.lyrics.lines;
    let lo = 0;
    let hi = lines.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= t + 0.05) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (idx === S.lineIndex && !force) return;
    const nodes = els.lyricBox.querySelectorAll('.music-lyric-line');
    if (!nodes.length) return;
    if (S.lineIndex >= 0 && nodes[S.lineIndex]) nodes[S.lineIndex].classList.remove('active');
    S.lineIndex = idx;
    if (idx < 0) return;
    const node = nodes[idx];
    if (!node) return;
    node.classList.add('active');
    if (force || Date.now() - S.userScrollAt > 3200) {
      const box = els.lyricBox;
      const target = node.offsetTop - box.clientHeight * 0.42 + node.offsetHeight / 2;
      try { box.scrollTo({ top: Math.max(0, target), behavior: force ? 'auto' : 'smooth' }); } catch { box.scrollTop = Math.max(0, target); }
    }
  }

  function renderQueue() {
    if (!els.queueList) return;
    els.queueCount.textContent = `${S.queue.length} 首`;
    els.queueList.innerHTML = S.queue.map((it, i) => `<div class="music-queue-row ${i === S.index ? 'active' : ''}" data-index="${i}">
        <span class="music-queue-no">${i === S.index ? `<i class="music-wave"><b></b><b></b><b></b><b></b></i>` : i + 1}</span>
        <span class="music-queue-title">${esc(it.title || '未知曲目')}</span>
        <span class="music-queue-artist">${esc(it.artist || '')}</span>
        <span class="music-queue-dur">${fmt(it.durationSeconds || 0)}</span>
      </div>`).join('');
  }

  function toggleQueue(force) {
    const show = force === undefined ? els.queue.hidden : !!force;
    els.queue.hidden = !show;
    root.classList.toggle('queue-open', show);
    if (show) {
      renderQueue();
      const active = els.queueList.querySelector('.active');
      if (active) active.scrollIntoView({ block: 'center' });
    }
  }

  async function loadIndex(i, autoplay) {
    if (i < 0 || i >= S.queue.length) return;
    S.index = i;
    const item = S.queue[i];
    S.item = item;
    S.media = null;
    S.triedStream = false;
    S.lyrics = null;
    S.lineIndex = -1;
    setLoading(true);
    els.lyricBox.innerHTML = '<div class="music-lyric-empty"><p>歌词加载中…</p></div>';
    els.lyricSource.textContent = '';
    els.title.textContent = item.title || '加载中…';
    els.artist.textContent = item.artist || '';
    els.sub.textContent = item.album || '';
    els.cover.removeAttribute('src');
    els.bg.removeAttribute('src');
    els.dur.textContent = fmt(item.durationSeconds || 0);
    els.cur.textContent = '00:00';
    els.fill.style.width = '0%';
    els.dot.style.left = '0%';
    updateMini();
    renderQueue();

    const [mediaRes, lyricRes] = await Promise.allSettled([
      API.media(item.id),
      API.lyrics(item.id),
    ]);
    if (S.index !== i || S.item !== item) return;

    if (mediaRes.status !== 'fulfilled') {
      setLoading(false);
      UI.toast('无法读取音频：' + (mediaRes.reason && mediaRes.reason.message || '未知错误'));
      return;
    }
    const media = mediaRes.value;
    S.media = media;
    if (media.item) {
      S.queue[i] = { ...item, ...media.item };
      S.item = S.queue[i];
    }
    const current = S.queue[i];
    setTrackUI(current, media);
    const src = API.mediaUrl(media.urls && media.urls.direct);
    audio.src = src;
    audio.load();
    if (autoplay !== false) {
      try {
        await audio.play();
      } catch (e) {
        setPlaying(false);
        UI.toast('点击播放按钮开始播放');
      }
    }
    setLoading(false);

    if (lyricRes.status === 'fulfilled') renderLyrics(lyricRes.value);
    else renderLyrics(null);
    renderQueue();
    prefetchNext();
  }

  function prefetchNext() {
    if (S.queue.length < 2) return;
    const idx = nextIndex(false);
    const next = S.queue[idx];
    if (!next) return;
    const img = new Image();
    const u = coverOf(next, 200);
    if (u) img.src = u;
  }

  function nextIndex(auto) {
    if (!S.queue.length) return -1;
    if (S.shuffle && S.queue.length > 1) {
      let n = S.index;
      while (n === S.index) n = Math.floor(Math.random() * S.queue.length);
      return n;
    }
    if (auto && S.repeat === 'one') return S.index;
    if (S.index + 1 < S.queue.length) return S.index + 1;
    if (S.repeat === 'list') return 0;
    return -1;
  }

  function advance(auto, dir) {
    if (dir === 'next' && auto && S.repeat === 'one') {
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    const n = nextIndex(false);
    if (n < 0) {
      setPlaying(false);
      audio.pause();
      return;
    }
    playIndex(n);
  }

  function prev() {
    if ((audio.currentTime || 0) > 4) {
      audio.currentTime = 0;
      onTime();
      return;
    }
    let n = S.index - 1;
    if (n < 0) n = S.repeat === 'list' ? S.queue.length - 1 : 0;
    playIndex(n);
  }

  function onEnded() {
    if (!S.queue.length) return;
    if (S.repeat === 'one') {
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    const n = nextIndex(true);
    if (n < 0 || (!S.shuffle && n === 0 && S.index === S.queue.length - 1 && S.repeat === 'off')) {
      setPlaying(false);
      return;
    }
    playIndex(n);
  }

  function onAudioError() {
    if (!S.item) return;
    if (!S.triedStream && S.media && S.media.urls && S.media.urls.stream) {
      S.triedStream = true;
      const u = new URL(S.media.urls.stream, location.origin);
      u.searchParams.set('t', String(Math.floor(audio.currentTime || 0)));
      u.searchParams.set('mode', 'transcode');
      audio.src = API.mediaUrl(u.pathname + u.search);
      audio.play().catch(() => setPlaying(false));
      return;
    }
    UI.toast('音频加载失败，可能是格式不受浏览器支持');
    setPlaying(false);
  }

  function toggle() {
    if (!S.item) return;
    if (audio.paused) audio.play().catch(() => UI.toast('播放失败'));
    else audio.pause();
  }

  function playIndex(i) {
    ensure();
    if (i === S.index && audio && audio.src) {
      if (audio.paused) audio.play().catch(() => {});
      return;
    }
    loadIndex(i, true);
  }

  function likeCurrent() {
    if (!S.item) return;
    const key = 'mn.music.liked';
    let list = [];
    try { list = JSON.parse(localStorage.getItem(key) || '[]'); } catch { list = []; }
    const id = S.item.id;
    const at = list.indexOf(id);
    if (at >= 0) list.splice(at, 1);
    else list.unshift(id);
    try { localStorage.setItem(key, JSON.stringify(list.slice(0, 500))); } catch { /* ignore */ }
    const btn = root.querySelector('[data-act="like"]');
    if (btn) {
      btn.classList.toggle('active', at < 0);
      btn.innerHTML = icon(at < 0 ? 'heartFill' : 'heart');
    }
    UI.toast(at < 0 ? '已收藏' : '已取消收藏');
  }

  async function refreshLyric() {
    if (!S.item) return;
    els.lyricSource.textContent = '匹配中…';
    try {
      const r = await API.lyrics(S.item.id, true);
      renderLyrics(r);
      if (r && r.ok) UI.toast('歌词已更新：' + sourceLabel(r.source));
      else UI.toast('没有找到匹配歌词');
    } catch (e) {
      UI.toast('歌词匹配失败：' + e.message);
      els.lyricSource.textContent = '';
    }
  }

  function open() {
    ensure();
    S.open = true;
    root.hidden = false;
    document.body.classList.add('music-open');
    setTimeout(() => els.progress && onTime(), 30);
    if (mini) mini.hidden = true;
  }

  function close() {
    if (!root) return;
    S.open = false;
    root.hidden = true;
    toggleQueue(false);
    document.body.classList.remove('music-open');
    if (S.item) showMini();
  }

  function ensureMini() {
    if (mini) return;
    mini = document.createElement('div');
    mini.id = 'music-mini';
    mini.className = 'music-mini';
    mini.hidden = true;
    mini.innerHTML = `<img id="music-mini-cover" alt="">
      <div class="music-mini-info"><div class="music-mini-title" id="music-mini-title"></div><div class="music-mini-sub" id="music-mini-sub"></div></div>
      <button class="music-mini-btn" data-mini="toggle">${icon('play')}</button>
      <button class="music-mini-btn close" data-mini="close">${icon('close')}</button>`;
    document.body.appendChild(mini);
    mini.addEventListener('click', (e) => {
      const b = e.target.closest('[data-mini]');
      if (b && b.dataset.mini === 'toggle') {
        e.stopPropagation();
        if (audio.paused) audio.play().catch(() => {});
        else audio.pause();
        return;
      }
      if (b && b.dataset.mini === 'close') {
        e.stopPropagation();
        closeMini(true);
        return;
      }
      open();
    });
  }

  function showMini() {
    ensureMini();
    updateMini();
    mini.hidden = false;
    document.body.classList.add('music-mini-on');
  }

  function closeMini(stop) {
    if (!mini) return;
    mini.hidden = true;
    document.body.classList.remove('music-mini-on');
    if (stop) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      S.item = null;
      S.queue = [];
      S.index = -1;
      document.title = '影栖 MediaNest';
    }
  }

  function updateMini() {
    if (!mini || !S.item) return;
    const cover = coverOf(S.item, 160);
    const img = mini.querySelector('#music-mini-cover');
    if (cover) img.src = cover; else img.removeAttribute('src');
    mini.querySelector('#music-mini-title').textContent = S.item.title || '';
    mini.querySelector('#music-mini-sub').textContent = S.item.artist || S.item.album || '';
    mini.classList.toggle('is-playing', !!(audio && !audio.paused));
    const btn = mini.querySelector('[data-mini="toggle"]');
    if (btn) btn.innerHTML = icon(audio && !audio.paused ? 'pause' : 'play');
  }

  function likedList() {
    try {
      const list = JSON.parse(localStorage.getItem('mn.music.liked') || '[]');
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  }

  function renderLike(item) {
    const btn = root && root.querySelector('[data-act="like"]');
    if (!btn) return;
    const on = !!(item && likedList().includes(item.id));
    btn.classList.toggle('active', on);
    btn.innerHTML = icon(on ? 'heartFill' : 'heart');
  }

  function play(items, index, opts) {
    ensure();
    const list = (Array.isArray(items) ? items : [items]).filter((x) => x && x.id);
    if (!list.length) return;
    S.queue = list.slice();
    const start = Math.max(0, Math.min(list.length - 1, Number(index) || 0));
    S.index = start;
    open();
    const item = S.queue[start];
    if (opts && opts.same && audio && !audio.paused && S.item && S.item.id === item.id) return;
    loadIndex(start, true);
    ensureMini();
  }

  async function openItem(id) {
    ensure();
    try {
      const d = await API.item(id);
      const item = d && d.item;
      if (!item) return;
      if (item.type !== 'track') return;
      let queue = [item];
      let index = 0;
      if (item.parentId) {
        const ch = await API.children(item.parentId, { limit: 500 }).catch(() => null);
        const list = (ch && (ch.items || ch)) || [];
        if (Array.isArray(list) && list.length) {
          queue = list;
          const at = list.findIndex((x) => x.id === item.id);
          index = at >= 0 ? at : 0;
        }
      }
      play(queue, index);
    } catch (e) {
      UI.toast('无法打开音乐：' + e.message);
    }
  }

  window.MusicPlayer = {
    play,
    openItem,
    toggle,
    close,
    open,
    isOpen() { return !!(root && !root.hidden); },
    get item() { return S.item; },
    get audio() { return audio; },
  };
})();