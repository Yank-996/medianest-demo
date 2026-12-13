'use strict';
/**
 * 影片站点适配器（参考 sqzw-x/amane 的站点实现移植到本项目，仅使用 Node 内置能力）。
 *
 * 每个适配器接收 ctx：
 *   { base, number, query, text(url, opts), json(url, opts), request(url, opts), log }
 * 返回 { sourceUrl, meta } 或 null（未命中）。
 *
 * 约定：只解析文字元数据，不下载这些站点的海报/剧照（封面仍由本地视频截帧生成）。
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function decodeEntities(s) {
  return String(s || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCharCode(n) : m;
    }
    const v = ENTITIES[code.toLowerCase()];
    return v == null ? m : v;
  });
}

function plain(html) {
  return decodeEntities(String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function pick(html, re) {
  const m = String(html || '').match(re);
  return m ? plain(m[1] || '') : '';
}

function pickAll(html, re) {
  const out = [];
  const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m;
  while ((m = rx.exec(html))) {
    const v = plain(m[1] || '');
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

function toDate(s) {
  const m = String(s || '').match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (!m) return '';
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}

function toRuntime(s) {
  const m = String(s || '').match(/(\d{2,3})/);
  return m ? Number(m[1]) : 0;
}

/** 标签后的一小段文字（详情页常见 <strong>片商:</strong><span class="value"><a>..</a>） */
function afterLabel(html, labels, maxLen = 600) {
  const text = String(html || '');
  for (const label of labels) {
    let idx = text.indexOf(label);
    if (idx < 0) continue;
    const seg = text.slice(idx, idx + maxLen);
    const stop = seg.search(/<strong|<h2|<h3|<th[\s>]/i);
    const body = stop > 0 ? seg.slice(0, stop) : seg;
    const anchors = pickAll(body, /<a\b[^>]*>([\s\S]{1,120}?)<\/a>/i);
    if (anchors.length) return anchors;
    const t = plain(body).replace(/^[^:：]{1,12}[:：]\s*/, '').trim();
    if (t) return [t];
  }
  return [];
}

function actorList(names) {
  return (names || []).slice(0, 20).map((n, i) => ({ name: n, role: '', order: i, thumb: '' }));
}

function baseMeta(patch) {
  return {
    title: '',
    originalTitle: '',
    year: null,
    plot: '',
    genres: [],
    countries: [],
    languages: [],
    directors: [],
    actors: [],
    rating: 0,
    votes: 0,
    runtimeMin: 0,
    premiered: '',
    mpaa: '',
    studios: [],
    tags: [],
    ...patch,
  };
}

function numVariants(number) {
  const n = String(number || '').trim().toUpperCase();
  const out = [n];
  const noLead = n.replace(/^\d+/, '');
  if (noLead && noLead !== n) out.push(noLead);
  const withDash = noLead.replace(/^([A-Z]+)-?(\d+)$/, '$1-$2');
  if (withDash && !out.includes(withDash)) out.push(withDash);
  return out;
}

function sameNumber(a, b) {
  const norm = (x) => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return !!a && !!b && norm(a) === norm(b);
}

/* ---------------- javbus ---------------- */

