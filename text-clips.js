'use strict';

/**
 * 文字收藏模块（Electron 主进程）。
 *
 * 职责：
 *  - 把网页里选中的文字以 JSON 文件形式保存到程序同级 TextClips/ 目录
 *  - 每条记录单文件，含原文、来源网址、页面标题、保存时间
 *  - 只读扫描列表 / 按需读取正文 / 在文件夹中定位 / 删除（移入回收站）
 *
 * 目录来源（与 saved-pages.js 同一约定）：
 *  - 打包版：<exe 所在目录>/TextClips
 *  - 开发版：<main.js 所在目录>/TextClips
 *  - MB_TEXT_CLIPS_DIR 环境变量可覆盖（供诊断/高级用法，默认不需要设置）
 *
 * 安全边界：
 *  - 文件名由主进程生成，绝不采用渲染进程传入的路径；净化标题中的非法字符
 *  - 写入目标始终是本模块生成的、位于 TextClips 目录内的路径
 *  - 文本长度上限，避免异常大内容占满磁盘
 *  - 读取/定位/删除只接受 TextClips 目录本身或其直接子 .json 文件
 *  - 删除一律走 shell.trashItem（回收站），绝不永久删除
 */

const { ipcMain, app, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const CLIPS_DIR_NAME = 'TextClips';
const MAX_TEXT_LEN = 200000; // 单条选中文字上限（字符）
const SCHEMA_VERSION = 1; // 文字收藏 JSON 格式版本（后续字段迁移按此兼容判断）

/** 文字收藏目录的权威来源。 */
function getTextClipsDir() {
  if (process.env.MB_TEXT_CLIPS_DIR) {
    return path.resolve(process.env.MB_TEXT_CLIPS_DIR);
  }
  const root = app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, CLIPS_DIR_NAME);
}

/** 把任意字符串净化成可作文件名的片段（去掉 Windows 非法字符/控制字符）。 */
function safeFilePart(s, maxLen) {
  let out = String(s == null ? '' : s)
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > (maxLen || 40)) out = out.slice(0, maxLen || 40);
  return out || 'clip';
}

/** 生成时间戳文件名：YYYYMMDD-HHmmss-<序号>-<标题片段>.json */
function clipFileName(title, now, seq) {
  const d = now || new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  return stamp + '-' + (seq || 0) + '-' + safeFilePart(title, 30) + '.json';
}

/**
 * 保存一条文字收藏。
 * @param {{text:string, url?:string, title?:string}} payload
 * @returns {{ok:boolean, file?:string, error?:string}}
 */
function saveTextClip(payload) {
  const raw = payload && typeof payload.text === 'string' ? payload.text : '';
  const text = raw.trim();
  if (!text) return { ok: false, error: '没有选中的文字' };
  if (text.length > MAX_TEXT_LEN) {
    return { ok: false, error: '选中文字过长（上限 ' + MAX_TEXT_LEN + ' 字）' };
  }

  const dir = getTextClipsDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, error: '无法创建文字收藏目录：' + ((e && e.message) || String(e)) };
  }

  const pageTitle = String((payload && payload.title) || '');
  const url = String((payload && payload.url) || '');
  const now = new Date();
  let file = path.join(dir, clipFileName(pageTitle || text.slice(0, 30), now, 0));
  // 同一秒内多次保存时加序号避重名
  for (let seq = 1; fs.existsSync(file); seq++) {
    file = path.join(dir, clipFileName(pageTitle || text.slice(0, 30), now, seq));
  }

  const record = {
    type: 'text-clip',
    schemaVersion: SCHEMA_VERSION,
    text,
    url,
    title: pageTitle,
    savedAt: now.toISOString()
  };
  try {
    fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
    return { ok: true, file };
  } catch (e) {
    return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
  }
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

/** 校验目标：只接受 TextClips 目录的直接子 .json 文件。 */
function resolveClipFile(targetPath, action) {
  if (typeof targetPath !== 'string' || !targetPath) {
    return { ok: false, error: '无效路径' };
  }
  const dir = path.resolve(getTextClipsDir());
  const target = path.resolve(targetPath);
  if (path.dirname(target) !== dir || !/\.json$/i.test(target)) {
    return { ok: false, error: '只允许' + (action || '操作') + '文字收藏目录中的 JSON 文件' };
  }
  try {
    if (!fs.statSync(target).isFile()) return { ok: false, error: '只允许操作文件' };
  } catch (_) {
    return { ok: false, error: '文件不存在或无法访问' };
  }
  return { ok: true, dir, target, name: path.basename(target) };
}

/**
 * 扫描 TextClips 目录，返回按修改时间倒序的列表。
 * 只返回预览（前 140 字），正文由 readTextClip 按需读取，避免一次 IPC 搬走全部长文本。
 */
