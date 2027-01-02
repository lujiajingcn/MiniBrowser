'use strict';

/**
 * 个人知识库模块（Electron 主进程）。
 *
 * 职责：
 *  - 把散落在本地的阅读素材汇聚成统一的知识条目：
 *      * TextClips/    里的文字收藏（每条一份 JSON）
 *      * Annotations/  里的文档高亮 / 下划线 / 批注（按文档一份 JSON，逐条拆开）
 *      * Notes/        里的用户笔记（每条一份 JSON，标签/笔记本以笔记文件为准）
 *  - 提供统一的关键词检索（中文按子串匹配，多关键词 AND）、类型/标签过滤
 *  - 给每条知识保存用户自己的标签与笔记（KnowledgeBase/meta.json）
 *  - 按需读取完整正文（列表只回传预览/命中片段，避免一次 IPC 搬运全部长文本）
 *
 * 目录约定（与 text-clips.js / annotations.js 一致）：
 *  - 打包版：<exe 所在目录>/KnowledgeBase（依赖的素材目录同理）
 *  - 开发版：<main.js 所在目录>/KnowledgeBase
 *  - MB_KB_DIR / MB_TEXT_CLIPS_DIR / MB_ANNOTATIONS_DIR / MB_NOTES_DIR 可覆盖（诊断/测试用）
 *
 * 为什么以「扫描 + 内存缓存」为主而不是另抄一份索引：
 *  - TextClips/Annotations 才是唯一真源，用户手工增删文件后知识库自动跟随；
 *  - 用目录列表（文件名+大小+mtime）做签名，文件没变就复用内存里的解析结果，
 *    重复搜索不需要反复读盘。
 *
 * 安全边界：
 *  - 只读取上述三个目录下符合约定命名的文件，不接受渲染层传入路径；
 *  - 标签/笔记长度与数量有上限，ID 只接受当前索引中存在的条目；
 *  - 写入 meta.json 用临时文件 + rename，避免崩溃留下半个 JSON。
 */

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, app, shell, dialog, BrowserWindow } = require('electron');
const NOTES = require('./notes.js');

const KB_DIR_NAME = 'KnowledgeBase';
const CLIPS_DIR_NAME = 'TextClips';
const ANNOTATIONS_DIR_NAME = 'Annotations';
const META_FILE_NAME = 'meta.json';
const META_VERSION = 1;
const INDEX_CACHE_FILE = 'index-cache.json';
const INDEX_CACHE_VERSION = 2; // v2：条目新增 tags/notebook/source（笔记来源需要）
// 索引缓存包含全部正文；超过该字符总量就不落盘，避免大知识库每次变更都写大文件
const MAX_INDEX_CACHE_CHARS = 20000000;
const MAX_INDEX_CACHE_BYTES = 100 * 1024 * 1024;

const MAX_TAGS = 20;
const MAX_TAG_LEN = 32;
const MAX_META_NOTE_LEN = 20000;
// 知识库批注在 Notes/ 里的归属：每个条目对应一条关联笔记（kb-meta 只存 noteId 指向它）。
// 该笔记本的笔记是条目的批注附件，不作为独立条目重复参与知识库聚合（笔记面板里仍可见）。
const KB_NOTE_NOTEBOOK = '知识库批注';
const KB_NOTE_TITLE_MAX = 60;
const MAX_PREVIEW_LEN = 180;
const MAX_QUERY_LEN = 200;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const MAX_DELETE_BATCH = 500;
const CHUNK_SIZE = 4000;
const CHUNK_OVERLAP = 300;
const MAX_IMPORT_ENTRIES = 5000;
const MAX_BACKUP_FILE_BYTES = 50 * 1024 * 1024;
const ANNO_KIND_LABEL = {
  highlight: '高亮',
  underline: '下划线',
  comment: '批注',
  bookmark: '书签'
};

function baseRoot() {
  if (app && app.isPackaged) {
    try { return path.dirname(app.getPath('exe')); } catch (_) { /* ignore */ }
  }
  return __dirname;
}

function getKnowledgeBaseDir() {
  if (process.env.MB_KB_DIR) return path.resolve(process.env.MB_KB_DIR);
  return path.join(baseRoot(), KB_DIR_NAME);
}

function getClipsDir() {
  if (process.env.MB_TEXT_CLIPS_DIR) return path.resolve(process.env.MB_TEXT_CLIPS_DIR);
  return path.join(baseRoot(), CLIPS_DIR_NAME);
}

function getAnnotationsDir() {
  if (process.env.MB_ANNOTATIONS_DIR) return path.resolve(process.env.MB_ANNOTATIONS_DIR);
  return path.join(baseRoot(), ANNOTATIONS_DIR_NAME);
}

function getNotesDir() {
  return NOTES.getNotesDir();
}

// ---------------- 通用工具 ----------------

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

/** 把文本压成单行预览（去掉多余空白），过长截断加省略号。 */
function collapsePreview(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const n = maxLen || MAX_PREVIEW_LEN;
  return s.length > n ? s.slice(0, n) + '…' : s;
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

// ---------------- 元数据（标签 / 笔记） ----------------

function metaFilePath() {
  return path.join(getKnowledgeBaseDir(), META_FILE_NAME);
}

function normalizeMetaEntry(raw) {
  if (!raw || typeof raw !== 'object') return { tags: [], note: '', noteId: '' };
  return {
    tags: normalizeTags(raw.tags),
    // note 为历史遗留字段（收口前直接存在 kb-meta 里的批注正文），保留读取兼容；
    // noteId 指向 Notes/ 里的关联笔记，收口后批注正文只存在那里
    note: clampStr(raw.note, MAX_META_NOTE_LEN),
    noteId: NOTES.isSafeNoteId(raw.noteId) ? String(raw.noteId) : ''
  };
}

/** 条目关联笔记（Notes/）的正文；笔记不存在/读取失败返回 ''。 */
function linkedNoteContent(noteId) {
  if (!NOTES.isSafeNoteId(noteId)) return '';
  let r;
  try { r = NOTES.getNote(noteId); } catch (_) { r = null; }
  if (!r || !r.ok || !r.note) return '';
  return String(r.note.content || '');
}

/** 批注笔记的标题：稳定可辨认，方便在笔记面板里定位。 */
function linkedNoteTitle(entry, id) {
  const t = String((entry && entry.title) || id || '知识库条目').replace(/\s+/g, ' ').trim();
  return ('批注 · ' + (t || '知识库条目')).slice(0, KB_NOTE_TITLE_MAX);
}

/**
 * 把一条批注文本写入关联笔记（已有可用笔记按 id 更新，否则新建一条）。
 * @returns {{ok:boolean, noteId?:string, error?:string}}
 */
function writeLinkedNote(noteId, entry, id, text, tags) {
  const title = linkedNoteTitle(entry, id);
  const source = {
    url: (entry && entry.url) || '',
    title: (entry && entry.title) || ''
  };
  if (noteId && NOTES.isSafeNoteId(noteId)) {
    let cur = null;
    try { cur = NOTES.getNote(noteId); } catch (_) { cur = null; }
    if (cur && cur.ok && cur.note) {
      const keepTags = Array.isArray(cur.note.tags) ? cur.note.tags : [];
      const r = NOTES.saveNote({
        id: noteId, title, content: text, notebook: KB_NOTE_NOTEBOOK, tags: keepTags, source
      });
      if (r && r.ok) return { ok: true, noteId };
      // 关联笔记写失败（如文件损坏）时不丢批注：下面按新建处理
    }
  }
  const r = NOTES.saveNote({
    title, content: text, notebook: KB_NOTE_NOTEBOOK,
    tags: Array.isArray(tags) ? tags : [], source
  });
  if (!r || !r.ok) return { ok: false, error: (r && r.error) || '写入笔记失败' };
  return { ok: true, noteId: r.id };
}

function loadMeta() {
  const empty = { version: META_VERSION, entries: {} };
  let raw;
  try {
    raw = fs.readFileSync(metaFilePath(), 'utf8');
  } catch (_) {
    return empty;
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (_) {
    return empty;
  }
  if (!obj || typeof obj !== 'object' || !obj.entries || typeof obj.entries !== 'object') {
    return empty;
  }
  // 只保留结构合法的条目，脏数据忽略而不是让整个知识库起不来
  const entries = {};
  for (const [id, val] of Object.entries(obj.entries)) {
    if (typeof id !== 'string' || !id) continue;
    entries[id] = normalizeMetaEntry(val);
  }
  return { version: META_VERSION, entries };
}

function saveMeta(meta) {
  const dir = getKnowledgeBaseDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建知识库目录：' + ((e && e.message) || String(e)) };
  }
  const target = metaFilePath();
  const tmp = target + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf8');
    fs.renameSync(tmp, target);
    return { ok: true };
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入知识库元数据失败：' + ((e && e.message) || String(e)) };
  }
}

