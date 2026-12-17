'use strict';

/**
 * 阅读进度模块（Electron 主进程）。
 *
 * 职责：按文档记录「读到哪里」和「累计读了多久」，供重新打开时续读。
 * 每个文档一个 JSON 文件，存到程序同级 ReadingProgress/ 目录，
 * 文件名由 docKey 的 sha256 生成 —— 渲染进程永远不给路径，避免任意文件读写。
 *
 * 目录约定（与 annotations.js / text-clips.js 一致）：
 *  - 打包版：<exe 所在目录>/ReadingProgress
 *  - 开发版：<main.js 所在目录>/ReadingProgress
 *  - MB_READING_PROGRESS_DIR 环境变量可覆盖（诊断/测试用）
 *
 * docKey 是去掉 hash 后的稳定 URL（由宿主 UI 计算）。只接收本地文档：
 *  - mb-view://<kind>/<encodeURIComponent(绝对路径)>  （本地转换文档）
 *  - file:///...                                     （PDF / 本地文本等文档）
 *  网页（http(s)、html/htm/mhtml、SavedPages 存档）不显示也不落盘。
 *
 * 位置有两种形态：
 *  - page：PDF，page / totalPages（Chromium 内置阅读器用 #page=N 定位）
 *  - scroll：mb-view 转换后的 HTML / 本地文本，scrollY + ratio
 *
 * 安全边界与 annotations.js 相同：hash 文件名、长度上限、原子写、
 * 删除走回收站、损坏文件不静默覆盖。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, app, shell } = require('electron');

const DIR_NAME = 'ReadingProgress';
const MAX_DOCKEY_LEN = 2048;
const MAX_TITLE_LEN = 500;
const MAX_HEADING_LEN = 300;
const MAX_TOTAL_MS = 365 * 24 * 3600 * 1000;
const MAX_ADD_MS = 5 * 60 * 1000; // 单次上报最多累计 5 分钟，防止后台计时异常

/** 进度目录的权威来源。 */
function getProgressDir() {
  if (process.env.MB_READING_PROGRESS_DIR) {
    return path.resolve(process.env.MB_READING_PROGRESS_DIR);
  }
  const root = app && app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, DIR_NAME);
}

/** docKey → 安全文件名（sha256 前 24 位）。 */
function docKeyToFileName(docKey) {
  const key = String(docKey || '');
  if (!key) throw new Error('docKey 不能为空');
  if (key.length > MAX_DOCKEY_LEN) throw new Error('docKey 过长');
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) + '.json';
}

function docFilePath(docKey) {
  return path.join(getProgressDir(), docKeyToFileName(docKey));
}

function clampStr(value, maxLen) {
  return String(value == null ? '' : value).slice(0, maxLen);
}

function numOf(value, hi) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(hi, n);
}

/** 规范化一条进度记录；损坏字段退回安全值。 */
function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type && raw.type !== 'reading-progress-doc') return null;
  const ratioRaw = Number(raw.ratio);
  return {
    type: 'reading-progress-doc',
    docKey: clampStr(raw.docKey, MAX_DOCKEY_LEN),
    title: clampStr(raw.title, MAX_TITLE_LEN),
    mode: raw.mode === 'page' ? 'page' : 'scroll',
    page: Math.floor(numOf(raw.page, 1000000)),
    totalPages: Math.floor(numOf(raw.totalPages, 1000000)),
    scrollY: Math.floor(numOf(raw.scrollY, 100000000)),
    scrollHeight: Math.floor(numOf(raw.scrollHeight, 100000000)),
    viewportHeight: Math.floor(numOf(raw.viewportHeight, 100000000)),
    ratio: Number.isFinite(ratioRaw) ? Math.min(1, Math.max(0, ratioRaw)) : 0,
    heading: clampStr(raw.heading, MAX_HEADING_LEN),
    totalMs: Math.floor(numOf(raw.totalMs, MAX_TOTAL_MS)),
    openCount: Math.floor(numOf(raw.openCount, 100000)),
    createdAt: clampStr(raw.createdAt, 40),
    updatedAt: clampStr(raw.updatedAt, 40)
  };
}

/** 读取某文档的进度；不存在返回 {ok:true, record:null}。 */
function loadProgress(docKey) {
  let file;
  try {
    file = docFilePath(docKey);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), record: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, file, record: null, newFile: true };
    return { ok: false, error: '读取进度失败：' + ((e && e.message) || String(e)), record: null };
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (_) {
    return { ok: false, error: '进度文件损坏，已忽略（不会覆盖，请手动检查）', record: null };
  }
  if (!obj || obj.type !== 'reading-progress-doc') {
    return { ok: false, error: '进度文件格式不正确，已忽略', record: null };
  }
  return { ok: true, file, record: normalizeRecord(obj) };
}

/** 原子写入：临时文件 + rename，避免崩溃留下半个 JSON。 */
function writeDoc(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
  }
}

