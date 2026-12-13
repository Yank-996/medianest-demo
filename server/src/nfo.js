'use strict';
/**
 * 极简 XML 解析器 + Emby/Jellyfin NFO 映射。
 * 不依赖第三方库，容忍常见脏数据（未闭合标签、非法字符、BOM、CDATA）。
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’' };

function decodeEntities(s) {
  if (!s || s.indexOf('&') < 0) return s;
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return m; }
      }
      return m;
    }
    const v = ENTITIES[body.toLowerCase()];
    return v === undefined ? m : v;
  });
}

function findTagEnd(text, from) {
  let quote = null;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseAttrs(raw) {
  const attrs = {};
  const re = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
  let m;
  while ((m = re.exec(raw))) {
    const key = m[1];
    if (!key || key === '/') continue;
    attrs[key] = decodeEntities(m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : ''));
  }
  return attrs;
}

/**
 * @returns {{name:string, attrs:object, children:Array, text:string}|null}
 */
function parseXml(source) {
  if (!source) return null;
  const text = String(source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let i = 0;
  const stack = [];
  let root = null;
  let guard = 0;

  const appendText = (raw) => {
    if (!raw) return;
    const cur = stack[stack.length - 1];
    if (cur) cur.text += decodeEntities(raw);
  };

  while (i < text.length) {
    if (++guard > 5_000_000) break;
    const lt = text.indexOf('<', i);
    if (lt < 0) { appendText(text.slice(i)); break; }
    if (lt > i) appendText(text.slice(i, lt));

    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      const body = text.slice(lt + 9, end < 0 ? text.length : end);
      const cur = stack[stack.length - 1];
      if (cur) cur.text += body;
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (text.startsWith('<!', lt)) {
      const end = text.indexOf('>', lt + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }

    const gt = findTagEnd(text, lt + 1);
    if (gt < 0) { appendText(text.slice(lt)); break; }
    const raw = text.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!raw) continue;

    if (raw[0] === '/') {
      const name = raw.slice(1).trim().toLowerCase();
      // 容忍不匹配的闭合：向下寻找同名节点
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name === name) { stack.length = k; break; }
      }
      continue;
    }

    const selfClose = raw.endsWith('/');
    const body = selfClose ? raw.slice(0, -1) : raw;
    const nm = body.match(/^([^\s/>]+)([\s\S]*)$/);
    if (!nm) continue;
    const name = nm[1].toLowerCase();
    if (name === 'br' || name === 'p') { // 富文本里的换行
      const cur = stack[stack.length - 1];
      if (cur) cur.text += '\n';
      continue;
    }
    const el = { name, attrs: selfClose ? parseAttrs(nm[2] || '') : parseAttrs(nm[2] || ''), children: [], text: '' };
    if (stack.length) stack[stack.length - 1].children.push(el);
    else if (!root) root = el;
    if (!selfClose) stack.push(el);
  }
  return root;
}

