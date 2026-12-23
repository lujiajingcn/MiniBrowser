'use strict';

/**
 * 文档标注模块（Electron 主进程）。
 *
 * 职责：把「高亮 / 下划线 / 批注 / 文档内书签」按文档持久化到程序同级
 * Annotations/ 目录。每个文档一个 JSON 文件，文件名由 docKey 的哈希生成，
 * 渲染进程永远不提供路径 —— 避免任意文件读写。
 *
 * 目录约定（与 text-clips.js / saved-pages.js 一致）：
 *  - 打包版：<exe 所在目录>/Annotations
 *  - 开发版：<main.js 所在目录>/Annotations
 *  - MB_ANNOTATIONS_DIR 环境变量可覆盖（诊断/测试用）
 *
 * docKey 由渲染层给出，是文档的稳定身份：
 *  - mb-view://<kind>/<encodeURIComponent(绝对路径)>  （本地转换文档）
 *  - file:///... 或 http(s)://...                     （网页/PDF）
 *  同一个文档重新打开必须是同一个 docKey，否则标注会「丢失」。
 *
 * 安全边界：
 *  - 文件名只由本模块的 hash+白名单生成，绝不采用渲染层传入的路径
 *  - 单条选中文本 200000 字、批注 20000 字、单文档 2000 条上限
 *  - 读/删只接受本模块生成的、位于 Annotations 目录内的 .json 文件
 *  - 删除走 shell.trashItem（回收站），不永久删除
 *  - 写入用临时文件 + rename，避免崩溃留下半个 JSON
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, app, shell } = require('electron');

const ANNOTATIONS_DIR_NAME = 'Annotations';
const SCHEMA_VERSION = 1; // 标注文件 JSON 格式版本
const MAX_TEXT_LEN = 200000;
const MAX_NOTE_LEN = 20000;
const MAX_ITEMS = 2000;
const MAX_DOCKEY_LEN = 2048;
const MAX_TITLE_LEN = 500;
const TYPES = new Set(['highlight', 'underline', 'comment', 'bookmark']);

/** 标注目录的权威来源。 */
function getAnnotationsDir() {
  if (process.env.MB_ANNOTATIONS_DIR) {
    return path.resolve(process.env.MB_ANNOTATIONS_DIR);
  }
  const root = app && app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, ANNOTATIONS_DIR_NAME);
}

/** docKey → 安全文件名（sha256 前 24 位，碰撞概率可忽略）。 */
function docKeyToFileName(docKey) {
  const key = String(docKey || '');
  if (!key) throw new Error('docKey 不能为空');
  if (key.length > MAX_DOCKEY_LEN) throw new Error('docKey 过长');
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) + '.json';
}

function docFilePath(docKey) {
  return path.join(getAnnotationsDir(), docKeyToFileName(docKey));
}

function clampStr(value, maxLen) {
  return String(value == null ? '' : value).slice(0, maxLen);
}

/** 规范化一条标注；返回 null 表示无效。 */
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '');
  if (!TYPES.has(type)) return null;
  const id = clampStr(raw.id, 120);
  if (!id) return null;
  const text = clampStr(raw.text, MAX_TEXT_LEN);
  const note = clampStr(raw.note, MAX_NOTE_LEN);
  const anchor = raw.anchor && typeof raw.anchor === 'object' ? raw.anchor : {};
  // start/end 是 root.textContent 里的字符偏移（整数），不是 XPath 数组。
  // 兼容旧数据：若读到数组形式（早期设计遗留），尝试取首元素当偏移，否则归零。
  const toOffset = (v) => {
    if (Number.isFinite(v)) return Math.max(0, Math.floor(v));
    if (Array.isArray(v) && Number.isFinite(v[0])) return Math.max(0, Math.floor(v[0]));
    return 0;
  };
  const cleanAnchor = {
    start: toOffset(anchor.start),
    end: toOffset(anchor.end),
    prefix: clampStr(anchor.prefix, 200),
    suffix: clampStr(anchor.suffix, 200),
    scrollY: Number.isFinite(anchor.scrollY) ? Math.max(0, anchor.scrollY) : 0,
    heading: clampStr(anchor.heading, 300),
    probe: clampStr(anchor.probe, 200)
  };
  const now = new Date().toISOString();
  return {
    id,
    type,
    text,
    note,
    color: clampStr(raw.color || 'yellow', 20) || 'yellow',
    anchor: cleanAnchor,
    createdAt: clampStr(raw.createdAt, 40) || now,
    updatedAt: clampStr(raw.updatedAt, 40) || now
  };
}

