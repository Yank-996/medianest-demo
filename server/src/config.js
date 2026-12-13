'use strict';
/**
 * 配置加载/保存。所有路径统一解析为绝对路径，兼容 Windows 盘符与 Linux 挂载点。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { readJson, writeJson, ensureDir, sha1 } = require('./util');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

const DEFAULTS = {
  serverName: '影栖 MediaNest',
  port: 8099,
  bind: '0.0.0.0',
  dataDir: 'data',
  cacheDir: 'cache',
  logLevel: 'info',
  ffmpegPath: 'auto',       // auto | 绝对路径
  ffprobePath: 'auto',
  libraries: [],
  scan: {
    concurrency: 3,          // 云盘扫描/缓存的并发数（太高会触发网盘限流）
    // 入库计划：启动时扫描 + 定时发现新媒体
    schedule: {
      onStart: true,         // 服务启动后扫描 scanOnStart 的媒体库
      mode: 'off',           // off | interval | daily
      intervalMinutes: 360,  // interval 模式：每隔多少分钟扫描一次
      dailyTime: '03:00',    // daily 模式：每天几点扫描
    },
    imagePool: 3,            // 图片预取并发
    followSymlinks: false,
    maxDepth: 8,
    skipDirs: ['#recycle', '@eaDir', '.git', 'System Volume Information', '$RECYCLE.BIN'],
    cloudTimeoutMs: 25000,   // 单次云盘 IO 超时
    cloudRetries: 2,
    cacheVerifyHours: 24,    // 云盘 nfo/图片缓存校验间隔（0 = 每次）
    prefetchImages: true,    // 扫描后台把云盘图片抓到本地缓存
    prefetchNfo: true,
    prefetchEpisodeThumbs: false, // 剧集缩略图量很大，默认打开详情页时再抓
    statMediaFiles: true,    // 读取视频/音频文件大小与时间（每个文件一次 stat）
  },
  playback: {
    preferDirectPlay: true,
    maxTranscodeHeight: 1080,
    videoBitrate: '6M',
    audioBitrate: '160k',
    transcodePreset: 'veryfast',
    transcodeCrf: 23,
    seekRestart: true,       // 转码流用 ?t= 重开实现快进
  },
  // 网络出口：刮削、图片下载、连通性检测统一走这里
  network: {
    proxy: '',               // 支持 http://127.0.0.1:7890、127.0.0.1:7890、socks5://127.0.0.1:7891
    proxyEnabled: true,      // 关掉即强制直连（代理没开时也会自动回退直连）
    useSystemProxy: true,    // 未填代理时跟随 Windows 系统代理；javbus/javdb 这类被污染域名直连必超时
    timeoutMs: 15000,
    retries: 1,              // 网络类失败重试次数
    hostIntervalMs: 900,     // 同一站点两次请求最小间隔，避免「刮几个就被封」
    perHostConcurrency: 1,   // 同一站点并发（1 = 串行，最稳）
    cooldownMs: 300000,      // 连续失败后的冷却时间
  },
  scrape: {
    enabled: true,
    provider: 'auto',        // auto | douban | tmdb
    douban: true,
    tmdbApiKey: '',          // 填入 TMDB API Key 后才启用 TMDB
    timeoutMs: 15000,
    sourceTimeoutMs: 12000,  // 单站点适配器超时上限，避免被风控站点（年龄确认页）拖死整批刮削
    fallbackFrame: true,     // 匹配失败时随机截取一帧作为封面
    scanAuto: true,          // 扫描完成后，自动刮削该库尚未刮削的电影/剧集
    scanAutoDelayMs: 300,    // 自动刮削任务启动前的缓冲，避免和扫描收尾抢资源
    batchConcurrency: 2,     // 批量条目刮削并发
    batchDelayMs: 300,       // 每次条目请求之间的间隔，降低站点限流风险
    itemBatchFailLimit: 20,  // 条目连续失败这么多次就暂停本次任务
    actorAuto: true,         // 打开演员页/刮削条目时自动补充演员资料
    actorProvider: 'auto',   // auto | tmdb | wikipedia | douban | laoshi | minnano
    actorMaxPerItem: 8,      // 单条目自动补充演员数量，避免一次发太多请求
    actorBatchConcurrency: 2,// 整库演员批量刮削并发
    actorBatchDelayMs: 400,  // 每次演员请求之间的间隔，降低站点限流风险
    actorBatchFailLimit: 12, // 连续失败这么多次就暂停本次任务，等待人工确认
    actorDetailPages: false, // 批量时默认只取索引，不逐人抓详情页（避免被封）
    sources: {},             // 每个刮削源的启用/Key/代理覆盖，见 sources.js
    maxTasks: 30,            // 刮削任务历史保留条数
  },
  auth: {
    enabled: false,          // 旧版全局访问令牌（兼容保留）
    token: '',
    usersEnabled: false,     // 开启后必须用账号登录；账号在「设置 → 用户与登录」管理
  },
  // 字幕库与在线字幕源。下载只写这里，不回写媒体目录。
  subtitles: {
    enabled: true,
    autoSearch: true,        // 打开播放器字幕面板时按标题自动模糊搜索
    language: 'zh-CN',       // 只收集中文字幕：zh-CN | zh-TW
    libraryDir: '',          // 空 = dataDir/subtitles；用户可指向已有字幕库
    maxResults: 20,
    sources: {
      subtitlecat: { enabled: true },       // 免 Key，HTML 搜索，仅站内已有中文
      subdl: { enabled: true, apiKey: '' }, // 免费 API Key
    },
  },
  ui: {
    language: 'zh-CN',
    posterSize: 'w342',
    backdropQuality: 70,
  },
};

function clone(obj) { return JSON.parse(JSON.stringify(obj)); }

function mergeDeep(base, extra) {
  if (Array.isArray(base)) return extra === undefined ? clone(base) : extra;
  if (typeof base !== 'object' || base === null) return extra === undefined ? base : extra;
  const out = Array.isArray(extra) ? extra : clone(base);
  if (!extra || typeof extra !== 'object') return out;
  for (const k of Object.keys(extra)) {
    if (base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = mergeDeep(base[k], extra[k]);
    } else {
      out[k] = extra[k];
    }
  }
  return out;
}

function findExecutable(name, explicit, projectRoot) {
  if (explicit && explicit !== 'auto') {
    const p = path.isAbsolute(explicit) ? explicit : path.resolve(projectRoot, explicit);
    return fs.existsSync(p) ? p : null;
  }
  const exe = process.platform === 'win32' ? name + '.exe' : name;
  const bundled = path.join(projectRoot, 'runtime', 'bin', exe);
  if (fs.existsSync(bundled)) return bundled;
  const candidates = process.platform === 'win32' ? ['where'] : ['which'];
  try {
    const r = spawnSync(candidates[0], [name], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0 && r.stdout) {
      const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
      if (first && fs.existsSync(first)) return first;
    }
  } catch { /* ignore */ }
  return null;
}

