'use strict';
/**
 * 刮削源注册表：内置站点定义 + 用户覆盖配置（启用/停用、API Key、代理、排序、自定义源）。
 *
 * 约定：
 * - 内置源只在代码里定义一次，用户改动落在 cfg.scrape.sources[id]
 * - 每个源都属于 item（影片）或 actor（演员）或 both
 * - adapter 决定用哪种解析器：tmdb / douban / laoshi / wikipedia / minnano / gfriends /
 *   theporndb / html（通用搜索页解析）/ none（仅登记与连通性检测）
 */

const BUILTIN = [
  {
    id: 'tmdb',
    name: 'TMDB',
    kind: 'item',
    group: '通用',
    base: 'https://www.themoviedb.org',
    probe: 'https://api.themoviedb.org/3/configuration',
    adapter: 'tmdb',
    needKey: true,
    order: 10,
    note: '需要 API Key，影视资料最全',
  },
  {
    id: 'douban',
    name: '豆瓣',
    kind: 'item',
    group: '通用',
    base: 'https://movie.douban.com',
    probe: 'https://movie.douban.com/j/subject_suggest?q=%E6%B5%8B%E8%AF%95',
    adapter: 'douban',
    order: 20,
    note: '中文影视资料，无需 Key',
  },
  {
    id: 'localframe',
    name: '本地随机帧',
    kind: 'item',
    group: '通用',
    base: '',
    probe: '',
    adapter: 'localframe',
    order: 990,
    defaultEnabled: false,
    note: '从本地视频随机抽一帧作为封面/背景，不联网；启用后排在最后兜底',
  },
  {
    id: 'wikipedia',
    name: '维基百科',
    kind: 'actor',
    group: '演员',
    base: 'https://www.wikidata.org',
    probe: 'https://www.wikidata.org/w/api.php?action=query&format=json&meta=siteinfo',
    adapter: 'wikipedia',
    actorOrder: 130,
    order: 100,
    note: '演员生平与简介',
  },
  {
    id: 'laoshi',
    name: '老师图鉴',
    kind: 'actor',
    group: '演员',
    base: 'https://laoshi.ink',
    probe: 'https://laoshi.ink/assets/data/light/jav.json',
    adapter: 'laoshi',
    actorOrder: 90,
    order: 110,
    note: '日文演员索引，一次请求即可批量匹配',
  },
  {
    id: 'minnano',
    name: 'minnano',
    kind: 'actor',
    group: '演员',
    base: 'https://www.minnano-av.com',
    probe: 'https://www.minnano-av.com/',
    search: 'https://www.minnano-av.com/search_result.php?search_scope=actress&search_word={qEnc}',
    adapter: 'minnano',
    actorOrder: 140,
    order: 120,
    note: '日文演员资料与别名',
  },
  {
    id: 'gfriends',
    name: 'gfriends',
    kind: 'actor',
    group: '演员',
    base: 'https://github.com/gfriends/gfriends',
    probe: 'https://raw.githubusercontent.com/gfriends/gfriends/master/Filetree.json',
    adapter: 'gfriends',
    actorAdapter: 'gfriends',
    actorOrder: 135,
    order: 130,
    note: '头像索引，按姓名匹配本地演员头像；索引一次加载后缓存 24 小时',
  },
  {
    id: 'javbus',
    name: 'javbus',
    kind: 'both',
    group: '影片',
    base: 'https://www.javbus.com',
    probe: 'https://www.javbus.com/',
    search: 'https://www.javbus.com/search/{qEnc}&type=1',
    actorAdapter: 'javbus',
    actorOrder: 115,
    adapter: 'javbus',
    order: 200,
    note: '番号/标题检索，含演员与厂牌；演员页可补生日身高',
  },
  {
    id: 'javdb',
    name: 'javdb',
    kind: 'item',
    group: '影片',
    base: 'https://javdb.com',
    probe: 'https://javdb.com/',
    search: 'https://javdb.com/search?q={qEnc}&f=all',
    adapter: 'javdb',
    order: 210,
    note: '番号检索，封面与评分',
  },
  {
    id: 'avsox',
    name: 'avsox',
    kind: 'item',
    group: '影片',
    base: 'https://avsox.click',
    probe: 'https://avsox.click/',
    search: 'https://avsox.click/cn/search/{qEnc}',
    adapter: 'avsox',
    order: 220,
    note: '海外镜像站，稳定性一般',
  },
  {
    id: 'dmm',
    name: 'dmm',
    kind: 'item',
    group: '影片',
    base: 'https://www.dmm.co.jp',
    probe: 'https://www.dmm.co.jp/',
    search: 'https://www.dmm.co.jp/search/=/searchstr={qEnc}/',
    adapter: 'html',
    order: 230,
    note: '日本官方站，需日本 IP 时更稳定',
  },
  {
    id: 'mgstage',
    name: 'mgstage',
    kind: 'item',
    group: '影片',
    base: 'https://www.mgstage.com',
    probe: 'https://www.mgstage.com/',
    search: 'https://www.mgstage.com/search/cSearch.php?search_word={qEnc}',
    adapter: 'mgstage',
    order: 240,
    note: '厂牌官方站，反爬较严',
  },
  {
    id: 'attackers',
    name: 'official',
    kind: 'item',
    group: '影片',
    base: 'https://attackers.net',
    probe: 'https://attackers.net/',
    search: 'https://attackers.net/search/?q={qEnc}',
    adapter: 'html',
    order: 250,
    note: 'attackers 厂牌官网',
  },
  {
    id: 'fc2',
    name: 'fc2',
    kind: 'item',
    group: '影片',
    base: 'https://adult.contents.fc2.com',
    probe: 'https://adult.contents.fc2.com/',
    search: 'https://adult.contents.fc2.com/search/?q={qEnc}',
    adapter: 'fc2',
    order: 260,
    note: 'FC2 卖场',
  },
  {
    id: 'fc2ppvdb',
    name: 'fc2ppvdb',
    kind: 'item',
    group: '影片',
    base: 'https://fc2ppvdb.com',
    probe: 'https://fc2ppvdb.com/',
    search: 'https://fc2ppvdb.com/search?q={qEnc}',
    adapter: 'fc2ppvdb',
    order: 270,
    note: 'FC2 作品资料库，常被 Cloudflare 拦截',
  },
  {
    id: 'getchu',
    name: 'getchu',
    kind: 'item',
    group: '影片',
    base: 'https://www.getchu.com',
    probe: 'https://www.getchu.com/',
    search: 'https://www.getchu.com/php/search.phtml?search_keyword={qEnc}',
    adapter: 'getchu',
    order: 280,
    note: 'PC 作品资料站',
  },
  {
    id: 'avbase',
    name: 'avbase',
    kind: 'item',
    group: '影片',
    base: 'https://www.avbase.net',
    probe: 'https://www.avbase.net/',
    search: 'https://www.avbase.net/search?q={qEnc}',
    adapter: 'html',
    order: 290,
    note: '作品与人名交叉索引',
  },
  {
    id: 'freejavbt',
    name: 'freejavbt',
    kind: 'item',
    group: '影片',
    base: 'https://freejavbt.com',
    probe: 'https://freejavbt.com/',
    search: 'https://freejavbt.com/search/{qEnc}',
    adapter: 'freejavbt',
    order: 300,
    note: 'BT 资料站，含封面与截图',
  },
  {
    id: 'iqqtv',
    name: 'iqqtv',
    kind: 'item',
    group: '影片',
    base: 'https://iqqtv.xyz',
    probe: 'https://iqqtv.xyz/',
    search: 'https://iqqtv.xyz/cn/search/{qEnc}',
    adapter: 'iqqtv',
    order: 310,
    note: '镜像站，域名常变',
  },
  {
    id: 'airav',
    name: 'airav',
    kind: 'item',
    group: '影片',
    base: 'https://airav.io',
    probe: 'https://airav.io/',
    search: 'https://airav.io/cn/search/{qEnc}',
    adapter: 'iqqtv',
    order: 320,
    note: '镜像站，域名常变',
  },
  {
    id: 'theporndb',
    name: 'theporndb',
    kind: 'item',
    group: '影片',
    base: 'https://www.theporndb.net',
    probe: 'https://api.theporndb.net/movies?q=test',
    search: 'https://api.theporndb.net/movies?q={qEnc}',
    adapter: 'theporndb',
    needKey: true,
    order: 330,
    note: '需要 api_token，缺凭据时探测为「无法探测」',
  },
];

