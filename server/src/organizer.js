'use strict';
/**
 * 媒体库「整理」：把散落在库根目录的视频按「标题 (年份)/」收进独立目录。
 * - 只做「新建目录 + 改名/移动」，不删除任何东西：云盘挂载层（CloudDrive2）的删除是假成功，
 *   旧目录/旧文件一律保留，需要清理时由用户自行在云盘客户端处理。
 * - 云盘上 rename/move 是服务端操作（实测 171MB 视频改名 169ms），不会重传数据。
 * - 同一条目拆分出来的部分（partOf）、同名 sidecar（nfo/字幕/图片）一并搬走。
 * - 搬完就地改写索引记录并迁移播放进度/收藏，避免重扫后条目 id 变化丢失历史。
 */
const path = require('node:path');
const fsp = require('node:fs/promises');
const { shortHash } = require('./util');

const VIDEO_EXT = new Set(['.mp4', '.mkv', '.avi', '.wmv', '.mov', '.m2ts', '.ts', '.iso', '.flv', '.webm', '.rmvb', '.mpg', '.mpeg', '.m4v']);
const SIDECAR_EXT = new Set(['.nfo', '.srt', '.ass', '.ssa', '.vtt', '.sub', '.idx', '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);

/** 去掉 Windows/云盘都不允许的字符，并压掉多余空格 */
function safeName(raw, maxLen = 100) {
  let s = String(raw || '').replace(/[\u0000-\u001f]/g, ' ');
  s = s.replace(/[\\/:*?"<>|]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/[. ]+$/g, '');
  if (s.length > maxLen) s = s.slice(0, maxLen).trim();
  return s;
}

/** 「标题 (年份)」，标题里已经带同一年份时不重复拼接 */
function folderNameFor(item, rootDir) {
  const base = item.baseName || path.basename(String(item.path || ''), path.extname(String(item.path || '')));
  let title = safeName(item.title || base);
  // 库根目录下的散装文件，扫描器会用「库目录名」当标题（如 orgtest），这里退回文件名
  if (rootDir && title && title === safeName(path.basename(rootDir))) title = safeName(base);
  if (!title) title = '未命名';
  const year = Number(item.year) || null;
  if (year) {
    const re = new RegExp('[(（\\[]\\s*' + year + '\\s*[)）\\]]');
    if (!re.test(title)) title = `${title} (${year})`;
  }
  return safeName(title);
}

function isVideo(file) {
  return VIDEO_EXT.has(path.extname(String(file || '')).toLowerCase());
}

/** 条目所在库根目录（多目录库要选中真正包含它的那一个） */
function rootForItem(lib, file) {
  const roots = Array.isArray(lib.paths) && lib.paths.length ? lib.paths : [lib.path];
  const abs = path.resolve(String(file || ''));
  for (let i = 0; i < roots.length; i++) {
    const root = String(roots[i] || '').trim();
    if (!root) continue;
    const absRoot = path.resolve(root);
    const rel = path.relative(absRoot, abs);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return { root: absRoot, index: i, rel };
  }
  return null;
}

/** 与扫描器一致的条目 id（多目录库带 r1/ r2/ 前缀） */
function itemIdOf(lib, rootIndex, rootsCount, absPath) {
  const roots = Array.isArray(lib.paths) && lib.paths.length ? lib.paths : [lib.path];
  const root = String(roots[rootIndex] || '').trim();
  const rel = path.relative(path.resolve(root), path.resolve(absPath)).replace(/\\/g, '/');
  const prefix = rootsCount > 1 ? `r${rootIndex + 1}/` : '';
  return shortHash(`${lib.id}|${prefix}${rel}|movie`, 20);
}

/** 同目录下与主文件同名的 sidecar（xxx.mp4 → xxx.nfo / xxx.chs.srt / xxx-poster.jpg） */
async function sidecarsFor(dir, stem) {
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (!SIDECAR_EXT.has(ext)) continue;
    if (!name.startsWith(stem)) continue;
    const rest = name.slice(stem.length);
    if (!rest || rest.startsWith('.')) out.push(name);
  }
  return out;
}

class Organizer {
  constructor(cfg, log, store) {
    this.cfg = cfg;
    this.log = log || { info() {}, warn() {}, debug() {} };
    this.store = store;
    this.jobs = new Map();
    this.seq = 0;
  }

  _newJob(lib, opts) {
    const id = 'org_' + Date.now().toString(36) + '_' + (++this.seq);
    const job = {
      id,
      libId: lib.id,
      libName: lib.name,
      dryRun: opts.dryRun !== false,
      status: 'running',
      total: 0,
      done: 0,
      moved: 0,
      planned: 0,
      skipped: 0,
      failed: 0,
      startedAt: Date.now(),
      finishedAt: null,
      entries: [],
      error: '',
    };
    this.jobs.set(id, job);
    if (this.jobs.size > 20) {
      const oldest = [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
      if (oldest) this.jobs.delete(oldest.id);
    }
    return job;
  }

  getJob(id) { return this.jobs.get(String(id)) || null; }

  getStatus(libId) {
    const jobs = [...this.jobs.values()]
      .filter((j) => !libId || j.libId === libId)
      .sort((a, b) => b.startedAt - a.startedAt);
    return { running: jobs.find((j) => j.status === 'running') || null, jobs: jobs.slice(0, 5) };
  }

  /** 单个条目的目标位置（只计算，不落盘） */
  planItem(lib, item, partItems) {
    if (!item || item.type !== 'movie' || item.hidden || !item.path) return { skip: '不是可整理的影片条目' };
    if (!isVideo(item.path)) return { skip: '不是视频文件（可能是目录/图片）' };
    const loc = rootForItem(lib, item.path);
    if (!loc) return { skip: '文件不在媒体库路径内' };
    const folder = folderNameFor(item, loc.root);
    const rootsCount = Array.isArray(lib.paths) && lib.paths.length ? lib.paths.length : 1;
    const targetDir = path.join(loc.root, folder);
    const dir = path.dirname(item.path);
    const stem = path.basename(item.path, path.extname(item.path));
    if (path.resolve(dir) === path.resolve(targetDir)) return { skip: '已在目标目录', folder, targetDir };
    const files = [{ from: item.path, to: path.join(targetDir, path.basename(item.path)), role: 'main' }];
    for (const part of partItems || []) {
      if (!part.path || !isVideo(part.path)) continue;
      files.push({ from: part.path, to: path.join(targetDir, path.basename(part.path)), role: 'part', item: part });
    }
    return {
      plan: { folder, targetDir, rootIndex: loc.index, rootsCount, main: item, files, dir, stem },
    };
  }

  async _withSidecars(plan) {
    const names = await sidecarsFor(plan.dir, plan.stem);
    for (const name of names) {
      plan.files.push({ from: path.join(plan.dir, name), to: path.join(plan.targetDir, name), role: 'sidecar' });
    }
    return plan;
  }

  async _moveOne(from, to) {
    await fsp.mkdir(path.dirname(to), { recursive: true });
    try {
      await fsp.access(to);
      return { ok: false, reason: '目标已存在，未覆盖' };
    } catch { /* 不存在才继续 */ }
    try {
      await fsp.rename(from, to);
      return { ok: true };
    } catch (e) {
      if (e.code !== 'EXDEV') return { ok: false, reason: e.message };
      // 跨盘（本地盘 ↔ 云盘挂载）退化为复制，源文件保留（不删除）
      try {
        await fsp.copyFile(from, to);
        return { ok: true, copied: true };
      } catch (e2) {
        return { ok: false, reason: e2.message };
      }
    }
  }

  /** 搬文件 → 改写索引记录（含进度/收藏迁移） */
  async applyPlan(lib, plan, job) {
    let mainMoved = false;
    for (const f of plan.files) {
      const r = await this._moveOne(f.from, f.to);
      if (r.ok) job.moved++;
      else job.failed++;
      job.entries.push({
        item: plan.main.id,
        title: plan.main.title,
        action: r.ok ? 'move' : 'failed',
        role: f.role,
        from: f.from,
        to: f.to,
        reason: r.reason || '',
      });
      if (!r.ok && f.role === 'main') return { ok: false };
      if (r.ok && f.role === 'main') mainMoved = true;
    }
    if (!mainMoved) return { ok: false };

    const mainFile = plan.files.find((f) => f.role === 'main');
    const newId = itemIdOf(lib, plan.rootIndex, plan.rootsCount, mainFile.to);
    const main = plan.main;
    const nextMain = {
      ...main,
      id: newId,
      path: mainFile.to,
      sourceDir: plan.targetDir,
      folder: plan.folder,
      dirSignature: '',
      updatedAt: Date.now(),
    };
    if (main.id !== newId) this.store.rekeyItem(main.id, nextMain);
    else this.store.putItem(nextMain);

    for (const f of plan.files) {
      if (f.role !== 'part' || !f.item) continue;
      const oldPart = f.item;
      const nextPart = {
        ...oldPart,
        id: itemIdOf(lib, plan.rootIndex, plan.rootsCount, f.to),
        path: f.to,
        sourceDir: plan.targetDir,
        partOf: newId,
        parentId: newId,
        folder: plan.folder,
        dirSignature: '',
        updatedAt: Date.now(),
      };
      if (oldPart.id !== nextPart.id) this.store.rekeyItem(oldPart.id, nextPart);
      else this.store.putItem(nextPart);
    }
    return { ok: true, newId, newPath: mainFile.to };
  }

  /** 单个条目整理（供右键菜单/单条接口用） */
  async organizeItem(lib, item, opts = {}) {
    const dryRun = opts.dryRun !== false;
    const parts = this.store.listItems({ libId: lib.id, includeHidden: true, partOf: item.id }).items || [];
    const planned = this.planItem(lib, item, parts);
    if (planned.skip) return { ok: false, skipped: true, reason: planned.skip, dryRun };
    const plan = await this._withSidecars(planned.plan);
    if (dryRun) return { ok: true, dryRun: true, folder: plan.folder, targetDir: plan.targetDir, files: plan.files.map((f) => ({ from: f.from, to: f.to, role: f.role })) };
    const job = { moved: 0, failed: 0, entries: [] };
    const r = await this.applyPlan(lib, plan, job);
    return {
      ok: r.ok,
      dryRun: false,
      folder: plan.folder,
      targetDir: plan.targetDir,
      newId: r.newId || '',
      moved: job.moved,
      failed: job.failed,
      files: job.entries,
      reason: r.ok ? '' : '主文件移动失败（目标可能已存在或无权限）',
    };
  }

  /** 整个媒体库整理（后台任务，接口立即返回 jobId） */
  organizeLibrary(lib, opts = {}) {
    if (!lib || !lib.id) throw Object.assign(new Error('媒体库不存在'), { statusCode: 404 });
    const running = this.getStatus(lib.id).running;
    if (running) return { ok: false, busy: true, job: running };
    const job = this._newJob(lib, opts);
    const onlyIds = Array.isArray(opts.itemIds) && opts.itemIds.length ? new Set(opts.itemIds.map(String)) : null;
    const limit = Math.max(0, Number(opts.limit) || 0);
    setImmediate(() => this._runLibrary(lib, job, { onlyIds, limit }).catch((e) => {
      job.status = 'error';
      job.error = e.message;
      job.finishedAt = Date.now();
      this.log.warn('整理任务失败', lib.id, e.message);
    }));
    return { ok: true, job };
  }

  async _runLibrary(lib, job, { onlyIds, limit }) {
    const listed = this.store.listItems({ libId: lib.id, type: ['movie'], limit: 100000 }).items || [];
    let candidates = listed.filter((it) => !it.hidden && it.path && isVideo(it.path));
    if (onlyIds) candidates = candidates.filter((it) => onlyIds.has(String(it.id)));
    if (limit) candidates = candidates.slice(0, limit);
    job.total = candidates.length;
    for (const item of candidates) {
      const parts = this.store.listItems({ libId: lib.id, includeHidden: true, partOf: item.id }).items || [];
      const planned = this.planItem(lib, item, parts);
      if (planned.skip) {
        job.skipped++;
        job.entries.push({ item: item.id, title: item.title, action: 'skip', reason: planned.skip });
      } else {
        const plan = await this._withSidecars(planned.plan);
        if (job.dryRun) {
          job.planned++;
          job.entries.push({
            item: item.id,
            title: item.title,
            action: 'plan',
            folder: plan.folder,
            files: plan.files.map((f) => ({ from: f.from, to: f.to, role: f.role })),
          });
        } else {
          const r = await this.applyPlan(lib, plan, job);
          if (r.ok) {
            job.entries.push({ item: item.id, title: item.title, action: 'organize', folder: plan.folder, newId: r.newId });
          }
        }
      }
      job.done++;
      if (job.entries.length > 5000) job.entries.splice(0, job.entries.length - 5000);
      if (job.status === 'stopping') break;
    }
    job.status = job.status === 'stopping' ? 'stopped' : 'done';
    job.finishedAt = Date.now();
    this.log.info('整理完成', lib.id, job.dryRun ? '（演练）' : '', `moved=${job.moved} skipped=${job.skipped} failed=${job.failed}`, (job.finishedAt - job.startedAt) + 'ms');
  }
}

module.exports = { Organizer, folderNameFor, safeName, itemIdOf, isVideo };
