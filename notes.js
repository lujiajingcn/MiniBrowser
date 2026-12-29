'use strict';

/**
 * 笔记模块（Electron 主进程）。
 *
 * 职责：
 *  - 用户自己写的 Markdown 笔记，一文件一条，存到程序同级 Notes/ 目录
 *  - 每条笔记含：标题、正文（Markdown）、笔记本、标签、来源（网址/文档/引用片段）、创建与更新时间
 *  - 列表只回传摘要（标题/预览/标签/笔记本），完整正文按 id 读取，避免一次 IPC 搬运全部长文
 *  - 导出为 .md（带 YAML frontmatter），便于用外部编辑器或其它笔记软件打开
 *
 * 为什么用「单条 JSON」而不是直接存 .md：
 *  - 与 text-clips.js / annotations.js / knowledge-base.js 同一套约定，
 *    WebDAV 三路合并、自动备份、知识库汇聚都能原样复用；
 *  - .md 作为导出格式（Phase 1 口径），需要时随时可以整库导出。
 *
 * 目录约定（与 text-clips.js / annotations.js 一致）：
 *  - 打包版：<exe 所在目录>/Notes
 *  - 开发版：<main.js 所在目录>/Notes
 *  - MB_NOTES_DIR 环境变量可覆盖（诊断/测试用）
 *
 * 安全边界：
 *  - 文件名只由本模块生成（时间戳 + 随机串），绝不采用渲染层传入的路径
 *  - id 必须匹配严格正则；读/写/删只接受 Notes 目录的直接子 .json 文件
 *  - 标题/正文/笔记本/标签/来源都有长度上限
 *  - 写入用临时文件 + rename，避免崩溃留下半个 JSON
 *  - 删除一律走 shell.trashItem（回收站），不永久删除
 */

const { ipcMain, app, shell, dialog, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const NOTES_DIR_NAME = 'Notes';
const SCHEMA_VERSION = 1; // 笔记 JSON 格式版本（后续字段迁移按此兼容判断）

const MAX_TITLE_LEN = 200;
const MAX_CONTENT_LEN = 200000; // 单条笔记正文上限（字符）
const MAX_NOTEBOOK_LEN = 60;
const MAX_TAGS = 20;
const MAX_TAG_LEN = 32;
const MAX_URL_LEN = 2048;
const MAX_QUOTE_LEN = 20000;
const MAX_QUERY_LEN = 200;
const MAX_PREVIEW_LEN = 180;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const MAX_DELETE_BATCH = 200;
const DEFAULT_NOTEBOOK = '默认笔记本';
const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

/** 笔记目录的权威来源。 */
function getNotesDir() {
  if (process.env.MB_NOTES_DIR) {
    return path.resolve(process.env.MB_NOTES_DIR);
  }
  const root = app && app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, NOTES_DIR_NAME);
}

function clampStr(value, maxLen) {
  return String(value == null ? '' : value).slice(0, maxLen);
}

function parseTimeMs(value, fallback) {
  const parsed = Date.parse(String(value || ''));
  return Number.isNaN(parsed) ? fallback : parsed;
}

function formatTime(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (v) => String(v).padStart(2, '0');
  const now = new Date();
  const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
  if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm;
}

function isSafeNoteId(id) {
  return ID_RE.test(String(id || ''));
}