const BUILTIN_MAP = new Map(BUILTIN.map((s) => [s.id, s]));

function sourceConfig(cfg, id) {
  const all = (cfg && cfg.scrape && cfg.scrape.sources) || {};
  return all[id] || {};
}

/** 合并内置定义与用户配置，得到生效的源列表 */
function listSources(cfg) {
  const all = (cfg && cfg.scrape && cfg.scrape.sources) || {};
  const out = [];
  const seen = new Set();
  for (const def of BUILTIN) {
    const c = all[def.id] || {};
    seen.add(def.id);
    out.push({
      ...def,
      base: c.base || def.base,
      enabled: c.enabled !== undefined ? c.enabled !== false : def.defaultEnabled !== false,
      apiKey: c.apiKey || '',
      proxy: c.proxy || '',
      cookie: c.cookie || '',
      order: c.order == null ? def.order : Number(c.order),
      actorOrder: c.actorOrder == null ? (def.actorOrder || def.order) : Number(c.actorOrder),
      custom: false,
      requireKey: !!def.needKey,
    });
  }
  for (const [id, c] of Object.entries(all)) {
    if (seen.has(id) || !c || !c.custom) continue;
    out.push({
      id,
      name: c.name || id,
      kind: c.kind === 'actor' ? 'actor' : c.kind === 'both' ? 'both' : 'item',
      group: '自定义',
      base: c.base || '',
      probe: c.probe || c.base || '',
      search: c.search || '',
      adapter: c.adapter || 'none',
      needKey: !!c.needKey,
      note: c.note || '自定义接口',
      enabled: c.enabled !== false,
      apiKey: c.apiKey || '',
      proxy: c.proxy || '',
      cookie: c.cookie || '',
      order: c.order == null ? 900 : Number(c.order),
      actorOrder: c.actorOrder == null ? (Number(c.order) || 900) : Number(c.actorOrder),
      custom: true,
      requireKey: !!c.needKey,
    });
  }
  out.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return out;
}