// ---------------- 索引构建（扫描素材目录） ----------------

function entryFromClip(ent, full) {
  let st;
  try { st = fs.statSync(full); } catch (_) { return null; }
  if (!st.isFile() || st.size === 0) return null;
  let obj;
  try { obj = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (_) { return null; }
  if (!obj || typeof obj.text !== 'string' || !obj.text.trim()) return null;
  const savedAt = String(obj.savedAt || '');
  const stamp = parseTimeMs(savedAt, st.mtimeMs);
  const text = obj.text;
  return {
    id: 'clip:' + ent.name,
    type: 'clip',
    kind: 'text-clip',
    kindLabel: '文字收藏',
    title: String(obj.title || '') || collapsePreview(text, 40) || ent.name,
    url: String(obj.url || ''),
    docKey: '',
    sourceName: ent.name,
    sourceDir: 'clips',
    savedAt,
    time: stamp,
    text,
    chars: text.length
  };
}

function entryFromNote(ent, full) {
  let st;
  try { st = fs.statSync(full); } catch (_) { return null; }
  if (!st.isFile() || st.size === 0) return null;
  let obj;
  try { obj = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (_) { return null; }
  if (!obj || obj.type !== 'note' || typeof obj.content !== 'string') return null;
  const text = obj.content;
  if (!text.trim() && !String(obj.title || '').trim()) return null;
  const savedAt = String(obj.updatedAt || obj.createdAt || '');
  const stamp = parseTimeMs(savedAt, st.mtimeMs);
  const source = obj.source && typeof obj.source === 'object' ? obj.source : {};
  return {
    id: 'note:' + ent.name,
    type: 'note',
    kind: 'note',
    kindLabel: '笔记',
    title: String(obj.title || '') || collapsePreview(text, 40) || ent.name,
    url: String(source.url || ''),
    docKey: String(source.docKey || ''),
    sourceName: ent.name,
    sourceDir: 'notes',
    savedAt,
    time: stamp,
    text,
    chars: text.length,
    notebook: String(obj.notebook || ''),
    source,
    tags: normalizeTags(obj.tags)
  };
}

function entryFromAnnotations(file, obj, docMtime) {
  const out = [];
  if (!obj || obj.type !== 'annotations-doc' || !Array.isArray(obj.items)) return out;
  const docTitle = String(obj.title || '') || String(obj.docKey || '');
  const docKey = String(obj.docKey || '');
  const url = /^https?:\/\//i.test(docKey) ? docKey : '';
  obj.items.forEach((it, idx) => {
    if (!it || typeof it !== 'object') return;
    const kind = String(it.type || '');
    if (!ANNO_KIND_LABEL[kind]) return;
    const baseText = String(it.text || '').trim();
    const note = String(it.note || '').trim();
    // 没有正文也没有批注的书签只是一处位置标记，不构成可检索的知识条目
    if (!baseText && !note) return;
    const combined = baseText && note ? baseText + '\n\n批注：' + note : (baseText || note);
    const itemId = clampStr(it.id, 120) || String(idx);
    const stamp = parseTimeMs(it.updatedAt || it.createdAt, docMtime);
    out.push({
      id: 'anno:' + file + ':' + itemId,
      itemId,
      type: 'annotation',
      kind,
      kindLabel: ANNO_KIND_LABEL[kind],
      title: docTitle || ANNO_KIND_LABEL[kind],
      url,
      docKey,
      sourceName: file,
      sourceDir: 'annotations',
      savedAt: String(it.updatedAt || it.createdAt || ''),
      time: stamp,
      text: combined,
      chars: combined.length
    });
  });
  return out;
}

function buildEntries() {
  const entries = [];

  // 1) 文字收藏
  let clipEntries = [];
  try { clipEntries = fs.readdirSync(getClipsDir(), { withFileTypes: true }); } catch (_) { clipEntries = []; }
  for (const ent of clipEntries) {
    if (!ent.isFile() || !/\.json$/i.test(ent.name)) continue;
    const e = entryFromClip(ent, path.join(getClipsDir(), ent.name));
    if (e) entries.push(e);
  }

  // 2) 文档标注（一个文档文件拆成多条）
  let annoEntries = [];
  try { annoEntries = fs.readdirSync(getAnnotationsDir(), { withFileTypes: true }); } catch (_) { annoEntries = []; }
  for (const ent of annoEntries) {
    if (!ent.isFile() || !/^[0-9a-f]{24}\.json$/i.test(ent.name)) continue;
    const full = path.join(getAnnotationsDir(), ent.name);
    let obj;
    let mtime = 0;
    try {
      mtime = fs.statSync(full).mtimeMs;
      obj = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (_) {
      continue;
    }
    entries.push(...entryFromAnnotations(ent.name, obj, mtime));
  }

  // 3) 用户笔记
  let noteEntries = [];
  try { noteEntries = fs.readdirSync(getNotesDir(), { withFileTypes: true }); } catch (_) { noteEntries = []; }
  for (const ent of noteEntries) {
    if (!ent.isFile() || !/^\d{8}-\d{6}-[0-9a-f]{6}\.json$/i.test(ent.name)) continue;
    const e = entryFromNote(ent, path.join(getNotesDir(), ent.name));
    if (!e) continue;
    // 批注附件笔记属于某个知识条目的「我的笔记」，不重复作为独立条目出现在知识库
    if (e.notebook === KB_NOTE_NOTEBOOK) continue;
    entries.push(e);
  }

  for (const e of entries) attachChunks(e);
  entries.sort((a, b) => (b.time || 0) - (a.time || 0));
  return entries;
}

let cache = null; // { sig, entries, byId }

/** 用目录列表（文件名+大小+mtime）生成签名，判断素材是否有变化。 */
function dirSignature() {
  const parts = [];
  for (const dir of [getClipsDir(), getAnnotationsDir(), getNotesDir()]) {
    let list;
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      parts.push(dir + ':-');
      continue;
    }
    const items = [];
    for (const ent of list) {
      if (!ent.isFile()) continue;
      if (!/\.json$/i.test(ent.name)) continue;
      try {
        const st = fs.statSync(path.join(dir, ent.name));
        items.push(ent.name + ':' + st.size + ':' + st.mtimeMs);
      } catch (_) { /* 扫描时被删，忽略 */ }
    }
    items.sort();
    parts.push(dir + ':' + items.join('|'));
  }
  return parts.join('||');
}

// ---------------- 索引持久化（index-cache.json） ----------------
// 首次查询/进程重启时若目录签名与缓存一致，直接加载 KnowledgeBase/index-cache.json，
// 不用逐个解析 TextClips/Annotations 文件；任何素材文件变化都会让签名失配并重建。

function indexPath() {
  return path.join(getKnowledgeBaseDir(), INDEX_CACHE_FILE);
}

function serializeEntryForCache(e) {
  return {
    id: e.id,
    ...(e.itemId ? { itemId: e.itemId } : {}),
    type: e.type,
    kind: e.kind,
    kindLabel: e.kindLabel,
    title: e.title,
    url: e.url || '',
    docKey: e.docKey || '',
    sourceName: e.sourceName || '',
    sourceDir: e.sourceDir || '',
    savedAt: e.savedAt || '',
    time: e.time || 0,
    text: e.text || '',
    chars: e.chars || 0,
    ...(e.tags && e.tags.length ? { tags: e.tags } : {}),
    ...(e.notebook ? { notebook: e.notebook } : {}),
    ...(e.source ? { source: e.source } : {})
  };
}

function saveIndexCache(sig, entries) {
  let totalChars = 0;
  for (const e of entries) totalChars += (e.text || '').length;
  if (totalChars > MAX_INDEX_CACHE_CHARS) return;
  const obj = {
    version: INDEX_CACHE_VERSION,
    sig,
    savedAt: new Date().toISOString(),
    entries: entries.map(serializeEntryForCache)
  };
  try {
    const dir = getKnowledgeBaseDir();
    fs.mkdirSync(dir, { recursive: true });
    const full = indexPath();
    const tmp = full + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, full);
  } catch (_) { /* 缓存写失败不影响主流程 */ }
}

function loadIndexCache(sig) {
  const full = indexPath();
  let st;
  try {
    st = fs.statSync(full);
  } catch (_) {
    return null;
  }
  if (!st.isFile() || st.size > MAX_INDEX_CACHE_BYTES) return null;
  let obj;
  try {
    obj = JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (_) {
    return null;
  }
  if (!obj || obj.version !== INDEX_CACHE_VERSION || obj.sig !== sig || !Array.isArray(obj.entries)) {
    return null;
  }
  const entries = [];
  for (const raw of obj.entries) {
    if (!raw || typeof raw !== 'object') continue;
    if (typeof raw.id !== 'string' || !raw.id || typeof raw.text !== 'string') continue;
    const e = {
      id: raw.id,
      ...(raw.itemId ? { itemId: String(raw.itemId) } : {}),
      type: String(raw.type || 'clip'),
      kind: String(raw.kind || ''),
      kindLabel: String(raw.kindLabel || ''),
      title: String(raw.title || ''),
      url: String(raw.url || ''),
      docKey: String(raw.docKey || ''),
      sourceName: String(raw.sourceName || ''),
      sourceDir: String(raw.sourceDir || ''),
      savedAt: String(raw.savedAt || ''),
      time: Number(raw.time) || 0,
      text: raw.text,
      chars: Number(raw.chars) || raw.text.length,
      ...(Array.isArray(raw.tags) && raw.tags.length ? { tags: normalizeTags(raw.tags) } : {}),
      ...(raw.notebook ? { notebook: String(raw.notebook) } : {}),
      ...(raw.source && typeof raw.source === 'object' ? { source: raw.source } : {})
    };
    attachChunks(e);
    entries.push(e);
  }
  entries.sort((a, b) => (b.time || 0) - (a.time || 0));
  const byId = new Map();
  for (const e of entries) byId.set(e.id, e);
  return { sig, entries, byId };
}

/** 取索引条目（带 mtime 缓存 + 持久化缓存）；force=true 强制重建并更新缓存。 */
function getEntries(force) {
  const sig = dirSignature();
  if (!force && cache && cache.sig === sig) return cache;
  if (!force) {
    const persisted = loadIndexCache(sig);
    if (persisted) {
      cache = persisted;
      return cache;
    }
  }
  const entries = buildEntries();
  const byId = new Map();
  for (const e of entries) byId.set(e.id, e);
  cache = { sig, entries, byId };
  saveIndexCache(sig, entries);
  return cache;
}

/**
 * 取某条目的标签与个人笔记。
 * 传 id（字符串）→ 只看 meta.json；传条目对象 → 笔记条目额外并入笔记文件自带的标签
 * （笔记的标签以 Notes/ 文件为准，meta.json 里的标签只是补充）。
 */
function metaFor(meta, entryOrId) {
  const isEntry = entryOrId && typeof entryOrId === 'object';
  const id = isEntry ? String(entryOrId.id || '') : String(entryOrId || '');
  const m = meta.entries[id];
  let tags = [];
  let note = '';
  let noteId = '';
  if (m) {
    tags = m.tags || [];
    noteId = m.noteId || '';
    if (noteId) {
      // 关联笔记正文：同一个 meta 对象只读一次盘（列表/检索里 metaFor 会被多次调用）
      let cacheMap = meta.__noteTexts;
      if (!cacheMap) {
        cacheMap = new Map();
        Object.defineProperty(meta, '__noteTexts', { value: cacheMap, enumerable: false });
      }
      if (cacheMap.has(noteId)) {
        note = cacheMap.get(noteId);
      } else {
        note = linkedNoteContent(noteId);
        // 关联笔记被删/读不到时退回历史遗留 note 字段，旧批注不至于直接消失
        if (!note && m.note) note = m.note;
        cacheMap.set(noteId, note);
      }
    } else {
      note = m.note || '';
    }
  }
  const base = { tags, note, noteId };
  if (isEntry && Array.isArray(entryOrId.tags) && entryOrId.tags.length) {
    const merged = tags.slice();
    for (const t of entryOrId.tags) {
      if (!merged.some((x) => String(x).toLowerCase() === String(t).toLowerCase())) merged.push(t);
    }
    return { tags: merged, note, noteId };
  }
  return base;
}

// ---------------- 长文分块 ----------------

/** 把长文切成带重叠的块（短于 CHUNK_SIZE 时为单块）。index 从 1 开始。 */
function splitChunks(text) {
  const s = String(text || '');
  if (!s) return [{ index: 1, start: 0, end: 0, text: '' }];
  if (s.length <= CHUNK_SIZE) return [{ index: 1, start: 0, end: s.length, text: s }];
  const out = [];
  let start = 0;
  while (start < s.length) {
    const end = Math.min(s.length, start + CHUNK_SIZE);
    out.push({ index: out.length + 1, start, end, text: s.slice(start, end) });
    if (end >= s.length) break;
    start = Math.max(end - CHUNK_OVERLAP, start + 1);
  }
  return out;
}

/** 在条目上挂非枚举 chunks，避免混入 IPC 返回值 / JSON 序列化。 */
function attachChunks(entry) {
  if (!entry || typeof entry.text !== 'string') return;
  const chunks = splitChunks(entry.text);
  Object.defineProperty(entry, 'chunks', { value: chunks, enumerable: false, configurable: true });
}

function getChunks(entry) {
  if (!entry) return splitChunks('');
  if (Array.isArray(entry.chunks) && entry.chunks.length) return entry.chunks;
  return splitChunks(entry.text || '');
}

// ---------------- 检索 ----------------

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
  let hit = -1;
  const lower = s.toLowerCase();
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

/**
 * 关键词打分（跨块）：所有词都必须出现在标题/标签/笔记/正文之一。
 * 长文按块分别计数，返回命中最好的块号（1 起），片段也从该块截取。
 */
function scoreEntry(entry, m, terms) {
  if (!terms.length) return { score: 0, chunkIndex: 1 };
  const titleL = entry.title.toLowerCase();
  const noteL = m.note.toLowerCase();
  const tagsL = m.tags.join(' ').toLowerCase();
  const chunks = getChunks(entry);
  const chunkScores = new Array(chunks.length).fill(0);
  let score = 0;
  for (const t of terms) {
    const inTitle = countOccurrences(titleL, t);
    const inNote = countOccurrences(noteL, t);
    const inTags = countOccurrences(tagsL, t);
    let inText = 0;
    for (let i = 0; i < chunks.length; i++) {
      const c = countOccurrences(chunks[i].text.toLowerCase(), t);
      if (c) {
        inText += c;
        chunkScores[i] += Math.min(c, 20);
      }
    }
    if (!inTitle && !inText && !inNote && !inTags) return null;
    score += inTitle * 10 + inTags * 6 + inNote * 4 + Math.min(inText, 20);
  }
  let best = 0;
  for (let i = 1; i < chunkScores.length; i++) {
    if (chunkScores[i] > chunkScores[best]) best = i;
  }
  return { score, chunkIndex: best + 1 };
}

function summarize(entry, meta, terms, chunkIndex) {
  const m = metaFor(meta, entry);
  const chunks = getChunks(entry);
  const idx = Math.max(1, Math.min(chunks.length, Number(chunkIndex) || 1));
  const targetText = chunks[idx - 1] ? chunks[idx - 1].text : entry.text;
  return {
    id: entry.id,
    type: entry.type,
    kind: entry.kind,
    kindLabel: entry.kindLabel,
    title: entry.title,
    url: entry.url,
    sourceName: entry.sourceName,
    savedAt: entry.savedAt,
    timeText: formatTime(entry.time),
    chars: entry.chars,
    ...(chunks.length > 1 ? { chunk: idx, chunkCount: chunks.length } : {}),
    snippet: buildSnippet(targetText, terms || []),
    tags: m.tags,
    // 笔记条目的标签来自 Notes/ 文件本身，在知识库面板里只读（改标签要去笔记面板）
    tagsReadOnly: entry.type === 'note',
    ...(entry.notebook ? { notebook: entry.notebook } : {}),
    // 列表只回传笔记预览，完整笔记由 kbGet 详情接口读取
    note: m.note.length > 500 ? m.note.slice(0, 500) + '…' : m.note,
    hasNote: !!m.note
  };
}

/**
 * 列出 / 检索知识条目。
 * @param {{query?:string, tag?:string, type?:string, sort?:string, limit?:number, offset?:number}} params
 */
function listKnowledgeBase(params) {
  const p = params && typeof params === 'object' ? params : {};
  const terms = tokenizeQuery(p.query || '');
  const tagFilter = String(p.tag || '').trim().replace(/^#+/, '').toLowerCase();
  const typeFilter = String(p.type || '').trim().toLowerCase();
  const sort = ['time', 'chars', 'relevance'].includes(String(p.sort || '').toLowerCase())
    ? String(p.sort).toLowerCase()
    : (terms.length ? 'relevance' : 'time');
  const rawLimit = Number(p.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), MAX_LIMIT)
    : DEFAULT_LIMIT;
  const rawOffset = Number(p.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;

  let idx;
  try {
    idx = getEntries(false);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), entries: [], tags: [], total: 0 };
  }
  const meta = loadMeta();

  const counts = { clip: 0, annotation: 0, note: 0 };
  const tagCounts = new Map();
  for (const e of idx.entries) {
    if (counts[e.type] != null) counts[e.type] += 1;
    const m = metaFor(meta, e);
    for (const t of m.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  }

  const matched = [];
  for (const e of idx.entries) {
    if (typeFilter && typeFilter !== 'all') {
      if (typeFilter === 'clip' && e.type !== 'clip') continue;
      if (typeFilter === 'annotation' && e.type !== 'annotation') continue;
      if (typeFilter === 'note' && e.type !== 'note') continue;
      // 也支持按具体标注类型过滤：highlight / underline / comment / bookmark
      if (typeFilter !== 'clip' && typeFilter !== 'annotation' && typeFilter !== 'note' && e.kind !== typeFilter) continue;
    }
    const m = metaFor(meta, e);
    if (tagFilter) {
      const has = m.tags.some((t) => t.toLowerCase() === tagFilter);
      if (!has) continue;
    }
    const scored = scoreEntry(e, m, terms);
    if (!scored) continue;
    matched.push({ entry: e, meta: m, score: scored.score, chunkIndex: scored.chunkIndex });
  }

  matched.sort((a, b) => {
    if (sort === 'chars') return (b.entry.chars || 0) - (a.entry.chars || 0);
    if (sort === 'relevance' && terms.length && b.score !== a.score) return b.score - a.score;
    return (b.entry.time || 0) - (a.entry.time || 0);
  });

  const page = matched.slice(offset, offset + limit);
  const entries = page.map((it) => summarize(it.entry, meta, terms, it.chunkIndex));
  const tags = Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  return {
    ok: true,
    dir: getKnowledgeBaseDir(),
    total: idx.entries.length,
    matched: matched.length,
    offset,
    hasMore: offset + page.length < matched.length,
    counts,
    tags,
    entries
  };
}

/** 读取单条知识条目的完整正文与元数据。 */
function getKnowledgeBaseEntry(id) {
  const key = String(id || '');
  if (!key) return { ok: false, error: '缺少条目 ID' };
  let idx;
  try {
    idx = getEntries(false);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  const entry = idx.byId.get(key);
  if (!entry) return { ok: false, error: '条目不存在或已被删除（可点刷新重新扫描）' };
  const meta = loadMeta();
  const m = metaFor(meta, entry);
  return {
    ok: true,
    entry: Object.assign({}, entry, {
      timeText: formatTime(entry.time),
      chunkCount: getChunks(entry).length,
      tags: m.tags,
      note: m.note
    })
  };
}

/**
 * 设置某条目的标签与笔记（未提供的字段保持原值）。
 * 批注正文不再存在 kb-meta：写入 Notes/ 里的关联笔记，kb-meta 只记 noteId。
 */
function setKnowledgeBaseMeta(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const id = String(p.id || '');
  if (!id) return { ok: false, error: '缺少条目 ID' };
  let idx;
  try {
    idx = getEntries(false);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  const entry = idx.byId.get(id);
  if (!entry) return { ok: false, error: '条目不存在' };

  const meta = loadMeta();
  const prev = metaFor(meta, id);
  const prevRaw = meta.entries[id] || { tags: [], note: '', noteId: '' };
  const hasNoteField = Object.prototype.hasOwnProperty.call(p, 'note');
  const nextTags = Object.prototype.hasOwnProperty.call(p, 'tags') ? normalizeTags(p.tags) : prev.tags;

  let nextNote = prev.note;
  let nextNoteId = prev.noteId || '';
  if (hasNoteField) {
    nextNote = clampStr(p.note, MAX_META_NOTE_LEN);
    if (nextNote.trim() || nextNoteId) {
      const w = writeLinkedNote(nextNoteId, entry, id, nextNote, nextTags);
      if (!w.ok) return { ok: false, error: '保存批注到笔记失败：' + ((w && w.error) || '未知错误') };
      nextNoteId = w.noteId;
    }
  }

  const next = {
    tags: nextTags,
    // 只改标签且该条目还有未迁移的历史批注时，保留旧 note 字段不丢数据
    note: (!nextNoteId && prevRaw.note && !hasNoteField) ? prevRaw.note : '',
    noteId: nextNoteId
  };
  meta.entries[id] = next;
  const saved = saveMeta(meta);
  if (!saved.ok) return saved;
  return { ok: true, id, tags: next.tags, note: nextNote, noteId: next.noteId };
}

// ---------------- 智能体（RAG）调用封装 ----------------

const AGENT_SEARCH_DEFAULT_LIMIT = 8;
const AGENT_SEARCH_MAX_LIMIT = 20;
const AGENT_READ_MAX_TEXT = 12000;

/**
 * 给智能体工具 kb_search 用：检索知识库并返回结构化结果 + 可直接展示/阅读的文本摘要。
 * 参数由 agent-protocol.js 校验过，这里再做一次防御性限幅。
 */
function agentSearch(params) {
  const p = params && typeof params === 'object' ? params : {};
  const query = clampStr(p.query, MAX_QUERY_LEN).trim();
  const tag = clampStr(p.tag, MAX_TAG_LEN).trim().replace(/^#+/, '');
  let type = String(p.type || '').trim().toLowerCase();
  if (!['all', 'clip', 'annotation', 'note', 'highlight', 'underline', 'comment', 'bookmark'].includes(type)) {
    type = 'all';
  }
  let limit = parseInt(p.limit, 10);
  if (!Number.isFinite(limit)) limit = AGENT_SEARCH_DEFAULT_LIMIT;
  limit = Math.max(1, Math.min(AGENT_SEARCH_MAX_LIMIT, limit));

  const r = listKnowledgeBase({ query, tag, type, limit });
  if (!r.ok) return { ok: false, error: r.error || '检索知识库失败' };

  const results = r.entries.map((e) => ({
    id: e.id,
    // 给模型直接复制到 Markdown 引用里的安全链接（id 中的中文/空格/冒号已编码）
    ref: 'mb-kb://entry/' + encodeURIComponent(e.id),
    type: e.type,
    kind: e.kindLabel,
    title: e.title,
    ...(e.url ? { url: e.url } : {}),
    time: e.timeText,
    tags: e.tags,
    ...(e.hasNote ? { note: e.note } : {}),
    ...(e.chunkCount > 1 ? { chunk: e.chunk, chunkCount: e.chunkCount } : {}),
    snippet: e.snippet,
    chars: e.chars
  }));

  if (!r.total) {
    return {
      ok: true,
      query,
      total: 0,
      matched: 0,
      results: [],
      text: '个人知识库目前是空的：用户还没有收藏文字，也没有文档高亮/批注。请如实告知用户，不要编造知识库内容。'
    };
  }
  if (!results.length) {
    const hint = [
      query ? '关键词「' + query + '」' : '',
      tag ? '标签 #' + tag : '',
      type !== 'all' ? '类型 ' + type : ''
    ].filter(Boolean).join('，');
    return {
      ok: true,
      query,
      total: r.total,
      matched: 0,
      results: [],
      text: '个人知识库共有 ' + r.total + ' 条，但没有命中（' + hint + '）。' +
        '可尝试更短的关键词、换同义词、去掉标签/类型过滤，或不传 query 列出最近条目。如实告知用户即可，不要编造。'
    };
  }

  const lines = [];
  lines.push('个人知识库检索：' +
    (query ? '关键词「' + query + '」' : '全部条目') +
    (tag ? ' · 标签 #' + tag : '') +
    (type !== 'all' ? ' · 类型 ' + type : '') +
    ' —— 共 ' + r.total + ' 条，命中 ' + r.matched + ' 条，显示前 ' + results.length + ' 条');
  results.forEach((e, i) => {
    const meta = [
      e.kind,
      e.title,
      e.time || '',
      e.url || '',
      e.tags && e.tags.length ? '标签：' + e.tags.join('、') : ''
    ].filter(Boolean).join(' · ');
    lines.push('[' + (i + 1) + '] id=' + e.id + ' | ' + meta +
      (e.chunkCount > 1 ? ' | 第 ' + e.chunk + '/' + e.chunkCount + ' 块' : ''));
    if (e.snippet) lines.push('    ' + e.snippet);
    if (e.note) lines.push('    笔记：' + e.note);
  });
  lines.push('提示：以上只是命中片段；需要完整正文请调用 kb_read（传 id；长文可加 chunk=N 读取对应分段）。' +
    '回答必须基于这些条目，并注明标题或来源；引用时使用结果里的 ref 字段作为链接地址，不要编造知识库里没有的内容。');

  return {
    ok: true,
    query,
    total: r.total,
    matched: r.matched,
    results,
    text: lines.join('\n')
  };
}

/**
 * 给智能体工具 kb_read 用：按 id 读取条目。
 * opts.chunk 指定块号（1 起）时只返回该块正文；否则返回开头（超长截断并提示分块）。
 */
function agentRead(id, opts) {
  const key = String(id || '').trim();
  if (!key) return { ok: false, error: '缺少条目 ID' };
  let idx;
  try {
    idx = getEntries(false);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  const raw = idx.byId.get(key);
  if (!raw) return { ok: false, error: '条目不存在或已被删除（请先 kb_search 重新获取 id）' };
  const meta = loadMeta();
  const m = metaFor(meta, raw);
  const chunks = getChunks(raw);
  const chunkCount = chunks.length;
  const base = {
    ok: true,
    id: raw.id,
    ref: 'mb-kb://entry/' + encodeURIComponent(raw.id),
    type: raw.type,
    kind: raw.kindLabel,
    title: raw.title,
    ...(raw.url ? { url: raw.url } : {}),
    ...(raw.docKey ? { docKey: raw.docKey } : {}),
    time: formatTime(raw.time),
    tags: m.tags,
    note: m.note,
    chars: raw.chars,
    chunkCount
  };
  const requested = opts && typeof opts === 'object' ? parseInt(opts.chunk, 10) : NaN;
  if (Number.isFinite(requested) && requested > 0) {
    const ci = Math.max(1, Math.min(chunkCount, requested));
    const ch = chunks[ci - 1];
    return Object.assign(base, {
      chunk: ci,
      chunkStart: ch.start,
      chunkEnd: ch.end,
      chunkChars: ch.text.length,
      chunkInfo: '第 ' + ci + ' / ' + chunkCount + ' 块（字符 ' + ch.start + '~' + ch.end + '）；需要前后文可读取相邻块。',
      text: ch.text
    });
  }
  const fullText = String(raw.text || '');
  const truncated = fullText.length > AGENT_READ_MAX_TEXT;
  const text = truncated
    ? fullText.slice(0, AGENT_READ_MAX_TEXT) +
      '\n…（正文过长已截断，原文共 ' + fullText.length + ' 字，共 ' + chunkCount +
      ' 块；可用 kb_read 传 chunk=1..' + chunkCount + ' 读取对应分段）'
    : fullText;
  return Object.assign(base, { truncated, text });
}

/** 强制重新扫描素材目录并返回统计。 */
function refreshKnowledgeBase() {
  let idx;
  try {
    idx = getEntries(true);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  pruneOrphanMeta(idx);
  const counts = { clip: 0, annotation: 0, note: 0 };
  for (const e of idx.entries) if (counts[e.type] != null) counts[e.type] += 1;
  return { ok: true, total: idx.entries.length, counts, dir: getKnowledgeBaseDir() };
}

/** 在文件管理器中打开知识库目录（标签/笔记存放处）。 */
function revealKnowledgeBaseDir() {
  const dir = getKnowledgeBaseDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    shell.openPath(dir);
    return { ok: true, dir };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

// ---------------- 删除 ----------------

const MAX_CLIP_TEXT_LEN = 200000;

function pruneOrphanMeta(idx) {
  const meta = loadMeta();
  let changed = false;
  for (const id of Object.keys(meta.entries)) {
    if (!idx.byId.has(id)) {
      delete meta.entries[id];
      changed = true;
    }
  }
  if (changed) saveMeta(meta);
  return changed;
}

/** 从 Annotations 文件里精确移除一条标注（保留其它条目，临时文件 + rename 原子写）。 */
function removeAnnotationEntry(file, itemId) {
  if (!/^[0-9a-f]{24}\.json$/i.test(String(file || ''))) {
    return { ok: false, error: '无效的标注文件名' };
  }
  const dir = path.resolve(getAnnotationsDir());
  const full = path.resolve(dir, String(file));
  if (path.dirname(full) !== dir) return { ok: false, error: '无效路径' };
  let obj;
  try {
    obj = JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (e) {
    return { ok: false, error: '读取标注失败：' + ((e && e.message) || String(e)) };
  }
  if (!obj || !Array.isArray(obj.items)) return { ok: false, error: '标注文件格式不正确' };
  const before = obj.items.length;
  const kept = obj.items.filter((it, idx) => {
    if (!it || typeof it !== 'object') return true;
    const key = clampStr(it.id, 120) || String(idx);
    return key !== String(itemId);
  });
  if (kept.length === before) return { ok: false, error: '未找到该标注条目' };
  obj.items = kept;
  const tmp = full + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, full);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入标注文件失败：' + ((e && e.message) || String(e)) };
  }
  cache = null;
  return { ok: true };
}

/**
 * 删除知识条目：文字收藏移入回收站；文档标注从 Annotations 文件中移除对应项。
 * 成功后清掉对应标签/笔记并重建索引。
 */
async function deleteKnowledgeBaseEntries(payload) {
  const rawList = Array.isArray(payload && payload.ids)
    ? payload.ids
    : (payload && payload.id ? [payload.id] : []);
  const ids = Array.from(new Set(rawList.map((v) => String(v || '').trim()).filter(Boolean)))
    .slice(0, MAX_DELETE_BATCH);
  if (!ids.length) return { ok: false, error: '没有指定要删除的条目' };
  let idx;
  try {
    idx = getEntries(false);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  const deleted = [];
  const failed = [];
  for (const id of ids) {
    const entry = idx.byId.get(id);
    if (!entry) {
      failed.push({ id, error: '条目不存在或已删除' });
      continue;
    }
    if (entry.type === 'clip') {
      const dir = path.resolve(getClipsDir());
      const name = String(entry.sourceName || '');
      if (!name || name !== path.basename(name) || !/\.json$/i.test(name)) {
        failed.push({ id, error: '无效的收藏文件名' });
        continue;
      }
      const full = path.resolve(dir, name);
      if (path.dirname(full) !== dir) {
        failed.push({ id, error: '无效路径' });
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
    } else if (entry.type === 'annotation') {
      const r = removeAnnotationEntry(entry.sourceName, entry.itemId);
      if (r.ok) deleted.push(id);
      else failed.push({ id, error: r.error });
    } else if (entry.type === 'note') {
      const dir = path.resolve(getNotesDir());
      const name = String(entry.sourceName || '');
      if (!name || name !== path.basename(name) || !/\.json$/i.test(name) ||
          !NOTES.isSafeNoteId(name.replace(/\.json$/i, ''))) {
        failed.push({ id, error: '无效的笔记文件名' });
        continue;
      }
      const full = path.resolve(dir, name);
      if (path.dirname(full) !== dir) {
        failed.push({ id, error: '无效路径' });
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
    } else {
      failed.push({ id, error: '不支持的条目类型' });
    }
  }
  if (deleted.length) {
    const meta = loadMeta();
    for (const id of deleted) {
      const m = meta.entries[id];
      if (!m) continue;
      // 条目的批注已收口为 Notes/ 关联笔记：条目删除时一并移入回收站（尽力而为，失败不影响删除结果）
      if (m.noteId && NOTES.isSafeNoteId(m.noteId) && shell && typeof shell.trashItem === 'function') {
        try {
          const nf = path.join(path.resolve(getNotesDir()), m.noteId + '.json');
          if (fs.existsSync(nf)) await shell.trashItem(nf);
        } catch (_) { /* ignore */ }
      }
      delete meta.entries[id];
    }
    saveMeta(meta);
    const fresh = getEntries(true);
    pruneOrphanMeta(fresh);
  }
  return { ok: deleted.length > 0 || failed.length === 0, deleted, failed };
}

// ---------------- 导出 / 备份 / 导入 ----------------

function safeFilePart(s, maxLen) {
  let out = String(s == null ? '' : s)
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > (maxLen || 40)) out = out.slice(0, maxLen || 40);
  return out || 'note';
}

function timestampName(now, sep) {
  const d = now || new Date();
  const p = (n) => String(n).padStart(2, '0');
  const t = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + (sep || '') +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  return t;
}

function makeClipFileName(title, now, seq) {
  return timestampName(now, '-') + '-' + (seq || 0) + '-' + safeFilePart(title, 30) + '.json';
}

/** 取要导出的条目（带标签/笔记）。ids 为空时导出全部。 */
function collectEntriesForExport(ids) {
  const idx = getEntries(false);
  const meta = loadMeta();
  let list = idx.entries;
  if (Array.isArray(ids) && ids.length) {
    const wanted = new Set(ids.map((v) => String(v)));
    list = idx.entries.filter((e) => wanted.has(e.id));
  }
  return list.map((e) => {
    const m = metaFor(meta, e.id);
    return {
      id: e.id,
      type: e.type,
      kind: e.kind,
      kindLabel: e.kindLabel,
      title: e.title,
      url: e.url || '',
      docKey: e.docKey || '',
      savedAt: e.savedAt || '',
      timeText: formatTime(e.time),
      tags: m.tags,
      note: m.note,
      text: e.text || '',
      notebook: e.notebook || '',
      source: e.source || null
    };
  });
}

function formatKnowledgeBaseMarkdown(entries) {
  const lines = [];
  lines.push('# 个人知识库导出');
  lines.push('');
  lines.push('- 导出时间：' + new Date().toISOString());
  lines.push('- 条目数：' + entries.length);
  lines.push('');
  entries.forEach((e, i) => {
    lines.push('---');
    lines.push('');
    lines.push('## ' + (i + 1) + '. ' + (String(e.title || '').replace(/\s+/g, ' ').trim() || '（无标题）'));
    lines.push('');
    lines.push('- 类型：' + (e.kindLabel || e.kind || ''));
    if (e.url) lines.push('- 来源：' + e.url);
    else if (e.docKey) lines.push('- 来源：' + e.docKey);
    if (e.timeText) lines.push('- 时间：' + e.timeText);
    if (e.tags && e.tags.length) lines.push('- 标签：' + e.tags.map((t) => '#' + t).join(' '));
    lines.push('');
    lines.push('### 正文');
    lines.push('');
    lines.push(e.text || '');
    lines.push('');
    if (e.note && String(e.note).trim()) {
      lines.push('### 我的笔记');
      lines.push('');
      lines.push(e.note);
      lines.push('');
    }
  });
  return lines.join('\n');
}

function defaultSavePath(name) {
  try {
    if (app && typeof app.getPath === 'function') return path.join(app.getPath('documents'), name);
  } catch (_) { /* ignore */ }
  return name;
}

async function saveWithDialog(win, title, defaultName, filters, content) {
  if (!dialog || typeof dialog.showSaveDialog !== 'function') {
    return { ok: false, error: '当前环境不支持保存对话框' };
  }
  const opts = { title, defaultPath: defaultSavePath(defaultName), filters };
  let r;
  try {
    r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  } catch (e) {
    return { ok: false, error: '打开保存对话框失败：' + ((e && e.message) || String(e)) };
  }
  if (!r || r.canceled || !r.filePath) return { ok: true, canceled: true };
  try {
    fs.writeFileSync(r.filePath, content, 'utf8');
    return { ok: true, path: r.filePath };
  } catch (e) {
    return { ok: false, error: '写入文件失败：' + ((e && e.message) || String(e)) };
  }
}

/** 导出 Markdown：payload.ids 为空则导出全部。 */
async function exportKnowledgeBaseMarkdown(payload, win) {
  const ids = payload && Array.isArray(payload.ids) ? payload.ids.map(String) : [];
  let list;
  try {
    list = collectEntriesForExport(ids);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  if (!list.length) {
    return { ok: false, error: ids.length ? '选中的条目已不存在' : '知识库为空，没有可导出的内容' };
  }
  const md = formatKnowledgeBaseMarkdown(list);
  const baseName = '个人知识库-' + timestampName(new Date()) + '.md';
  const r = await saveWithDialog(win, '导出个人知识库（Markdown）', baseName,
    [{ name: 'Markdown', extensions: ['md'] }], md);
  if (!r.ok || r.canceled) return r;
  return { ok: true, path: r.path, count: list.length };
}

function buildBackupObject(entries) {
  return {
    app: 'MiniBrowser',
    type: 'knowledge-base-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    entries: entries.map((e) => ({
      type: e.type,
      kind: e.kind,
      title: e.title,
      url: e.url || '',
      docKey: e.docKey || '',
      savedAt: e.savedAt || '',
      tags: e.tags,
      note: e.note,
      text: e.text,
      ...(e.type === 'note' ? { notebook: e.notebook || '', source: e.source || null } : {})
    }))
  };
}

/** 导出 JSON 备份（含正文、标签、个人笔记），用于迁移/恢复。 */
async function exportKnowledgeBaseBackup(payload, win) {
  const ids = payload && Array.isArray(payload.ids) ? payload.ids.map(String) : [];
  let list;
  try {
    list = collectEntriesForExport(ids);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  if (!list.length) {
    return { ok: false, error: ids.length ? '选中的条目已不存在' : '知识库为空，没有可备份的内容' };
  }
  const json = JSON.stringify(buildBackupObject(list), null, 2);
  const baseName = '个人知识库备份-' + timestampName(new Date()) + '.json';
  const r = await saveWithDialog(win, '备份个人知识库（JSON）', baseName,
    [{ name: 'JSON 备份', extensions: ['json'] }], json);
  if (!r.ok || r.canceled) return r;
  return { ok: true, path: r.path, count: list.length };
}

/**
 * 把已解析的备份对象导入为文字收藏（纯逻辑，供 IPC 与单测共用）。
 * 每条有正文的记录还原为一条 TextClips JSON，标签与笔记写入 meta.json。
 */
function importBackupData(obj) {
  if (!obj || obj.type !== 'knowledge-base-backup' || obj.version !== 1 || !Array.isArray(obj.entries)) {
    return { ok: false, error: '不是有效的知识库备份文件' };
  }
  const dir = getClipsDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建文字收藏目录：' + ((e && e.message) || String(e)) };
  }
  const meta = loadMeta();
  const now = new Date();
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  const limit = Math.min(obj.entries.length, MAX_IMPORT_ENTRIES);
  for (let i = 0; i < limit; i++) {
    const e = obj.entries[i];
    if (!e || typeof e !== 'object') { skipped += 1; continue; }
    const text = String(e.text || '').trim();
    if (!text || text.length > MAX_CLIP_TEXT_LEN) { skipped += 1; continue; }
    const title = clampStr(String(e.title || ''), 200);
    const url = /^https?:\/\//i.test(String(e.url || '').trim())
      ? String(e.url).trim().slice(0, 2048)
      : '';
    const stamp = parseTimeMs(e.savedAt, now.getTime());
    const savedAt = new Date(stamp).toISOString();
    // 笔记条目还原成笔记（Notes/），其余还原成文字收藏（TextClips/）
    if (String(e.type || '') === 'note') {
      const savedNote = NOTES.saveNote({
        title,
        content: text,
        notebook: e.notebook,
        tags: e.tags,
        source: (e.source && typeof e.source === 'object') ? e.source : { url, title: '', docKey: e.docKey || '' },
        createdAt: savedAt
      });
      if (!savedNote.ok) { failed += 1; continue; }
      imported += 1;
      continue;
    }

    const nameSeed = title || text.slice(0, 30);
    let name = makeClipFileName(nameSeed, now, 0);
    let full = path.join(dir, name);
    for (let seq = 1; fs.existsSync(full); seq += 1) {
      name = makeClipFileName(nameSeed, now, seq);
      full = path.join(dir, name);
    }
    try {
      fs.writeFileSync(full, JSON.stringify({ type: 'text-clip', text, url, title, savedAt }, null, 2), 'utf8');
    } catch (_) {
      failed += 1;
      continue;
    }
    const tags = normalizeTags(e.tags);
    const note = clampStr(e.note, MAX_META_NOTE_LEN);
    let noteId = '';
    if (note.trim()) {
      const w = writeLinkedNote('', { url, title }, 'clip:' + name, note, []);
      if (w.ok) noteId = w.noteId;
    }
    if (tags.length || noteId || note) {
      meta.entries['clip:' + name] = {
        tags,
        note: noteId ? '' : note,   // 笔记写入失败时退回历史字段，不丢导入的批注
        noteId
      };
    }
    imported += 1;
  }
  if (imported) {
    const saved = saveMeta(meta);
    if (!saved.ok) return { ok: false, error: saved.error };
    cache = null;
  }
  return { ok: true, imported, skipped, failed, total: obj.entries.length };
}

/**
 * 导入 JSON 备份：弹出文件框读取备份，再交给 importBackupData 还原。
 * 已有的收藏不会被覆盖，导入的条目作为新的文字收藏写入 TextClips/。
 */
async function importKnowledgeBaseBackup(win) {
  if (!dialog || typeof dialog.showOpenDialog !== 'function') {
    return { ok: false, error: '当前环境不支持打开对话框' };
  }
  const opts = {
    title: '导入个人知识库备份',
    properties: ['openFile'],
    filters: [{ name: '知识库备份 JSON', extensions: ['json'] }]
  };
  let r;
  try {
    r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  } catch (e) {
    return { ok: false, error: '打开文件对话框失败：' + ((e && e.message) || String(e)) };
  }
  if (!r || r.canceled || !Array.isArray(r.filePaths) || !r.filePaths.length) {
    return { ok: true, canceled: true };
  }
  const file = path.resolve(r.filePaths[0]);
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    return { ok: false, error: '无法读取备份文件：' + ((e && e.message) || String(e)) };
  }
  if (st.size > MAX_BACKUP_FILE_BYTES) return { ok: false, error: '备份文件过大（超过 50 MB 上限）' };
  let obj;
  try {
    obj = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { ok: false, error: '备份文件不是有效的 JSON：' + ((e && e.message) || String(e)) };
  }
  return importBackupData(obj);
}

/**
 * 一次性迁移：把历史 kb-meta 里直接存的批注正文（note）转存为 Notes/ 关联笔记（noteId）。
 * - 只处理 note 非空且没有可用关联笔记的条目；幂等，可重复执行；
 * - 任一条目写入失败保留其旧 note 不动（读取时仍能显示，下次启动再试）；
 * - 有迁移发生时先把 meta.json 备份为 meta.json.bak 再原子写回。
 */
function migrateLegacyMetaNotes() {
  const meta = loadMeta();
  const ids = Object.keys(meta.entries).filter((id) => {
    const m = meta.entries[id];
    if (!m || !m.note || !String(m.note).trim()) return false;
    if (m.noteId) return !linkedNoteContent(m.noteId); // 已有可用关联笔记 → 只需清旧字段
    return true;
  });
  if (!ids.length) return { ok: true, moved: 0, failed: 0 };
  let idx;
  try { idx = getEntries(false); } catch (_) { idx = { byId: new Map() }; }
  let moved = 0;
  let failed = 0;
  for (const id of ids) {
    const m = meta.entries[id];
    const entry = idx.byId.get(id) || null;
    if (!m.noteId) {
      const w = writeLinkedNote('', entry, id, m.note, m.tags || []);
      if (!w.ok) { failed += 1; continue; }
      m.noteId = w.noteId;
    }
    m.note = '';
    moved += 1;
  }
  if (moved) {
    try {
      const f = metaFilePath();
      if (fs.existsSync(f)) fs.copyFileSync(f, f + '.bak');
    } catch (_) { /* ignore */ }
    const saved = saveMeta(meta);
    if (!saved.ok) return { ok: false, error: saved.error, moved, failed };
  }
  return { ok: true, moved, failed };
}

function setupKnowledgeBase() {
  // 历史批注收口到 Notes/：启动时迁移一次（幂等；失败保留旧字段，下次启动再试）
  try {
    const mig = migrateLegacyMetaNotes();
    if (mig && mig.moved) console.log('[kb] 已把 ' + mig.moved + ' 条知识库批注迁移为 Notes 关联笔记');
    if (mig && !mig.ok) console.error('[kb] 批注迁移写回失败：' + (mig.error || '未知错误'));
  } catch (e) {
    console.error('[kb] 批注迁移异常：' + ((e && e.message) || e));
  }
  ipcMain.handle('mb-kb-list', (_e, params) => listKnowledgeBase(params));
  ipcMain.handle('mb-kb-get', (_e, id) => getKnowledgeBaseEntry(id));
  ipcMain.handle('mb-kb-set-meta', (_e, payload) => setKnowledgeBaseMeta(payload));
  ipcMain.handle('mb-kb-refresh', () => refreshKnowledgeBase());
  ipcMain.handle('mb-kb-reveal', () => revealKnowledgeBaseDir());
  ipcMain.handle('mb-kb-delete', (_e, payload) => deleteKnowledgeBaseEntries(payload));
  ipcMain.handle('mb-kb-export-markdown', (_e, payload) =>
    exportKnowledgeBaseMarkdown(payload, BrowserWindow.fromWebContents(_e.sender)));
  ipcMain.handle('mb-kb-export-backup', (_e, payload) =>
    exportKnowledgeBaseBackup(payload, BrowserWindow.fromWebContents(_e.sender)));
  ipcMain.handle('mb-kb-import-backup', (_e) =>
    importKnowledgeBaseBackup(BrowserWindow.fromWebContents(_e.sender)));
}

module.exports = {
  setupKnowledgeBase,
  getKnowledgeBaseDir,
  getClipsDir,
  getAnnotationsDir,
  getNotesDir,
  normalizeTags,
  KB_NOTE_NOTEBOOK,
  buildEntries,
  listKnowledgeBase,
  getKnowledgeBaseEntry,
  setKnowledgeBaseMeta,
  migrateLegacyMetaNotes,
  refreshKnowledgeBase,
  revealKnowledgeBaseDir,
  agentSearch,
  agentRead,
  deleteKnowledgeBaseEntries,
  removeAnnotationEntry,
  formatKnowledgeBaseMarkdown,
  buildBackupObject,
  collectEntriesForExport,
  importBackupData,
  // 暴露给测试
  _internal: {
    loadMeta,
    saveMeta,
    dirSignature,
    splitChunks,
    pruneOrphanMeta,
    resetCache: () => { cache = null; }
  }
};
