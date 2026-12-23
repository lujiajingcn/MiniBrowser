'use strict';

/**
 * 个人知识库模块（Electron 主进程）。
 *
 * 职责：
 *  - 把散落在本地的阅读素材汇聚成统一的知识条目：
 *      * TextClips/    里的文字收藏（每条一份 JSON）
 *      * Annotations/  里的文档高亮 / 下划线 / 批注（按文档一份 JSON，逐条拆开）
 *  - 提供统一的关键词检索（中文按子串匹配，多关键词 AND）、类型/标签过滤
 *  - 给每条知识保存用户自己的标签与笔记（KnowledgeBase/meta.json）
 *  - 按需读取完整正文（列表只回传预览/命中片段，避免一次 IPC 搬运全部长文本）
 *
 * 目录约定（与 text-clips.js / annotations.js 一致）：
 *  - 打包版：<exe 所在目录>/KnowledgeBase（依赖的素材目录同理）
 *  - 开发版：<main.js 所在目录>/KnowledgeBase
 *  - MB_KB_DIR / MB_TEXT_CLIPS_DIR / MB_ANNOTATIONS_DIR 可覆盖（诊断/测试用）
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
const { ipcMain, app, shell } = require('electron');

const KB_DIR_NAME = 'KnowledgeBase';
const CLIPS_DIR_NAME = 'TextClips';
const ANNOTATIONS_DIR_NAME = 'Annotations';
const META_FILE_NAME = 'meta.json';
const META_VERSION = 1;

const MAX_TAGS = 20;
const MAX_TAG_LEN = 32;
const MAX_META_NOTE_LEN = 20000;
const MAX_PREVIEW_LEN = 180;
const MAX_QUERY_LEN = 200;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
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
  if (!raw || typeof raw !== 'object') return { tags: [], note: '' };
  return {
    tags: normalizeTags(raw.tags),
    note: clampStr(raw.note, MAX_META_NOTE_LEN)
  };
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

  entries.sort((a, b) => (b.time || 0) - (a.time || 0));
  return entries;
}

let cache = null; // { sig, entries, byId }

/** 用目录列表（文件名+大小+mtime）生成签名，判断素材是否有变化。 */
function dirSignature() {
  const parts = [];
  for (const dir of [getClipsDir(), getAnnotationsDir()]) {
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

/** 取索引条目（带 mtime 缓存）；force=true 强制重建。 */
function getEntries(force) {
  const sig = dirSignature();
  if (!force && cache && cache.sig === sig) return cache;
  const entries = buildEntries();
  const byId = new Map();
  for (const e of entries) byId.set(e.id, e);
  cache = { sig, entries, byId };
  return cache;
}

function metaFor(meta, id) {
  const m = meta.entries[id];
  return m ? { tags: m.tags || [], note: m.note || '' } : { tags: [], note: '' };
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

function summarize(entry, meta, terms) {
  const m = metaFor(meta, entry.id);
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
    snippet: buildSnippet(entry.text, terms || []),
    tags: m.tags,
    // 列表只回传笔记预览，完整笔记由 kbGet 详情接口读取
    note: m.note.length > 500 ? m.note.slice(0, 500) + '…' : m.note,
    hasNote: !!m.note
  };
}

/**
 * 列出 / 检索知识条目。
 * @param {{query?:string, tag?:string, type?:string, limit?:number}} params
 */
function listKnowledgeBase(params) {
  const p = params && typeof params === 'object' ? params : {};
  const terms = tokenizeQuery(p.query || '');
  const tagFilter = String(p.tag || '').trim().replace(/^#+/, '').toLowerCase();
  const typeFilter = String(p.type || '').trim().toLowerCase();
  const rawLimit = Number(p.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), MAX_LIMIT)
    : DEFAULT_LIMIT;

  let idx;
  try {
    idx = getEntries(false);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), entries: [], tags: [], total: 0 };
  }
  const meta = loadMeta();

  const counts = { clip: 0, annotation: 0 };
  const tagCounts = new Map();
  for (const e of idx.entries) {
    if (counts[e.type] != null) counts[e.type] += 1;
    const m = metaFor(meta, e.id);
    for (const t of m.tags) {
      const key = t;
      tagCounts.set(key, (tagCounts.get(key) || 0) + 1);
    }
  }

  const matched = [];
  for (const e of idx.entries) {
    if (typeFilter && typeFilter !== 'all') {
      if (typeFilter === 'clip' && e.type !== 'clip') continue;
      if (typeFilter === 'annotation' && e.type !== 'annotation') continue;
      // 也支持按具体标注类型过滤：highlight / underline / comment / bookmark
      if (typeFilter !== 'clip' && typeFilter !== 'annotation' && e.kind !== typeFilter) continue;
    }
    const m = metaFor(meta, e.id);
    if (tagFilter) {
      const has = m.tags.some((t) => t.toLowerCase() === tagFilter);
      if (!has) continue;
    }
    if (terms.length) {
      const titleL = e.title.toLowerCase();
      const textL = e.text.toLowerCase();
      const noteL = m.note.toLowerCase();
      const tagsL = m.tags.join(' ').toLowerCase();
      let score = 0;
      let ok = true;
      for (const t of terms) {
        const inTitle = countOccurrences(titleL, t);
        const inText = countOccurrences(textL, t);
        const inNote = countOccurrences(noteL, t);
        const inTags = countOccurrences(tagsL, t);
        if (!inTitle && !inText && !inNote && !inTags) { ok = false; break; }
        score += inTitle * 10 + inTags * 6 + inNote * 4 + Math.min(inText, 20);
      }
      if (!ok) continue;
      matched.push({ entry: e, meta: m, score });
    } else {
      matched.push({ entry: e, meta: m, score: 0 });
    }
  }

  matched.sort((a, b) => {
    if (terms.length && b.score !== a.score) return b.score - a.score;
    return (b.entry.time || 0) - (a.entry.time || 0);
  });

  const entries = matched.slice(0, limit).map((it) => summarize(it.entry, meta, terms));
  const tags = Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  return {
    ok: true,
    dir: getKnowledgeBaseDir(),
    total: idx.entries.length,
    matched: matched.length,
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
  const m = metaFor(meta, entry.id);
  return {
    ok: true,
    entry: Object.assign({}, entry, {
      timeText: formatTime(entry.time),
      tags: m.tags,
      note: m.note
    })
  };
}

/** 设置某条目的标签与笔记（未提供的字段保持原值）。 */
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
  if (!idx.byId.has(id)) return { ok: false, error: '条目不存在' };

  const meta = loadMeta();
  const prev = metaFor(meta, id);
  const next = {
    tags: Object.prototype.hasOwnProperty.call(p, 'tags') ? normalizeTags(p.tags) : prev.tags,
    note: Object.prototype.hasOwnProperty.call(p, 'note')
      ? clampStr(p.note, MAX_META_NOTE_LEN)
      : prev.note
  };
  meta.entries[id] = next;
  const saved = saveMeta(meta);
  if (!saved.ok) return saved;
  return { ok: true, id, tags: next.tags, note: next.note };
}

/** 强制重新扫描素材目录并返回统计。 */
function refreshKnowledgeBase() {
  let idx;
  try {
    idx = getEntries(true);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  const counts = { clip: 0, annotation: 0 };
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

function setupKnowledgeBase() {
  ipcMain.handle('mb-kb-list', (_e, params) => listKnowledgeBase(params));
  ipcMain.handle('mb-kb-get', (_e, id) => getKnowledgeBaseEntry(id));
  ipcMain.handle('mb-kb-set-meta', (_e, payload) => setKnowledgeBaseMeta(payload));
  ipcMain.handle('mb-kb-refresh', () => refreshKnowledgeBase());
  ipcMain.handle('mb-kb-reveal', () => revealKnowledgeBaseDir());
}

module.exports = {
  setupKnowledgeBase,
  getKnowledgeBaseDir,
  getClipsDir,
  getAnnotationsDir,
  normalizeTags,
  buildEntries,
  listKnowledgeBase,
  getKnowledgeBaseEntry,
  setKnowledgeBaseMeta,
  refreshKnowledgeBase,
  revealKnowledgeBaseDir,
  // 暴露给测试
  _internal: { loadMeta, saveMeta, dirSignature, resetCache: () => { cache = null; } }
};
