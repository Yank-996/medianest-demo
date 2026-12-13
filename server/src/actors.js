'use strict';
/**
 * 演员资料缓存。
 *
 * 只写程序缓存目录，不修改媒体目录或 NFO：
 *   cache/actors/<sha1(name)>/actor.json
 *   cache/actors/<sha1(name)>/portrait.jpg
 *
 * 按规范化姓名做稳定 key，演员页、手动刮削和自动补充共用同一份资料。
 */
const path = require('node:path');
const fsp = require('node:fs/promises');
const { ensureDir, readJson, writeJson, sha1 } = require('./util');

const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };

function normalizeName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim();
}

function cleanText(value, max = 4000) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanList(value, maxItems = 24, maxLen = 80) {
  const list = Array.isArray(value) ? value : (value ? String(value).split(/[、,，/|]/) : []);
  const out = [];
  for (const item of list) {
    const text = cleanText(item, maxLen);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function cleanFacts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    const label = cleanText(key, 16);
    const text = cleanText(raw, 160);
    if (label && text) out[label] = text;
  }
  return out;
}

function cleanEntries(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const year = cleanText(item.year, 20);
    const title = cleanText(item.title, 80);
    const text = cleanText(item.text || item.description, 300);
    if (year || title || text) out.push({ year, title, text });
    if (out.length >= 30) break;
  }
  return out;
}

function cleanLinks(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const url = cleanText(item.url, 500);
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ label: cleanText(item.label, 40) || url, url });
    if (out.length >= 10) break;
  }
  return out;
}

function mergeFacts(primary, fallback) {
  return { ...cleanFacts(fallback), ...cleanFacts(primary) };
}

function mergeEntries(primary, fallback) {
  const out = [];
  const seen = new Set();
  for (const item of [...cleanEntries(primary), ...cleanEntries(fallback)]) {
    const key = [item.year, item.title, item.text].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= 30) break;
  }
  return out;
}

function mergeLinks(primary, fallback) {
  const out = [];
  const seen = new Set();
  for (const item of [...cleanLinks(primary), ...cleanLinks(fallback)]) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
    if (out.length >= 10) break;
  }
  return out;
}