async function javbus(ctx) {
  const base = ctx.base || 'https://www.javbus.com';
  // age=verified 是绕过「Age Verification」年龄确认页的关键；缺少它时站点只返回验证页，
  // 解析必然失败，而且每次要白等一个超时，批量刮削会被拖到不可用。
  const defaultCookie = 'age=verified; dv=1; existmag=mag';
  const cookie = ctx.cookie ? `${ctx.cookie.replace(/;\s*$/,'')}; ${defaultCookie}` : defaultCookie;
  let url = '';
  let html = '';
  for (const num of numVariants(ctx.number)) {
    const direct = `${base}/${encodeURIComponent(num)}`;
    try {
      const page = await ctx.text(direct, { headers: { Cookie: cookie }, referer: base + '/' });
      if (/movie-box|識別碼|识别码/.test(page)) { url = direct; html = page; break; }
    } catch { /* 试下一个形态 */ }
    try {
      const search = `${base}/search/${encodeURIComponent(num)}&type=&parent=ce`;
      const page = await ctx.text(search, { headers: { Cookie: cookie }, referer: base + '/' });
      const cands = [...page.matchAll(/<a[^>]+class="movie-box"[^>]+href="([^"]+)"[\s\S]{0,600}?<date>([^<]*)<\/date>/gi)];
      const hit = cands.find((m) => sameNumber(plain(m[2]).split(/\s+/).pop(), ctx.number)) || cands[0];
      if (hit) {
        url = hit[1];
        html = await ctx.text(url, { headers: { Cookie: cookie }, referer: search });
        break;
      }
    } catch { /* 试下一个形态 */ }
  }
  if (!html) return null;
  const title = pick(html, /<h3>([\s\S]{1,200}?)<\/h3>/i);
  if (!title) return null;
  const number = pick(html, /(?:識別碼|识别码)[:：]?\s*<\/span>\s*<span[^>]*>([^<]+)</i)
    || pick(html, /(?:識別碼|识别码)[:：]?\s*([A-Za-z0-9-]{4,20})/i);
  const release = toDate(pick(html, /(?:發行日期|发行日期)[\s\S]{0,80}?(\d{4}[-/]\d{1,2}[-/]\d{1,2})/i));
  const runtime = toRuntime(pick(html, /(?:長度|长度)[\s\S]{0,80}?(\d{1,3})/i));
  const studios = afterLabel(html, ['スタジオ', '製作商', '制作商', '片商'], 400);
  const series = afterLabel(html, ['シリーズ', '系列'], 400);
  const directors = afterLabel(html, ['監督', '导演'], 400);
  const actors = pickAll(html, /<div[^>]+class="star-name"[^>]*>\s*<a[^>]*>([\s\S]{1,40}?)<\/a>/i);
  const tags = pickAll(html, /<span[^>]+class="genre"[^>]*>[\s\S]{0,120}?<a[^>]*>([\s\S]{1,30}?)<\/a>/i);
  const plot = pick(html, /<div[^>]+class="intro"[^>]*>([\s\S]{1,800}?)<\/div>/i);
  return {
    sourceUrl: url,
    meta: baseMeta({
      title,
      year: release ? Number(release.slice(0, 4)) : null,
      premiered: release,
      runtimeMin: runtime,
      plot: plot.slice(0, 2000),
      genres: tags.slice(0, 8),
      tags: [number || ctx.number, ...tags].filter(Boolean).slice(0, 10),
      actors: actorList(actors),
      directors,
      studios,
      countries: ['日本'],
    }),
  };
}

/* ---------------- javdb ---------------- */

