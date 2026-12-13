'use strict';
/**
 * 版本管理：Git 检查点、全量 zip 备份、回退。
 * 只允许管理员经 API 调用；备份和回退都放在后台任务里，避免阻塞 HTTP。
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

function timestamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function safeTag(tag) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(String(tag || ''));
}

class Versions {
  constructor(opts = {}) {
    this.root = opts.projectRoot;
    this.log = opts.log;
    this.onBeforeRestart = opts.onBeforeRestart || null;
    this.backupDir = opts.backupDir || path.join(this.root, 'backups');
    this.dbPath = opts.dbPath || path.join(this.root, 'data', 'library.db');
    this.gitPath = this._findGit();
    this.backupJob = null;
    this.rollbackJob = null;
  }

  _findGit() {
    const candidates = [
      process.env.GIT_EXE,
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
      'git',
    ].filter(Boolean);
    for (const bin of candidates) {
      try {
        const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
        if (r.status === 0 && /git version/i.test(r.stdout || '')) return bin;
      } catch { /* 尝试下一个 */ }
    }
    return null;
  }

  _assertGit() {
    if (!this.gitPath) throw Object.assign(new Error('未找到 Git，可设置 GIT_EXE'), { statusCode: 501 });
  }

  _git(args, opts = {}) {
    this._assertGit();
    return new Promise((resolve, reject) => {
      const child = spawn(this.gitPath, ['-C', this.root, ...args], { windowsHide: true, ...opts });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { err += d.toString(); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(out.trim());
        else reject(Object.assign(new Error(err.trim() || ('Git 失败 ' + code)), { code, stdout: out, stderr: err }));
      });
    });
  }

  _ensureDir() {
    fs.mkdirSync(this.backupDir, { recursive: true });
  }

  /** 修改全量备份保存目录；可选把已有 zip/sha256 备份迁移过去。 */
  async setBackupDir(raw, opts = {}) {
    const text = String(raw || '').trim();
    if (!text) throw Object.assign(new Error('请填写备份保存目录'), { statusCode: 400 });
    if (!path.isAbsolute(text)) throw Object.assign(new Error('备份保存目录必须是绝对路径，例如 D:\\MediaNestBackup'), { statusCode: 400 });
    const norm = (p) => {
      const v = path.resolve(String(p || ''));
      return process.platform === 'win32' ? v.toLowerCase() : v;
    };
    const within = (child, parent) => {
      const rel = path.relative(norm(parent), norm(child));
      return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
    };
    const next = path.resolve(text);
    const old = path.resolve(this.backupDir || '');
    if (norm(next) === norm(old)) {
      return { ok: true, unchanged: true, backupDir: this.backupDir, migrated: 0 };
    }
    if (norm(next) === norm(path.parse(next).root)) {
      throw Object.assign(new Error('不能把备份目录设置为磁盘根目录，请选择子目录'), { statusCode: 400 });
    }
    if (within(next, this.root)) {
      throw Object.assign(new Error('备份目录不能放在项目目录内，否则全量备份会递归打包自身'), { statusCode: 400 });
    }
    if (within(next, old) || within(old, next)) {
      throw Object.assign(new Error('新旧备份目录不能相同或互相包含，请选择独立目录'), { statusCode: 400 });
    }
    try {
      const st = await fsp.stat(next);
      if (!st.isDirectory()) throw Object.assign(new Error('目标路径不是目录'), { statusCode: 400 });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      await fsp.mkdir(next, { recursive: true });
    }
    const probe = path.join(next, `.medianest-backup-test-${process.pid}-${Date.now()}`);
    await fsp.writeFile(probe, 'ok');
    await fsp.unlink(probe).catch(() => {});

    let migrated = 0;
    let crossVolume = false;
    const oldRoot = path.parse(old).root;
    const nextRoot = path.parse(next).root;
    const sameVolume = process.platform === 'win32'
      ? oldRoot.toLowerCase() === nextRoot.toLowerCase()
      : oldRoot === nextRoot;
    if (opts.migrate !== false && fs.existsSync(old)) {
      if (!sameVolume) {
        crossVolume = true;
      } else {
        const names = (await fsp.readdir(old)).filter((n) => /^MediaNest-full-.*\.zip(?:\.sha256)?$/i.test(n));
        for (const name of names) {
          const src = path.join(old, name);
          const dst = path.join(next, name);
          try {
            if (fs.existsSync(dst)) continue;
            await fsp.rename(src, dst);
            migrated++;
          } catch (e) {
            this.log && this.log.warn('迁移旧备份失败', src, e.message);
          }
        }
      }
    }
    this.backupDir = next;
    return { ok: true, unchanged: false, backupDir: next, previous: old, migrated, crossVolume };
  }

  async status() {
    this._assertGit();
    const head = await this._git(['log', '-1', '--format=%h%x09%s%x09%cI']).catch(() => '');
    const [hash = '', subject = '', date = ''] = head.split('\t');
    const dirtyRaw = await this._git(['status', '--porcelain']).catch(() => '');
    const tagRaw = await this._git(['tag', '--sort=-creatordate', '--format=%(refname:short)%09%(objectname:short)%09%(creatordate:iso8601)%09%(subject)']).catch(() => '');
    const tags = tagRaw.split('\n').filter(Boolean).map((line) => {
      const [name, hash, at, message] = line.split('\t');
      return { name, hash: hash || '', at, message: message || '' };
    });
    return {
      ok: true,
      git: this.gitPath,
      root: this.root,
      backupDir: this.backupDir,
      head: { hash, subject, date },
      dirty: dirtyRaw ? dirtyRaw.split('\n').filter(Boolean) : [],
      tags,
      backups: await this.backups(),
      backupJob: this.backupJob ? { ...this.backupJob } : null,
      rollbackJob: this.rollbackJob ? { ...this.rollbackJob } : null,
    };
  }

  async backups() {
    try {
      this._ensureDir();
      const names = await fsp.readdir(this.backupDir);
      const rows = [];
      for (const name of names.filter((n) => /\.zip$/i.test(n)).sort().reverse().slice(0, 30)) {
        try {
          const st = await fsp.stat(path.join(this.backupDir, name));
          rows.push({ name, size: st.size, at: st.mtimeMs });
        } catch { /* 跳过损坏项 */ }
      }
      return rows;
    } catch { return []; }
  }

  async _sha256(file) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const s = fs.createReadStream(file);
      s.on('error', reject);
      s.on('data', (d) => hash.update(d));
      s.on('end', () => resolve(hash.digest('hex').toUpperCase()));
    });
  }

  _snapshotDb(dest) {
    if (!fs.existsSync(this.dbPath)) return false;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec('PRAGMA busy_timeout=15000');
      try { fs.unlinkSync(dest); } catch { /* 目标不存在 */ }
      db.exec("VACUUM INTO '" + dest.replace(/'/g, "''") + "'");
      return true;
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  }

  _stageProject(stagingRoot, job) {
    const dstRoot = path.join(stagingRoot, path.basename(this.root));
    const dbTarget = path.join(dstRoot, 'data', 'library.db');
    fs.mkdirSync(path.dirname(dbTarget), { recursive: true });
    if (job) job.phase = '复制项目文件';
    fs.cpSync(this.root, dstRoot, {
      recursive: true,
      dereference: false,
      filter: (src) => {
        const rel = path.relative(this.root, src).replace(/\\/g, '/');
        if (!rel) return true;
        if (rel === 'cache' || rel.startsWith('cache/')) return false;
        if (rel === 'server/test/.tmp' || rel.startsWith('server/test/.tmp/')) return false;
        if (rel === 'data/library.db' || rel === 'data/library.db-wal' || rel === 'data/library.db-shm') return false;
        return true;
      },
    });
    if (job) job.phase = '快照数据库';
    try { this._snapshotDb(dbTarget); } catch (e) {
      this.log && this.log.warn('数据库在线快照失败，备份将不包含最新索引:', e.message);
    }
    return dstRoot;
  }

  async _backupNow(label, job) {
    this._ensureDir();
    const safeLabel = String(label || 'manual').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 40) || 'manual';
    const zip = path.join(this.backupDir, 'MediaNest-full-' + timestamp() + '-' + safeLabel + '.zip');
    const staging = path.join(this.backupDir, '.staging-' + timestamp() + '-' + crypto.randomBytes(3).toString('hex'));
    try {
      const stagedProject = this._stageProject(staging, job);
      if (job) job.phase = '打包项目文件';
      const tar = process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar';
      await new Promise((resolve, reject) => {
        const child = spawn(tar, ['-a', '-c', '-f', zip, '-C', path.dirname(stagedProject), path.basename(stagedProject)], { windowsHide: true });
        let err = '';
        child.stderr.on('data', (d) => { err += d.toString(); });
        child.on('error', reject);
        child.on('close', (code) => code === 0 ? resolve() : reject(new Error(err.trim() || ('tar 失败 ' + code))));
      });
      const sha = await this._sha256(zip);
      await fsp.writeFile(zip + '.sha256', sha + '  ' + path.basename(zip) + '\n', 'utf8');
      const st = await fsp.stat(zip);
      return { name: path.basename(zip), file: zip, size: st.size, sha256: sha, at: st.mtimeMs };
    } catch (e) {
      try { await fsp.rm(zip, { force: true }); } catch { /* ignore */ }
      try { await fsp.rm(zip + '.sha256', { force: true }); } catch { /* ignore */ }
      throw e;
    } finally {
      try { await fsp.rm(staging, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  createBackup(label) {
    if (this.backupJob && this.backupJob.status === 'running') return { ...this.backupJob };
    const job = {
      id: 'backup-' + Date.now(),
      status: 'running',
      phase: '准备备份',
      startedAt: Date.now(),
      label: label || 'manual',
      file: '',
      error: '',
    };
    this.backupJob = job;
    (async () => {
      try {
        const r = await this._backupNow(job.label, job);
        Object.assign(job, { status: 'done', phase: '完成', ...r, finishedAt: Date.now() });
        this.log && this.log.info('全量备份完成', r.file, r.size);
      } catch (e) {
        Object.assign(job, { status: 'error', phase: '失败', error: e.message, finishedAt: Date.now() });
        this.log && this.log.error('全量备份失败', e.message);
      }
    })();
    return { ...job };
  }

  async record(message) {
    this._assertGit();
    try { await this._git(['config', 'user.email']); } catch { await this._git(['config', 'user.email', 'medianest@local']); }
    try { await this._git(['config', 'user.name']); } catch { await this._git(['config', 'user.name', 'MediaNest']); }
    await this._git(['add', '-A']);
    let changed = false;
    try { await this._git(['diff', '--cached', '--quiet']); } catch { changed = true; }
    if (changed) {
      const msg = String(message || '').trim() || 'chore: record version';
      await this._git(['commit', '-m', msg.slice(0, 200)]);
    }
    const hash = await this._git(['rev-parse', '--short', 'HEAD']);
    let tag = 'version-' + timestamp();
    let n = 1;
    while (true) {
      try { await this._git(['rev-parse', '-q', '--verify', 'refs/tags/' + tag]); tag = 'version-' + timestamp() + '-' + (++n); }
      catch { break; }
    }
    await this._git(['tag', '-a', tag, '-m', String(message || 'MediaNest version').slice(0, 200)]);
    return { ok: true, tag, commit: hash, changed };
  }

  rollback(tag) {
    if (!safeTag(tag)) return { ok: false, error: '版本标签无效' };
    if (this.rollbackJob && this.rollbackJob.status === 'running') return { ok: false, error: '已有回退任务在运行' };
    const job = {
      id: 'rollback-' + Date.now(),
      status: 'running',
      phase: '校验版本',
      tag,
      startedAt: Date.now(),
      backup: null,
      error: '',
    };
    this.rollbackJob = job;
    (async () => {
      try {
        this._assertGit();
        await this._git(['rev-parse', '-q', '--verify', 'refs/tags/' + tag]).catch(() => {
          throw new Error('版本不存在：' + tag);
        });
        job.phase = '回退前安全备份';
        job.backup = await this._backupNow('pre-rollback', job);
        job.phase = '回退代码';
        await this._git(['reset', '--hard', tag]);
        job.phase = '重启服务加载旧版本';
        job.status = 'done';
        job.finishedAt = Date.now();
        this.log && this.log.warn('已回退到版本', tag, '，准备重启');
        if (this.onBeforeRestart) setTimeout(() => { Promise.resolve(this.onBeforeRestart()).catch(() => {}); }, 700);
      } catch (e) {
        Object.assign(job, { status: 'error', phase: '失败', error: e.message, finishedAt: Date.now() });
        this.log && this.log.error('回退失败', e.message);
      }
    })();
    return { ok: true, job: { ...job } };
  }
}

module.exports = { Versions };