/**
 * 保存/更新进度。
 * @param {object} payload {docKey,title,mode,page,totalPages,scrollY,scrollHeight,
 *                          viewportHeight,ratio,heading,addMs,countOpen}
 */
function saveProgress(payload) {
  const p = payload || {};
  let file;
  try {
    file = docFilePath(p.docKey);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  const r = loadProgress(p.docKey);
  if (!r.ok) return r;

  const prev = r.record;
  const now = new Date().toISOString();
  const mode = p.mode === 'page' ? 'page' : 'scroll';
  const addMs = Math.min(MAX_ADD_MS, Math.max(0, Number(p.addMs) || 0));
  const ratioRaw = Number(p.ratio);
  const record = {
    type: 'reading-progress-doc',
    docKey: String(p.docKey),
    title: clampStr(p.title || (prev && prev.title), MAX_TITLE_LEN),
    mode,
    page: mode === 'page' ? Math.floor(numOf(p.page, 1000000)) : 0,
    totalPages: mode === 'page' ? Math.floor(numOf(p.totalPages, 1000000)) : 0,
    scrollY: mode === 'scroll' ? Math.floor(numOf(p.scrollY, 100000000)) : 0,
    scrollHeight: mode === 'scroll' ? Math.floor(numOf(p.scrollHeight, 100000000)) : 0,
    viewportHeight: mode === 'scroll' ? Math.floor(numOf(p.viewportHeight, 100000000)) : 0,
    ratio: mode === 'scroll' && Number.isFinite(ratioRaw)
      ? Math.min(1, Math.max(0, ratioRaw)) : 0,
    heading: clampStr(p.heading, MAX_HEADING_LEN),
    totalMs: Math.min(MAX_TOTAL_MS, ((prev && Number(prev.totalMs)) || 0) + addMs),
    openCount: Math.min(100000, ((prev && Number(prev.openCount)) || 0) + (p.countOpen ? 1 : 0)),
    createdAt: (prev && prev.createdAt) || now,
    updatedAt: now
  };

  const w = writeDoc(file, record);
  if (!w.ok) return w;
  return { ok: true, record, file };
}

/** 读取进度（供 IPC / UI 调用）。 */
function getProgress(docKey) {
  const r = loadProgress(docKey);
  if (!r.ok) return { ok: false, error: r.error, record: null };
  return { ok: true, record: r.record, file: r.file };
}

/** 清除某文档的进度（移入回收站，可恢复）。 */
async function clearProgress(docKey) {
  let file;
  try {
    file = docFilePath(docKey);
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
  if (!fs.existsSync(file)) return { ok: true, removed: false };
  if (!shell || !shell.trashItem) {
    return { ok: false, error: '当前环境不支持回收站，未删除进度文件' };
  }
  try {
    await shell.trashItem(file);
  } catch (e) {
    if (fs.existsSync(file)) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }
  if (fs.existsSync(file)) return { ok: false, error: '文件仍存在，可能正被占用' };
  return { ok: true, removed: true };
}

/** 列出所有文档的进度（最近阅读优先）。 */
function listAllProgress() {
  const dir = getProgressDir();
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, records: [] };
    return { ok: false, error: (e && e.message) || String(e), records: [] };
  }
  for (const ent of entries) {
    if (!ent.isFile() || !/^[0-9a-f]{24}\.json$/i.test(ent.name)) continue;
    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(path.join(dir, ent.name), 'utf8'));
    } catch (_) {
      continue;
    }
    const rec = normalizeRecord(obj);
    if (!rec || !rec.updatedAt) continue;
    out.push(rec);
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { ok: true, records: out };
}

/** PDF 页码探测：复用 pdf-text.js 的阅读器状态读取（懒加载，避免测试环境副作用）。 */
async function progressPdfState(url, totalPages) {
  try {
    const st = await require('./pdf-text').readViewerState(url, Number(totalPages) || 0);
    return { ok: true, page: Number(st && st.page) || 0, total: Number(st && st.total) || 0 };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), page: 0, total: 0 };
  }
}

function setupReadingProgress() {
  ipcMain.handle('mb-progress-get', (_e, docKey) => getProgress(docKey));
  ipcMain.handle('mb-progress-save', (_e, payload) => saveProgress(payload));
  ipcMain.handle('mb-progress-clear', (_e, docKey) => clearProgress(docKey));
  ipcMain.handle('mb-progress-list', () => listAllProgress());
  ipcMain.handle('mb-progress-pdf-state', (_e, payload) => {
    const p = payload || {};
    return progressPdfState(p.url, p.totalPages);
  });
}

module.exports = {
  setupReadingProgress,
  getProgressDir,
  docKeyToFileName,
  docFilePath,
  normalizeRecord,
  getProgress,
  saveProgress,
  clearProgress,
  listAllProgress,
  progressPdfState,
  DIR_NAME,
  MAX_ADD_MS
};