/** 标签规范化：去首尾空白与 # 前缀、压缩空白、去重（不区分大小写）。 */
function normalizeTags(tags) {
  const out = [];
  const seen = new Set();
  const list = Array.isArray(tags) ? tags : [];
  for (const raw of list) {
    if (out.length >= MAX_TAGS) break;
    let t = String(raw == null ? '' : raw).trim().replace(/^#+/, '').replace(/\s+/g, ' ');
    if (!t) continue;
    t = clampStr(t, MAX_TAG_LEN).trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function normalizeNotebook(value) {
  const nb = clampStr(value, MAX_NOTEBOOK_LEN).replace(/[\\/:*?"<>|\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
  return nb || DEFAULT_NOTEBOOK;
}

function normalizeSource(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const url = String(s.url || '').trim();
  const docKey = String(s.docKey || '').trim();
  return {
    url: /^https?:\/\//i.test(url) ? clampStr(url, MAX_URL_LEN) : '',
    title: clampStr(s.title, MAX_TITLE_LEN),
    quote: clampStr(s.quote, MAX_QUOTE_LEN),
    docKey: /^(file:|mb-view:|https?:)/i.test(docKey) ? clampStr(docKey, MAX_URL_LEN) : ''
  };
}

/** 标题为空时用正文首个非空行（去掉 Markdown 标记）兜底。 */
function deriveTitle(content) {
  const lines = String(content || '').split(/\r?\n/);
  for (const line of lines) {
    const t = line.replace(/^\s{0,3}#{1,6}\s*/, '').replace(/^\s*[-*>]\s*/, '').trim();
    if (t) return clampStr(t, MAX_TITLE_LEN);
  }
  return '';
}

/** 规范化一条笔记；id 由调用方保证合法。 */
function normalizeNote(raw, id) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const now = new Date().toISOString();
  const content = clampStr(r.content, MAX_CONTENT_LEN);
  const title = clampStr(r.title, MAX_TITLE_LEN).trim() || deriveTitle(content);
  const createdAtRaw = clampStr(r.createdAt, 40);
  const createdAt = Number.isNaN(Date.parse(createdAtRaw)) ? now : createdAtRaw;
  const updatedAtRaw = clampStr(r.updatedAt, 40);
  const updatedAt = Number.isNaN(Date.parse(updatedAtRaw)) ? createdAt : updatedAtRaw;
  return {
    type: 'note',
    schemaVersion: SCHEMA_VERSION,
    id,
    title,
    content,
    notebook: normalizeNotebook(r.notebook),
    tags: normalizeTags(r.tags),
    source: normalizeSource(r.source),
    createdAt,
    updatedAt
  };
}

function noteFileName(id) {
  return String(id) + '.json';
}

function notePath(id) {
  if (!isSafeNoteId(id)) return '';
  return path.join(getNotesDir(), noteFileName(id));
}

function newNoteId(now) {
  const d = now || new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  const dir = getNotesDir();
  for (let i = 0; i < 20; i++) {
    const id = stamp + '-' + crypto.randomBytes(3).toString('hex');
    if (!fs.existsSync(path.join(dir, noteFileName(id)))) return id;
  }
  return stamp + '-' + crypto.randomBytes(6).toString('hex');
}

/** 读取一个笔记文件；返回 { ok, exists, note }。 */
function readNoteFile(full) {
  let raw;
  try {
    raw = fs.readFileSync(full, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, exists: false, note: null };
    return { ok: false, error: '读取笔记失败：' + ((e && e.message) || String(e)) };
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (_) {
    return { ok: false, error: '笔记文件不是合法 JSON' };
  }
  if (!obj || typeof obj !== 'object' || obj.type !== 'note') {
    return { ok: false, error: '不是笔记文件' };
  }
  const id = path.basename(full).replace(/\.json$/i, '');
  return { ok: true, exists: true, note: normalizeNote(obj, id) };
}

function writeNoteFile(full, note) {
  const tmp = full + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(note, null, 2), 'utf8');
    fs.renameSync(tmp, full);
    return { ok: true };
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入笔记失败：' + ((e && e.message) || String(e)) };
  }
}

/**
 * 新建或更新一条笔记。
 * payload.id 为空 → 新建；否则按 id 覆盖（createdAt 沿用文件里的原值）。
 */
function saveNote(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const dir = getNotesDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建笔记目录：' + ((e && e.message) || String(e)) };
  }

  const rawId = String(p.id || '').trim();
  let id = '';
  let createdAt = '';
  if (rawId) {
    if (!isSafeNoteId(rawId)) return { ok: false, error: '无效的笔记 ID' };
    const existing = readNoteFile(notePath(rawId));
    if (!existing.ok) return { ok: false, error: existing.error };
    if (!existing.exists) return { ok: false, error: '笔记不存在或已被删除' };
    id = rawId;
    createdAt = existing.note.createdAt;
  } else {
    id = newNoteId(new Date());
    createdAt = new Date().toISOString();
  }

  const note = normalizeNote(Object.assign({}, p, {
    createdAt,
    updatedAt: new Date().toISOString()
  }), id);

  if (!note.title && !note.content.trim()) {
    return { ok: false, error: '笔记内容为空' };
  }

  const written = writeNoteFile(notePath(id), note);
  if (!written.ok) return written;
  return { ok: true, id, created: !rawId, note };
}

function collapsePreview(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const n = maxLen || MAX_PREVIEW_LEN;
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function tokenizeQuery(query) {
  const s = clampStr(query, MAX_QUERY_LEN).trim().toLowerCase();
  if (!s) return [];
  return s.split(/\s+/).filter(Boolean);
}

function countOccurrences(haystack, needle) {
  if (!needle || !haystack) return 0;
  let count = 0;
  let from = 0;
  while (count < 50) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    count += 1;
    from = idx + needle.length;
  }
  return count;
}

/** 命中片段：围绕最早出现的关键词截取，没有命中则返回开头预览。 */
function buildSnippet(text, terms) {
  const s = String(text || '');
  const lower = s.toLowerCase();
  let hit = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t);
    if (idx >= 0 && (hit < 0 || idx < hit)) hit = idx;
  }
  if (hit < 0) return collapsePreview(s, MAX_PREVIEW_LEN);
  const radius = 70;
  const start = Math.max(0, hit - radius);
  const end = Math.min(s.length, hit + radius + MAX_PREVIEW_LEN);
  let piece = s.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) piece = '…' + piece;
  if (end < s.length) piece = piece + '…';
  return piece;
}

