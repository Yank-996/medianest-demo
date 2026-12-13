/* 影栖 MediaNest — 播放器（直连 Range / ffmpeg 实时转码流 / 快进 / 下一集 / 选集 / 字幕） */
(function () {
  'use strict';

  function el(html) {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  const SUB_STYLE_KEY = 'mn.substyle.v1';
  const SUB_PICK_KEY = 'mn.subpick.v1.';
  const AUDIO_PICK_KEY = 'mn.audiopick.v1.';
  const isMobileViewport = () => {
    try {
      return window.matchMedia('(max-width: 760px)').matches
        || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
    } catch { return false; }
  };
  const defaultSubStyle = () => ({ size: isMobileViewport() ? 17 : 30, color: '#ffffff', bgAlpha: 0, bottom: 120 });
  const DEFAULT_SUB_STYLE = defaultSubStyle();

  class MediaPlayer {
    constructor() {
      this.root = document.getElementById('player-root');
      this.open = false;
      this.info = null;
      this.mode = 'direct';
      this.base = 0;          // 转码流的起始偏移（秒）
      this.duration = 0;
      this.dragging = false;
      this.hideTimer = null;
      this.saveTimer = null;
      this.nextTimer = null;
      this.currentSub = -1;
      this.currentAudio = -1;
      this.audioIndex = null;
      this.audioExplicit = false;
      this._subSeq = 0;
      this._subTrack = null;
      this._subBlobUrl = null;
      this._subTextCache = new Map();
      this._subSyncTimer = null;
      this._subSyncRaf = 0;
      this.lastSaved = 0;
      this._errorAt = null;
      this._errorSuppressed = false;
      this._playErrorActive = false;
      this.closing = false;
      this.rate = 1;
      this.quality = null;
      this.qualities = [];
      this.loop = false;
      this.ratio = 'auto';
      this.queue = [];
      this.queueIndex = -1;
      this.subStyle = this.loadSubStyle();
      this.requestSeq = 0;
      this.saveChain = Promise.resolve();
      this._seekPointerActive = false;
      this.onKey = this.onKey.bind(this);
    }

    // ---------- 字幕样式 ----------

    loadSubStyle() {
      const s = Object.assign({}, defaultSubStyle());
      try {
        const saved = JSON.parse(localStorage.getItem(SUB_STYLE_KEY) || '{}') || {};
        if (Number.isFinite(Number(saved.size))) s.size = Math.max(14, Math.min(52, Math.round(Number(saved.size))));
        if (/^#[0-9a-f]{6}$/i.test(String(saved.color || ''))) s.color = String(saved.color).toLowerCase();
        if (Number.isFinite(Number(saved.bgAlpha))) s.bgAlpha = Math.max(0, Math.min(100, Math.round(Number(saved.bgAlpha))));
        if (Number.isFinite(Number(saved.bottom))) s.bottom = Math.max(40, Math.min(320, Math.round(Number(saved.bottom))));
      } catch {}
      return s;
    }

    saveSubStyle() {
      try { localStorage.setItem(SUB_STYLE_KEY, JSON.stringify(this.subStyle)); } catch {}
    }

    applySubStyle() {
      if (!this.root) return;
      const s = this.subStyle || DEFAULT_SUB_STYLE;
      this.root.style.setProperty('--sub-size', String(s.size));
      this.root.style.setProperty('--sub-color', s.color);
      this.root.style.setProperty('--sub-bg-alpha', String((s.bgAlpha || 0) / 100));
      this.root.style.setProperty('--sub-bottom', s.bottom + 'px');
    }

    syncSubStyleControls(box) {
      if (!box) return;
      const s = this.subStyle || DEFAULT_SUB_STYLE;
      const set = (key, value) => {
        const input = box.querySelector('[data-substyle="' + key + '"]');
        if (input) input.value = String(value);
        const out = box.querySelector('[data-substyle-out="' + key + '"]');
        if (out) {
          out.textContent = key === 'size' ? value + ' px'
            : key === 'bottom' ? value + ' px'
            : key === 'bgAlpha' ? (value ? value + '%' : '透明')
            : String(value).toUpperCase();
        }
      };
      set('size', s.size);
      set('color', s.color);
      set('bgAlpha', s.bgAlpha);
      set('bottom', s.bottom);
    }

    bindSubStyleControls(box) {
      if (!box) return;
      const update = (key, raw) => {
        let v = Number(raw);
        if (key === 'size' || key === 'bgAlpha' || key === 'bottom') v = Math.round(v);
        this.subStyle[key] = key === 'color' ? String(raw) : v;
        this.applySubStyle();
        this.saveSubStyle();
        this.syncSubStyleControls(box);
      };
      box.querySelectorAll('[data-substyle]').forEach((input) => {
        input.addEventListener('input', () => update(input.dataset.substyle, input.value));
      });
      const reset = box.querySelector('[data-substyle-reset]');
      if (reset) reset.onclick = () => {
        this.subStyle = Object.assign({}, defaultSubStyle());
        this.applySubStyle();
        this.saveSubStyle();
        this.syncSubStyleControls(box);
        UI.toast('字幕样式已恢复默认');
      };
    }

    // ---------- 打开 / 关闭 ----------

    setQueue(list, currentId) {
      this.queue = Array.isArray(list)
        ? list.filter((x) => x && x.id).map((x) => ({ id: x.id, title: x.title || '', thumb: x.thumb || '' }))
        : [];
      const idx = this.queue.findIndex((x) => String(x.id) === String(currentId));
      this.queueIndex = idx >= 0 ? idx : (this.queue.length ? 0 : -1);
    }

    queueNext() {
      if (!this.queue.length) return null;
      const idx = this.queueIndex + 1;
      if (idx < 0 || idx >= this.queue.length) return null;
      return { index: idx, ...this.queue[idx] };
    }

    hasNext() {
      if (this.queue.length) return !!this.queueNext();
      return !!(this.info && this.info.next);
    }

    async openItem(itemId, opts) {
      opts = opts || {};
      const seq = ++this.requestSeq;
      this.setQueue(opts.queue, itemId);
      this.rate = 1;
      this.loop = false;
      this.ratio = 'auto';
      this.currentSub = -1;
      this.currentAudio = -1;
      this.audioIndex = null;
      this.audioExplicit = false;
      this._subSeq++;
      this._subTrack = null;
      if (this._subBlobUrl) { try { URL.revokeObjectURL(this._subBlobUrl); } catch {} }
      this._subBlobUrl = null;
      this.lastSaved = 0;
      this._errorAt = null;
      this._errorSuppressed = false;
      this._playErrorActive = false;
      if (!this.open) {
        this.root.hidden = false;
        this.open = true;
        document.body.style.overflow = 'hidden';
        document.addEventListener('keydown', this.onKey);
      }
      this.root.innerHTML = '<div class="player-stage"><div class="spinner"></div></div>';
      this.root.classList.remove('hide-ui');
      this.version = opts.version || '';
      try {
        const info = await API.media(itemId, { version: this.version });
        if (seq !== this.requestSeq || !this.open) return;
        if (!info || !info.item) throw new Error('无法获取播放信息');
        this.info = info;
        this.qualities = Array.isArray(info.qualities) && info.qualities.length
          ? info.qualities
          : [{ key: 'direct', label: '媒体源直接传输', mode: 'direct' }];
        this.quality = this.pickInitialQuality(info);
        this.mode = this.quality && this.quality.mode === 'direct' ? 'direct' : 'transcode';
        this.build();
        this.prepareAudioChoice();
        this.prepareSubtitleChoice();
        const resume = opts.resume !== false && info.progress && info.progress.position > 20 && !info.progress.played
          ? Math.max(0, info.progress.position - 3) : 0;
        this.load(resume, { autoPlay: true, showResume: resume > 0 });
        if (info.autoTranscode) UI.toast('该视频编码无法直连，已自动切换转码');
        this.root.dataset.itemId = itemId;
        this.root.dataset.version = this.version;
      } catch (e) {
        if (seq !== this.requestSeq || !this.open) return;
        console.error(e);
        this.root.innerHTML = `<div class="player-stage"><div class="empty">${UI.icon('info')}<div>无法播放：${UI.esc(e.message)}</div><div style="margin-top:18px"><button class="btn" onclick="Player.close()">返回</button></div></div></div>`;
        if (e.status === 401) UI.promptToken();
      }
    }

    /** 初始档位：HEVC 等浏览器解不了的编码由服务端标记 autoTranscode，直接选“自动”转码 */
    pickInitialQuality(info) {
      const direct = this.qualities.find((q) => q.key === 'direct' && q.mode === 'direct');
      if (info && info.autoTranscode) {
        const auto = this.qualities.find((q) => q.key === 'auto' && q.mode === 'transcode');
        if (auto) return auto;
        const firstTranscode = this.qualities.find((q) => q.mode === 'transcode');
        if (firstTranscode) return firstTranscode;
      }
      return direct || this.qualities[0];
    }

    build() {
      const info = this.info;
      const item = info.item;
      const audioOnly = !!info.audioOnly;
      const queueMode = this.queue.length > 1;
      const nextLabel = queueMode ? '下一个' : '下一集';
      const partSub = item.partLabel ? ' · ' + item.partLabel : '';
      const sub = (item.type === 'episode'
        ? [item.seriesTitle, 'S' + (item.season || 1) + 'E' + (item.episode || 1)].filter(Boolean).join(' · ')
        : [item.year, UI.typeLabel(item.type)].filter(Boolean).join(' · ')) + partSub;

      this.root.innerHTML = `
        <div class="player-stage" data-ratio="auto">
          <video playsinline webkit-playsinline preload="auto" x5-video-player-type="h5" controlslist="nodownload nofullscreen noremoteplayback" disablepictureinpicture></video>
          <div class="subtitle-layer" hidden><div class="subtitle-text"></div></div>
          <div class="gesture-layer" aria-hidden="true"></div>
          <div class="gesture-hud" hidden></div>
          <div class="play-error" hidden>
            <div class="pe-title"></div>
            <div class="pe-text"></div>
            <button class="btn" data-act="pick-quality">选择网络质量</button>
          </div>
          <div class="audio-stage" hidden>
            <img alt="">
            <div style="text-align:center">
              <div class="p-title" style="font-size:19px"></div>
              <div class="p-sub" style="margin-top:6px"></div>
            </div>
          </div>
          <div class="big-play" hidden><button aria-label="播放">${UI.icon('play')}</button></div>
          <div class="spinner" hidden></div>
        </div>
        <div class="player-top">
          <button class="icon-btn" data-act="back" aria-label="返回">${UI.icon('back')}</button>
          <div style="min-width:0;flex:1">
            <div class="p-title">${UI.esc(item.title)}</div>
            <div class="p-sub">${UI.esc(sub)}</div>
          </div>
          <button class="icon-btn" data-act="settings" aria-label="播放设置">${UI.icon('settings')}</button>
        </div>
        <div class="player-controls">
          <div class="seek-wrap">
            <span class="time cur">0:00</span>
            <div class="seek" role="slider" aria-label="进度">
              <div class="seek-track"><div class="seek-buffer"></div><div class="seek-fill"></div></div>
              <div class="seek-dot"></div>
              <div class="seek-tip" hidden>0:00</div>
            </div>
            <span class="time right">--:--</span>
          </div>
          <div class="ctrl-row">
            <button class="pbtn" data-act="back10" aria-label="后退10秒">${UI.icon('rewind')}</button>
            <button class="pbtn primary" data-act="toggle" aria-label="播放/暂停">${UI.icon('play')}</button>
            <button class="pbtn" data-act="fwd30" aria-label="前进30秒">${UI.icon('forward')}</button>
            <button class="pbtn" data-act="next" aria-label="${nextLabel}" ${this.hasNext() ? '' : 'disabled'}>${UI.icon('next')}</button>
            <div class="spacer"></div>
            <button class="pbtn text rate-btn" data-act="speed" aria-label="播放速度"><span class="rate-label">1×</span></button>
            <button class="pbtn text" data-act="subs">${UI.icon('subtitles')}<span>字幕</span></button>
            ${this.audioTracks.length > 1 ? `<button class="pbtn text" data-act="audio" aria-label="音轨">${UI.icon('volume')}<span>音轨</span></button>` : ''}
            ${item.type === 'episode' ? `<button class="pbtn text" data-act="eps">${UI.icon('list')}<span>选集</span></button>` : ''}
            <div class="vol-wrap">
              <button class="pbtn" data-act="mute" aria-label="静音">${UI.icon('volume')}</button>
              <div class="vol"><div class="vol-fill" style="width:100%"></div></div>
            </div>
            <button class="pbtn" data-act="fs" aria-label="全屏">${UI.icon('fullscreen')}</button>
          </div>
        </div>
        <div class="player-panel" data-panel="subs" hidden>
          <div class="panel-head">字幕 <button class="icon-btn" data-act="close-panel">${UI.icon('close')}</button></div>
          <div class="panel-body"></div>
        </div>
        <div class="player-panel" data-panel="audio" hidden>
          <div class="panel-head">音轨 <button class="icon-btn" data-act="close-panel">${UI.icon('close')}</button></div>
          <div class="panel-body"></div>
        </div>
        <div class="player-panel" data-panel="eps" hidden>
          <div class="panel-head">选集 <button class="icon-btn" data-act="close-panel">${UI.icon('close')}</button></div>
          <div class="panel-body"></div>
        </div>
        <div class="player-panel" data-panel="settings" hidden>
          <div class="panel-head">播放设置 <button class="icon-btn" data-act="close-panel">${UI.icon('close')}</button></div>
          <div class="panel-body"></div>
        </div>
        <div class="player-panel" data-panel="quality" hidden>
          <div class="panel-head">网络质量 <button class="icon-btn" data-act="close-panel">${UI.icon('close')}</button></div>
          <div class="panel-body"></div>
        </div>
        <div class="player-panel" data-panel="ratio" hidden>
          <div class="panel-head">视频比例 <button class="icon-btn" data-act="close-panel">${UI.icon('close')}</button></div>
          <div class="panel-body"></div>
        </div>
        <div class="player-panel" data-panel="info" hidden>
          <div class="panel-head">媒体信息 <button class="icon-btn" data-act="close-panel">${UI.icon('close')}</button></div>
          <div class="panel-body" style="padding:14px 16px;font-size:12.5px;line-height:2;color:#b8c2cf"></div>
        </div>
        <div class="player-panel" data-panel="speed" hidden>
          <div class="panel-head">播放速度 <button class="icon-btn" data-act="close-panel">${UI.icon('close')}</button></div>
          <div class="panel-body"></div>
        </div>
      `;
      this.video = this.root.querySelector('video');
      this.stage = this.root.querySelector('.player-stage');
      this.spinner = this.root.querySelector('.spinner');
      this.bigPlay = this.root.querySelector('.big-play');
      this.gestureLayer = this.root.querySelector('.gesture-layer');
      this.gestureHud = this.root.querySelector('.gesture-hud');
      this.playError = this.root.querySelector('.play-error');
      this.seekBar = this.root.querySelector('.seek');
      this.seekTip = this.root.querySelector('.seek-tip');
      this.fill = this.root.querySelector('.seek-fill');
      this.bufferEl = this.root.querySelector('.seek-buffer');
      this.dot = this.root.querySelector('.seek-dot');
      this.timeCur = this.root.querySelector('.time.cur');
      this.timeRight = this.root.querySelector('.time.right');
      this.rateLabel = this.root.querySelector('.rate-label');
      this.video.playbackRate = this.rate;
      this.video.loop = this.loop;
      if (this.rateLabel) this.rateLabel.textContent = this.rate + '×';
      this.applyRatio(this.ratio);
      this.applySubStyle();

      // 音量
      this.volume = 1;
      this.video.volume = 1;

      // 音频模式封面
      if (audioOnly) {
        this.video.style.display = 'none';
        const as = this.root.querySelector('.audio-stage');
        as.hidden = false;
        const img = as.querySelector('img');
        const src = API.img(item, 'poster', { w: 600 });
        if (src) img.src = src; else img.remove();
        as.querySelector('.p-title').textContent = item.title;
        as.querySelector('.p-sub').textContent = sub;
      }

      this.bindEvents();
      this.fillInfoPanel();
      document.title = item.title + ' · 影栖';
      this.setIdleTimer();
    }

    fillInfoPanel() {
      const info = this.info;
      const item = info.item;
      const body = this.root.querySelector('[data-panel="info"] .panel-body');
      if (!body) return;
      const quality = this.quality || {};
      const auto = !!(info.autoTranscode && quality.key === 'auto');
      const modeLabel = this.mode === 'direct'
        ? '直连播放（原文件，不转码）'
        : auto ? '实时转码（视频编码不兼容，已自动切换）' : '实时转码（用户手动选择的网络质量）';
      const rows = [
        ['播放方式', modeLabel],
        ['网络质量', quality.label || '媒体源直接传输'],
        ['直连探测', auto ? '不支持，已自动转码' : (info.directSupported === false ? '服务端未确认（可直接尝试，失败再选网络质量）' : '支持')],
        ['说明', info.reason || ''],
        ['容器/时长', `${info.ext || ''} ${info.duration ? '· ' + UI.fmtDuration(info.duration) : ''}`],
        ['视频编码', info.video ? `${info.video.codec} ${info.video.width || ''}x${info.video.height || ''}${info.video.fps ? ' @' + info.video.fps + 'fps' : ''}` : '—'],
        ['音频', (info.audio && info.audio.length) ? info.audio.map((a) => `${a.codec}${a.channels ? ' ' + a.channels + 'ch' : ''}${a.language ? ' (' + a.language + ')' : ''}`).join(' / ') : '—'],
        ['文件', item.path || ''],
        ['大小', item.size ? UI.fmtSize(item.size) : '—'],
      ];
      body.innerHTML = rows.map(([k, v]) => `<div style="display:flex;gap:10px;padding:6px 0;border-bottom:1px solid rgba(255,255,255,.05)"><span style="color:#7d8797;flex:0 0 76px">${UI.esc(k)}</span><span style="word-break:break-all;flex:1">${UI.esc(v)}</span></div>`).join('');
    }

    // ---------- 装载媒体 ----------

    sourceFor(t) {
      const info = this.info;
      const q = this.quality || { key: 'direct', mode: 'direct' };
      const forceAudio = this.audioExplicit && this.audioTracks.length > 1;
      if (q.mode === 'direct' && !forceAudio) return API.mediaUrl(info.urls.direct);
      const start = Math.max(0, Math.floor(t || 0));
      const u = new URL((info.urls && info.urls.stream) || info.streamUrl, location.origin);
      u.searchParams.set('t', String(start));
      u.searchParams.set('mode', 'transcode');
      if (forceAudio && this.audioTracks[this.currentAudio]) {
        u.searchParams.set('audio', String(this.audioTracks[this.currentAudio].index));
      }
      if (q.height) u.searchParams.set('height', String(q.height));
      if (q.bitrate) u.searchParams.set('bitrate', String(q.bitrate));
      return API.mediaUrl(u.pathname + u.search);
    }

    load(startAt, opts) {
      opts = opts || {};
      const info = this.info;
      const quality = this.quality || { key: 'direct', mode: 'direct' };
      this._readyDone = false;
      this._errorAt = null;
      this._errorSuppressed = false;
      this._playErrorActive = false;
      this.mode = quality.mode === 'direct' && !this.audioNeedsTranscode() ? 'direct' : 'transcode';
      this.base = this.mode === 'direct' ? 0 : Math.max(0, Math.floor(startAt || 0));
      this.duration = info.duration || 0;
      this.currentStart = startAt || 0;

      this.spinner.hidden = false;
      this.bigPlay.hidden = true;
      if (this.playError) this.playError.hidden = true;
      if (this.bufferEl) { this.bufferEl.style.left = '0'; this.bufferEl.style.width = '0'; }
      try { this.video.pause(); } catch (e) { /* ignore */ }
      this.video.src = this.sourceFor(startAt);
      this.video.loop = this.loop;
      this.video.load();
      try { this.video.playbackRate = this.rate; } catch (e) { /* ignore */ }
      if (this.currentSub >= 0) this.applySubtitle(this.currentSub);

      const onReady = () => {
        if (this._readyDone) return;
        this._readyDone = true;
        this.spinner.hidden = true;
        if (this.mode === 'direct' && Number.isFinite(this.video.duration) && this.video.duration > 0) this.duration = this.video.duration;
        if (this.mode === 'direct' && startAt > 0) {
          try { this.video.currentTime = startAt; } catch (e) { /* ignore */ }
        }
        try { this.video.playbackRate = this.rate; } catch (e) { /* ignore */ }
        this.renderTime();
        // 转码流暂停在分片 0 秒时，cue 的 start=0 可能不算 active；轻推 1ms
        // 让暂停拖到某条字幕中间时也能立即显示，而不是等按下播放才出现。
        if (this.mode === 'transcode' && this.base > 0 && this.video.currentTime === 0) {
          try { this.video.currentTime = 0.001; } catch (e) { /* ignore */ }
        }
        this.scheduleSubtitleSync(120);
        if (opts.autoPlay !== false) {
          this.video.play().catch(() => {
            this.bigPlay.hidden = false;
            this.setIcon('play');
          });
        }
      };
      this.video.oncanplay = onReady;
      this.video.onloadedmetadata = () => {
        // 直连以文件真实时长为准；流模式拿到的是分片 mp4，duration 可能是 Infinity，用服务端给出的时长
        if (this.mode === 'direct' && Number.isFinite(this.video.duration) && this.video.duration > 0) this.duration = this.video.duration;
        else if (!this.duration && Number.isFinite(this.video.duration)) this.duration = this.video.duration;
        this.renderTime();
      };
      this.video.onerror = () => {
        const err = this.video.error;
        console.warn('播放出错', err && err.code, this.mode, this.quality && this.quality.key);
        this.spinner.hidden = true;
        this.bigPlay.hidden = true;
        this.setIcon('play');
        const cur = this.currentTime();
        this._errorAt = cur > 0 ? cur : (Number.isFinite(this.currentStart) ? this.currentStart : 0);
        if (this.mode === 'direct') {
          this.showPlayError('原片无法直接播放', '当前浏览器不支持这个容器或编码。请打开“网络质量”，手动选择 1080P / 720P 等分辨率后播放。');
        } else {
          this.showPlayError('视频播放失败', '转码流读取中断或编码不受支持，请更换其它网络质量后重试。');
        }
      };

      this.startSaveTimer();
      const oldResume = this.root.querySelector('.resume-banner');
      if (oldResume) oldResume.remove();
      if (opts.showResume) {
        this.showResumeBanner(startAt);
      }
      this.scheduleSubtitleSync(180);
    }

    currentTime() {
      if (!this.video) return this.base;
      if (this.mode === 'direct') return this.video.currentTime || 0;
      return this.base + (this.video.currentTime || 0);
    }

    seek(t) {
      t = Math.max(0, Math.min(this.duration ? this.duration - 1 : 1e9, t));
      if (this.mode === 'direct') {
        try { this.video.currentTime = t; } catch (e) { /* ignore */ }
        this.renderTime();
        this.scheduleSubtitleSync(80);
        return;
      }
      const wasPaused = this.video.paused;
      this.load(t, { autoPlay: !wasPaused });
      this.renderTime();
      this.scheduleSubtitleSync(180);
      UI.toast('跳转到 ' + UI.fmtDuration(t));
    }

    // ---------- 控件 ----------

    bindEvents() {
      const r = this.root;
      r.querySelector('[data-act="back"]').onclick = () => this.close();
      r.querySelector('[data-act="toggle"]').onclick = () => this.toggle();
      r.querySelector('.big-play button').onclick = () => this.toggle();
      r.querySelector('[data-act="back10"]').onclick = () => this.seek(this.currentTime() - 10);
      r.querySelector('[data-act="fwd30"]').onclick = () => this.seek(this.currentTime() + 30);
      const nextBtn = r.querySelector('[data-act="next"]');
      if (nextBtn) nextBtn.onclick = () => this.goNext();
      r.querySelector('[data-act="subs"]').onclick = () => this.openPanel('subs');
      const audioBtn = r.querySelector('[data-act="audio"]');
      if (audioBtn) audioBtn.onclick = () => this.openPanel('audio');
      r.querySelector('[data-act="speed"]').onclick = () => this.openPanel('speed');
      r.querySelector('[data-act="settings"]').onclick = () => this.openPanel('settings');
      r.querySelector('[data-act="pick-quality"]').onclick = () => this.openPanel('quality');
      const epsBtn = r.querySelector('[data-act="eps"]');
      if (epsBtn) epsBtn.onclick = () => this.openPanel('eps');
      r.querySelectorAll('[data-act="close-panel"]').forEach((b) => { b.onclick = () => this.closePanels(); });
      r.querySelector('[data-act="fs"]').onclick = () => this.toggleFullscreen();
      r.querySelector('[data-act="mute"]').onclick = () => this.toggleMute();

      const vol = r.querySelector('.vol');
      if (vol) {
        const setVol = (e) => {
          const rect = vol.getBoundingClientRect();
          const v = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          this.video.volume = v;
          this.volume = v;
          this.video.muted = v === 0;
          r.querySelector('.vol-fill').style.width = (v * 100) + '%';
          r.querySelector('[data-act="mute"]').innerHTML = UI.icon(v === 0 ? 'mute' : 'volume');
        };
        vol.addEventListener('pointerdown', (e) => { vol.setPointerCapture(e.pointerId); setVol(e); });
        vol.addEventListener('pointermove', (e) => { if (e.buttons) setVol(e); });
      }

      // 进度条拖动（Pointer 为主，保留触摸回退，安卓 WebView 也能拖动）
      const pos = (clientX) => {
        const rect = this.seekBar.getBoundingClientRect();
        return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      };
      const preview = (p) => {
        this.fill.style.width = (p * 100) + '%';
        this.dot.style.left = (p * 100) + '%';
        const t = this.duration ? p * this.duration : 0;
        this.timeCur.textContent = UI.fmtDuration(t);
        if (this.seekTip) {
          this.seekTip.textContent = UI.fmtDuration(t);
          this.seekTip.hidden = false;
        }
      };
      const startAt = (clientX) => {
        this.dragging = true;
        this._seekX = clientX;
        this.seekBar.classList.add('dragging');
        preview(pos(clientX));
      };
      const moveAt = (clientX) => {
        if (!this.dragging) return;
        this._seekX = clientX;
        preview(pos(clientX));
      };
      const finishAt = (clientX) => {
        if (!this.dragging) return;
        this.dragging = false;
        this._seekPointerActive = false;
        this.seekBar.classList.remove('dragging');
        if (this.seekTip) this.seekTip.hidden = true;
        const p = pos(clientX == null ? this._seekX : clientX);
        if (this.duration) this.seek(p * this.duration);
      };
      this.seekBar.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        this._seekPointerActive = true;
        try { this.seekBar.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件/部分安卓无捕获，继续用 pointermove */ }
        if (e.cancelable) e.preventDefault();
        startAt(e.clientX);
      });
      this.seekBar.addEventListener('pointermove', (e) => {
        if (!this._seekPointerActive || !this.dragging) return;
        if (e.cancelable) e.preventDefault();
        moveAt(e.clientX);
      });
      this.seekBar.addEventListener('pointerup', (e) => {
        if (!this._seekPointerActive) return;
        finishAt(e.clientX);
      });
      this.seekBar.addEventListener('pointercancel', () => {
        this.dragging = false;
        this._seekPointerActive = false;
        this.seekBar.classList.remove('dragging');
        if (this.seekTip) this.seekTip.hidden = true;
      });
      this.seekBar.addEventListener('touchstart', (e) => {
        if (this._seekPointerActive || !e.touches[0]) return;
        if (e.cancelable) e.preventDefault();
        startAt(e.touches[0].clientX);
      }, { passive: false });
      this.seekBar.addEventListener('touchmove', (e) => {
        if (!e.touches[0]) return;
        if (e.cancelable) e.preventDefault();
        moveAt(e.touches[0].clientX);
      }, { passive: false });
      this.seekBar.addEventListener('touchend', (e) => {
        const t = e.changedTouches[0];
        finishAt(t ? t.clientX : this._seekX);
      }, { passive: false });
      this.seekBar.addEventListener('touchcancel', () => {
        this.dragging = false;
        this.seekBar.classList.remove('dragging');
        if (this.seekTip) this.seekTip.hidden = true;
      });

      // 自动隐藏控件
      this.stage.addEventListener('pointermove', () => this.showUI());
      this.stage.addEventListener('pointerdown', () => {
        if (!this.dragging) this.toggleUI();
      });
      this.video.addEventListener('play', () => { this.setIcon('pause'); this.bigPlay.hidden = true; this.setIdleTimer(); this.startSaveTimer(); });
      this.video.addEventListener('pause', () => { this.setIcon('play'); this.bigPlay.hidden = false; this.saveProgress(); this.showUI(); this.scheduleSubtitleSync(60); });
      this.video.addEventListener('timeupdate', () => { if (!this.dragging) this.renderTime(); this.syncSubtitleNow(); });
      this.video.addEventListener('seeked', () => this.scheduleSubtitleSync(60));
      this.video.addEventListener('progress', () => this.renderBuffer());
      this.video.addEventListener('waiting', () => { this.spinner.hidden = false; });
      this.video.addEventListener('playing', () => { this.spinner.hidden = true; this.scheduleSubtitleSync(60); });
      this.video.addEventListener('ended', () => this.onEnded());
      this.video.addEventListener('error', () => { this.spinner.hidden = true; });
      this.bindGestures();
    }

    // ---------- 触屏手势 / 倍速 ----------

    showGesture(text, sub) {
      if (!this.gestureHud) return;
      this.gestureHud.innerHTML = `<b>${UI.esc(text)}</b>${sub ? `<span>${UI.esc(sub)}</span>` : ''}`;
      this.gestureHud.hidden = false;
      clearTimeout(this._hudTimer);
    }

    hideGesture(delay) {
      clearTimeout(this._hudTimer);
      this._hudTimer = setTimeout(() => { if (this.gestureHud) this.gestureHud.hidden = true; }, delay == null ? 700 : delay);
    }

    setRate(rate) {
      rate = Number(rate);
      if (!Number.isFinite(rate) || rate <= 0) rate = 1;
      this.rate = Math.max(0.25, Math.min(3, rate));
      if (this.video) { try { this.video.playbackRate = this.rate; } catch (e) { /* ignore */ } }
      if (this.rateLabel) this.rateLabel.textContent = this.rate + '×';
      const body = this.root.querySelector('[data-panel="speed"] .panel-body');
      if (body) body.querySelectorAll('[data-rate]').forEach((row) => row.classList.toggle('on', Number(row.dataset.rate) === this.rate));
      this.refreshSettings();
    }

    renderSpeedPanel(body) {
      const speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
      body.innerHTML = speeds.map((r) => `<div class="panel-ep ${r === this.rate ? 'on' : ''}" data-rate="${r}"><div style="min-width:0"><div class="t">${r}×</div><div class="s">${r === 1 ? '正常速度' : r < 1 ? '慢速播放' : '快速播放'}</div></div></div>`).join('');
      body.querySelectorAll('[data-rate]').forEach((row) => {
        row.onclick = () => {
          this.setRate(Number(row.dataset.rate));
          UI.toast('播放速度 ' + this.rate + '×');
        };
      });
    }

    bindGestures() {
      const layer = this.gestureLayer;
      if (!layer) return;
      let startX = 0, startY = 0, startAt = 0, swipe = 0, active = false, moved = false, longPress = false, timer = null;
      let tapTimer = null, lastTapAt = 0, lastTapX = 0, lastTapY = 0;
      const width = () => Math.max(1, this.stage.clientWidth);
      const isCenter = (clientX, clientY) => {
        const rect = this.stage.getBoundingClientRect();
        const rx = (clientX - rect.left) / Math.max(1, rect.width);
        const ry = (clientY - rect.top) / Math.max(1, rect.height);
        return rx > 0.32 && rx < 0.68 && ry > 0.25 && ry < 0.75;
      };
      const clearTap = () => { if (tapTimer) { clearTimeout(tapTimer); tapTimer = null; } };
      const singleTap = (x, y) => {
        if (!this.open || this.root.hidden) return;
        if (isCenter(x, y)) this.toggle();
        else this.toggleUI();
      };
      const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
      const restoreRate = () => {
        if (!longPress) return;
        longPress = false;
        if (this.video) { try { this.video.playbackRate = this.rate; } catch (e) { /* ignore */ } }
      };
      layer.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (this._gesturePointer) return;
        e.preventDefault();
        e.stopPropagation();
        this._gesturePointer = e.pointerId;
        active = true; moved = false; longPress = false; swipe = 0;
        startX = e.clientX; startY = e.clientY; startAt = Date.now();
        try { layer.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        if (e.clientX > width() * 0.55) {
          timer = setTimeout(() => {
            timer = null;
            if (!active || moved) return;
            longPress = true;
            if (this.video) {
              try { this.video.playbackRate = 1.5; } catch (err) { /* ignore */ }
              if (this.video.paused) this.video.play().catch(() => {});
            }
          }, 520);
        }
      });
      layer.addEventListener('pointermove', (e) => {
        if (!active || e.pointerId !== this._gesturePointer) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
          moved = true;
          clearTimer();
          clearTap();
          if (longPress) { restoreRate(); this.hideGesture(200); }
          if (Math.abs(dx) > Math.abs(dy) * 1.2) {
            swipe = Math.round((dx / width()) * 60);
            if (Math.abs(swipe) >= 1) {
              const label = (swipe > 0 ? '快进 ' : '快退 ') + UI.fmtDuration(Math.abs(swipe));
              this.showGesture(label, '松开屏幕跳转');
            }
          }
        }
      });
      const end = (e) => {
        if (!active || (e.pointerId != null && e.pointerId !== this._gesturePointer)) return;
        active = false;
        clearTimer();
        const wasLong = longPress;
        restoreRate();
        if (wasLong) {
          this.hideGesture(850);
        } else if (Math.abs(swipe) >= 1) {
          const target = this.currentTime() + swipe;
          this.seek(target);
          this.showGesture((swipe > 0 ? '快进 ' : '快退 ') + UI.fmtDuration(Math.abs(swipe)), '已跳转');
          this.hideGesture(850);
        } else if (!moved && Date.now() - startAt < 400) {
          const now = Date.now();
          if (lastTapAt && now - lastTapAt < 300 && Math.abs(e.clientX - lastTapX) < 64 && Math.abs(e.clientY - lastTapY) < 64) {
            clearTap();
            lastTapAt = 0; lastTapX = 0; lastTapY = 0;
            this.toggleFullscreen();
          } else {
            lastTapAt = now; lastTapX = e.clientX; lastTapY = e.clientY;
            clearTap();
            const x = e.clientX, y = e.clientY;
            tapTimer = setTimeout(() => {
              tapTimer = null;
              lastTapAt = 0; lastTapX = 0; lastTapY = 0;
              singleTap(x, y);
            }, 280);
          }
        }
        swipe = 0;
        this._gesturePointer = null;
        if (this.video) { try { this.video.playbackRate = this.rate; } catch (err) { /* ignore */ } }
      };
      layer.addEventListener('pointerup', end);
      layer.addEventListener('pointercancel', () => {
        active = false;
        clearTimer();
        clearTap();
        restoreRate();
        swipe = 0;
        this._gesturePointer = null;
        this.hideGesture(200);
      });
    }

    showPlayError(title, detail) {
      if (!this.playError) return;
      const t = this.playError.querySelector('.pe-title');
      const d = this.playError.querySelector('.pe-text');
      if (t) t.textContent = title;
      if (d) d.textContent = detail;
      this.playError.hidden = false;
      this._playErrorActive = true;
      this.bigPlay.hidden = true;
      this.showUI();
    }

    ratioLabel(key) {
      return ({ auto: '自动', '16:9': '16:9', '4:3': '4:3', fill: '填充' })[key || this.ratio] || '自动';
    }

    applyRatio(key) {
      this.ratio = key || 'auto';
      if (this.stage) this.stage.dataset.ratio = this.ratio;
    }

    setRatio(key) {
      if (!['auto', '16:9', '4:3', 'fill'].includes(key)) key = 'auto';
      this.applyRatio(key);
      this.closePanels();
      this.refreshSettings();
      UI.toast('视频比例：' + this.ratioLabel(key));
    }

    setLoop(on) {
      this.loop = !!on;
      if (this.video) this.video.loop = this.loop;
      this.refreshSettings();
      UI.toast('循环播放：' + (this.loop ? '开' : '关'));
    }

    qualityLabel() {
      const label = (this.quality && this.quality.label) || '媒体源直接传输';
      return this.audioNeedsTranscode() ? label + ' · 音轨转码' : label;
    }

    currentAudioLabel() {
      const list = this.audioTracks;
      if (!list.length) return '—';
      return this.audioTrackLabel(list[this.currentAudio] || list[0], Math.max(0, this.currentAudio));
    }

    renderSettingsPanel(body) {
      const rows = [
        { key: 'ratio', label: '视频比例', value: this.ratioLabel(), panel: 'ratio' },
        { key: 'quality', label: '网络质量', value: this.qualityLabel(), panel: 'quality' },
        { key: 'audio', label: '音轨', value: this.currentAudioLabel(), panel: 'audio', show: this.audioTracks.length > 1 },
        { key: 'loop', label: '循环播放', value: this.loop ? '开' : '关' },
        { key: 'speed', label: '播放倍速', value: this.rate === 1 ? '正常' : this.rate + '×', panel: 'speed' },
        { key: 'info', label: '媒体信息', value: '', panel: 'info' },
      ].filter((r) => r.show !== false);
      body.innerHTML = rows.map((r) => `<div class="setting-row" data-setting="${r.key}"${r.panel ? ` data-panel="${r.panel}"` : ''}>
        <span class="sl">${UI.esc(r.label)}</span>
        <span class="sv">${UI.esc(r.value)}</span>
        ${r.panel ? `<span class="chev">${UI.icon('chevronRight')}</span>` : ''}
      </div>`).join('');
      body.querySelectorAll('[data-setting]').forEach((row) => {
        row.onclick = () => {
          const key = row.dataset.setting;
          if (key === 'loop') this.setLoop(!this.loop);
          else if (row.dataset.panel) this.openPanel(row.dataset.panel);
        };
      });
    }

    refreshSettings() {
      const body = this.root.querySelector('[data-panel="settings"] .panel-body');
      if (!body || this.root.querySelector('[data-panel="settings"]').hidden) return;
      const set = (key, value) => {
        const row = body.querySelector(`[data-setting="${key}"] .sv`);
        if (row) row.textContent = value;
      };
      set('ratio', this.ratioLabel());
      set('quality', this.qualityLabel());
      set('audio', this.currentAudioLabel());
      set('loop', this.loop ? '开' : '关');
      set('speed', this.rate === 1 ? '正常' : this.rate + '×');
    }

    renderQualityPanel(body) {
      const list = this.qualities && this.qualities.length
        ? this.qualities
        : [{ key: 'direct', label: '媒体源直接传输', mode: 'direct' }];
      body.innerHTML = list.map((q) => `<div class="quality-row ${this.quality && this.quality.key === q.key ? 'on' : ''}" data-quality="${UI.esc(q.key)}">
        <span>${UI.esc(q.label)}</span><span class="qcheck">${this.quality && this.quality.key === q.key ? UI.icon('check') : ''}</span>
      </div>`).join('') + '<div class="quality-note">默认原文件直连，不转码；选择其它清晰度后才会启动服务端转码。</div>';
      body.querySelectorAll('[data-quality]').forEach((row) => {
        row.onclick = () => this.selectQuality(row.dataset.quality);
      });
    }

    renderRatioPanel(body) {
      const opts = [['auto', '自动'], ['16:9', '16:9'], ['4:3', '4:3'], ['fill', '填充']];
      body.innerHTML = opts.map(([key, label]) => `<div class="quality-row ${this.ratio === key ? 'on' : ''}" data-ratio="${key}">
        <span>${label}</span><span class="qcheck">${this.ratio === key ? UI.icon('check') : ''}</span>
      </div>`).join('') + '<div class="quality-note">自动保持原始比例，16:9/4:3 强制画面比例，填充铺满屏幕。</div>';
      body.querySelectorAll('[data-ratio]').forEach((row) => {
        row.onclick = () => this.setRatio(row.dataset.ratio);
      });
    }

    selectQuality(key) {
      const q = (this.qualities || []).find((x) => x.key === key);
      if (!q) return;
      const same = this.quality && this.quality.key === q.key;
      const wasPaused = !this.video || this.video.paused;
      const hadError = this._playErrorActive || this._errorAt != null;
      const live = this.currentTime();
      const t = hadError
        ? (this._errorAt != null ? this._errorAt : live)
        : (this.mode === 'direct' && !this._readyDone ? (this.currentStart || 0) : live);
      this.closePanels();
      if (same) {
        if (hadError) this.load(t, { autoPlay: true });
        return;
      }
      this.quality = q;
      this.mode = q.mode === 'direct' && !this.audioNeedsTranscode() ? 'direct' : 'transcode';
      this.fillInfoPanel();
      this.load(t, { autoPlay: hadError ? true : !wasPaused });
      UI.toast('网络质量：' + q.label);
    }

    setIcon(name) {
      const btn = this.root.querySelector('[data-act="toggle"]');
      if (btn) btn.innerHTML = UI.icon(name);
    }

    toggle() {
      if (!this.video) return;
      if (this.video.paused) {
        this.video.play().catch(() => {});
      } else {
        this.video.pause();
      }
      this.showUI();
    }

    toggleMute() {
      this.video.muted = !this.video.muted;
      this.root.querySelector('[data-act="mute"]').innerHTML = UI.icon(this.video.muted ? 'mute' : 'volume');
    }

    async toggleFullscreen() {
      await UI.toggleFullscreen(this.root);
      this.showUI();
    }

    renderTime() {
      if (!this.video) return;
      const cur = this.currentTime();
      const dur = this.duration || (Number.isFinite(this.video.duration) ? this.video.duration : 0);
      this.timeCur.textContent = UI.fmtDuration(cur);
      this.timeRight.textContent = dur ? UI.fmtDuration(dur) : '--:--';
      const p = dur ? Math.max(0, Math.min(1, cur / dur)) : 0;
      this.fill.style.width = (p * 100) + '%';
      this.dot.style.left = (p * 100) + '%';
      this.seekBar.setAttribute('aria-valuenow', String(Math.round(cur)));
      this.seekBar.setAttribute('aria-valuemax', String(Math.round(dur)));
    }

    renderBuffer() {
      if (!this.video) return;
      try {
        const b = this.video.buffered;
        if (!b.length) return;
        const end = b.end(b.length - 1);
        const dur = this.duration || (Number.isFinite(this.video.duration) ? this.video.duration : 0);
        if (!dur) return;
        // 转码流从 ?t= 重新开流，buffered 是相对分片时间；换算回整部影片时间轴
        const start = this.mode === 'direct' ? 0 : this.base;
        const left = Math.min(1, start / dur);
        const right = Math.min(1, (start + end) / dur);
        this.bufferEl.style.left = (left * 100) + '%';
        this.bufferEl.style.width = (Math.max(0, right - left) * 100) + '%';
      } catch (e) { /* ignore */ }
    }

    showUI() {
      this.root.classList.remove('hide-ui');
      this.setIdleTimer();
    }

    setIdleTimer() {
      clearTimeout(this.hideTimer);
      if (!this.video || this.video.paused) return;
      this.hideTimer = setTimeout(() => {
        if (this.video && !this.video.paused && !this.dragging && this.root.querySelector('.player-panel:not([hidden])') === null) {
          this.root.classList.add('hide-ui');
        }
      }, 3200);
    }

    toggleUI() {
      if (this.root.classList.contains('hide-ui')) this.showUI();
      else this.root.classList.add('hide-ui');
    }

    key(e) {
      return e;
    }

    onKey(e) {
      if (!this.open) return;
      if (e.target && /input|textarea|select/i.test(e.target.tagName)) return;
      const k = e.key;
      if (k === 'Escape') {
        const panel = this.root.querySelector('.player-panel:not([hidden])');
        if (panel) { e.preventDefault(); this.closePanels(); return; }
        if (UI.isFullscreen() || this.root.classList.contains('mn-pseudo-fullscreen')) this.toggleFullscreen(); else this.close();
      }
      else if (k === ' ' || k === 'Enter') { e.preventDefault(); this.toggle(); }
      else if (k === 'ArrowLeft') { e.preventDefault(); this.seek(this.currentTime() - 10); }
      else if (k === 'ArrowRight') { e.preventDefault(); this.seek(this.currentTime() + 10); }
      else if (k === 'f' || k === 'F') this.toggleFullscreen();
      else if (k === 'm' || k === 'M') this.toggleMute();
      else if (k === 'n' || k === 'N') this.goNext();
    }

    // ---------- 进度保存 ----------

    startSaveTimer() {
      clearInterval(this.saveTimer);
      this.saveTimer = setInterval(() => {
        if (this.video && !this.video.paused) this.saveProgress();
      }, 10000);
    }

    async saveProgress(played, opts = {}) {
      if (!this.info || !this.info.item) return;
      const cur = this.currentTime();
      const dur = this.duration || (this.info.duration || 0);
      if (!played && cur < 5) return;
      if (!played && Math.abs(cur - this.lastSaved) < 3) return;
      this.lastSaved = cur;
      const body = { itemId: this.info.item.id, position: cur, duration: dur, played: !!played, at: Date.now() };
      const send = () => {
        if (opts.beacon && navigator.sendBeacon) {
          try {
            const blob = new Blob([JSON.stringify(body)], { type: 'text/plain;charset=UTF-8' });
            if (navigator.sendBeacon(API.withToken('/api/progress'), blob)) return;
          } catch { /* 回退到普通请求 */ }
        }
        return API.progress(body, { keepalive: !!opts.keepalive });
      };
      // 串行发送，避免定时保存与暂停/关闭/下一集同时到达时旧进度覆盖新进度
      const p = this.saveChain.then(send, send).catch(() => {});
      this.saveChain = p;
      return p;
    }

    // ---------- 下一集 / 选集 ----------

    goNext() {
      if (this.queue.length) {
        const q = this.queueNext();
        if (!q) { UI.toast('已播完所选视频'); return; }
        this.loadNext(q.id);
        return;
      }
      const next = this.info && this.info.next;
      if (!next) { UI.toast('已经是最后一集了'); return; }
      this.loadNext(next.id);
    }

    async loadNext(id) {
      await this.saveProgress();
      if (this.queue.length) {
        const idx = this.queue.findIndex((x) => String(x.id) === String(id));
        if (idx >= 0) this.queueIndex = idx;
        else { this.queue = []; this.queueIndex = -1; }
      }
      const seq = ++this.requestSeq;
      try {
        const keepQuality = this.quality ? this.quality.key : 'direct';
        const info = await API.media(id);
        if (seq !== this.requestSeq || !this.open) return;
        this.info = info;
        this.qualities = Array.isArray(info.qualities) && info.qualities.length
          ? info.qualities
          : [{ key: 'direct', label: '媒体源直接传输', mode: 'direct' }];
        this.quality = this.qualities.find((q) => q.key === keepQuality) || this.qualities[0];
        this.mode = this.quality && this.quality.mode === 'direct' ? 'direct' : 'transcode';
        this.currentSub = -1;
        this.build();
        this.prepareAudioChoice();
        this.prepareSubtitleChoice();
        this.load(0, { autoPlay: true });
        this.root.dataset.itemId = id;
      } catch (e) {
        if (seq === this.requestSeq) UI.toast('切换下一集失败：' + e.message, true);
      }
    }

    onEnded() {
      this.saveProgress(true);
      this.setIcon('play');
      this.bigPlay.hidden = false;
      this.showUI();
      if (this.loop) return;
      if (this.queue.length) {
        const q = this.queueNext();
        if (q) this.showNextCard(q.id, q.title, 8, q.thumb, '即将播放下一个');
        return;
      }
      const next = this.info && this.info.next;
      if (!next) return;
      this.showNextCard(next.id, next.title, 8);
    }

    showNextCard(id, title, seconds, thumb, label) {
      this.clearNext();
      const card = el(`<div class="next-card"><img alt=""><div style="min-width:0"><div class="nx">${UI.esc(label || '即将播放下一集')} · <span class="cd">${seconds}</span>s</div><div class="nt">${UI.esc(title)}</div><div class="nc">点击立即播放</div></div></div>`);
      const img = card.querySelector('img');
      const nextItem = this.info && this.info.next;
      const src = thumb || API.img(nextItem, 'thumb', { w: 300 }) || API.img(nextItem, 'poster', { w: 300 });
      if (src) img.src = src; else img.style.display = 'none';
      card.onclick = () => { this.clearNext(); this.loadNext(id); };
      this.root.appendChild(card);
      let left = seconds;
      this.nextTimer = setInterval(() => {
        left--;
        const cd = card.querySelector('.cd');
        if (cd) cd.textContent = left;
        if (left <= 0) { this.clearNext(); this.loadNext(id); }
      }, 1000);
    }

    clearNext() {
      if (this.nextTimer) { clearInterval(this.nextTimer); this.nextTimer = null; }
      const c = this.root.querySelector('.next-card');
      if (c) c.remove();
    }

    async openPanel(name) {
      const panels = this.root.querySelectorAll('.player-panel');
      const target = this.root.querySelector(`.player-panel[data-panel="${name}"]`);
      if (!target) return;
      const isOpen = !target.hidden;
      panels.forEach((p) => { p.hidden = true; });
      if (isOpen) { this.closePanels(); return; }
      target.hidden = false;
      // 直连错误提示打开菜单时先收起，避免半透明提示卡遮挡质量档位
      if (this.playError && !this.playError.hidden) {
        this.playError.hidden = true;
        this._errorSuppressed = true;
      }
      this.showUI();
      if (name === 'subs') this.renderSubPanel(target.querySelector('.panel-body'));
      if (name === 'audio') this.renderAudioPanel(target.querySelector('.panel-body'));
      if (name === 'eps') await this.renderEpisodePanel(target.querySelector('.panel-body'));
      if (name === 'speed') this.renderSpeedPanel(target.querySelector('.panel-body'));
      if (name === 'settings') this.renderSettingsPanel(target.querySelector('.panel-body'));
      if (name === 'quality') this.renderQualityPanel(target.querySelector('.panel-body'));
      if (name === 'ratio') this.renderRatioPanel(target.querySelector('.panel-body'));
      if (name === 'info') this.fillInfoPanel();
    }

    closePanels() {
      this.root.querySelectorAll('.player-panel').forEach((p) => { p.hidden = true; });
      if (this._errorSuppressed) {
        this._errorSuppressed = false;
        if (this._playErrorActive && this.playError) this.playError.hidden = false;
      }
    }

    // ---------- 音轨 ----------

    get audioTracks() { return (this.info && Array.isArray(this.info.audio)) ? this.info.audio : []; }

    audioLangLabel(code) {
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

    audioChannelLabel(ch) {
      const n = Number(ch);
      return ({ 1: '1.0', 2: '2.0', 6: '5.1', 8: '7.1' })[n] || (n > 0 ? n + 'ch' : '');
    }

    audioTrackLabel(track, i) {
      const t = track || {};
      const title = String(t.title || '').trim();
      const name = title || this.audioLangLabel(t.language) || ('音轨 ' + (i + 1));
      const meta = [String(t.codec || '').toUpperCase(), this.audioChannelLabel(t.channels)].filter(Boolean).join(' ');
      return meta ? name + ' · ' + meta : name;
    }

    audioPickKey() {
      const id = this.info && this.info.item ? this.info.item.id : '';
      return id ? AUDIO_PICK_KEY + id : '';
    }

    readAudioChoice() {
      const key = this.audioPickKey();
      if (!key) return null;
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
      } catch { return null; }
    }

    writeAudioChoice(choice) {
      const key = this.audioPickKey();
      if (!key) return;
      try {
        if (choice) localStorage.setItem(key, JSON.stringify(choice));
        else localStorage.removeItem(key);
      } catch { /* 隐私模式或存储已满时只影响记忆 */ }
    }

    pickAudioIndex() {
      const list = this.audioTracks;
      if (!list.length) return -1;
      const saved = this.readAudioChoice();
      if (saved) {
        let idx = -1;
        if (saved.title) idx = list.findIndex((t) => t.title === saved.title);
        if (idx < 0 && saved.language) {
          idx = list.findIndex((t) => t.language === saved.language && (t.codec || '') === (saved.codec || ''));
        }
        if (idx < 0 && saved.index !== undefined && saved.index !== null) {
          idx = list.findIndex((t) => Number(t.index) === Number(saved.index));
        }
        if (idx >= 0) return idx;
      }
      const def = list.findIndex((t) => t.default);
      return def >= 0 ? def : 0;
    }

    prepareAudioChoice() {
      const saved = this.readAudioChoice();
      this.currentAudio = this.pickAudioIndex();
      this.audioExplicit = !!saved && this.currentAudio >= 0;
      this.audioIndex = this.currentAudio >= 0 ? Number(this.audioTracks[this.currentAudio].index) : null;
    }

    /** 选中非首条音轨或用户明确保存过音轨时，浏览器直连无法切换，必须改为服务端转码流。 */
    audioNeedsTranscode() {
      return this.audioExplicit && this.audioTracks.length > 1 && !!this.quality && this.quality.mode === 'direct';
    }

    switchAudio(index) {
      const list = this.audioTracks;
      const i = Number(index);
      if (!Number.isInteger(i) || i < 0 || i >= list.length || i === this.currentAudio) return;
      const wasPaused = !this.video || this.video.paused;
      const t = this.currentTime();
      this.currentAudio = i;
      this.audioIndex = Number(list[i].index);
      this.audioExplicit = true;
      this.writeAudioChoice({
        index: list[i].index,
        title: list[i].title || '',
        language: list[i].language || '',
        codec: list[i].codec || '',
        channels: list[i].channels || null,
      });
      this.closePanels();
      this.refreshSettings();
      this.load(t, { autoPlay: !wasPaused });
      UI.toast('音轨：' + this.audioTrackLabel(list[i], i));
    }

    renderAudioPanel(body) {
      const list = this.audioTracks;
      body.innerHTML = list.map((t, i) => `<div class="quality-row ${i === this.currentAudio ? 'on' : ''}" data-audio="${i}">
        <span>${UI.esc(this.audioTrackLabel(t, i))}${t.default ? ' · 默认' : ''}</span><span class="qcheck">${i === this.currentAudio ? UI.icon('check') : ''}</span>
      </div>`).join('') + '<div class="quality-note">切换音轨会从当前位置重新加载；浏览器直连无法单独切换音轨，选择后会使用服务端转码流。</div>';
      body.querySelectorAll('[data-audio]').forEach((row) => {
        row.onclick = () => this.switchAudio(row.dataset.audio);
      });
    }

    // ---------- 字幕 ----------

    get subtitles() { return (this.info && this.info.subtitles) || []; }

    subtitlePickKey() {
      const id = this.info && this.info.item ? this.info.item.id : '';
      return id ? SUB_PICK_KEY + id : '';
    }

    readSubtitleChoice() {
      const key = this.subtitlePickKey();
      if (!key) return null;
      try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        try { return JSON.parse(raw); } catch { return { url: raw }; }
      } catch { return null; }
    }

    writeSubtitleChoice(choice) {
      const key = this.subtitlePickKey();
      if (!key) return;
      try {
        if (choice) localStorage.setItem(key, JSON.stringify(choice));
        else localStorage.removeItem(key);
      } catch { /* 隐私模式或存储已满时只影响记忆 */ }
    }

    pickSubtitleIndex() {
      const list = this.subtitles;
      if (!list.length) return -1;
      const saved = this.readSubtitleChoice();
      if (saved && saved.off) return -1;
      if (saved) {
        const idx = list.findIndex((s) => {
          if (saved.url && s.url === saved.url) return true;
          if (saved.name && (s.name === saved.name || s.rel === saved.name)) return true;
          return false;
        });
        if (idx >= 0) return idx;
      }
      // 没有历史选择时优先默认轨 / 中文轨，避免已经保存到字幕库的字幕还要手动再选一次。
      let idx = list.findIndex((s) => s.default);
      if (idx < 0) idx = list.findIndex((s) => /^zh/i.test(String(s.lang || '')));
      return idx >= 0 ? idx : 0;
    }

    prepareSubtitleChoice() {
      this.currentSub = -1;
      const saved = this.readSubtitleChoice();
      if (saved && saved.off) return;
      if (saved && saved.url) {
        const hit = this.subtitles.findIndex((s) => {
          if (s.url === saved.url) return true;
          if (saved.name && (s.name === saved.name || s.rel === saved.name)) return true;
          return false;
        });
        if (hit >= 0) { this.currentSub = hit; return; }
        // 在线字幕下载到字幕库后，媒体信息接口只返回视频同目录的外挂字幕，
        // 不会把字幕库文件放进 subtitles；这里按上次保存的字幕库地址补一条，
        // 否则重新打开播放器时虽然文件还在，也没有可恢复的条目。
        const itemId = this.info && this.info.item ? this.info.item.id : '';
        if (itemId && String(saved.url).startsWith('/api/subtitle-library/')) {
          const file = String(saved.rel || saved.name || '');
          if (file) {
            const sub = {
              name: saved.name || file,
              rel: saved.rel || file,
              label: saved.label || '字幕库字幕',
              lang: saved.lang || 'zh-CN',
              url: `/api/subtitle-library/${encodeURIComponent(itemId)}/${encodeURIComponent(file)}.vtt`,
            };
            this.info.subtitles = this.subtitles.concat([sub]);
            this.currentSub = this.subtitles.length - 1;
            return;
          }
        }
      }
      this.currentSub = this.pickSubtitleIndex();
    }

    async renderSubPanel(body) {
      body.innerHTML = `<div class="sub-tabs" data-sub-tabs>
          <button class="sub-tab on" data-subtab="list" type="button">字幕列表</button>
          <button class="sub-tab" data-subtab="style" type="button">字幕样式</button>
        </div>
      <div class="sub-pane sub-style-pane" data-sub-pane="style" hidden>
        <div class="panel-sep">字幕样式</div>
        <div class="sub-style" data-sub-style>
          <label class="sub-style-row"><span class="sl">字号</span><input type="range" min="14" max="52" step="1" data-substyle="size" aria-label="字幕字号"><output data-substyle-out="size">30 px</output></label>
          <label class="sub-style-row"><span class="sl">文字颜色</span><input type="color" data-substyle="color" aria-label="字幕文字颜色"><span class="sub-style-colorval" data-substyle-out="color">#FFFFFF</span></label>
          <label class="sub-style-row"><span class="sl">背景浓度</span><input type="range" min="0" max="100" step="5" data-substyle="bgAlpha" aria-label="字幕背景浓度"><output data-substyle-out="bgAlpha">透明</output></label>
          <label class="sub-style-row"><span class="sl">底部距离</span><input type="range" min="40" max="320" step="4" data-substyle="bottom" aria-label="字幕底部距离"><output data-substyle-out="bottom">120 px</output></label>
          <div class="sub-style-actions"><span class="sub-style-note">背景 0% 为透明底，文字阴影保持可读</span><button class="btn small" data-substyle-reset>恢复默认</button></div>
        </div>
      </div>
      <div class="sub-pane sub-list-pane" data-sub-pane="list">
        <div class="sub-custom">
          <input class="sub-q-input" data-subs-query maxlength="160" autocomplete="off" placeholder="自定义关键词：片名 / 番号 / 文件名">
          <button class="btn small" data-subs-query-go>${UI.icon('search')}搜索</button>
        </div>
        <div class="sub-query-plan" data-subs-plan></div>
        <div class="sub-tools">
          <button class="btn small" data-subs-refresh>${UI.icon('refresh')}重扫本地字幕</button>
          <button class="btn small" data-subs-online>${UI.icon('search')}在线找中文字幕</button>
        </div>
        <div class="panel-sep">视频字幕</div>
        <div data-subs-local></div>
        <div class="panel-sep">字幕库 / 在线相似字幕 <span class="sub-hint" data-subs-hint></span></div>
        <div data-subs-candidates><div class="sub-loading">正在按标题/文件名/番号搜索中文字幕…</div></div>
      </div>`;
      const localBox = body.querySelector('[data-subs-local]');
      const candBox = body.querySelector('[data-subs-candidates]');
      const hint = body.querySelector('[data-subs-hint]');
      const planBox = body.querySelector('[data-subs-plan]');
      const queryInput = body.querySelector('[data-subs-query]');
      const queryKey = 'mn.subq.' + (this.info && this.info.item ? this.info.item.id : '');
      try { queryInput.value = localStorage.getItem(queryKey) || ''; } catch {}
      const styleBox = body.querySelector('[data-sub-style]');
      const subTabs = body.querySelector('[data-sub-tabs]');
      const showSubPane = (name) => {
        body.querySelectorAll('[data-sub-pane]').forEach((pane) => { pane.hidden = pane.dataset.subPane !== name; });
        if (subTabs) subTabs.querySelectorAll('[data-subtab]').forEach((tab) => tab.classList.toggle('on', tab.dataset.subtab === name));
      };
      if (subTabs) subTabs.querySelectorAll('[data-subtab]').forEach((tab) => { tab.onclick = () => showSubPane(tab.dataset.subtab); });
      showSubPane('list');
      this.syncSubStyleControls(styleBox);
      this.bindSubStyleControls(styleBox);
      const renderLocal = () => {
        const list = this.subtitles;
        localBox.innerHTML = `<div class="panel-ep ${this.currentSub < 0 ? 'on' : ''}" data-sub="-1"><div class="t">关闭字幕</div></div>`
          + list.map((s, i) => `<div class="panel-ep ${this.currentSub === i ? 'on' : ''}" data-sub="${i}"><div class="t">${UI.esc(s.label || s.name)}${s.default ? ' · 默认' : ''}</div><div class="s">${UI.esc(s.lang || '')}</div></div>`).join('')
          + (list.length ? '' : '<div class="empty" style="padding:16px 10px">没有找到外挂/内封字幕</div>');
        localBox.querySelectorAll('[data-sub]').forEach((row) => {
          row.onclick = () => {
            this.applySubtitle(Number(row.dataset.sub));
            localBox.querySelectorAll('[data-sub]').forEach((r) => r.classList.toggle('on', Number(r.dataset.sub) === this.currentSub));
          };
        });
      };
      renderLocal();

      const renderCandidates = (data) => {
        const local = (data && data.local) || [];
        const online = (data && data.online) || [];
        const errors = (data && data.errors) || [];
        const plan = (data && data.queries) || [];
        hint.textContent = `${local.length + online.length} 个候选${plan.length ? ' · 已查 ' + plan.length + ' 个条件' : ''}`;
        planBox.innerHTML = plan.length
          ? '搜索条件：' + plan.map((p) => `<span title="${UI.esc(p.q)}">${UI.esc(p.label)}</span>`).join(' · ')
          : '';
        if (!local.length && !online.length) {
          candBox.innerHTML = `<div class="empty" style="padding:12px 10px">没有找到相似字幕${errors.length ? '<div class="sub-hint">' + UI.esc(errors.join('；')) + '</div>' : ''}</div>`;
          return;
        }
        candBox.innerHTML = (local.length ? `<div class="sub-group">本地字幕库</div>` + local.map((c) => `<div class="panel-ep sub-cand" data-cand-local="${UI.esc(c.id)}">
            <div class="t" title="${UI.esc(c.title || c.name)}">${UI.esc(c.title || c.name)}</div><div class="s">${UI.esc(c.language || '')} · ${UI.esc(c.release || '')}${c.matchedLabel ? ' · 命中' + UI.esc(c.matchedLabel) : ''}</div>
          </div>`).join('') : '')
          + (online.length ? `<div class="sub-group">在线中文字幕</div>` + online.map((c) => `<div class="panel-ep sub-cand" data-cand-online="${UI.esc(c.id)}">
            <div class="t" title="${UI.esc(c.title || c.release || '中文字幕')}">${UI.esc(c.title || c.release || '中文字幕')}</div><div class="s">${UI.esc(c.providerName || c.provider || '')} · ${UI.esc(c.language || '')}${c.downloads ? ' · 下载 ' + c.downloads : ''}${c.matchedLabel ? ' · 命中' + UI.esc(c.matchedLabel) : ''}</div>
          </div>`).join('') : '')
          + (errors.length ? `<div class="sub-hint">${UI.esc(errors.join('；'))}</div>` : '');
        candBox.querySelectorAll('[data-cand-local]').forEach((row) => {
          row.onclick = () => {
            const c = local.find((x) => String(x.id) === String(row.dataset.candLocal));
            if (!c || !c.url) return;
            this.addSubtitle({ name: c.name, rel: c.file, label: c.language + ' · 本地字幕库', lang: c.lang, url: c.url });
          };
        });
        candBox.querySelectorAll('[data-cand-online]').forEach((row) => {
          row.onclick = async () => {
            const c = online.find((x) => String(x.id) === String(row.dataset.candOnline));
            if (!c) return;
            const old = row.innerHTML;
            row.innerHTML = `<div class="t">下载中…</div><div class="s">${UI.esc(c.title || '')}</div>`;
            try {
              const r = await API.applySubtitle(this.info.item.id, c.id);
              if (!r || !r.subtitle) throw new Error('下载失败');
              this.addSubtitle(r.subtitle);
              UI.toast('字幕已保存到字幕库并启用');
            } catch (e) {
              row.innerHTML = old;
              UI.toast(e.message, true);
            }
          };
        });
      };

      const search = async (manual, custom) => {
        const customQ = custom ? String(queryInput.value || '').trim() : '';
        if (custom && !customQ) {
          UI.toast('请输入自定义关键词，或直接点“在线找中文字幕”');
          queryInput.focus();
          return;
        }
        try {
          if (custom) localStorage.setItem(queryKey, customQ);
          else localStorage.removeItem(queryKey);
        } catch {}
        candBox.innerHTML = `<div class="sub-loading">${customQ ? '正在按自定义关键词「' + UI.esc(customQ) + '」搜索中文字幕…' : '正在按文件名/标题/番号搜索中文字幕…'}</div>`;
        hint.textContent = '';
        planBox.textContent = '';
        try {
          const data = await API.subtitleSearch(this.info.item.id, customQ, manual);
          renderCandidates(data);
        } catch (e) {
          candBox.innerHTML = `<div class="empty" style="padding:12px 10px">搜索失败：${UI.esc(e.message)}</div>`;
        }
      };

      const refresh = async () => {
        try {
          const r = await API.subtitles(this.info.item.id, true);
          const external = (r && r.subtitles) || [];
          const embedded = this.subtitles.filter((s) => String(s.url || '').includes('/api/subtitle-embedded/'));
          this.info.subtitles = external.concat(embedded);
          this.currentSub = -1;
          this._subSeq++;
          this._subTrack = null;
          this._subTextCache.clear();
          if (this._subBlobUrl) { try { URL.revokeObjectURL(this._subBlobUrl); } catch {} }
          this._subBlobUrl = null;
          this.clearSubtitleOverlay();
          this.video.querySelectorAll('track').forEach((t) => t.remove());
          this.prepareSubtitleChoice();
          renderLocal();
          if (this.currentSub >= 0) this.applySubtitle(this.currentSub);
          UI.toast('已重新扫描本地字幕');
        } catch (e) { UI.toast(e.message, true); }
      };

      body.querySelector('[data-subs-refresh]').onclick = refresh;
      body.querySelector('[data-subs-online]').onclick = () => search(true, false);
      body.querySelector('[data-subs-query-go]').onclick = () => search(true, true);
      queryInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); search(true, true); }
      });
      await search(false, false);
    }

    addSubtitle(sub) {
      if (!sub || !sub.url) return;
      let idx = this.subtitles.findIndex((x) => x.url === sub.url);
      if (idx < 0) {
        this.info.subtitles = this.subtitles.concat([sub]);
        idx = this.subtitles.length - 1;
      }
      this.applySubtitle(idx);
      const panel = this.root.querySelector('.player-panel[data-panel="subs"]');
      if (panel && !panel.hidden) this.renderSubPanel(panel.querySelector('.panel-body'));
    }

    clearSubtitleOverlay() {
      const layer = this.root && this.root.querySelector('.subtitle-layer');
      const text = layer && layer.querySelector('.subtitle-text');
      if (text) text.textContent = '';
      if (layer) layer.hidden = true;
    }

    renderActiveCues(track) {
      const layer = this.root && this.root.querySelector('.subtitle-layer');
      const box = layer && layer.querySelector('.subtitle-text');
      if (!layer || !box) return;
      const cues = track && track.activeCues ? Array.from(track.activeCues) : [];
      box.textContent = '';
      if (!cues.length) { layer.hidden = true; return; }
      cues.slice(0, 4).forEach((cue) => {
        const line = document.createElement('div');
        line.className = 'subtitle-line';
        try {
          if (cue.getCueAsHTML) line.appendChild(cue.getCueAsHTML());
          else line.textContent = cue.text || '';
        } catch (e) {
          line.textContent = cue.text || '';
        }
        box.appendChild(line);
      });
      layer.hidden = false;
    }

    bindSubtitleTrack(track) {
      if (!track) return;
      track.mode = 'hidden';
      if (track._mnSubBound) return;
      track._mnSubBound = true;
      track.addEventListener('cuechange', () => this.renderActiveCues(track));
      this.renderActiveCues(track);
    }

    async loadSubtitleText(url) {
      const key = API.mediaUrl(url);
      const hit = this._subTextCache.get(key);
      if (hit) return hit;
      const p = fetch(key, { credentials: 'same-origin', cache: 'no-store' }).then((r) => {
        if (!r.ok) throw new Error('字幕加载失败 HTTP ' + r.status);
        return r.text();
      }).then((text) => {
        let body = String(text || '').replace(/^\uFEFF/, '');
        if (!/^WEBVTT/i.test(body.trimStart())) body = 'WEBVTT\n\n' + body;
        this._subTextCache.set(key, body);
        if (this._subTextCache.size > 40) {
          const first = this._subTextCache.keys().next().value;
          if (first) this._subTextCache.delete(first);
        }
        return body;
      }).catch((e) => {
        this._subTextCache.delete(key);
        throw e;
      });
      this._subTextCache.set(key, p);
      return p;
    }

    syncSubtitleNow() {
      const track = this._subTrack;
      if (!track || !track.track) return;
      this.renderActiveCues(track.track);
    }

    scheduleSubtitleSync(delay) {
      if (this.currentSub < 0) return;
      if (this._subSyncTimer) clearTimeout(this._subSyncTimer);
      if (this._subSyncRaf) cancelAnimationFrame(this._subSyncRaf);
      const run = () => {
        this._subSyncRaf = 0;
        this._subSyncTimer = null;
        this.syncSubtitleNow();
      };
      // requestAnimationFrame 处理“seek 后同一帧 activeCues 还没换”的情况；
      // 延时兜底覆盖浏览器在 seeked 后稍晚才更新 cue 列表的情况。
      if (window.requestAnimationFrame) this._subSyncRaf = requestAnimationFrame(run);
      this._subSyncTimer = setTimeout(run, Math.max(0, Number(delay) || 0));
    }

    async applySubtitle(index) {
      const v = this.video;
      if (!v) return;
      const seq = ++this._subSeq;
      const oldBlob = this._subBlobUrl;
      this._subBlobUrl = null;
      this._subTrack = null;
      // 清掉旧的 track，重新按 index 添加（切换 src 后 track 仍有效）
      v.querySelectorAll('track').forEach((t) => t.remove());
      if (oldBlob) { try { URL.revokeObjectURL(oldBlob); } catch {} }
      this.clearSubtitleOverlay();
      this.currentSub = index;
      if (index < 0) {
        this.writeSubtitleChoice({ off: true });
        this.closePanels();
        return;
      }
      const s = this.subtitles[index];
      if (!s) return;
      this.writeSubtitleChoice({ url: s.url || '', name: s.name || s.rel || '', rel: s.rel || '', label: s.label || '', lang: s.lang || '' });
      let raw;
      try {
        raw = await this.loadSubtitleText(s.url);
      } catch (e) {
        if (seq === this._subSeq) UI.toast(e.message || '字幕加载失败', true);
        return;
      }
      if (seq !== this._subSeq || this.currentSub !== index) return;
      // 转码流的 video.currentTime 从 0 开始，而字幕时间轴是整部视频的绝对时间。
      // 这里把字幕整体前移 base 秒，seek 到 6 分钟后仍能对上。
      const body = this.mode === 'transcode' && this.base > 0 ? shiftVtt(raw, this.base) : raw;
      const blobUrl = URL.createObjectURL(new Blob([body], { type: 'text/vtt;charset=utf-8' }));
      this._subBlobUrl = blobUrl;
      const track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = s.label || s.name || '字幕';
      track.srclang = (s.lang || 'und').slice(0, 2) === 'und' ? 'zh' : String(s.lang || 'zh').slice(0, 2);
      track.src = blobUrl;
      track.default = true;
      v.appendChild(track);
      const activate = () => {
        if (seq !== this._subSeq) return;
        if (!v.textTracks.length) return;
        for (let i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = 'disabled';
        const last = v.textTracks[v.textTracks.length - 1];
        this._subTrack = last;
        this.bindSubtitleTrack(last);
        this.scheduleSubtitleSync(60);
      };
      if (track.readyState === 2) activate(); else track.addEventListener('load', activate);
      setTimeout(activate, 600);
    }

    // ---------- 选集 ----------

    async renderEpisodePanel(body) {
      const item = this.info.item;
      if (item.type !== 'episode') { body.innerHTML = '<div class="empty" style="padding:30px 10px">非剧集内容</div>'; return; }
      body.innerHTML = '<div class="empty" style="padding:26px">加载中...</div>';
      try {
        const seasonId = item.parentId;
        const data = await API.items({ parent: seasonId, type: 'episode', sort: 'episode', limit: 500 });
        if (!data.items.length) { body.innerHTML = '<div class="empty" style="padding:26px">本季没有其它集</div>'; return; }
        body.innerHTML = data.items.map((ep) => {
          const img = API.img(ep, 'thumb', { w: 200 }) || API.img(ep, 'poster', { w: 200 });
          const on = ep.id === item.id;
          return `<div class="panel-ep ${on ? 'on' : ''}" data-ep="${UI.esc(ep.id)}">
            ${img ? `<img loading="lazy" src="${UI.esc(img)}" alt="">` : '<div class="ph2"></div>'}
            <div style="min-width:0"><div class="t">${UI.esc(ep.title)}</div><div class="s">S${ep.season || 1}E${ep.episode || 1}${on ? ' · 正在播放' : ''}</div></div>
          </div>`;
        }).join('');
        body.querySelectorAll('[data-ep]').forEach((row) => {
          row.onclick = () => {
            const id = row.dataset.ep;
            if (id === item.id) { this.closePanels(); return; }
            this.closePanels();
            this.loadNext(id);
          };
        });
      } catch (e) {
        body.innerHTML = `<div class="empty" style="padding:26px">加载失败：${UI.esc(e.message)}</div>`;
      }
    }

    // ---------- 续播提示 ----------

    showResumeBanner(seconds) {
      const old = this.root.querySelector('.resume-banner');
      if (old) old.remove();
      const banner = el(`<div class="resume-banner">
        <span>从 ${UI.fmtDuration(seconds)} 继续播放</span>
        <button class="btn small" data-act="restart">从头开始</button>
        <button class="icon-btn" data-act="dismiss" style="width:28px;height:28px;background:none;border:0">${UI.icon('close')}</button>
      </div>`);
      banner.querySelector('[data-act="restart"]').onclick = () => {
        banner.remove();
        this.seek(0);
      };
      banner.querySelector('[data-act="dismiss"]').onclick = () => banner.remove();
      this.root.appendChild(banner);
      setTimeout(() => banner.remove(), 8000);
    }

    // ---------- 关闭 ----------

    close(silent) {
      if (this.closing) return;
      this.closing = true;
      this.queue = [];
      this.queueIndex = -1;
      this.requestSeq++;
      this.saveProgress(undefined, { beacon: true });
      clearInterval(this.saveTimer);
      clearInterval(this.nextTimer);
      clearTimeout(this.hideTimer);
      clearTimeout(this._subSyncTimer);
      if (this._subSyncRaf) { try { cancelAnimationFrame(this._subSyncRaf); } catch {} }
      this._subSyncRaf = 0;
      this._subSeq++;
      this._subTrack = null;
      if (this._subBlobUrl) { try { URL.revokeObjectURL(this._subBlobUrl); } catch {} }
      this._subBlobUrl = null;
      document.removeEventListener('keydown', this.onKey);
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      try {
        this.video.pause();
        this.video.removeAttribute('src');
        this.video.load();
      } catch (e) { /* ignore */ }
      this.root.hidden = true;
      this.root.innerHTML = '';
      this.open = false;
      this.closing = false;
      document.body.style.overflow = '';
      document.title = '影栖 MediaNest';
      if (!silent && typeof this.onClose === 'function') this.onClose();
    }
  }

  function vttTime(raw) {
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})$/.exec(String(raw || '').trim());
    if (!m) return null;
    return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
  }

  function vttStamp(sec) {
    const total = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    const h = Math.floor(total / 3600000);
    const m = Math.floor((total % 3600000) / 60000);
    const s = Math.floor((total % 60000) / 1000);
    const ms = total % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  /** 把整份 VTT 的时间轴前移 offset 秒，用于转码流（video.currentTime 从分片 0 开始）。 */
  function shiftVtt(text, offset) {
    const src = String(text || '').replace(/\r\n?/g, '\n');
    const blocks = src.split(/\n{2,}/);
    const out = ['WEBVTT', ''];
    for (const block of blocks) {
      const lines = block.split('\n');
      if (!lines.length || /^WEBVTT/i.test(lines[0].trim())) continue;
      if (/^(NOTE|STYLE|REGION)\b/i.test(lines[0].trim())) {
        out.push(block);
        out.push('');
        continue;
      }
      const timing = lines.findIndex((l) => l.includes('-->'));
      if (timing < 0) continue;
      const m = /^(\S+)\s+-->\s+(\S+)(.*)$/.exec(lines[timing].trim());
      if (!m) continue;
      const start = vttTime(m[1]);
      const end = vttTime(m[2]);
      if (start == null || end == null || end <= offset) continue;
      const newStart = Math.max(0, start - offset);
      const newEnd = Math.max(0.001, end - offset);
      lines[timing] = vttStamp(newStart) + ' --> ' + vttStamp(newEnd) + (m[3] || '');
      out.push(lines.join('\n'));
      out.push('');
    }
    return out.join('\n');
  }

  window.Player = new MediaPlayer();
  window.Player.close = window.Player.close.bind(window.Player);
})();