async function javdb(ctx) {
  const base = ctx.base || 'https://javdb.com';
  // javdb 同样有成人内容确认页，over18=1 才能拿到真实搜索结果；
  // locale=zh 固定中文标题，避免不同出口 IP 拿到英文/日文标题导致匹配失败。
  // 搜索接口要求登录：设置里填了 javdb 账号 Cookie 时用用户的（含 _jdb_session）。
  const defaultCookie = 'over18=1; locale=zh';
  const cookie = ctx.cookie ? `${ctx.cookie.replace(/;\s*$/,'')}; ${defaultCookie}` : defaultCookie;
  let url = '';
  let html = '';
  for (const term of numVariants(ctx.number)) {
    const search = `${base}/search?q=${encodeURIComponent(term)}&f=all&locale=zh`;
    const page = await ctx.text(search, { headers: { Cookie: cookie }, referer: base + '/' }).catch(() => '');
    if (!page) continue;
    // javdb 的搜索接口已改为登录可见，未登录会被跳到 /login 并返回登录页
    if (/<form[^>]+action="[^"]*login/i.test(page) || /name="password"/i.test(page)) {
      throw Object.assign(new Error('javdb 搜索需要登录：请在设置 → 刮削源里为 javdb 填写账号 Cookie'), { code: 'ELOGIN' });
    }
    const boxes = [...page.matchAll(/<a\b([^>]*)>([\s\S]{0,700}?)<div[^>]+class="video-title"[^>]*>[\s\S]{0,120}?<strong>\s*([^<]+?)\s*<\/strong>/gi)];
    const hit = boxes.map((m) => {
      const href = (m[1].match(/href="([^"]+)"/i) || [])[1] || '';
      return { href, number: plain(m[3]) };
    }).find((x) => x.href && sameNumber(x.number, ctx.number)) || null;
    if (hit) {
      url = hit.href.startsWith('http') ? hit.href : base + hit.href;
      html = await ctx.text(url, { headers: { Cookie: cookie }, referer: search });
      break;
    }
  }
  if (!html) return null;
  const number = pick(html, /data-clipboard-text="([^"]+)"/i) || ctx.number;
  const title = pick(html, /<strong[^>]+class="current-title"[^>]*>([\s\S]{1,200}?)<\/strong>/i)
    || pick(html, /<h2[^>]+class="title is-4"[^>]*>([\s\S]{1,200}?)<\/h2>/i);
  if (!title) return null;
  const actors = afterLabel(html, ['演員:', '演员:'], 900);
  const release = toDate(afterLabel(html, ['日期:', '日期：'], 300).join(' '));
  const runtime = toRuntime(afterLabel(html, ['時長:', '时长:'], 300).join(' '));
  const studios = afterLabel(html, ['片商:', '片商：'], 400);
  const publisher = afterLabel(html, ['發行:', '发行:'], 400);
  const series = afterLabel(html, ['系列:', '系列：'], 400);
  const directors = afterLabel(html, ['導演:', '导演:'], 400);
  const tags = afterLabel(html, ['類別:', '类别:'], 900);
  return {
    sourceUrl: url,
    meta: baseMeta({
      title,
      year: release ? Number(release.slice(0, 4)) : null,
      premiered: release,
      runtimeMin: runtime,
      genres: tags.slice(0, 8),
      tags: [number, ...tags].filter(Boolean).slice(0, 10),
      actors: actorList(actors),
      directors,
      studios: studios.length ? studios : publisher,
      countries: ['日本'],
    }),
  };
}

/* ---------------- avsox（JSON API） ---------------- */

async function avsox(ctx) {
  const base = ctx.base || 'https://avsox.click';
  const lang = 'cn';
  const home = await ctx.text(`${base}/${lang}/`, { referer: base + '/' }).catch(() => '');
  const token = pick(home, /<meta[^>]+name="csrf-token"[^>]+content="([^"]+)"/i);
  const headers = {
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: base,
    Referer: `${base}/${lang}/`,
    ...(token ? { 'X-CSRF-Token': token } : {}),
  };
  const post = async (method, payload) => {
    const res = await ctx.request(`${base}/javu/data/api/${method}`, {
      method: 'POST', headers, body: JSON.stringify(payload), referer: `${base}/${lang}/`,
    });
    const txt = res.body.toString('utf8');
    let j = null;
    try { j = JSON.parse(txt); } catch { return null; }
    return j && j.code === 200 ? j.data : null;
  };
  const list = await post('search', [{ search: ctx.number, lang }, 60, 1]);
  if (!Array.isArray(list) || !list.length) return null;
  const hit = list.find((x) => sameNumber(x.movieFanHao, ctx.number)) || null;
  if (!hit || !hit.movieId) return null;
  const d = await post('getMovie', [hit.movieId, lang]);
  if (!d || typeof d !== 'object') return null;
  const name = (o, p) => {
    if (!o) return '';
    for (const k of ['', '_ja', '_en', '_cn', '_tw']) {
      const v = o[p + 'Name' + k];
      if (v) return String(v).trim();
    }
    return '';
  };
  const release = toDate(d.releaseDate);
  const title = d.title || d.title_ja || d.title_cn || d.title_tw || d.title_en || '';
  if (!title) return null;
  return {
    sourceUrl: `${base}/${lang}/movies/${hit.movieId}`,
    meta: baseMeta({
      title,
      year: release ? Number(release.slice(0, 4)) : null,
      premiered: release,
      runtimeMin: Number(d.length) || 0,
      plot: String(d.description || d.description_cn || '').slice(0, 2000),
      genres: (d.genre || []).map((g) => name(g, 'genre')).filter(Boolean).slice(0, 8),
      tags: [d.movieFanHao, ...(d.genre || []).map((g) => name(g, 'genre'))].filter(Boolean).slice(0, 10),
      actors: actorList((d.star || []).map((s) => name(s, 'star')).filter(Boolean)),
      studios: [name(d.studio, 'studio')].filter(Boolean),
      directors: [name(d.director, 'director')].filter(Boolean),
      countries: ['日本'],
    }),
  };
}

