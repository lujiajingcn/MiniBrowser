'use strict';

/**
 * MiniBrowser 文档库（主进程）。
 *
 * 把本地 PDF / 单文件转换文档（md、epub、docx 等 doc-convert 支持的格式）
 * 复制到应用自己的 userData 目录，原文件删除后仍可继续打开阅读。
 *
 * 存储结构：
 *   <userData>/DocLibrary/index.json
 *   <userData>/DocLibrary/docs/<id>/<原文件名>
 *
 * 设计边界：
 *  - 只支持单个文件即可自包含的格式；HTML 等依赖同级资源的类型不在范围内
 *  - 复制采用流式 hash + 临时文件，完成后原子 rename，避免半截副本进索引
 *  - 内容完全相同的文件按 sha256 去重，已存在直接复用
 *  - 打开文档库副本时 URL 带 ?mbKey=<原 docKey>，标注/进度/索引继续命中历史数据
 *  - 删除只处理文档库中的副本（移入回收站），不碰原文件
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { ipcMain, app, shell } = require('electron');
const contentConvert = require('./content-convert.js');
const PDFURL = require('./pdf-url.js');

const DIR_NAME = 'DocLibrary';
const INDEX_NAME = 'index.json';
const DOCS_DIR = 'docs';
const MAX_NAME_LEN = 180;

function getLibraryDir() {
  if (process.env.MB_DOC_LIBRARY_DIR) return path.resolve(process.env.MB_DOC_LIBRARY_DIR);
  const base = app && typeof app.getPath === 'function' ? app.getPath('userData') : __dirname;
  return path.join(base, DIR_NAME);
}

function indexFilePath() {
  return path.join(getLibraryDir(), INDEX_NAME);
}

function docsRoot() {
  return path.join(getLibraryDir(), DOCS_DIR);
}

function entryDir(id) {
  return path.join(docsRoot(), String(id || ''));
}

function entryFilePath(entry) {
  return entry && entry.storedRel
    ? path.join(getLibraryDir(), String(entry.storedRel))
    : '';
}

function extOf(filePath) {
  const name = String(filePath || '').split(/[\/]/).pop() || '';
  const i = name.lastIndexOf('.');
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).toLowerCase() : '';
}

/** 支持的文档类型：PDF 或 doc-convert 可转换的单文件格式。 */
function kindOfExt(ext) {
  const e = String(ext || '').toLowerCase();
  if (e === 'pdf') return 'pdf';
  if (contentConvert.isConvertible(e)) return contentConvert.kindOf(e);
  return '';
}

function isSupportedExt(ext) {
  return !!kindOfExt(ext);
}