function normalizeLibrary(lib, projectRoot) {
  const type = ['movies', 'tvshows', 'music', 'mixed', 'homevideos'].includes(lib.type) ? lib.type : 'mixed';
  const name = String(lib.name || lib.path || '媒体库').trim();
  const libPath = String(lib.path || '').trim();
  // 一个媒体库可以有多个视频目录：paths 为权威字段，path 保留第一个用于兼容旧配置
  const rawPaths = Array.isArray(lib.paths) ? lib.paths : (libPath ? [libPath] : []);
  const paths = [];
  for (const p of rawPaths) {
    const v = String(p || '').trim();
    if (v && !paths.includes(v)) paths.push(v);
  }
  const primary = paths[0] || libPath;
  const id = String(lib.id || '').trim() || 'lib_' + sha1((paths.join('|') || libPath) + '|' + name).slice(0, 10);
  // 该库指定使用的刮削源；空数组 = 跟随全局启用列表
  const scrapeSources = Array.isArray(lib.scrapeSources)
    ? lib.scrapeSources.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 40)
    : [];
  return {
    id: id.replace(/[^\w.-]/g, '_'),
    name,
    type,
    path: primary,
    paths,
    kind: lib.kind === 'cloud' ? 'cloud' : 'local',
    enabled: lib.enabled !== false,
    scanOnStart: lib.scanOnStart !== false,
    // 云盘缓存策略：eager=扫描时后台全量缓存(默认), lazy=第一次访问时缓存
    cacheMode: lib.cacheMode === 'lazy' ? 'lazy' : 'eager',
    scrapeSources,
    createdAt: lib.createdAt || Date.now(),
  };
}

function loadConfig(opts = {}) {
  const projectRoot = opts.projectRoot || PROJECT_ROOT;
  const dataDir = path.resolve(projectRoot, opts.dataDir || DEFAULTS.dataDir);
  const configFile = path.resolve(opts.configFile || path.join(dataDir, 'config.json'));
  let user = {};
  try {
    if (fs.existsSync(configFile)) user = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (e) {
    // 配置损坏时备份，避免直接覆盖用户数据
    try { fs.copyFileSync(configFile, configFile + '.broken-' + Date.now()); } catch { /* ignore */ }
    user = {};
  }
  const cfg = mergeDeep(DEFAULTS, user);
  cfg.projectRoot = projectRoot;
  cfg.configFile = configFile;
  cfg.dataDir = path.resolve(projectRoot, cfg.dataDir || 'data');
  cfg.cacheDir = path.resolve(projectRoot, cfg.cacheDir || 'cache');
  cfg.port = Number(opts.port || process.env.DOYIN_PORT || cfg.port) || 8099;
  cfg.bind = opts.bind || cfg.bind || '0.0.0.0';
  cfg.ffmpeg = findExecutable('ffmpeg', cfg.ffmpegPath, projectRoot);
  cfg.ffprobe = findExecutable('ffprobe', cfg.ffprobePath, projectRoot);
  cfg.libraries = (Array.isArray(cfg.libraries) ? cfg.libraries : []).map((l) => normalizeLibrary(l, projectRoot));
  cfg.hostname = os.hostname();
  ensureDir(cfg.dataDir);
  ensureDir(cfg.cacheDir);
  ensureDir(path.join(cfg.dataDir, 'logs'));
  return cfg;
}

async function saveConfig(cfg) {
  const plain = { ...cfg };
  delete plain.projectRoot;
  delete plain.configFile;
  delete plain.ffmpeg;
  delete plain.ffprobe;
  delete plain.hostname;
  await writeJson(cfg.configFile, plain);
}

module.exports = { loadConfig, saveConfig, normalizeLibrary, PROJECT_ROOT, DEFAULTS };