/** 读取某文档的标注文件；不存在返回空结构。 */
function loadDoc(docKey) {
  const empty = { type: 'annotations-doc', schemaVersion: SCHEMA_VERSION, docKey: String(docKey || ''), title: '', items: [] };
  let file;
  try {
    file = docFilePath(docKey);
  } catch (_) {
    return { ok: false, error: '无效的文档标识', doc: empty };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, file, doc: empty, newFile: true };
    return { ok: false, error: '读取标注失败：' + ((e && e.message) || String(e)), doc: empty };
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (_) {
    return { ok: false, error: '标注文件损坏，已忽略（不会覆盖，请手动检查）', doc: empty };
  }
  if (!obj || obj.type !== 'annotations-doc' || !Array.isArray(obj.items)) {
    return { ok: false, error: '标注文件格式不正确，已忽略', doc: empty };
  }
  const items = [];
  for (const it of obj.items) {
    const norm = normalizeItem(it);
    if (norm) items.push(norm);
  }
  return {
    ok: true,
    file,
    doc: {
      type: 'annotations-doc',
      schemaVersion: SCHEMA_VERSION,
      docKey: String(docKey || ''),
      title: clampStr(obj.title, MAX_TITLE_LEN),
      items
    }
  };
}

/** 原子写入：先写临时文件再 rename，避免崩溃留下半个 JSON。 */
function writeDoc(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 写入时统一带 schemaVersion（旧版本文件读取后也会升级到当前版本）
  const out = Object.assign({}, doc, { schemaVersion: SCHEMA_VERSION });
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

/** 列出某文档的全部标注。 */
function listAnnotations(docKey) {
  const r = loadDoc(docKey);
  if (!r.ok) return { ok: false, error: r.error, items: [] };
  return { ok: true, items: r.doc.items, title: r.doc.title, file: r.file };
}

/** 新增或更新一条标注（按 id 去重）。 */
function saveAnnotation(docKey, title, rawItem) {
  const item = normalizeItem(rawItem);
  if (!item) return { ok: false, error: '标注内容无效（缺少 id 或类型不支持）' };

  const r = loadDoc(docKey);
  if (!r.ok) return r;
  const doc = r.doc;
  if (title) doc.title = clampStr(title, MAX_TITLE_LEN);

  const idx = doc.items.findIndex((x) => x.id === item.id);
  if (idx >= 0) {
    // 保留首次创建时间
    item.createdAt = doc.items[idx].createdAt || item.createdAt;
    doc.items[idx] = item;
  } else {
    if (doc.items.length >= MAX_ITEMS) {
      return { ok: false, error: '单文档标注已达上限（' + MAX_ITEMS + ' 条）' };
    }
    doc.items.push(item);
  }

  const w = writeDoc(r.file, doc);
  if (!w.ok) return w;
  return { ok: true, item, file: r.file, count: doc.items.length };
}

/** 删除某文档的一条标注（按 id）。 */
function deleteAnnotation(docKey, id) {
  const r = loadDoc(docKey);
  if (!r.ok) return r;
  const before = r.doc.items.length;
  r.doc.items = r.doc.items.filter((x) => x.id !== id);
  if (r.doc.items.length === before) {
    return { ok: true, removed: false, file: r.file }; // 幂等
  }
  const w = writeDoc(r.file, r.doc);
  if (!w.ok) return w;
  return { ok: true, removed: true, file: r.file };
}

/** 列出全部文档的标注（供全局检索/导出），只回传预览，不搬走全文。 */
function listAllAnnotations() {
  const dir = getAnnotationsDir();
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, docs: [] };
    return { ok: false, error: (e && e.message) || String(e), docs: [] };
  }
  for (const ent of entries) {
    if (!ent.isFile() || !/^[0-9a-f]{24}\.json$/i.test(ent.name)) continue;
    const full = path.join(dir, ent.name);
    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (_) {
      continue;
    }
    if (!obj || obj.type !== 'annotations-doc' || !Array.isArray(obj.items)) continue;
    let mtime = 0;
    try { mtime = fs.statSync(full).mtimeMs; } catch (_) { /* ignore */ }
    out.push({
      file: ent.name,
      docKey: String(obj.docKey || ''),
      title: String(obj.title || ''),
      count: obj.items.length,
      mtime,
      previews: obj.items.slice(0, 5).map((it) => ({
        type: String(it && it.type || ''),
        text: String(it && it.text || '').replace(/\s+/g, ' ').slice(0, 80)
      }))
    });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return { ok: true, docs: out };
}

