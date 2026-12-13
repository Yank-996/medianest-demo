'use strict';
/**
 * 多用户：账号、scrypt 密码、内存会话、媒体库访问范围。
 * 用户文件放在 data/users.json，不写入媒体目录。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { writeFileAtomic, readJson, ensureDir } = require('./util');

const scryptAsync = promisify(crypto.scrypt);
const MIN_PASSWORD = 8;

function now() { return Date.now(); }
function randomToken() { return crypto.randomBytes(32).toString('hex'); }
function randomId() { return 'usr_' + crypto.randomBytes(5).toString('hex'); }
async function hashPassword(password, salt) {
  const buf = await scryptAsync(String(password), String(salt), 64);
  return buf.toString('hex');
}
function makeSalt() { return crypto.randomBytes(16).toString('hex'); }
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'hex');
  const bb = Buffer.from(String(b || ''), 'hex');
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

class Users {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.file = path.join(cfg.dataDir, 'users.json');
    this.users = [];
    this.sessions = new Map();
    this._attempts = new Map();
    this._cleaner = setInterval(() => this._cleanup(), 10 * 60 * 1000);
    if (this._cleaner.unref) this._cleaner.unref();
  }

  _cleanup() {
    const t = now();
    for (const [token, s] of this.sessions) if (s.expiresAt && s.expiresAt < t) this.sessions.delete(token);
    for (const [ip, a] of this._attempts) if (t - a.at > 10 * 60 * 1000) this._attempts.delete(ip);
  }

  async init() {
    ensureDir(this.cfg.dataDir);
    const saved = await readJson(this.file, null);
    const list = saved && Array.isArray(saved.users) ? saved.users : [];
    this.users = list.map((u) => this._normalize(u)).filter(Boolean);
    if (!fs.existsSync(this.file)) await this._save();
    this.log.info(`用户库已加载：${this.users.length} 个账号`);
    return this;
  }

  _normalize(u) {
    if (!u || !u.username) return null;
    return {
      id: String(u.id || randomId()),
      username: String(u.username).trim(),
      passwordHash: String(u.passwordHash || ''),
      salt: String(u.salt || ''),
      admin: !!u.admin,
      disabled: !!u.disabled,
      libraryIds: Array.isArray(u.libraryIds) ? u.libraryIds.map(String) : null,
      createdAt: Number(u.createdAt) || now(),
      lastLoginAt: Number(u.lastLoginAt) || 0,
    };
  }

  async _save() {
    await writeFileAtomic(this.file, JSON.stringify({ users: this.users }, null, 2));
  }

  publicUser(u) {
    if (!u) return null;
    return {
      id: u.id,
      username: u.username,
      admin: !!u.admin,
      disabled: !!u.disabled,
      libraryIds: u.libraryIds === null ? null : (u.libraryIds || []).slice(),
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt || 0,
    };
  }

  list() { return this.users.map((u) => this.publicUser(u)); }
  get(id) { return this.users.find((u) => u.id === String(id)) || null; }
  byName(name) {
    const n = String(name || '').trim().toLowerCase();
    return this.users.find((u) => u.username.toLowerCase() === n) || null;
  }
  hasAdmin() { return this.users.some((u) => u.admin && !u.disabled); }

  anonymous() {
    return { id: 'local', username: '本地用户', admin: true, anonymous: true, libraryIds: null, disabled: false };
  }

  /** 从请求解析会话；兼容旧版全局 token（视为本地管理员） */
  fromRequest(req, url) {
    const token = String((req.headers && req.headers['x-auth-token']) || (url && url.searchParams.get('token')) || '');
    if (!token) return null;
    if (this.cfg.auth && this.cfg.auth.enabled && this.cfg.auth.token && token === this.cfg.auth.token) {
      return { id: 'legacy', username: '访问令牌', admin: true, legacy: true, libraryIds: null, disabled: false };
    }
    const s = this.sessions.get(token);
    if (!s) return null;
    if (s.expiresAt && s.expiresAt < now()) { this.sessions.delete(token); return null; }
    const u = this.get(s.userId);
    if (!u || u.disabled) { this.sessions.delete(token); return null; }
    return { ...this.publicUser(u), sessionToken: token };
  }

  _rateLimit(ip) {
    const key = String(ip || 'local');
    const cur = this._attempts.get(key) || { n: 0, at: 0 };
    if (now() - cur.at > 60 * 1000) { cur.n = 0; cur.at = now(); }
    this._attempts.set(key, cur);
    return cur.n < 8;
  }

  _failed(ip) {
    const key = String(ip || 'local');
    const cur = this._attempts.get(key) || { n: 0, at: now() };
    if (now() - cur.at > 60 * 1000) { cur.n = 0; cur.at = now(); }
    cur.n++;
    this._attempts.set(key, cur);
  }

  async login(username, password, ip) {
    if (!this._rateLimit(ip)) {
      const e = new Error('登录尝试过于频繁，请一分钟后再试');
      e.statusCode = 429;
      throw e;
    }
    const u = this.byName(username);
    if (!u || u.disabled || !u.passwordHash || !u.salt) {
      this._failed(ip);
      const e = new Error('用户名或密码错误');
      e.statusCode = 401;
      throw e;
    }
    if (!safeEqual(await hashPassword(password, u.salt), u.passwordHash)) {
      this._failed(ip);
      const e = new Error('用户名或密码错误');
      e.statusCode = 401;
      throw e;
    }
    this._attempts.delete(String(ip || 'local'));
    u.lastLoginAt = now();
    await this._save();
    const token = randomToken();
    this.sessions.set(token, { userId: u.id, createdAt: now(), expiresAt: now() + 30 * 86400000 });
    this.log.info('用户登录', u.username);
    return { token, user: this.publicUser(u) };
  }

  logout(token) { if (token) this.sessions.delete(String(token)); }
  clearSessions() { this.sessions.clear(); }

  async create(body) {
    const username = String((body && body.username) || '').trim();
    const password = String((body && body.password) || '');
    if (!username || username.length > 32) throw Object.assign(new Error('用户名需为 1–32 个字符'), { statusCode: 400 });
    if (this.byName(username)) throw Object.assign(new Error('用户名已存在'), { statusCode: 409 });
    if (password.length < MIN_PASSWORD || password.length > 128) throw Object.assign(new Error(`密码至少 ${MIN_PASSWORD} 个字符`), { statusCode: 400 });
    const salt = makeSalt();
    const u = {
      id: randomId(),
      username,
      salt,
      passwordHash: await hashPassword(password, salt),
      admin: !!(body && body.admin),
      disabled: false,
      libraryIds: Array.isArray(body && body.libraryIds) ? body.libraryIds.map(String) : null,
      createdAt: now(),
      lastLoginAt: 0,
    };
    this.users.push(u);
    await this._save();
    this.log.info('创建用户', username, u.admin ? '(管理员)' : '');
    return this.publicUser(u);
  }

  async update(id, body) {
    const u = this.get(id);
    if (!u) throw Object.assign(new Error('用户不存在'), { statusCode: 404 });
    body = body || {};
    if (body.username !== undefined) {
      const name = String(body.username).trim();
      if (!name || name.length > 32) throw Object.assign(new Error('用户名需为 1–32 个字符'), { statusCode: 400 });
      const other = this.byName(name);
      if (other && other.id !== u.id) throw Object.assign(new Error('用户名已存在'), { statusCode: 409 });
      u.username = name;
    }
    if (body.password) {
      const p = String(body.password);
      if (p.length < MIN_PASSWORD || p.length > 128) throw Object.assign(new Error(`密码至少 ${MIN_PASSWORD} 个字符`), { statusCode: 400 });
      u.salt = makeSalt();
      u.passwordHash = await hashPassword(p, u.salt);
      // 改密码后踢掉这个账号已有会话
      for (const [t, s] of this.sessions) if (s.userId === u.id) this.sessions.delete(t);
    }
    if (body.admin !== undefined) {
      const wasAdmin = u.admin && !u.disabled;
      u.admin = !!body.admin;
      if (wasAdmin && !u.admin && this.cfg.auth && this.cfg.auth.usersEnabled && !this.hasAdmin()) {
        u.admin = true;
        throw Object.assign(new Error('至少保留一个可用的管理员'), { statusCode: 400 });
      }
    }
    if (body.disabled !== undefined) {
      const wasAdmin = u.admin && !u.disabled;
      u.disabled = !!body.disabled;
      if (wasAdmin && u.disabled && this.cfg.auth && this.cfg.auth.usersEnabled && !this.hasAdmin()) {
        u.disabled = false;
        throw Object.assign(new Error('至少保留一个可用的管理员'), { statusCode: 400 });
      }
      if (u.disabled) for (const [t, s] of this.sessions) if (s.userId === u.id) this.sessions.delete(t);
    }
    if (body.libraryIds !== undefined) u.libraryIds = body.libraryIds === null ? null : (Array.isArray(body.libraryIds) ? body.libraryIds.map(String) : []);
    await this._save();
    return this.publicUser(u);
  }

  async remove(id, actorId) {
    const u = this.get(id);
    if (!u) throw Object.assign(new Error('用户不存在'), { statusCode: 404 });
    if (u.id === String(actorId)) throw Object.assign(new Error('不能删除当前登录账号'), { statusCode: 400 });
    if (u.admin && this.cfg.auth && this.cfg.auth.usersEnabled && !this.users.some((x) => x.id !== u.id && x.admin && !x.disabled)) {
      throw Object.assign(new Error('至少保留一个可用的管理员'), { statusCode: 400 });
    }
    this.users = this.users.filter((x) => x.id !== u.id);
    for (const [t, s] of this.sessions) if (s.userId === u.id) this.sessions.delete(t);
    await this._save();
    return true;
  }

  async changePassword(id, oldPassword, newPassword) {
    const u = this.get(id);
    if (!u) throw Object.assign(new Error('用户不存在'), { statusCode: 404 });
    if (u.passwordHash) {
      if (!safeEqual(await hashPassword(oldPassword, u.salt), u.passwordHash)) {
        throw Object.assign(new Error('当前密码不正确'), { statusCode: 400 });
      }
    }
    const p = String(newPassword || '');
    if (p.length < MIN_PASSWORD || p.length > 128) throw Object.assign(new Error(`新密码至少 ${MIN_PASSWORD} 个字符`), { statusCode: 400 });
    u.salt = makeSalt();
    u.passwordHash = await hashPassword(p, u.salt);
    for (const [t, s] of this.sessions) if (s.userId === u.id) this.sessions.delete(t);
    await this._save();
    return true;
  }

  async grantLibrary(libId) {
    let changed = false;
    for (const u of this.users) {
      // libraryIds=null 表示全部媒体库，不需要改
      if (u.libraryIds && !u.libraryIds.includes(libId)) {
        u.libraryIds.push(libId);
        changed = true;
      }
    }
    if (changed) await this._save();
  }

  async revokeLibrary(libId) {
    let changed = false;
    for (const u of this.users) {
      if (u.libraryIds && u.libraryIds.includes(libId)) {
        u.libraryIds = u.libraryIds.filter((x) => x !== libId);
        changed = true;
      }
    }
    if (changed) await this._save();
  }

  canLibrary(user, libId) {
    if (!user) return false;
    if (user.admin || user.legacy || user.anonymous) return true;
    if (user.libraryIds === null || user.libraryIds === undefined) return true;
    return (user.libraryIds || []).includes(String(libId));
  }

  canItem(user, item) {
    return !!item && this.canLibrary(user, item.libId);
  }
}

module.exports = { Users, hashPassword, makeSalt, safeEqual };