/* ---------------- mgstage ---------------- */

async function mgstage(ctx) {
  const base = ctx.base || 'https://www.mgstage.com';
  const cookie = 'adc=1';
  for (const num of numVariants(ctx.number)) {
    const url = `${base}/product/product_detail/${encodeURIComponent(num)}/`;
    const page = await ctx.text(url, { headers: { Cookie: cookie }, referer: base + '/' }).catch(() => '');
    if (!page) continue;
    const title = pick(page, /<div[^>]+id="center_column"[^>]*>[\s\S]{0,400}?<h1[^>]*>([\s\S]{1,200}?)<\/h1>/i)
      || pick(page, /<h1[^>]*>([\s\S]{1,200}?)<\/h1>/i);
    if (!title) continue;
    const td = (label) => {
      const re = new RegExp(`<th[^>]*>[^<]*${label}[^<]*<\\/th>\\s*<td[^>]*>([\\s\\S]{1,600}?)<\\/td>`, 'i');
      return pick(page, re);
    };
    const tdLinks = (label) => pickAll(page, new RegExp(`<th[^>]*>[^<]*${label}[^<]*<\\/th>\\s*<td[^>]*>([\\s\\S]{1,600}?)<\\/td>`, 'i'));
    const tags = tdLinks('ジャンル').slice(0, 8);
    const release = toDate(td('配信開始日') || td('発売日'));
    const runtime = toRuntime(td('収録時間'));
    const actors = tags.includes('素人') ? [] : pickAll(page, /href="[^"]*\/(?:actress|star)\/[^"]*"[^>]*>([\s\S]{1,30}?)<\/a>/i);
    return {
      sourceUrl: url,
      meta: baseMeta({
        title,
        year: release ? Number(release.slice(0, 4)) : null,
        premiered: release,
        runtimeMin: runtime,
        genres: tags,
        tags: [num, ...tags].slice(0, 10),
        actors: actorList(actors.length ? actors : tdLinks('出演')),
        studios: [td('メーカー')].filter(Boolean),
        countries: ['日本'],
      }),
    };
  }
  return null;
}

/* ---------------- FC2 ---------------- */

function fc2Digits(number) {
  const raw = String(number || '').replace(/^FC2[-_]?(?:PPV[-_]?)?/i, '').replace(/[^\d]/g, '');
  return /^\d{4,}$/.test(raw) ? raw : '';
}

async function fc2(ctx) {
  const base = ctx.base || 'https://adult.contents.fc2.com';
  const id = fc2Digits(ctx.number);
  if (!id) return null;
  const url = `${base}/article/${id}/`;
  const page = await ctx.text(url, { referer: base + '/' }).catch(() => '');
  if (!page || !/data-section="userInfo"/.test(page)) return null;
  const title = pick(page, /class="items_article_MainitemThumb"[\s\S]{0,400}?<img[^>]+alt="([^"]+)"/i);
  if (!title) return null;
  const release = toDate(pick(page, /販売日[\s\S]{0,120}?(\d{4}\/\d{1,2}\/\d{1,2})/i));
  const tags = pickAll(page, /<a[^>]+class="tag tagTag"[^>]*>([\s\S]{1,20}?)<\/a>/i).slice(0, 8);
  const studio = pickAll(page, /class="items_article_headerInfo"[\s\S]{0,900}?<li[^>]*>[\s\S]{0,120}?<a[^>]*>([\s\S]{1,30}?)<\/a>/i).pop() || '';
  return {
    sourceUrl: url,
    meta: baseMeta({
      title,
      year: release ? Number(release.slice(0, 4)) : null,
      premiered: release,
      plot: pick(page, /<meta[^>]+name="description"[^>]+content="([^"]*)"/i).slice(0, 2000),
      genres: tags,
      tags: [`FC2-PPV-${id}`, ...tags].slice(0, 10),
      studios: studio ? [studio] : [],
      countries: ['日本'],
    }),
  };
}

/* ---------------- fc2ppvdb ---------------- */

