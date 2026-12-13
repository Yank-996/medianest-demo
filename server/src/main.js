'use strict';
/**
 * 影栖 MediaNest 服务端入口。
 *
 * 用法：
 *   node src/main.js --port 8099
 *   node src/main.js --scan            # 启动后强制全量重扫
 *   node src/main.js --open            # 启动后自动打开浏览器
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { spawn } = require('node:child_process');
const pkg = require('../package.json');
const { loadConfig, PROJECT_ROOT } = require('./config');
const { Logger } = require('./logger');
const { Fsx } = require('./fsx');
const { Prober } = require('./probe');
const { Thumbs } = require('./thumbs');
const { createStore } = require('./store');
const { MediaCache } = require('./cache');
const { Scanner } = require('./scanner');
const { Lyrics } = require('./lyrics');
const { MusicMeta } = require('./music-meta');
const { ScanScheduler } = require('./scheduler');
const { Streamer } = require('./stream');
const { Subtitles } = require('./subtitles');
const { Scraper } = require('./scraper');
const { ActorProfiles } = require('./actors');
const { Users } = require('./users');
const { Aggregator } = require('./aggregator');
const { Live } = require('./live');
const { Api } = require('./api');
const { Organizer } = require('./organizer');
const { Versions } = require('./versions');
const { serveStatic, sendError } = require('./http');

function parseArgs(argv) {
  const args = { open: false, scan: false, force: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') args.port = Number(argv[++i]);
    else if (a === '--host' || a === '-h') args.host = argv[++i];
    else if (a === '--data') args.dataDir = argv[++i];
    else if (a === '--config') args.configFile = argv[++i];
    else if (a === '--open') args.open = true;
    else if (a === '--scan') args.scan = true;
    else if (a === '--force') args.force = true;
    else if (a === '--version' || a === '-v') { console.log('影栖 MediaNest', pkg.version); process.exit(0); }
    else if (a === '--help') {
      console.log(`影栖 MediaNest ${pkg.version}
用法: node src/main.js [选项]
  -p, --port <端口>     监听端口（默认 8099）
  -h, --host <地址>     监听地址（默认 0.0.0.0，局域网设备可访问）
      --data <目录>     数据目录（默认 <项目>/data）
      --config <文件>   配置文件（默认 <数据目录>/config.json）
      --scan            启动后扫描全部媒体库
      --force           扫描时忽略缓存有效期，强制重读 NFO
      --open            启动后自动打开浏览器
  -v, --version         显示版本
`);
      process.exit(0);
    }
  }
  return args;
}

function lanAddresses() {
  const ifaces = os.networkInterfaces();
  const out = [];
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) out.push(info.address);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const cfg = loadConfig({ port: args.port, bind: args.host, dataDir: args.dataDir, configFile: args.configFile });
  const log = new Logger({ level: cfg.logLevel || 'info', file: path.join(cfg.dataDir, 'logs', 'server.log'), tag: 'main' });

  log.info(`影栖 MediaNest v${pkg.version} 启动中...`);
  log.info('平台', process.platform, process.arch, 'Node', process.version);
  log.info('ffmpeg', cfg.ffmpeg || '(未找到，将只能直连播放)');
  log.info('ffprobe', cfg.ffprobe || '(未找到)');
  log.info('数据目录', cfg.dataDir);
  log.info('缓存目录', cfg.cacheDir);

  const fsx = new Fsx(cfg, log.child('fs'));
  const prober = new Prober(cfg, log.child('probe'));
  const thumbs = new Thumbs(cfg, log.child('thumb'));
  const store = await createStore(cfg, log.child('db'));
  const cache = new MediaCache(cfg, log.child('cache'), fsx, thumbs);
  await cache.init();
  const actors = new ActorProfiles(cfg, log.child('actors'));
  await actors.init();
  const lyrics = new Lyrics(cfg, log.child('lyrics'), store);
  const musicMeta = new MusicMeta(cfg, log.child('music-meta'), store, cache, lyrics);
  const scanner = new Scanner(cfg, log.child('scan'), fsx, store, cache, prober, lyrics);
  // 启动时整理旧版扫描留下的 CD1/CD2 等独立条目，避免必须手动全库重扫才生效
  try { scanner.repairStackedItems(); } catch (e) { log.warn('文件堆叠旧索引整理失败', e.message); }
  const streamer = new Streamer(cfg, log.child('stream'), prober);
  const subtitles = new Subtitles(cfg, log, fsx, cache, prober);
  const scraper = new Scraper(cfg, log.child('scrape'), cache, store, actors);
  // 媒体库扫描完成后，只对尚未刮削的电影/剧集自动排队刮削；停止/失败不触发
  scanner.onScanDone = (lib, result) => {
    if (!result || result.ok === false) return;
    scraper.autoScrapeLibrary(lib).catch((e) => log.warn('自动刮削启动失败', lib.name, e.message));
    if (lib.type === 'music') lyrics.queueLibrary(lib.id).catch((e) => log.warn('自动匹配歌词失败', lib.name, e.message));
  };
  const users = new Users(cfg, log.child('users'));
  await users.init();
  const aggregator = new Aggregator(cfg, log.child('aggregator'));
  await aggregator.init();
  const live = new Live(cfg, log.child('live'));
  await live.init();
  const scheduler = new ScanScheduler(cfg, scanner, log.child('plan'));
  const organizer = new Organizer(cfg, log.child('organize'), store);
  const api = new Api({ cfg, log, store, fsx, cache, scanner, streamer, subtitles, prober, thumbs, scraper, users, actors, scheduler, aggregator, live, organizer, lyrics, musicMeta });

  const webRoot = path.join(PROJECT_ROOT, 'web');
  if (!fs.existsSync(path.join(webRoot, 'index.html'))) log.warn('未找到 web/index.html，网页端不可用');

  const server = http.createServer((req, res) => {
    const started = Date.now();
    const safePath = String(req.url || '').split('?')[0];
    res.on('finish', () => {
      if (cfg.logLevel === 'debug') log.debug(`${req.method} ${safePath} ${res.statusCode} ${Date.now() - started}ms`);
    });
    handle(req, res).catch((e) => {
      log.error('请求处理失败', req.method, safePath, e);
      try {
        if (!res.headersSent) sendError(res, e.statusCode || 500, e.message || '内部错误');
        else res.destroy();
      } catch { /* ignore */ }
    });
  });

  // 供设置页「重启服务」使用：在进程内关闭旧监听并重新绑定端口。
  // 比拉起外部 PowerShell 助手可靠（不会随父进程退出而被系统回收），
  // 同时保留全部已加载的索引、缓存与任务状态。
  api.ctx.server = server;
  api.ctx.restartServer = async (port) => {
    const oldPort = Number(server.address() && server.address().port) || Number(cfg.port) || 8099;
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    const listen = (p) => new Promise((resolve, reject) => {
      const onError = (e) => { server.off('listening', onListening); reject(e); };
      const onListening = () => { server.off('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(p, bind);
    });
    try {
      await listen(Number(port) || 8099);
      cfg.port = Number(port) || 8099;
      log.info('服务已重启，监听端口', cfg.port);
    } catch (e) {
      log.error('重启后端口监听失败，回退原端口:', e.message);
      await listen(oldPort).catch((err) => log.error('回退原端口失败:', err.message));
      throw e;
    }
  };

  // Git 回退后必须重新加载模块，单纯重监听端口仍会运行旧内存代码。
  api.ctx.hardRestart = async () => {
    log.warn('版本回退完成，正在重启进程加载回退后的代码...');
    streamer.shutdown();
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      setTimeout(resolve, 2000).unref();
    });
    try {
      const child = spawn(process.execPath, process.argv.slice(1), {
        cwd: PROJECT_ROOT,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } catch (e) {
      log.error('重启新进程失败，请手动启动服务:', e.message);
    }
    setTimeout(() => process.exit(0), 400);
  };

  api.ctx.versions = new Versions({
    projectRoot: PROJECT_ROOT,
    backupDir: cfg.backupDir || path.join(PROJECT_ROOT, 'backups'),
    dbPath: path.join(cfg.dataDir, 'library.db'),
    log: log.child('version'),
    onBeforeRestart: () => api.ctx.hardRestart(),
  });

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob: https: http:; media-src 'self' blob: https: http:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'");
    let url;
    try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); } catch {
      return sendError(res, 400, '非法 URL');
    }
    const pathname = url.pathname;
    const loginRequired = !!(cfg.auth && cfg.auth.usersEnabled);
    const legacyTokenEnabled = !!(cfg.auth && cfg.auth.enabled && cfg.auth.token);
    const publicApi = new Set(['/api/health', '/api/auth/login', '/api/auth/me', '/api/auth/logout']);
    const configPublic = pathname === '/api/config' && loginRequired;
    req.user = users.fromRequest(req, url);
    if (!req.user && !loginRequired && !legacyTokenEnabled) req.user = users.anonymous();
    if ((loginRequired || legacyTokenEnabled) && !req.user && (pathname.startsWith('/api/') || pathname.startsWith('/media/')) && !publicApi.has(pathname) && !configPublic) {
      return sendError(res, 401, '需要登录', 'UNAUTHORIZED');
    }

    if (pathname === '/' || (!pathname.startsWith('/api/') && !pathname.startsWith('/media/'))) {
      return serveStatic(webRoot, req, res, pathname);
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type,x-auth-token', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS' });
      return res.end();
    }

    const m = api.router.match(req.method, pathname);
    if (!m) return sendError(res, 404, '接口不存在: ' + pathname);
    if (m.methodNotAllowed) return sendError(res, 405, '方法不允许');
    req.params = m.params;
    return m.route.handler(req, res);
  }

  const bind = cfg.bind || '0.0.0.0';
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, bind, resolve);
  }).catch((e) => {
    log.error('端口监听失败:', e.message);
    if (e.code === 'EADDRINUSE') log.error(`端口 ${cfg.port} 已被占用，可用 --port 换一个端口`);
    process.exit(1);
  });

  log.info(`服务已启动: http://127.0.0.1:${cfg.port}`);
  for (const ip of lanAddresses()) log.info(`局域网访问: http://${ip}:${cfg.port}  （手机/平板/电视用这个）`);

  // 入库计划：启动扫描 + 定时扫描（设置页可配）
  setTimeout(() => {
    try { scheduler.start({ scanAll: args.scan, force: args.force }); } catch (e) { log.warn('入库计划启动失败', e.message); }
  }, 300);

  if (args.open) {
    const target = `http://127.0.0.1:${cfg.port}`;
    try {
      if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore' }).unref();
      else if (process.platform === 'darwin') spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
      else spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
    } catch { /* ignore */ }
  }

  const shutdown = (sig) => {
    log.info('收到信号，正在关闭...', sig);
    streamer.shutdown();
    server.close(() => {
      try { store.close(); } catch { /* ignore */ }
      log.info('已关闭');
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  // 防止异常退出路径绕过 shutdown，留下 ffmpeg 子进程。
  process.on('exit', () => { try { streamer.shutdown(); } catch { /* ignore */ } });
  process.on('uncaughtException', (e) => { log.error('未捕获异常', e); });
  process.on('unhandledRejection', (e) => { log.error('未处理的 Promise 拒绝', e); });

  return { server, cfg, log };
}

if (require.main === module) {
  main().catch((e) => {
    console.error('启动失败:', e);
    process.exit(1);
  });
}

module.exports = { main, parseArgs };