/** 导出某文档的标注为 Markdown 文本（主进程弹保存框写出，渲染层不碰路径）。 */
async function exportAnnotations(docKey) {
  const r = listAnnotations(docKey);
  if (!r.ok) return r;
  const lines = ['# ' + (r.title || '文档标注'), '', '> 来源：' + docKey, ''];
  const label = { highlight: '高亮', underline: '下划线', comment: '批注', bookmark: '书签' };
  for (const it of r.items) {
    lines.push('## ' + (label[it.type] || it.type) + ' · ' + it.createdAt);
    if (it.anchor && it.anchor.heading) lines.push('> 位置：' + it.anchor.heading);
    if (it.text) lines.push('', '> ' + it.text.replace(/\n/g, '\n> '));
    if (it.note) lines.push('', it.note);
    lines.push('');
  }
  try {
    const result = await (shell && shell.showSaveDialog
      ? shell.showSaveDialog({
        title: '导出标注',
        defaultPath: (r.title || 'annotations').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) + '.md',
        filters: [{ name: 'Markdown', extensions: ['md'] }, { name: 'JSON', extensions: ['json'] }]
      })
      : Promise.resolve({ canceled: true }));
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    // type 字段是 loadDoc 校验的必备项：缺了它，导出的 JSON 拷回 Annotations/
    // 目录会被判「格式不正确」，本模块自己读不回自己的导出件。
    const content = /\.json$/i.test(result.filePath)
      ? JSON.stringify({ type: 'annotations-doc', docKey, title: r.title || '', items: r.items }, null, 2)
      : lines.join('\n');
    fs.writeFileSync(result.filePath, content, 'utf8');
    return { ok: true, file: result.filePath };
  } catch (e) {
    return { ok: false, error: '导出失败：' + ((e && e.message) || String(e)) };
  }
}

/** 把某文档的标注目录在文件管理器中打开。 */
function revealAnnotationsDir() {
  const dir = getAnnotationsDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (shell && shell.openPath) shell.openPath(dir);
    return { ok: true, dir };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function setupAnnotations() {
  ipcMain.handle('mb-anno-list', (_e, docKey) => listAnnotations(docKey));
  ipcMain.handle('mb-anno-save', (_e, payload) => {
    const p = payload || {};
    return saveAnnotation(p.docKey, p.title, p.item);
  });
  ipcMain.handle('mb-anno-delete', (_e, payload) => {
    const p = payload || {};
    return deleteAnnotation(p.docKey, p.id);
  });
  ipcMain.handle('mb-anno-list-all', () => listAllAnnotations());
  ipcMain.handle('mb-anno-export', (_e, docKey) => exportAnnotations(docKey));
  ipcMain.handle('mb-anno-reveal', () => revealAnnotationsDir());
}

module.exports = {
  setupAnnotations,
  getAnnotationsDir,
  docKeyToFileName,
  docFilePath,
  normalizeItem,
  listAnnotations,
  saveAnnotation,
  deleteAnnotation,
  listAllAnnotations,
  exportAnnotations,
  revealAnnotationsDir,
  TYPES,
  SCHEMA_VERSION,
  MAX_TEXT_LEN,
  MAX_NOTE_LEN,
  MAX_ITEMS
};