async function fc2ppvdb(ctx) {
  const base = ctx.base || 'https://fc2ppvdb.com';
  const id = fc2Digits(ctx.number);
  if (!id) return null;
  const url = `${base}/articles/${id}`;
  const page = await ctx.text(url, { referer: base + '/' }).catch(() => '');
  if (!page) return null;
  const title = pick(page, /<h1[^>]+class="title"[^>]*>([\s\S]{1,300}?)<\/h1>/i)
    || pick(page, /<h2[^>]+class="title"[^>]*>([\s\S]{1,300}?)<\/h2>/i);
  if (!title) return null;
  const actors = pickAll(page, /href="[^"]*\/actresses\/[^"]*"[^>]*>([\s\S]{1,30}?)<\/a>/i);
  const tags = pickAll(page, /href="[^"]*\/tags\/[^"]*"[^>]*>([\s\S]{1,30}?)<\/a>/i).slice(0, 8);
  const release = toDate(pick(page, /<time[^>]*datetime="([^"]+)"/i) || pick(page, /<time[^>]*>([^<]+)<\/time>/i));
  return {
    sourceUrl: url,
    meta: baseMeta({
      title,
      year: release ? Number(release.slice(0, 4)) : null,
      premiered: release,
      genres: tags,
      tags: [`FC2-${id}`, ...tags].slice(0, 10),
      actors: actorList(actors),
      countries: ['日本'],
    }),
  };
}

/* ---------------- freejavbt ---------------- */