function sanitizeName(name, ext) {
  let s = String(name || '').replace(/[\x00-\x1f<>:"/\|?*]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!s) s = 'document' + (ext ? '.' + ext : '');
  const suffix = ext ? '.' + ext : '';
  if (suffix && s.toLowerCase().endsWith(suffix.toLowerCase())) s = s.slice(0, s.length - suffix.length) || 'document';
  if (s.length > MAX_NAME_LEN) s = s.slice(0, MAX_NAME_LEN);
  return s + suffix;
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  if (!/^[a-f0-9]{32}$/.test(id)) return null;
  const name = String(raw.name || '').slice(0, 300);
  const ext = String(raw.ext || '').toLowerCase();
  const kind = String(raw.kind || '');
  const storedRel = String(raw.storedRel || '');
  if (!name || !ext || !kind || !storedRel) return null;
  return {
    id,
    name,
    ext,
    kind,
    size: Math.max(0, Number(raw.size) || 0),
    sha256: String(raw.sha256 || ''),
    originalPath: String(raw.originalPath || ''),
    docKey: String(raw.docKey || ''),
    storedRel,
    createdAt: String(raw.createdAt || ''),
    lastOpenedAt: String(raw.lastOpenedAt || '')
  };
}

function loadIndex() {
  try {
    const raw = fs.readFileSync(indexFilePath(), 'utf8');
    const obj = JSON.parse(raw);
    const docs = Array.isArray(obj && obj.docs) ? obj.docs.map(normalizeEntry).filter(Boolean) : [];
    return { version: 1, docs };
  } catch (_) {
    return { version: 1, docs: [] };
  }
}

// 索引读取缓存（给 originalDocKeyOf 用：会话列表逐个归一化旧 docKey 时不反复读盘）。
let indexCache = null; // { file, mtimeMs, size, docs }

function loadIndexCached() {
  const file = indexFilePath();
  try {
    const st = fs.statSync(file);
    if (indexCache && indexCache.file === file &&
        indexCache.mtimeMs === st.mtimeMs && indexCache.size === st.size) {
      return { version: 1, docs: indexCache.docs };
    }
    const raw = fs.readFileSync(file, 'utf8');
    const obj = JSON.parse(raw);
    const docs = Array.isArray(obj && obj.docs) ? obj.docs.map(normalizeEntry).filter(Boolean) : [];
    indexCache = { file, mtimeMs: st.mtimeMs, size: st.size, docs };
    return { version: 1, docs };
  } catch (_) {
    return { version: 1, docs: [] };
  }
}

/**
 * 由文档库副本的地址 / 路径反查原文档 docKey（索引里记录的 entry.docKey）。
 * 旧版会话曾把文档库副本的 file URL 当作 docKey（未识别 ?mbKey=），读取旧会话
 * 时用它将副本身份归一化回原文档，避免会话绑定与问答标记断链。
 * 非文档库副本或索引中查不到时返回 ''。
 */
function originalDocKeyOf(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  let filePath = '';
  try {
    if (/^mb-view:\/\//i.test(s)) {
      const parsed = contentConvert.parseViewUrl(s);
      filePath = parsed && parsed.filePath ? parsed.filePath : PDFURL.filePathOf(s);
    } else if (/^file:\/\//i.test(s)) {
      filePath = fileURLToPath(s.split('#')[0].split('?')[0]);
    } else if (path.isAbsolute(s)) {
      filePath = s;
    }
  } catch (_) { filePath = ''; }
  if (!filePath) return '';
  const target = realKeyPath(filePath);
  const index = loadIndexCached();
  for (const entry of index.docs) {
    if (!entry || !entry.docKey) continue;
    const stored = entryFilePath(entry);
    if (!stored) continue;
    if (realKeyPath(stored) === target) return String(entry.docKey);
  }
  return '';
}

/**
 * 路径比较用的规范化：解开 8.3 短名（如 LUJIAJ~1）与符号链接；
 * Windows 下大小写不敏感，统一小写。文件不存在时退回 path.resolve。
 */
function realKeyPath(p) {
  let s = path.resolve(String(p || ''));
  try {
    s = fs.realpathSync.native ? fs.realpathSync.native(s) : fs.realpathSync(s);
  } catch (_) { /* 文件可能已删除，保留 resolve 结果 */ }
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function saveIndex(index) {
  const dir = getLibraryDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = indexFilePath();
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function publicEntry(entry) {
  if (!entry) return null;
  const p = entryFilePath(entry);
  let exists = false;
  try { exists = !!p && fs.statSync(p).isFile(); } catch (_) { exists = false; }
  return {
    id: entry.id,
    name: entry.name,
    ext: entry.ext,
    kind: entry.kind,
    size: entry.size,
    originalPath: entry.originalPath,
    createdAt: entry.createdAt,
    lastOpenedAt: entry.lastOpenedAt,
    exists,
    path: exists ? p : ''
  };
}

/** 从 URL 中取查询参数 mbKey（文档库副本携带的原 docKey）。 */
function mbKeyOfUrl(url) {
  try {
    const u = new URL(String(url || ''));
    return u.searchParams.get('mbKey') || '';
  } catch (_) {
    return '';
  }
}

/** 解析待保存的 URL：仅接受本地 PDF / mb-view 转换文档。 */
function resolveSourceUrl(url) {
  const s = String(url || '').trim();
  if (!s) return { ok: false, error: '没有可保存的文档' };
  let filePath = '';
  let kind = '';
  if (PDFURL.isPdfViewUrl(s)) {
    const parsed = PDFURL.parsePdfUrl(s);
    if (parsed && parsed.kind === 'viewer') {
      filePath = parsed.filePath;
      kind = 'pdf';
    }
  } else if (/^mb-view:\/\//i.test(s)) {
    const parsed = contentConvert.parseViewUrl(s);
    if (parsed && contentConvert.isConvertible(extOf(parsed.filePath))) {
      const expected = contentConvert.kindOf(extOf(parsed.filePath));
      if (expected === parsed.kind) {
        filePath = path.resolve(parsed.filePath);
        kind = expected;
      }
    }
  }
  if (!filePath || !kind) {
    return { ok: false, error: '只支持保存 PDF 和单文件转换文档（Markdown / EPUB / Word / Excel / PPT / RTF / CSV）' };
  }
  return { ok: true, filePath, kind, mbKey: mbKeyOfUrl(s) };
}

/** 流式计算 sha256 并写出临时文件。 */
function copyAndHash(src, tmp) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    const rs = fs.createReadStream(src);
    const ws = fs.createWriteStream(tmp, { flags: 'wx' });
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      try { rs.destroy(); } catch (_) { /* ignore */ }
      try { ws.destroy(); } catch (_) { /* ignore */ }
      try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
      reject(e);
    };
    rs.on('data', (chunk) => { hash.update(chunk); size += chunk.length; });
    rs.on('error', fail);
    ws.on('error', fail);
    ws.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve({ sha256: hash.digest('hex'), size });
    });
    rs.pipe(ws);
  });
}

