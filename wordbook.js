'use strict';

/**
 * 单词本模块（Electron 主进程）。
 *
 * 职责：
 *  - 收藏查词卡片里点「收藏单词」的单词，持久化到程序同级 WordBook/wordbook.json
 *  - 每条记录除了单词、音标、释义，还保存它在来源文本中的位置：
 *      docKey / docTitle + anchor { start, end, prefix, suffix, heading, scrollY, page }
 *    位置口径与文档标注完全一致（start/end 是正文 textContent 的字符偏移，前后文兜底），
 *    因此后续可以像标注一样定位回原文。
 *  - 提供列表 / 删除 / 打开目录；同一文档同一位置的同一个词只记一条（重复收藏幂等）；
 *    重复收藏时若原条目还没有释义而本次带来了释义（如 AI 翻译兜底），补记进原条目。
 *
 * 目录约定（与 TextClips / Annotations 一致）：
 *  - 打包版：<exe 所在目录>/WordBook
 *  - 开发版：<main.js 所在目录>/WordBook
 *  - MB_WORDBOOK_DIR 环境变量可覆盖（诊断/测试用）
 *
 * 安全边界：
 *  - 只读写本模块固定文件 wordbook.json，渲染层不能指定路径
 *  - 字符串字段有长度上限、条目总数有上限
 *  - 写入用临时文件 + rename，避免崩溃留下半个 JSON；损坏文件不覆盖
 */

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, app, shell } = require('electron');

const WORDBOOK_DIR_NAME = 'WordBook';
const WORDBOOK_FILE_NAME = 'wordbook.json';
const SCHEMA_VERSION = 1;
const MAX_WORDS = 5000;
const MAX_WORD_LEN = 200;
const MAX_TRANSLATION_LEN = 8000;
const MAX_PHONETIC_LEN = 200;
const MAX_DOCKEY_LEN = 2048;
const MAX_TITLE_LEN = 500;
const MAX_TAGS = 20;
const MAX_TAG_LEN = 40;
const PREFIX_LEN = 200;
const HEADING_LEN = 300;

/** 单词本目录的权威来源。 */
function getWordbookDir() {
  if (process.env.MB_WORDBOOK_DIR) return path.resolve(process.env.MB_WORDBOOK_DIR);
  const root = app && app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, WORDBOOK_DIR_NAME);
}

function getWordbookFile() {
  return path.join(getWordbookDir(), WORDBOOK_FILE_NAME);
}

function clampStr(value, maxLen) {
  return String(value == null ? '' : value).slice(0, maxLen);
}

/** 与 point-read-core / dictionary.js 同口径：只保留字母数字并转小写。 */
function normalizeWord(word) {
  return String(word == null ? '' : word).replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

function cleanTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let i = 0; i < raw.length && out.length < MAX_TAGS; i++) {
    const t = clampStr(raw[i], MAX_TAG_LEN).trim();
    if (!t || out.indexOf(t) >= 0) continue;
    out.push(t);
  }
  return out;
}

function normalizeAnchor(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const toOffset = (v) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
  const start = toOffset(a.start);
  let end = toOffset(a.end);
  if (end < start) end = start;
  return {
    start,
    end,
    prefix: clampStr(a.prefix, PREFIX_LEN),
    suffix: clampStr(a.suffix, PREFIX_LEN),
    scrollY: Number.isFinite(a.scrollY) ? Math.max(0, a.scrollY) : 0,
    heading: clampStr(a.heading, HEADING_LEN),
    page: Number.isFinite(a.page) ? Math.max(0, Math.floor(a.page)) : 0
  };
}

/** 规范化一条单词记录；返回 null 表示无效（没有单词）。 */
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const word = clampStr(raw.word, MAX_WORD_LEN).trim();
  if (!word) return null;
  const normalized = normalizeWord(word);
  if (!normalized) return null;
  const now = new Date().toISOString();
  return {
    id: clampStr(raw.id, 120) || newWordId(),
    word,
    normalized,
    phonetic: clampStr(raw.phonetic, MAX_PHONETIC_LEN),
    translation: clampStr(raw.translation, MAX_TRANSLATION_LEN),
    tags: cleanTags(raw.tags),
    docKey: clampStr(raw.docKey, MAX_DOCKEY_LEN),
    docTitle: clampStr(raw.docTitle, MAX_TITLE_LEN),
    anchor: normalizeAnchor(raw.anchor),
    createdAt: clampStr(raw.createdAt, 40) || now,
    updatedAt: clampStr(raw.updatedAt, 40) || now
  };
}