function getSource(cfg, id) {
  return listSources(cfg).find((s) => s.id === id) || null;
}

function sanitizeId(id) {
  return String(id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function ensureBucket(cfg) {
  if (!cfg.scrape) cfg.scrape = {};
  if (!cfg.scrape.sources || typeof cfg.scrape.sources !== 'object') cfg.scrape.sources = {};
  return cfg.scrape.sources;
}

/** 修改一个源（内置/自定义通用） */
function updateSource(cfg, id, patch = {}) {
  const src = getSource(cfg, id);
  if (!src) throw Object.assign(new Error('刮削源不存在'), { statusCode: 404 });
  const bucket = ensureBucket(cfg);
  const cur = bucket[id] || {};
  const next = { ...cur };
  if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
  if (patch.apiKey !== undefined) next.apiKey = String(patch.apiKey || '').trim();
  if (patch.base !== undefined) {
    const base = String(patch.base || '').trim();
    if (base && !/^https?:\/\//i.test(base)) throw Object.assign(new Error('站点地址必须以 http(s):// 开头'), { statusCode: 400 });
    next.base = base;
  }
  if (patch.proxy !== undefined) {
    const proxy = String(patch.proxy || '').trim();
    if (proxy && !/^([a-z0-9+]+:\/\/)?[^\s/]+:\d+$/i.test(proxy)) throw Object.assign(new Error('代理格式应为 host:port'), { statusCode: 400 });
    next.proxy = proxy;
  }
  if (patch.order !== undefined) next.order = Number(patch.order) || 0;
  if (patch.actorOrder !== undefined) next.actorOrder = Number(patch.actorOrder) || 0;
  // 站点登录/成人验证 Cookie（如 javdb 需账号会话），留空则用内置默认值
  if (patch.cookie !== undefined) next.cookie = String(patch.cookie || '').trim().slice(0, 4000);
  if (patch.note !== undefined) next.note = String(patch.note || '');
  if (src.custom) {
    if (patch.name !== undefined) next.name = String(patch.name || '').trim() || id;
    if (patch.probe !== undefined) next.probe = String(patch.probe || '').trim();
    if (patch.search !== undefined) next.search = String(patch.search || '').trim();
    if (patch.kind !== undefined) next.kind = patch.kind === 'actor' ? 'actor' : patch.kind === 'both' ? 'both' : 'item';
  }
  bucket[id] = next;
  return getSource(cfg, id);
}

/** 批量保存拖拽后的优先级；ids 必须覆盖当前该类型的全部来源，避免旧页面覆盖新来源 */
function reorderSourceOrders(cfg, orders) {
  const plans = [];
  for (const mode of ['item', 'actor']) {
    if (!orders || orders[mode] === undefined) continue;
    const all = listSources(cfg).filter((s) => (mode === 'actor' ? (s.kind === 'actor' || s.kind === 'both') : s.kind !== 'actor'));
    const wanted = Array.from(new Set((Array.isArray(orders[mode]) ? orders[mode] : []).map((x) => String(x || '').trim()).filter(Boolean)));
    const known = new Set(all.map((s) => s.id));
    if (wanted.length !== all.length || wanted.some((id) => !known.has(id))) {
      throw Object.assign(new Error('排序列表与当前接口不一致，请刷新后重试'), { statusCode: 409 });
    }
    plans.push({ mode, wanted });
  }
  if (!plans.length) throw Object.assign(new Error('缺少排序数据'), { statusCode: 400 });
  const bucket = ensureBucket(cfg);
  for (const plan of plans) {
    const key = plan.mode === 'actor' ? 'actorOrder' : 'order';
    plan.wanted.forEach((id, index) => {
      bucket[id] = { ...(bucket[id] || {}), [key]: (index + 1) * 10 };
    });
  }
  return listSources(cfg);
}

function reorderSources(cfg, kind, ids) {
  return reorderSourceOrders(cfg, { [kind === 'actor' ? 'actor' : 'item']: ids });
}

function addSource(cfg, body = {}) {
  const id = sanitizeId(body.id);
  if (!id) throw Object.assign(new Error('缺少接口标识（只能包含字母、数字、- 和 _）'), { statusCode: 400 });
  if (BUILTIN_MAP.has(id)) throw Object.assign(new Error('该标识与内置源冲突'), { statusCode: 409 });
  const bucket = ensureBucket(cfg);
  if (bucket[id]) throw Object.assign(new Error('该接口已存在'), { statusCode: 409 });
  const base = String(body.base || '').trim();
  const probe = String(body.probe || '').trim() || base;
  if (!/^https?:\/\//i.test(probe)) throw Object.assign(new Error('检测地址必须以 http(s):// 开头'), { statusCode: 400 });
  bucket[id] = {
    custom: true,
    name: String(body.name || id).trim().slice(0, 40) || id,
    kind: body.kind === 'actor' ? 'actor' : body.kind === 'both' ? 'both' : 'item',
    base,
    probe,
    search: String(body.search || '').trim(),
    adapter: 'none',
    enabled: body.enabled !== false,
    apiKey: String(body.apiKey || '').trim(),
    proxy: String(body.proxy || '').trim(),
    note: String(body.note || '自定义接口').slice(0, 120),
    order: Number(body.order) || 900,
    actorOrder: Number(body.actorOrder) || Number(body.order) || 900,
  };
  return getSource(cfg, id);
}

function removeSource(cfg, id) {
  if (BUILTIN_MAP.has(id)) throw Object.assign(new Error('内置接口不能删除，只能停用'), { statusCode: 400 });
  const bucket = ensureBucket(cfg);
  if (!bucket[id] || !bucket[id].custom) throw Object.assign(new Error('接口不存在'), { statusCode: 404 });
  delete bucket[id];
  for (const lib of (cfg.libraries || [])) {
    if (Array.isArray(lib.scrapeSources)) lib.scrapeSources = lib.scrapeSources.filter((x) => x !== id);
  }
  return { ok: true };
}

/** 某个媒体库实际使用的源：库内指定优先，否则用全局启用列表 */
function resolveSources(cfg, lib, kind) {
  const all = listSources(cfg).filter((s) => s.enabled && (s.kind === kind || s.kind === 'both'));
  if (kind === 'actor') {
    // 演员刮削有独立的顺序：索引型源优先，逐人抓页的源靠后
    all.sort((a, b) => (a.actorOrder || a.order) - (b.actorOrder || b.order) || a.id.localeCompare(b.id));
  }
  const libIds = lib && Array.isArray(lib.scrapeSources) ? lib.scrapeSources.filter(Boolean) : [];
  if (!libIds.length) {
    return all.filter((s) => (kind === 'actor' ? s.kind !== 'item' : s.kind !== 'actor'));
  }
  const map = new Map(all.map((s) => [s.id, s]));
  const chosen = libIds.map((id) => map.get(id)).filter(Boolean);
  // 媒体库限定接口只决定「选用哪些」，具体先后仍服从全局拖动排序
  chosen.sort((a, b) => {
    const ka = kind === 'actor' ? (a.actorOrder || a.order) : (a.order || a.actorOrder);
    const kb = kind === 'actor' ? (b.actorOrder || b.order) : (b.order || b.actorOrder);
    return ka - kb || a.id.localeCompare(b.id);
  });
  return chosen;
}

function parseSearchUrl(src, query) {
  const tpl = src.search || '';
  if (!tpl) return '';
  return tpl
    .replace(/\{qEnc\}/g, encodeURIComponent(query))
    .replace(/\{q\}/g, query)
    .replace(/\{qRaw\}/g, query);
}

/** 内置源完整清单（用于文档/自检） */
function builtinIds() { return BUILTIN.map((s) => s.id); }

module.exports = {
  BUILTIN,
  builtinIds,
  listSources,
  getSource,
  updateSource,
  reorderSources,
  reorderSourceOrders,
  addSource,
  removeSource,
  resolveSources,
  parseSearchUrl,
  ensureBucket,
};