async function freejavbt(ctx) {
  const base = ctx.base || 'https://freejavbt.com';
  for (const num of numVariants(ctx.number)) {
    const search = `${base}/search/${encodeURIComponent(num)}`;
    const page = await ctx.text(search, { referer: base + '/' }).catch(() => '');
    if (!page) continue;
    const items = [...page.matchAll(/<div[^>]+class="[^"]*(?:category-page|video-list-item)[^"]*"[\s\S]{0,800}?<a[^>]+href="([^"]+)"/gi)];
    const hit = items.find((m) => sameNumber(decodeURIComponent(String(m[1]).split('/').pop()), ctx.number)) || null;
    if (!hit) continue;
    const url = hit[1].startsWith('http') ? hit[1] : base + hit[1];
    const detail = await ctx.text(url, { referer: search }).catch(() => '');
    const title = pick(detail, /<h1[^>]*>([\s\S]{1,300}?)<\/h1>/i)
      .replace(/\s*(免費AV在線看|免费AV在线看|Watch for free)\s*$/i, '')
      .replace(new RegExp('^' + num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*', 'i'), '')
      .trim();
    if (!title) continue;
    const release = toDate(pick(detail, /(20\d{2}-\d{2}-\d{2})/i));
    const runtime = toRuntime(pick(detail, /(?:时长|時間|Duration)[:：]?\s*(\d{1,3})/i));
    const actors = pickAll(detail, /<a[^>]+class="[^"]*actress[^"]*"[^>]*>([\s\S]{1,30}?)<\/a>/i);
    const tags = pickAll(detail, /class="[^"]*single-video-meta[^"]*"[\s\S]{0,400}?class="[^"]*btn-danger[^"]*"[^>]*>([\s\S]{1,30}?)<\/a>/i).slice(0, 8);
    return {
      sourceUrl: url,
      meta: baseMeta({
        title,
        year: release ? Number(release.slice(0, 4)) : null,
        premiered: release,
        runtimeMin: runtime,
        genres: tags,
        tags: [num, ...tags].slice(0, 10),
        actors: actorList(actors),
        countries: ['日本'],
      }),
    };
  }
  return null;
}

/* ---------------- iqqtv / airav ---------------- */

async function iqqtv(ctx) {
  const base = ctx.base || 'https://iqqtv.xyz';
  const headers = { 'Accept-Language': 'zh-CN,zh;q=0.9' };
  for (const num of numVariants(ctx.number)) {
    const search = `${base}/cn/search.php?kw=${encodeURIComponent(num)}`;
    const page = await ctx.text(search, { headers, referer: base + '/cn/' }).catch(() => '');
    if (!page || /window\.location\.href\s*=\s*"\/lander/.test(page)) continue;
    const links = [...page.matchAll(/<span[^>]+class="title"[^>]*>[\s\S]{0,200}?<a[^>]+href="([^"]+)"[^>]*title="([^"]*)"/gi)];
    const hit = links.find((m) => plain(m[2]).split(/\s+/).some((tok) => sameNumber(tok, ctx.number))) || null;
    if (!hit) continue;
    const href = hit[1].replace(/^\/(cn|jp|en)\//, '');
    const url = `${base}/cn/${href.replace(/^\//, '')}`;
    const detail = await ctx.text(url, { headers, referer: search }).catch(() => '');
    const title = pick(detail, /<h1[^>]+class="h4 b"[^>]*>([\s\S]{1,300}?)<\/h1>/i);
    if (!title) continue;
    const number = pick(detail, /<div[^>]+class="number"[^>]*>([\s\S]{1,40}?)<\/div>/i) || num;
    const release = toDate(pick(detail, /<div[^>]+class="date"[^>]*>([\s\S]{1,40}?)<\/div>/i));
    const tags = pickAll(detail, /href="[^"]*tag[^"]*"[^>]*>([\s\S]{1,30}?)<\/a>/i).slice(0, 8);
    const actors = pickAll(detail, /href="[^"]*actor[^"]*"[^>]*>\s*<span[^>]*>([\s\S]{1,30}?)<\/span>/i);
    const plot = pick(detail, /<div[^>]+class="[^"]*intro[^"]*"[^>]*>[\s\S]{0,200}?<p[^>]*>([\s\S]{1,1200}?)<\/p>/i);
    return {
      sourceUrl: url,
      meta: baseMeta({
        title: title.replace(new RegExp('\\s*' + number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i'), '').trim() || title,
        year: release ? Number(release.slice(0, 4)) : null,
        premiered: release,
        plot: plot.slice(0, 2000),
        genres: tags,
        tags: [number, ...tags].slice(0, 10),
        actors: actorList(actors),
        countries: ['日本'],
      }),
    };
  }
  return null;
}

/* ---------------- getchu ---------------- */

async function getchu(ctx) {
  const base = ctx.base || 'https://www.getchu.com';
  const headers = { Cookie: 'getchu_adalt_flag=getchu.com; gc=gc' };
  for (const num of numVariants(ctx.number)) {
    const search = `${base}/php/nsearch.phtml?search_keyword=${encodeURIComponent(num)}&gc=gc`;
    const page = await ctx.text(search, { headers, referer: base + '/' }).catch(() => '');
    if (!page) continue;
    const href = pick(page, /<a[^>]+href="([^"]*soft\.phtml[^"]*)"/i);
    if (!href) continue;
    const url = href.startsWith('http') ? href : base + href;
    const detail = await ctx.text(url, { headers, referer: search }).catch(() => '');
    const title = pick(detail, /<h1[^>]+id="soft-title"[^>]*>([\s\S]{1,300}?)<\/h1>/i);
    if (!title) continue;
    const release = toDate(pick(detail, /発売日[\s\S]{0,200}?(\d{4}[-/年]\d{1,2}[-/月]\d{1,2})/i));
    const studio = pick(detail, /ブランド[\s\S]{0,300}?<a[^>]*>([\s\S]{1,40}?)<\/a>/i);
    const tags = pickAll(detail, /href="[^"]*genre[^"]*"[^>]*>([\s\S]{1,30}?)<\/a>/i).slice(0, 8);
    return {
      sourceUrl: url,
      meta: baseMeta({
        title,
        year: release ? Number(release.slice(0, 4)) : null,
        premiered: release,
        genres: tags,
        tags: [...new Set([num, ...tags])].slice(0, 10),
        studios: studio ? [studio] : [],
        countries: ['日本'],
      }),
    };
  }
  return null;
}

const ADAPTERS = {
  javbus,
  javdb,
  avsox,
  mgstage,
  fc2,
  fc2ppvdb,
  freejavbt,
  iqqtv,
  airav: iqqtv,
  getchu,
};

function hasAdapter(id) {
  return !!ADAPTERS[id];
}

async function searchItem(adapterId, ctx) {
  const fn = ADAPTERS[adapterId];
  if (!fn) return null;
  return fn(ctx);
}

module.exports = { searchItem, hasAdapter, ADAPTER_IDS: Object.keys(ADAPTERS) };