/** 关键词打分：所有词都必须出现在标题/正文/标签/笔记本之一。 */
function scoreNote(note, terms) {
  if (!terms.length) return 0;
  const titleL = note.title.toLowerCase();
  const textL = note.content.toLowerCase();
  const tagsL = note.tags.join(' ').toLowerCase();
  const nbL = note.notebook.toLowerCase();
  let score = 0;
  for (const t of terms) {
    const inTitle = countOccurrences(titleL, t);
    const inText = countOccurrences(textL, t);
    const inTags = countOccurrences(tagsL, t);
    const inNb = countOccurrences(nbL, t);
    if (!inTitle && !inText && !inTags && !inNb) return -1;
    score += inTitle * 10 + inTags * 6 + inNb * 3 + Math.min(inText, 20);
  }
  return score;
}

function summarizeNote(note, terms) {
  const updatedMs = parseTimeMs(note.updatedAt, 0);
  return {
    id: note.id,
    title: note.title,
    preview: buildSnippet(note.content, terms || []),
    notebook: note.notebook,
    tags: note.tags,
    source: note.source,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    timeText: formatTime(updatedMs),
    chars: note.content.length
  };
}

/** 扫描目录，返回全部合法笔记（按更新时间倒序）。 */
function scanNotes() {
  const dir = getNotesDir();
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return [];
  }
  const notes = [];
  for (const ent of list) {
    if (!ent.isFile()) continue;
    const m = /^(\d{8}-\d{6}-[0-9a-f]{6})\.json$/i.exec(ent.name);
    if (!m) continue;
    const r = readNoteFile(path.join(dir, ent.name));
    if (!r.ok || !r.exists) continue;
    notes.push(r.note);
  }
  notes.sort((a, b) => parseTimeMs(b.updatedAt, 0) - parseTimeMs(a.updatedAt, 0));
  return notes;
}

/**
 * 列出 / 检索笔记。
 * @param {{query?:string, notebook?:string, tag?:string, sort?:string, limit?:number, offset?:number}} params
 */