class ActorProfiles {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.root = path.join(cfg.cacheDir, 'actors');
    this.mem = new Map();
  }

  async init() {
    await ensureDir(this.root);
    return this;
  }

  /** 设置页修改缓存目录后热切换，内存里的旧目录资料不再复用。 */
  async setRoot(root) {
    this.root = root;
    this.mem.clear();
    await ensureDir(this.root);
    return this;
  }

  normalize(name) { return normalizeName(name); }

  key(name) { return sha1(normalizeName(name).toLowerCase()).slice(0, 32); }

  dir(key) { return path.join(this.root, String(key).replace(/[^\w.-]/g, '_')); }

  jsonPath(key) { return path.join(this.dir(key), 'actor.json'); }

  async getByKey(key) {
    const safe = String(key || '').replace(/[^\w.-]/g, '');
    if (!safe) return null;
    if (this.mem.has(safe)) return this.mem.get(safe);
    const data = await readJson(this.jsonPath(safe), null);
    if (data) this.mem.set(safe, data);
    return data;
  }

  async get(name) {
    return this.getByKey(this.key(name));
  }

  async save(name, data = {}, image = null) {
    const cleanName = normalizeName(name);
    if (!cleanName) throw Object.assign(new Error('演员名不能为空'), { statusCode: 400 });
    const key = this.key(cleanName);
    const dir = this.dir(key);
    await ensureDir(dir);
    const now = Date.now();
    let imageInfo = null;
    const old = await this.getByKey(key);

    if (image && image.buf && image.buf.length) {
      const ext = ['.jpg', '.png', '.webp', '.gif'].includes(String(image.ext || '').toLowerCase())
        ? String(image.ext).toLowerCase()
        : '.jpg';
      const file = 'portrait' + ext;
      await fsp.writeFile(path.join(dir, file), image.buf);
      const st = await fsp.stat(path.join(dir, file));
      imageInfo = { file, mime: MIME[ext] || 'image/jpeg', size: st.size, mtimeMs: st.mtimeMs, cachedAt: now };
    } else {
      // 重刮时保留旧照片，只有明确拿到新图才覆盖
      if (old && old.image) imageInfo = old.image;
    }

    const text = (value, fallback = '') => cleanText(value) || cleanText(fallback);
    const aliases = cleanList(data.aliases);
    const tags = cleanList(data.tags);
    const facts = cleanFacts(data.facts);
    const timeline = cleanEntries(data.timeline);
    const awards = cleanEntries(data.awards);
    const socialLinks = cleanLinks(data.socialLinks);
    const oldFacts = cleanFacts(old && old.facts);
    const oldTimeline = cleanEntries(old && old.timeline);
    const oldAwards = cleanEntries(old && old.awards);
    const oldSocial = cleanLinks(old && old.socialLinks);
    const newHasDetails = !!(
      cleanText(data.biography) || cleanText(data.birthday) || cleanText(data.placeOfBirth)
      || cleanText(data.knownFor) || cleanList(tags).length || Object.keys(facts).length
      || timeline.length || awards.length
    );
    const newBio = cleanText(data.biography);
    const oldBio = cleanText(old && old.biography);
    const profile = {
      version: 2,
      key,
      name: cleanName,
      normalized: cleanName.toLowerCase(),
      provider: newHasDetails ? (data.provider || (old && old.provider) || '') : ((old && old.provider) || data.provider || ''),
      sourceUrl: newHasDetails ? (data.sourceUrl || (old && old.sourceUrl) || '') : ((old && old.sourceUrl) || data.sourceUrl || ''),
      biography: newBio.length >= oldBio.length ? newBio : oldBio,
      birthday: text(data.birthday, old && old.birthday),
      deathday: text(data.deathday, old && old.deathday),
      placeOfBirth: text(data.placeOfBirth, old && old.placeOfBirth),
      knownFor: text(data.knownFor, old && old.knownFor),
      homepage: text(data.homepage, old && old.homepage),
      aliases: aliases.length ? aliases : cleanList(old && old.aliases),
      country: text(data.country, old && old.country),
      debutYear: text(data.debutYear, old && old.debutYear),
      role: text(data.role, old && old.role),
      tags: tags.length ? cleanList([...tags, ...cleanList(old && old.tags)]) : cleanList(old && old.tags),
      facts: mergeFacts(facts, oldFacts),
      timeline: mergeEntries(timeline, oldTimeline),
      awards: mergeEntries(awards, oldAwards),
      socialLinks: mergeLinks(socialLinks, oldSocial),
      tmdbId: data.tmdbId ? String(data.tmdbId) : ((old && old.tmdbId) || ''),
      doubanId: data.doubanId ? String(data.doubanId) : ((old && old.doubanId) || ''),
      image: imageInfo,
      updatedAt: now,
    };
    await writeJson(this.jsonPath(key), profile);
    this.mem.set(key, profile);
    return profile;
  }

  /** 是否已拿到文字资料；只有头像的 gfriends 记录不算完整 */
  hasDetails(profile) {
    if (!profile) return false;
    return !!(
      cleanText(profile.biography)
      || cleanText(profile.birthday)
      || cleanText(profile.placeOfBirth)
      || cleanText(profile.knownFor)
      || (Array.isArray(profile.tags) && profile.tags.length)
      || (profile.facts && Object.keys(profile.facts).length)
      || (Array.isArray(profile.timeline) && profile.timeline.length)
      || (Array.isArray(profile.awards) && profile.awards.length)
    );
  }

  /** 资料是否足够丰富；javbus 的“一行三围”不算，避免打开演员页时不再补老师图鉴等长资料 */
  isRich(profile) {
    if (!this.hasDetails(profile)) return false;
    const bio = cleanText(profile.biography);
    const facts = Object.keys(cleanFacts(profile.facts));
    const tags = cleanList(profile.tags);
    const timeline = cleanEntries(profile.timeline);
    const awards = cleanEntries(profile.awards);
    return bio.length >= 200
      || timeline.length > 0
      || awards.length > 0
      || (bio.length >= 80 && tags.length >= 2 && facts.length >= 4)
      || (bio.length >= 120 && facts.length >= 6);
  }

  async imagePath(key) {
    const profile = await this.getByKey(key);
    if (!profile || !profile.image || !profile.image.file) return null;
    const file = path.join(this.dir(profile.key || key), profile.image.file);
    try {
      const st = await fsp.stat(file);
      return { path: file, mime: profile.image.mime || MIME[path.extname(file).toLowerCase()] || 'image/jpeg', size: st.size, profile };
    } catch {
      return null;
    }
  }
}

module.exports = { ActorProfiles, normalizeName };
