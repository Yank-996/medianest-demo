'use strict';
/**
 * 通用工具函数（零第三方依赖）
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');

const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.wmv', '.flv', '.webm', '.ts', '.m2ts', '.mpg', '.mpeg', '.rmvb', '.rm', '.ogv', '.asf', '.3gp', '.vob', '.divx', '.f4v']);
const AUDIO_EXTS = new Set(['.mp3', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.wav', '.ape', '.wma', '.alac', '.dsf', '.dff', '.mka']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.tbn']);
const SUB_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt', '.sub', '.smi']);

function extOf(p) {
  return path.extname(String(p || '')).toLowerCase();
}
function isVideo(p) { return VIDEO_EXTS.has(extOf(p)); }
function isAudio(p) { return AUDIO_EXTS.has(extOf(p)); }
function isImage(p) { return IMAGE_EXTS.has(extOf(p)); }
function isSubtitle(p) { return SUB_EXTS.has(extOf(p)); }

function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}
function shortHash(s, len = 16) {
  return sha1(s).slice(0, len);
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

async function exists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

/** 原子写文件：先写临时文件再 rename，避免进程中断留下半截 JSON */
async function writeFileAtomic(file, data) {
  await ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

async function readJson(file, fallback = null) {
  try {
    const txt = await fsp.readFile(file, 'utf8');
    if (!txt.trim()) return fallback;
    return JSON.parse(txt);
  } catch {
    return fallback;
  }
}
async function writeJson(file, obj) {
  await writeFileAtomic(file, JSON.stringify(obj, null, 2));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function safeInt(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  if (min !== undefined && n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

function clamp(n, min, max) { return Math.min(max, Math.max(min, n)); }

/** 把用户输入的文件名/路径片段限制在给定根目录内，防目录穿越 */
function safeJoin(root, ...parts) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts.map((p) => String(p || '')));
  const rel = path.relative(base, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    const err = new Error('非法路径：' + parts.join('/'));
    err.statusCode = 400;
    throw err;
  }
  return target;
}

/** 人类可读字节 */
function humanSize(bytes) {
  const n = Number(bytes) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)) + ' ' + units[i];
}

/** 秒 -> 1:23:45 */
function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return (h > 0 ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(ss).padStart(2, '0');
}

/** 从文件名解析 SxxExx / 1x02 / 第x季第x集 */
function parseEpisodeTag(name) {
  const base = String(name || '').replace(/\.[^.]+$/, '');
  let m = base.match(/[Ss](\d{1,2})[\s._-]*[Ee](\d{1,4})/);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = base.match(/(\d{1,2})[xX](\d{1,3})/);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = base.match(/第\s*(\d{1,3})\s*季\s*第\s*(\d{1,4})\s*[集话話]/);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = base.match(/[Ee][Pp]?\s*(\d{1,4})(?:[^0-9]|$)/);
  if (m) return { season: null, episode: Number(m[1]) };
  return null;
}

/** 从文件名猜标题：去掉季集标记、分辨率、编码等垃圾后缀 */
function cleanTitle(name) {
  let s = String(name || '').replace(/\.[^.]+$/, '');
  s = s.replace(/[Ss]\d{1,2}[\s._-]*[Ee]\d{1,4}/g, ' ');
  s = s.replace(/\d{1,2}[xX]\d{1,3}/g, ' ');
  s = s.replace(/[\(\（][12]\d{3}[\)\）]/g, ' '); // 目录/文件名里的年份不进入标题
  s = s.replace(/\b(1080p|2160p|720p|4k|8k|bluray|brrip|web-?dl|webrip|hdtv|dvdrip|remux|hevc|h\.?264|h\.?265|x264|x265|aac|dts|ddp?5\.1|truehd|atmos|hdr10?|10bit|proper|repack)\b/gi, ' ');
  s = s.replace(/[\[\](){}]/g, ' ');
  s = s.replace(/\s+[12]\d{3}\s*$/g, ' '); // 去掉末尾年份，例如「片名 2017」
  s = s.replace(/[._]+/g, ' ');
  s = s.replace(/\s{2,}/g, ' ').trim();
  s = s.replace(/[-–]\s*$/, '').trim();
  return s || String(name || '未知');
}

/** 从目录/文件名末尾的括号年份兜底，例如「琅琊榜之风起长林 (2017)」 */
function yearFromName(name) {
  const s = String(name || '');
  const m = s.match(/[\(\（]([12]\d{3})[\)\）]/g);
  if (!m || !m.length) return null;
  const last = m[m.length - 1].replace(/[^0-9]/g, '');
  const y = Number(last);
  return y >= 1800 && y <= 2200 ? y : null;
}

/** 排序标题：去掉开头的 The/A/An/的 等 */
function sortTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/^(the|a|an)\s+/, '')
    .replace(/^(的|the)\s*/i, '')
    .trim();
}

/** 文件名去重用的稳定 key */
function basenameNoExt(p) {
  return path.basename(String(p || ''), path.extname(String(p || '')));
}

/** 是否隐藏文件/系统垃圾 */
function isJunkName(name) {
  const n = String(name);
  if (!n) return true;
  if (n.startsWith('.')) return true;
  if (n.startsWith('@')) return true; // Synology @eaDir
  const lower = n.toLowerCase();
  if (['thumbs.db', 'desktop.ini', 'folder.ini', '.ds_store', 'ehthumbs.db'].includes(lower)) return true;
  if (lower.endsWith('.tmp') || lower.endsWith('.part') || lower.endsWith('.!qb')) return true;
  return false;
}

function parseRangeHeader(rangeHeader, size) {
  if (!rangeHeader) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!m) return null;
  let start = m[1] === '' ? null : Number(m[1]);
  let end = m[2] === '' ? null : Number(m[2]);
  if (start === null && end === null) return null;
  if (start === null) { // suffix range
    start = Math.max(0, size - end);
    end = size - 1;
  } else {
    if (end === null) end = size - 1;
  }
  if (start > end || start >= size) return { invalid: true };
  return { start, end: Math.min(end, size - 1) };
}

module.exports = {
  VIDEO_EXTS, AUDIO_EXTS, IMAGE_EXTS, SUB_EXTS,
  extOf, isVideo, isAudio, isImage, isSubtitle,
  sha1, shortHash, ensureDir, exists, writeFileAtomic, readJson, writeJson,
  sleep, safeInt, clamp, safeJoin, humanSize, formatDuration,
  parseEpisodeTag, cleanTitle, sortTitle, basenameNoExt, isJunkName, parseRangeHeader, yearFromName,
};