function originalDocKey(filePath, kind) {
  if (kind === 'pdf') return pathToFileURL(filePath).href;
  return contentConvert.buildViewUrl(kind, filePath);
}

async function saveCopy(source, opts) {
  const o = opts || {};
  const abs = path.resolve(String(source.filePath || ''));
  let st;
  try { st = fs.statSync(abs); } catch (e) {
    return { ok: false, error: '源文件不存在或无法读取：' + ((e && e.message) || e) };
  }
  if (!st.isFile()) return { ok: false, error: '只能保存单个文件' };
  const ext = extOf(abs);
  const kind = kindOfExt(ext);
  if (!kind) return { ok: false, error: '该文件类型不支持保存到文档库' };

  const index = loadIndex();
  const dir = getLibraryDir();
  try { fs.mkdirSync(path.join(dir, DOCS_DIR), { recursive: true }); } catch (e) {
    return { ok: false, error: '创建文档库目录失败：' + ((e && e.message) || e) };
  }

  // 已经是文档库里的副本：直接复用，不重复复制。
  const docsDir = path.resolve(docsRoot());
  if (abs === docsDir || abs.startsWith(docsDir + path.sep)) {
    const hit = index.docs.find((d) => path.resolve(entryFilePath(d)) === abs);
    if (hit) {
      hit.lastOpenedAt = new Date().toISOString();
      try { saveIndex(index); } catch (_) { /* ignore */ }
      return { ok: true, already: true, entry: publicEntry(hit) };
    }
  }

  const tmp = path.join(dir, '.save-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.tmp');
  let copied;
  try {
    copied = await copyAndHash(abs, tmp);
  } catch (e) {
    return { ok: false, error: '复制文件失败：' + ((e && e.message) || e) };
  }

  const id = copied.sha256.slice(0, 32);
  const existing = index.
docs.find((d) => d.id === id);
  if (existing) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    const dest = entryFilePath(existing);
    if (!dest || !fs.existsSync(dest)) {
      try {
        const name = existing.name || sanitizeName(path.basename(abs), ext);
        const folder = entryDir(id);
        fs.mkdirSync(folder, { recursive: true });
        fs.copyFileSync(abs, path.join(folder, name));
        existing.storedRel = path.join(DOCS_DIR, id, name);
      } catch (_) { /* 下次再试 */ }
    }
    existing.lastOpenedAt = new Date().toISOString();
    try { saveIndex(index); } catch (_) { /* ignore */ }
    return { ok: true, already: true, entry: publicEntry(existing) };
  }

  const name = sanitizeName(path.basename(abs), ext);
  const folder = entryDir(id);
  const dest = path.join(folder, name);
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入文档库失败：' + ((e && e.message) || e) };
  }

  const now = new Date().toISOString();
  const docKey = o.docKey || originalDocKey(abs, kind) || '';
  const entry = {
    id,
    name,
    ext,
    kind,
    size: copied.size,
    sha256: copied.sha256,
    originalPath: abs,
    docKey,
    storedRel: path.join(DOCS_DIR, id, name),
    createdAt: now,
    lastOpenedAt: now
  };
  index.docs.push(entry);
  try { saveIndex(index); } catch (e) {
    try { fs.unlinkSync(dest); } catch (_) { /* ignore */ }
    return { ok: false, error: '更新文档库索引失败：' + ((e && e.message) || e) };
  }
  return { ok: true, already: false, entry: publicEntry(entry) };
}

