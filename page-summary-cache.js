'use strict';

/**
 * 整页摘要缓存（纯 Node，无 Electron 依赖，可单测）。
 *
 * 【解决什么】
 * 功能面板的「整页摘要」过去每次都调模型：同一页面内容没变、反复点摘要就反复花钱；
 * 结果也只留在当前标签的内存里，切换标签或之后重新打开页面就丢失。
 *
 * 本模块把摘要按「规范化 URL + 正文哈希」落盘缓存：
 *  - 同一 URL 且正文哈希相同 → 直接返回缓存摘要，零模型调用；
 *  - 正文变了（哈希不同）→ 缓存视为过期（stale），由调用方重新生成后覆盖；
 *  - force=true 时由调用方跳过缓存强制重新生成。
 *
 * 体积与清理：每个 URL 一个 JSON 文件（文件名是 URL 的 sha256 前 24 位），
 * 目录内最多保留 MAX_ENTRIES 份，超出时按修改时间删最旧的。
 * 缓存属于可重建数据：不进入自动备份与 WebDAV 同步清单（与 BookIndex/BookSummary 同类）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VERSION = 1;
const TYPE = 'page-summary';
const MAX_ENTRIES = 200;
const MAX_TITLE_LEN = 200;
const MAX_URL_LEN = 2048;
const MAX_SUMMARY_LEN = 20000;
const FILE_RE = /^[0-9a-f]{24}\.json$/;

function clampStr(value, maxLen) {
  return String(value == null ? '' : value).slice(0, maxLen);
}

/** 规范化页面 URL：只接受 http/https，去掉 hash（同一文档内锚点视为同一页）。非法返回 ''。 */
function normalizePageUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || raw.length > MAX_URL_LEN) return '';
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  u.hash = '';
  return u.toString();
}

/** 正文哈希：只看正文内容，用于判断缓存是否仍然对应当前页面。 */
function textHash(text) {
  return crypto.createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex').slice(0, 24);
}

function fileName(url) {
  return crypto.createHash('sha256').update(String(url || ''), 'utf8').digest('hex').slice(0, 24) + '.json';
}

function dirOf(dir) {
  const raw = String(dir || '').trim();
  return raw ? path.resolve(raw) : '';
}

function cacheFile(dir, url) {
  const d = dirOf(dir);
  if (!d) throw new Error('缺少缓存目录');
  const u = normalizePageUrl(url);
  if (!u) throw new Error('无效的页面 URL');
  return path.join(d, fileName(u));
}

/** 规范化磁盘记录；结构不合法返回 null（当作未命中，不让坏文件影响功能）。 */
function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type !== TYPE) return null;
  const url = normalizePageUrl(raw.url);
  if (!url) return null;
  const summary = typeof raw.summary === 'string' ? raw.summary : '';
  if (!summary.trim()) return null;
  return {
    type: TYPE,
    version: Number(raw.version) || VERSION,
    url,
    title: clampStr(raw.title, MAX_TITLE_LEN),
    textHash: clampStr(raw.textHash, 64),
    summary: clampStr(summary, MAX_SUMMARY_LEN),
    truncated: !!raw.truncated,
    updatedAt: clampStr(raw.updatedAt, 40)
  };
}

/**
 * 读取某 URL 的缓存。
 * @returns {{ok:boolean, record?:object|null, stale?:boolean, error?:string}}
 *  - 没有缓存 / 文件损坏 / URL 不合法 → { ok:true, record:null }（视为未命中）
 *  - 有缓存但正文哈希不符 → { ok:true, record:null, stale:true }
 */
function load(dir, url, hash) {
  const u = normalizePageUrl(url);
  if (!dirOf(dir) || !u) return { ok: true, record: null };
  const file = cacheFile(dir, u);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, record: null };
    return { ok: false, error: '读取摘要缓存失败：' + ((e && e.message) || String(e)) };
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (_) {
    return { ok: true, record: null };
  }
  const rec = normalizeRecord(obj);
  if (!rec || rec.url !== u) return { ok: true, record: null };
  if (hash && rec.textHash !== String(hash)) return { ok: true, record: null, stale: true };
  return { ok: true, record: rec };
}

/** 清理目录，只保留最近 MAX_ENTRIES 份缓存（按 mtime 倒序）。 */
function prune(dir) {
  const d = dirOf(dir);
  if (!d) return;
  let names;
  try {
    names = fs.readdirSync(d);
  } catch (_) {
    return;
  }
  const items = [];
  for (const name of names) {
    if (!FILE_RE.test(name)) continue;
    const full = path.join(d, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) items.push({ full, mtimeMs: st.mtimeMs });
    } catch (_) { /* ignore */ }
  }
  if (items.length <= MAX_ENTRIES) return;
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const it of items.slice(MAX_ENTRIES)) {
    try { fs.unlinkSync(it.full); } catch (_) { /* ignore */ }
  }
}

/**
 * 写入缓存（原子写：临时文件 + rename）。
 * @param {string} dir
 * @param {string} url
 * @param {{title?:string, textHash?:string, summary:string, truncated?:boolean}} data
 */
function save(dir, url, data) {
  const d = dirOf(dir);
  if (!d) return { ok: false, error: '缺少缓存目录' };
  const u = normalizePageUrl(url);
  if (!u) return { ok: false, error: '无效的页面 URL' };
  const p = data && typeof data === 'object' ? data : {};
  const summary = typeof p.summary === 'string' ? p.summary.trim() : '';
  if (!summary) return { ok: false, error: '摘要内容为空' };
  const record = {
    type: TYPE,
    version: VERSION,
    url: u,
    title: clampStr(p.title, MAX_TITLE_LEN),
    textHash: clampStr(p.textHash, 64),
    summary: clampStr(summary, MAX_SUMMARY_LEN),
    truncated: !!p.truncated,
    updatedAt: new Date().toISOString()
  };
  const file = path.join(d, fileName(u));
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入摘要缓存失败：' + ((e && e.message) || String(e)) };
  }
  prune(d);
  return { ok: true, file };
}

/** 删除某 URL 的缓存（可选；不存在也返回 ok）。 */
function remove(dir, url) {
  const u = normalizePageUrl(url);
  if (!dirOf(dir) || !u) return { ok: false, error: '无效的页面 URL' };
  try {
    fs.unlinkSync(cacheFile(dir, u));
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true };
    return { ok: false, error: '删除摘要缓存失败：' + ((e && e.message) || String(e)) };
  }
  return { ok: true };
}

module.exports = {
  VERSION,
  TYPE,
  MAX_ENTRIES,
  normalizePageUrl,
  textHash,
  fileName,
  cacheFile,
  normalizeRecord,
  load,
  save,
  remove
};