function childrenOf(el, name) {
  if (!el) return [];
  const n = String(name).toLowerCase();
  return el.children.filter((c) => c.name === n);
}
function childOf(el, name) { return childrenOf(el, name)[0] || null; }
function textOf(el) { return el ? String(el.text || '').trim() : ''; }
function textIn(el, name) { return textOf(childOf(el, name)); }
function textsIn(el, name) {
  return childrenOf(el, name).map((c) => textOf(c)).map((s) => s.trim()).filter(Boolean);
}
function numberIn(el, name) {
  const t = textIn(el, name);
  if (!t) return null;
  const n = Number.parseFloat(t.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

const HTML_TAG_RE = /<[^>]+>/g;
function stripTags(s) {
  return String(s || '').replace(HTML_TAG_RE, ' ').replace(/\s{2,}/g, ' ').trim();
}

function actorsOf(root) {
  return childrenOf(root, 'actor').map((a, idx) => ({
    name: textIn(a, 'name') || textIn(a, 'title'),
    role: textIn(a, 'role'),
    thumb: localImageRef(textIn(a, 'thumb')),
    order: numberIn(a, 'order') ?? idx,
    tmdbId: textIn(a, 'tmdbid') || null,
    doubanId: textIn(a, 'doubanid') || null,
    biography: textIn(a, 'bio') || textIn(a, 'biography'),
    birthday: textIn(a, 'birthday') || textIn(a, 'dob'),
    placeOfBirth: textIn(a, 'place_of_birth') || textIn(a, 'placeofbirth'),
  })).filter((a) => a.name);
}

/** NFO 里声明的图片只接受相对路径/文件名，必须是本地可读文件；http 链接丢弃 */
function localImageRef(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (/^(http|https):\/\//i.test(s)) return null;
  if (s.startsWith('image://') || s.startsWith('https://image')) return null;
  return s.replace(/\\/g, '/').replace(/^\.\//, '');
}

function idsOf(root) {
  const ids = {};
  for (const u of childrenOf(root, 'uniqueid')) {
    const type = String(u.attrs.type || '').toLowerCase();
    const val = textOf(u);
    if (type && val) ids[type] = val;
  }
  for (const [nfoName, key] of [['imdbid', 'imdb'], ['tmdbid', 'tmdb'], ['tvdbid', 'tvdb'], ['tvmazeid', 'tvmaze'], ['traktid', 'trakt'], ['anidbid', 'anidb']]) {
    const v = textIn(root, nfoName);
    if (v && !ids[key]) ids[key] = v;
  }
  if (ids.imdb && !ids.imdb.startsWith('tt') && /^\d+$/.test(ids.imdb)) ids.imdb = 'tt' + ids.imdb;
  return ids;
}

function videoTechOf(root) {
  const fileinfo = childOf(root, 'fileinfo');
  const streamdetails = childOf(fileinfo, 'streamdetails');
  if (!streamdetails) return null;
  const video = childOf(streamdetails, 'video');
  const audios = childrenOf(streamdetails, 'audio');
  const subs = childrenOf(streamdetails, 'subtitle');
  return {
    videoCodec: video ? textIn(video, 'codec') : '',
    width: video ? numberIn(video, 'width') : null,
    height: video ? numberIn(video, 'height') : null,
    durationSeconds: video ? numberIn(video, 'durationinseconds') : null,
    aspect: video ? textIn(video, 'aspect') : '',
    audioCodec: audios[0] ? textIn(audios[0], 'codec') : '',
    audioChannels: audios[0] ? numberIn(audios[0], 'channels') : null,
    audioLanguages: audios.map((a) => textIn(a, 'language')).filter(Boolean),
    subtitleLanguages: subs.map((s) => textIn(s, 'language')).filter(Boolean),
  };
}

function baseMeta(root, kind) {
  const title = textIn(root, 'title') || textIn(root, 'originaltitle') || '';
  return {
    kind,
    title,
    originalTitle: textIn(root, 'originaltitle') || '',
    sortTitle: textIn(root, 'sorttitle') || '',
    year: numberIn(root, 'year') ? Math.round(numberIn(root, 'year')) : null,
    plot: stripTags(textIn(root, 'plot') || textIn(root, 'outline')),
    outline: stripTags(textIn(root, 'outline')),
    tagline: textIn(root, 'tagline'),
    runtimeMin: numberIn(root, 'runtime'),
    rating: numberIn(root, 'rating'),
    criticRating: numberIn(root, 'criticrating'),
    votes: numberIn(root, 'votes'),
    mpaa: textIn(root, 'mpaa'),
    genres: textsIn(root, 'genre'),
    countries: textsIn(root, 'country'),
    studios: textsIn(root, 'studio'),
    directors: textsIn(root, 'director'),
    writers: textsIn(root, 'writer'),
    tags: textsIn(root, 'tag'),
    premiered: textIn(root, 'premiered') || textIn(root, 'releaseDate'),
    dateAdded: textIn(root, 'dateadded'),
    status: textIn(root, 'status'),
    actors: actorsOf(root),
    ids: idsOf(root),
    thumbRef: localImageRef(textIn(root, 'thumb') || ''),
    fanartRefs: childrenOf(root, 'fanart')
      .flatMap((f) => childrenOf(f, 'thumb').map((t) => localImageRef(textOf(t)))
      .concat(childrenOf(f, 'background').map((t) => localImageRef(textOf(t)))))
      .filter(Boolean),
    trailer: textIn(root, 'trailer'),
    lockData: /true/i.test(textIn(root, 'lockdata')),
    tech: videoTechOf(root),
    raw: null,
  };
}

function parseNfoText(xml, hintKind) {
  const root = parseXml(xml);
  if (!root) return null;
  const kindMap = {
    movie: 'movie', film: 'movie',
    tvshow: 'series', series: 'series', show: 'series',
    season: 'season',
    episodedetails: 'episode', episode: 'episode',
    album: 'album', artist: 'artist', musicalbum: 'album',
    musicvideo: 'musicvideo', track: 'track', song: 'track',
    boxset: 'collection', set: 'collection', collection: 'collection',
  };
  const kind = kindMap[root.name] || hintKind || 'unknown';

  if (kind === 'episode') {
    const meta = baseMeta(root, 'episode');
    meta.season = numberIn(root, 'season');
    meta.episode = numberIn(root, 'episode');
    meta.aired = textIn(root, 'aired') || meta.premiered;
    meta.displaySeason = textIn(root, 'displayseason');
    meta.displayEpisode = textIn(root, 'displayepisode');
    return meta;
  }
  if (kind === 'season') {
    const meta = baseMeta(root, 'season');
    meta.season = numberIn(root, 'season');
    return meta;
  }
  if (kind === 'series') {
    const meta = baseMeta(root, 'series');
    meta.seasonCount = numberIn(root, 'season');
    meta.episodeCount = numberIn(root, 'episode');
    meta.metadataLocked = /true/i.test(textIn(root, 'lockedfields'));
    return meta;
  }
  if (kind === 'album') {
    const meta = baseMeta(root, 'album');
    meta.artist = textIn(root, 'artist') || textIn(root, 'albumartist');
    meta.albumArtist = textIn(root, 'albumartist') || meta.artist;
    meta.tracks = childrenOf(root, 'track').map((t) => ({
      title: textIn(t, 'title'),
      track: numberIn(t, 'track') ?? numberIn(t, 'tracknumber'),
      disc: numberIn(t, 'disc'),
      duration: numberIn(t, 'runtime'),
    })).filter((t) => t.title);
    return meta;
  }
  if (kind === 'artist') {
    const meta = baseMeta(root, 'artist');
    meta.artist = meta.title;
    return meta;
  }
  if (kind === 'musicvideo') {
    const meta = baseMeta(root, 'musicvideo');
    meta.artist = textIn(root, 'artist');
    meta.album = textIn(root, 'album');
    return meta;
  }
  return baseMeta(root, kind === 'unknown' ? 'movie' : kind);
}

/** 根据 nfo 文件名推断类型 */
function kindFromFilename(name) {
  const base = String(name || '').toLowerCase().replace(/\.nfo$/, '');
  if (base === 'movie') return 'movie';
  if (base === 'tvshow') return 'series';
  if (base === 'season') return 'season';
  if (base === 'album') return 'album';
  if (base === 'artist') return 'artist';
  if (base.startsWith('season')) return 'season';
  return null;
}

module.exports = { parseXml, parseNfoText, decodeEntities, childrenOf, childOf, textOf, textIn, textsIn, numberIn, kindFromFilename, stripTags, localImageRef };