/** 保存 URL 对应的本地文档（渲染层传入当前标签 URL）。 */
async function saveUrl(url) {
  const src = resolveSourceUrl(url);
  if (!src.ok) return src;
  return saveCopy(src, { docKey: src.mbKey || '' });
}

function listDocs() {
  const index = loadIndex();
  const docs = index.docs
    .map(publicEntry)
    .sort((a, b) => String(b.lastOpenedAt || b.createdAt || '').localeCompare(String(a.lastOpenedAt || a.createdAt || '')));
  return { ok: true, dir: getLibraryDir(), docs };
}

function viewerUrlForEntry(entry) {
  const stored = entryFilePath(entry);
  let url = '';
  if (entry.kind === 'pdf') url = PDFURL.buildPdfViewUrl(stored);
  else url = contentConvert.buildViewUrl(entry.kind, stored);
  if (entry.docKey) url += '?mbKey=' + encodeURIComponent(entry.docKey);
  return url;
}

function openDoc(id) {
  const index = loadIndex();
  const entry = index.docs.find((d) => d.id === String(id || ''));
  if (!entry) return { ok: false, error: '文档库中没有该文档' };
  const stored = entryFilePath(entry);
  let st;
  try { st = fs.statSync(stored); } catch (e) {
    return { ok: false, error: '文档库副本文件已丢失：' + ((e && e.message) || e) };
  }
  if (!st.isFile()) return { ok: false, error: '文档库副本不是有效文件' };
  entry.lastOpenedAt = new Date().toISOString();
  try { saveIndex(index); } catch (_) { /* ignore */ }
  return { ok: true, url: viewerUrlForEntry(entry), entry: publicEntry(entry) };
}

function findEntry(id) {
  const entry = loadIndex().docs.find((d) => d.id === String(id || ''));
  return entry || null;
}

async function deleteDoc(id) {
  const index = loadIndex();
  const idx = index.docs.findIndex((d) => d.id === String(id || ''));
  if (idx < 0) return { ok: false, error: '文档库中没有该文档' };
  const entry = index.docs[idx];
  const folder = entryDir(entry.id);
  try {
    if (fs.existsSync(folder)) await shell.trashItem(folder);
  } catch (e) {
    return { ok: false, error: '移入回收站失败：' + ((e && e.message) || e) };
  }
  index.docs.splice(idx, 1);
  try { saveIndex(index); } catch (e) {
    return { ok: false, error: '更新文档库索引失败：' + ((e && e.message) || e) };
  }
  return { ok: true };
}

function revealDoc(id) {
  const entry = findEntry(id);
  if (!entry) return { ok: false, error: '文档库中没有该文档' };
  const stored = entryFilePath(entry);
  try {
    if (fs.existsSync(stored)) shell.showItemInFolder(stored);
    else shell.openPath(getLibraryDir());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function openLibraryDir() {
  try {
    fs.mkdirSync(getLibraryDir(), { recursive: true });
    return shell.openPath(getLibraryDir()).then((err) => (err ? { ok: false, error: err } : { ok: true }));
  } catch (e) {
    return Promise.resolve({ ok: false, error: (e && e.message) || String(e) });
  }
}

function setupDocLibrary() {
  ipcMain.handle('mb-doc-library-save', (_e, url) => saveUrl(url));
  ipcMain.handle('mb-doc-library-list', () => listDocs());
  ipcMain.handle('mb-doc-library-open', (_e, id) => openDoc(id));
  ipcMain.handle('mb-doc-library-delete', (_e, id) => deleteDoc(id));
  ipcMain.handle('mb-doc-library-reveal', (_e, id) => revealDoc(id));
  ipcMain.handle('mb-doc-library-dir', () => openLibraryDir());
}

module.exports = {
  getLibraryDir,
  kindOfExt,
  isSupportedExt,
  sanitizeName,
  saveCopy,
  saveUrl,
  listDocs,
  openDoc,
  deleteDoc,
  revealDoc,
  viewerUrlForEntry,
  setupDocLibrary,
  mbKeyOfUrl,
  originalDocKeyOf
};