function listNotes(params) {
  const p = params && typeof params === 'object' ? params : {};
  const terms = tokenizeQuery(p.query || '');
  const nbFilter = String(p.notebook || '').trim();
  const tagFilter = String(p.tag || '').trim().replace(/^#+/, '').toLowerCase();
  const sort = ['updated', 'created', 'relevance', 'title'].includes(String(p.sort || '').toLowerCase())
    ? String(p.sort).toLowerCase()
    : (terms.length ? 'relevance' : 'updated');
  const rawLimit = Number(p.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), MAX_LIMIT)
    : DEFAULT_LIMIT;
  const rawOffset = Number(p.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;

  const all = scanNotes();

  // 笔记本与标签计数基于全量（与知识库同一口径），过滤只影响列表
  const notebookCounts = new Map();
  const tagCounts = new Map();
  for (const n of all) {
    notebookCounts.set(n.notebook, (notebookCounts.get(n.notebook) || 0) + 1);
    for (const t of n.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  }

  const matched = [];
  for (const n of all) {
    if (nbFilter && nbFilter !== 'all' && n.notebook !== nbFilter) continue;
    if (tagFilter && !n.tags.some((t) => t.toLowerCase() === tagFilter)) continue;
    const score = scoreNote(n, terms);
    if (score < 0) continue;
    matched.push({ note: n, score });
  }

  matched.sort((a, b) => {
    if (sort === 'title') return a.note.title.localeCompare(b.note.title, 'zh-CN');
    if (sort === 'created') {
      return parseTimeMs(b.note.createdAt, 0) - parseTimeMs(a.note.createdAt, 0);
    }
    if (sort === 'relevance' && terms.length && b.score !== a.score) return b.score - a.score;
    return parseTimeMs(b.note.updatedAt, 0) - parseTimeMs(a.note.updatedAt, 0);
  });

  const page = matched.slice(offset, offset + limit);
  return {
    ok: true,
    dir: getNotesDir(),
    total: all.length,
    matched: matched.length,
    offset,
    hasMore: offset + page.length < matched.length,
    notebooks: Array.from(notebookCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN')),
    tags: Array.from(tagCounts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN')),
    notes: page.map((it) => summarizeNote(it.note, terms))
  };
}

/** 读取单条笔记完整内容。 */
function getNote(id) {
  const key = String(id || '').trim();
  if (!key) return { ok: false, error: '缺少笔记 ID' };
  if (!isSafeNoteId(key)) return { ok: false, error: '无效的笔记 ID' };
  const r = readNoteFile(notePath(key));
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.exists) return { ok: false, error: '笔记不存在或已被删除' };
  return { ok: true, note: r.note };
}

/** 删除笔记（移入回收站）。payload.ids 或 payload.id。 */
async function deleteNotes(payload) {
  const rawList = Array.isArray(payload && payload.ids)
    ? payload.ids
    : (payload && payload.id ? [payload.id] : []);
  const ids = Array.from(new Set(rawList.map((v) => String(v || '').trim()).filter(Boolean)))
    .slice(0, MAX_DELETE_BATCH);
  if (!ids.length) return { ok: false, error: '没有指定要删除的笔记' };

  const dir = path.resolve(getNotesDir());
  const deleted = [];
  const failed = [];
  for (const id of ids) {
    if (!isSafeNoteId(id)) {
      failed.push({ id, error: '无效的笔记 ID' });
      continue;
    }
    const full = path.resolve(dir, noteFileName(id));
    if (path.dirname(full) !== dir) {
      failed.push({ id, error: '无效路径' });
      continue;
    }
    if (!fs.existsSync(full)) {
      failed.push({ id, error: '笔记不存在或已删除' });
      continue;
    }
    try {
      if (!shell || typeof shell.trashItem !== 'function') throw new Error('当前环境不支持移入回收站');
      await shell.trashItem(full);
      if (fs.existsSync(full)) throw new Error('文件仍存在，可能正被占用');
      deleted.push(id);
    } catch (e) {
      failed.push({ id, error: (e && e.message) || String(e) });
    }
  }
  return { ok: deleted.length > 0 || failed.length === 0, deleted, failed };
}

/** 在文件管理器中打开笔记目录。 */
function revealNotesDir() {
  const dir = getNotesDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (shell && typeof shell.openPath === 'function') shell.openPath(dir);
    return { ok: true, dir };
  } catch (e) {
    return { ok: false, error: '无法打开笔记目录：' + ((e && e.message) || String(e)) };
  }
}

// ---------------- 导出 Markdown ----------------

function yamlScalar(value) {
  return '"' + String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** 单条笔记 → 带 YAML frontmatter 的 Markdown。 */
function formatNoteMarkdown(note) {
  const n = normalizeNote(note, note && note.id ? String(note.id) : '00000000-000000-000000');
  const lines = [];
  lines.push('---');
  lines.push('title: ' + yamlScalar(n.title));
  lines.push('notebook: ' + yamlScalar(n.notebook));
  if (n.tags.length) lines.push('tags: [' + n.tags.map(yamlScalar).join(', ') + ']');
  lines.push('created: ' + n.createdAt);
  lines.push('updated: ' + n.updatedAt);
  if (n.source.url) lines.push('source_url: ' + yamlScalar(n.source.url));
  if (n.source.title) lines.push('source_title: ' + yamlScalar(n.source.title));
  if (n.source.docKey) lines.push('source_doc: ' + yamlScalar(n.source.docKey));
  lines.push('---');
  lines.push('');
  if (n.title) {
    lines.push('# ' + n.title);
    lines.push('');
  }
  if (n.source.quote) {
    lines.push('> ' + n.source.quote.split(/\r?\n/).join('\n> '));
    lines.push('');
  }
  lines.push(n.content || '');
  lines.push('');
  return lines.join('\n');
}

/** 多条笔记 → 一个 Markdown 文件（每条一段 frontmatter）。 */
function formatNotesMarkdown(notes) {
  return notes.map((n) => formatNoteMarkdown(n)).join('\n');
}

function timestampName(now) {
  const d = now || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function safeFilePart(s, maxLen) {
  let out = String(s == null ? '' : s)
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > (maxLen || 40)) out = out.slice(0, maxLen || 40);
  return out || 'note';
}

function defaultSavePath(name) {
  try {
    if (app && typeof app.getPath === 'function') return path.join(app.getPath('documents'), name);
  } catch (_) { /* ignore */ }
  return name;
}

/** 导出 Markdown：payload.ids 为空则导出全部。 */
async function exportNotesMarkdown(payload, win) {
  const ids = payload && Array.isArray(payload.ids) ? payload.ids.map(String) : [];
  const all = scanNotes();
  let list = all;
  if (ids.length) {
    const wanted = new Set(ids);
    list = all.filter((n) => wanted.has(n.id));
  }
  if (!list.length) {
    return { ok: false, error: ids.length ? '选中的笔记已不存在' : '还没有任何笔记' };
  }
  if (!dialog || typeof dialog.showSaveDialog !== 'function') {
    return { ok: false, error: '当前环境不支持保存对话框' };
  }
  const baseName = list.length === 1
    ? safeFilePart(list[0].title, 40) + '.md'
    : '笔记导出-' + timestampName(new Date()) + '.md';
  const opts = {
    title: '导出笔记（Markdown）',
    defaultPath: defaultSavePath(baseName),
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  };
  let r;
  try {
    r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  } catch (e) {
    return { ok: false, error: '打开保存对话框失败：' + ((e && e.message) || String(e)) };
  }
  if (!r || r.canceled || !r.filePath) return { ok: true, canceled: true };
  try {
    fs.writeFileSync(r.filePath, formatNotesMarkdown(list), 'utf8');
    return { ok: true, path: r.filePath, count: list.length };
  } catch (e) {
    return { ok: false, error: '写入文件失败：' + ((e && e.message) || String(e)) };
  }
}

function setupNotes() {
  ipcMain.handle('mb-note-list', (_e, params) => listNotes(params));
  ipcMain.handle('mb-note-get', (_e, id) => getNote(id));
  ipcMain.handle('mb-note-save', (_e, payload) => saveNote(payload));
  ipcMain.handle('mb-note-delete', (_e, payload) => deleteNotes(payload));
  ipcMain.handle('mb-note-reveal', () => revealNotesDir());
  ipcMain.handle('mb-note-export', (_e, payload) =>
    exportNotesMarkdown(payload, BrowserWindow.fromWebContents(_e.sender)));
}

module.exports = {
  setupNotes,
  getNotesDir,
  isSafeNoteId,
  normalizeTags,
  normalizeNote,
  saveNote,
  listNotes,
  getNote,
  deleteNotes,
  revealNotesDir,
  scanNotes,
  formatNoteMarkdown,
  formatNotesMarkdown,
  exportNotesMarkdown,
  MAX_CONTENT_LEN,
  MAX_TITLE_LEN,
  DEFAULT_NOTEBOOK
};