function newWordId() {
  return 'wb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function loadBook() {
  const file = getWordbookFile();
  const empty = { type: 'wordbook', schemaVersion: SCHEMA_VERSION, items: [] };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, file, doc: empty, newFile: true };
    return { ok: false, error: '读取单词本失败：' + ((e && e.message) || String(e)), doc: empty };
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (_) {
    // 不覆盖损坏文件：用户可能还能手工抢救，直接覆写等于把数据丢掉。
    return { ok: false, error: '单词本文件损坏，已忽略（不会覆盖，请手动检查）', doc: empty };
  }
  if (!obj || obj.type !== 'wordbook' || !Array.isArray(obj.items)) {
    return { ok: false, error: '单词本文件格式不正确，已忽略', doc: empty };
  }
  const items = [];
  for (const it of obj.items) {
    const norm = normalizeItem(it);
    if (norm) items.push(norm);
  }
  return {
    ok: true,
    file,
    doc: { type: 'wordbook', schemaVersion: SCHEMA_VERSION, items }
  };
}

/** 原子写入：先写临时文件再 rename，避免崩溃留下半个 JSON。 */
function writeBook(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = { type: 'wordbook', schemaVersion: SCHEMA_VERSION, items: doc.items || [] };
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
  }
}

function sameLocation(a, b) {
  if (!a || !b) return false;
  if (a.normalized !== b.normalized) return false;
  if (a.docKey !== b.docKey) return false;
  if (a.anchor.start !== b.anchor.start || a.anchor.end !== b.anchor.end) return false;
  return true;
}

/**
 * 收藏一个单词。
 * @param {{word:string, phonetic?:string, translation?:string, tags?:string[],
 *   docKey?:string, docTitle?:string, anchor?:object}} payload
 */
function addWord(payload) {
  const item = normalizeItem(payload);
  if (!item) return { ok: false, error: '没有可收藏的单词' };

  const r = loadBook();
  if (!r.ok) return r;
  const items = r.doc.items;

  const dup = items.find((x) => sameLocation(x, item));
  if (dup) {
    // 同一位置重复收藏：若原条目还没有释义而这次带来了（典型场景：先收藏时
    // 离线词库未收录、之后用「AI 翻译」拿到释义再点一次收藏），把释义补进
    // 原条目 —— 用户再点一次收藏的意图就是「把这次的结果记进去」。
    // 已有释义则维持幂等，不用后一次覆盖前一次。
    if (!dup.translation && item.translation) {
      dup.translation = item.translation;
      dup.updatedAt = new Date().toISOString();
      const w = writeBook(r.file, r.doc);
      if (!w.ok) return w;
      return { ok: true, duplicate: true, updated: true, item: dup, file: r.file, count: items.length };
    }
    return { ok: true, duplicate: true, item: dup, file: r.file, count: items.length };
  }
  if (items.length >= MAX_WORDS) {
    return { ok: false, error: '单词本已达上限（' + MAX_WORDS + ' 条）' };
  }

  items.push(item);
  const w = writeBook(r.file, r.doc);
  if (!w.ok) return w;
  return { ok: true, duplicate: false, item, file: r.file, count: items.length };
}

/** 列出全部收藏（按收藏时间倒序）。 */
function listWords() {
  const r = loadBook();
  if (!r.ok) return { ok: false, error: r.error, items: [], dir: getWordbookDir(), file: r.file || getWordbookFile() };
  const items = r.doc.items.slice().sort((a, b) => {
    const ta = Date.parse(a.createdAt || '') || 0;
    const tb = Date.parse(b.createdAt || '') || 0;
    return tb - ta;
  });
  return { ok: true, items, dir: getWordbookDir(), file: r.file, count: items.length };
}

/** 删除一条收藏（按 id）。 */
function deleteWord(id) {
  const want = String(id || '');
  if (!want) return { ok: false, error: '缺少记录 id' };
  const r = loadBook();
  if (!r.ok) return r;
  const before = r.doc.items.length;
  r.doc.items = r.doc.items.filter((x) => x.id !== want);
  if (r.doc.items.length === before) {
    return { ok: true, removed: false, file: r.file, count: before };
  }
  const w = writeBook(r.file, r.doc);
  if (!w.ok) return w;
  return { ok: true, removed: true, file: r.file, count: r.doc.items.length };
}

/** 在文件管理器中打开单词本目录。 */
function revealWordbookDir() {
  const dir = getWordbookDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (shell && shell.openPath) shell.openPath(dir);
    return { ok: true, dir };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function setupWordbook() {
  ipcMain.handle('mb-wordbook-add', (_e, payload) => addWord(payload));
  ipcMain.handle('mb-wordbook-list', () => listWords());
  ipcMain.handle('mb-wordbook-delete', (_e, id) => deleteWord(id));
  ipcMain.handle('mb-wordbook-reveal', () => revealWordbookDir());
}

module.exports = {
  setupWordbook,
  getWordbookDir,
  getWordbookFile,
  normalizeWord,
  normalizeItem,
  normalizeAnchor,
  addWord,
  listWords,
  deleteWord,
  revealWordbookDir,
  SCHEMA_VERSION,
  MAX_WORDS
};