function listTextClips() {
  const dir = getTextClipsDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, dir, files: [], error: '无法创建文字收藏目录：' + ((e && e.message) || String(e)) };
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return { ok: false, dir, files: [], error: (e && e.message) || String(e) };
  }

  const files = [];
  for (const ent of entries) {
    if (!ent.isFile() || !/\.json$/i.test(ent.name)) continue;
    const full = path.join(dir, ent.name);
    let st;
    try {
      st = fs.statSync(full);
    } catch (_) {
      continue; // 扫描过程中被删掉，跳过
    }
    if (st.size === 0) continue;
    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (_) {
      continue; // 损坏/非本模块生成的 JSON 不列入
    }
    if (!obj || typeof obj.text !== 'string') continue;
    const text = obj.text.replace(/\s+/g, ' ').trim();
    const savedAt = String(obj.savedAt || '');
    const parsed = Date.parse(savedAt);
    const stamp = Number.isNaN(parsed) ? st.mtimeMs : parsed;
    files.push({
      name: ent.name,
      path: full,
      preview: text.slice(0, 140) + (text.length > 140 ? '…' : ''),
      url: String(obj.url || ''),
      title: String(obj.title || ''),
      savedAt,
      size: st.size,
      mtime: st.mtimeMs,
      timeText: formatTime(stamp)
    });
  }
  // 用记录里的保存时间排序；无 savedAt 的旧文件退回 mtime
  files.sort((a, b) =>
    (Date.parse(b.savedAt || '') || b.mtime) - (Date.parse(a.savedAt || '') || a.mtime)
  );
  return { ok: true, dir, files };
}

/** 按需读取单条收藏的完整正文。 */
function readTextClip(filePath) {
  const r = resolveClipFile(filePath, '读取');
  if (!r.ok) return r;
  let obj;
  try {
    obj = JSON.parse(fs.readFileSync(r.target, 'utf8'));
  } catch (e) {
    return { ok: false, error: '文件损坏或不是有效的 JSON：' + ((e && e.message) || String(e)) };
  }
  if (!obj || typeof obj.text !== 'string') {
    return { ok: false, error: '不是文字收藏记录' };
  }
  return {
    ok: true,
    name: r.name,
    path: r.target,
    text: obj.text,
    url: String(obj.url || ''),
    title: String(obj.title || ''),
    savedAt: String(obj.savedAt || '')
  };
}

/** 在文件管理器中定位 JSON 文件，或直接打开 TextClips 目录。 */
function revealTextClip(filePath) {
  const dir = path.resolve(getTextClipsDir());
  const target = path.resolve(String(filePath || ''));
  if (target === dir) {
    try {
      shell.openPath(target);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }
  const r = resolveClipFile(filePath, '定位');
  if (!r.ok) return r;
  try {
    shell.showItemInFolder(r.target);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/** 把单条收藏移入系统回收站（可恢复），失败如实报错，不回退到永久删除。 */
async function deleteTextClip(filePath) {
  const r = resolveClipFile(filePath, '删除');
  if (!r.ok) return r;
  try {
    await shell.trashItem(r.target);
  } catch (e) {
    if (fs.existsSync(r.target)) {
      return { ok: false, name: r.name, error: (e && e.message) || String(e) };
    }
    // 文件已不在原路径即视为成功，避免 Shell 竞态误报
  }
  if (fs.existsSync(r.target)) {
    return { ok: false, name: r.name, error: '文件仍存在，可能正被占用' };
  }
  return { ok: true, name: r.name };
}

function setupTextClips() {
  ipcMain.handle('mb-text-clip-save', (_e, payload) => saveTextClip(payload));
  ipcMain.handle('mb-text-clip-list', () => listTextClips());
  ipcMain.handle('mb-text-clip-read', (_e, filePath) => readTextClip(filePath));
  ipcMain.handle('mb-text-clip-reveal', (_e, filePath) => revealTextClip(filePath));
  ipcMain.handle('mb-text-clip-delete', (_e, filePath) => deleteTextClip(filePath));
  // 文档标注（高亮/下划线/批注/书签）跟随文字收藏一起注册。
  // 聚在这里是为了不改动 main.js —— 工作树里该文件有他人进行中的改动。
  require('./annotations').setupAnnotations();
  require('./annotations-writeback').setupWriteback();
  // 阅读进度与续读同理，聚在这里注册，避免碰 main.js。
  require('./reading-progress').setupReadingProgress();
  // 全文视野索引同理，聚在这里注册。
  require('./book-index').setupBookIndex();
  // 全书 OCR 缓存（扫描书后台补文字层）同理，聚在这里注册。
  require('./book-ocr').setupBookOcr();
  // 跨文档库全文检索同理，聚在这里注册。
  require('./book-search-all').setupBookSearchAll();
  // 摘要缓存与增量索引同理，聚在这里注册。
  require('./book-summary').setupBookSummary();
  // 划词翻译/词典同理，聚在这里注册。
  require('./dictionary').setupDictionary();
  // 个人知识库（汇聚文字收藏 + 标注）同理，聚在这里注册。
  require('./knowledge-base').setupKnowledgeBase();
  // 站点专属功能（注册表存取 + 通用保存）同理，聚在这里注册，避免碰 main.js。
  require('./site-tools').setupSiteTools();
}

module.exports = {
  setupTextClips,
  saveTextClip,
  listTextClips,
  readTextClip,
  revealTextClip,
  deleteTextClip,
  resolveClipFile,
  getTextClipsDir,
  safeFilePart,
  clipFileName,
  formatTime,
  MAX_TEXT_LEN,
  SCHEMA_VERSION
};
