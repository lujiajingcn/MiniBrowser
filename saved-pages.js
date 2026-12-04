'use strict';

/**
 * 「已保存页面」扫描模块（Electron 主进程）。
 *
 * 职责：
 *  - 统一管理「存档目录」：程序同级目录下的 SavedPages 文件夹，与「下载目录」设置完全解耦
 *  - 只读扫描该目录里的 .mhtml / .html 存档（首次访问时按需建目录）
 *  - 从存档文件头提取原始页面地址（便于用户辨认）
 *  - 提供「在文件夹中定位」操作（调用系统文件管理器，不改动文件）
 *  - 提供「删除」操作：仅移入系统回收站（可恢复），绝不永久删除
 *
 * 目录来源（getSavedPagesDir，写入与扫描共用同一份）：
 *  - 打包版：<exe 所在目录>/SavedPages
 *  - 开发版：<main.js 所在目录>/SavedPages（未打包时 exe 是 electron.exe，不能取它）
 *  - MB_SAVED_PAGES_DIR 环境变量可覆盖（供诊断/高级用法，默认不需要设置）
 *
 * 安全边界：
 *  - 扫描/定位/删除都只接受存档目录这一层里的直接子文件，拒绝上级目录、子目录及任意路径
 *  - 删除额外限定扩展名为 .html / .mhtml，且只连带同名 _files/ 资源目录
 *  - 删除一律走 shell.trashItem（回收站），失败时如实报错，不回退到永久删除
 */

const { ipcMain, app, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const SAVED_DIR_NAME = 'SavedPages';

/** 存档目录的权威来源：save-page.js（写入）与 listSavedPages（读取）共用。 */
function getSavedPagesDir() {
  if (process.env.MB_SAVED_PAGES_DIR) {
    return path.resolve(process.env.MB_SAVED_PAGES_DIR);
  }
  const root = app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
  return path.join(root, SAVED_DIR_NAME);
}

/**
 * 判断 file:// URL 是否指向存档目录（本身或其子路径）。
 * URL 的 pathname 在 Windows 上是 "/E:/dir/..."，且中文/空格经过百分号编码，需先解码。
 */
function isSavedPageUrl(url) {
  if (typeof url !== 'string' || !/^file:/i.test(url)) return false;
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(url).pathname);
  } catch (_) {
    return false;
  }
  if (/^\/[A-Za-z]:/.test(pathname)) pathname = pathname.slice(1); // /E:/... → E:/...
  let target;
  try {
    target = path.resolve(pathname.split('/').join(path.sep));
  } catch (_) {
    return false;
  }
  const dir = path.resolve(getSavedPagesDir());
  return target === dir || target.startsWith(dir + path.sep);
}

/**
 * 存档页按静态快照呈现：关闭页面 JS。
 *
 * 原因：HTMLComplete 存档会连同原站点脚本一起保存，从 file:// 打开时这些脚本
 * 常把当前 URL 反复重载（实测知乎存档 8 秒内 18 次导航、0 次成功 finish-load）。
 * 正文与样式来自快照本身，禁用 JS 后仍完整呈现。
 *
 * 在 will-attach-webview 阶段调用，覆盖面板打开 / 标签恢复 / 地址栏输入所有路径。
 */
function applySavedPagePolicy(webPreferences, params) {
  if (isSavedPageUrl(params && params.src)) {
    webPreferences.javascript = false;
  }
}

/** 确保存档目录存在；返回 {dir, error}。失败原因交给调用方展示。 */
function ensureSavedPagesDir() {
  const dir = getSavedPagesDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    return { dir, error: '' };
  } catch (e) {
    return { dir, error: (e && e.message) || String(e) };
  }
}

/** 读取文件头，提取存档时记录的原始页面 URL。只读前 8 KB，不整文件加载。 */
function extractSourceUrl(filePath, ext) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.slice(0, n).toString('utf8');

    if (ext === '.mhtml') {
      // Electron 的 MHTML 存档头部：Snapshot-Content-Location: https://...
      const m = head.match(/^Snapshot-Content-Location:\s*(\S+)/im);
      return m ? m[1] : '';
    }
    // HTMLComplete：<!-- saved from url=(0152)https://... -->
    const m = head.match(/<!--\s*saved from url=\(\d+\)\s*(\S+?)\s*-->/i);
    return m ? m[1] : '';
  } catch (_) {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    }
  }
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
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

/**
 * 扫描存档目录，返回按修改时间倒序的存档列表。
 * @returns {{ok:boolean, dir:string, files:Array, error?:string}}
 */
function listSavedPages() {
  const ensured = ensureSavedPagesDir();
  const dir = ensured.dir;
  if (ensured.error) {
    return { ok: false, dir, files: [], error: '无法创建存档目录：' + ensured.error };
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return { ok: false, dir, files: [], error: (e && e.message) || String(e) };
  }

  const files = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (ext !== '.mhtml' && ext !== '.html') continue;

    const full = path.join(dir, ent.name);
    let st;
    try {
      st = fs.statSync(full);
    } catch (_) {
      continue; // 扫描过程中被删掉的文件，直接跳过
    }
    if (st.size === 0) continue; // uniquePath 预留失败后留下的空占位文件，不是存档

    // HTMLComplete 会同时生成 <标题>_files/ 资源目录，用它标注类型
    const isComplete =
      ext === '.html' &&
      fs.existsSync(path.join(dir, ent.name.replace(/\.html$/i, '_files')));

    files.push({
      name: ent.name,
      path: full,
      type: ext === '.mhtml' ? 'mhtml' : isComplete ? 'html-complete' : 'html',
      size: st.size,
      sizeText: formatSize(st.size),
      mtime: st.mtimeMs,
      timeText: formatTime(st.mtimeMs),
      sourceUrl: extractSourceUrl(full, ext)
    });
  }

  files.sort((a, b) => b.mtime - a.mtime);
  return { ok: true, dir, files };
}

/**
 * 校验删除目标：只接受存档目录的直接子文件，且必须是 .html / .mhtml。
 * 同时算出 HTMLComplete 的同名 _files/ 资源目录（存在才返回）。
 */
function resolveDeletableSavedPage(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) {
    return { ok: false, error: '无效路径' };
  }
  const dir = path.resolve(getSavedPagesDir());
  const target = path.resolve(targetPath);
  // 只接受直接子文件：拒绝目录本身、上级目录、子目录里的文件及任意路径
  if (path.dirname(target) !== dir) {
    return { ok: false, error: '只允许删除存档目录中的页面文件' };
  }
  const ext = path.extname(target).toLowerCase();
  if (ext !== '.html' && ext !== '.mhtml') {
    return { ok: false, error: '只允许删除 .html / .mhtml 存档' };
  }
  try {
    if (!fs.statSync(target).isFile()) return { ok: false, error: '只允许删除文件' };
  } catch (_) {
    return { ok: false, error: '文件不存在或无法访问' };
  }
  let resourceDir = '';
  if (ext === '.html') {
    const candidate = path.join(dir, path.basename(target).replace(/\.html$/i, '_files'));
    try {
      if (fs.statSync(candidate).isDirectory()) resourceDir = candidate;
    } catch (_) { /* 没有资源目录是正常的 */ }
  }
  return { ok: true, target, resourceDir, name: path.basename(target) };
}

/**
 * 把存档移入系统回收站（可恢复），HTMLComplete 的同名 _files/ 一并处理。
 * 任何失败都如实返回，绝不回退到 fs.unlink / rm 等永久删除。
 */
async function deleteSavedPage(targetPath) {
  const r = resolveDeletableSavedPage(targetPath);
  if (!r.ok) return { ok: false, error: r.error };

  const warnings = [];
  // Windows Shell 把 <页>.html 与同名 <页>_files/ 视作一组：实测 trash 其中任一个，
  // 另一个也会一起进回收站（随后再 trash 会报 "Failed to parse path"）。
  // 因此先 trash 主文件，再检查资源目录是否仍在；成功与否以「原路径是否已消失」为准，
  // 不能只看 Promise 是否 reject，否则整页已删却误报失败。
  try {
    await shell.trashItem(r.target);
  } catch (e) {
    if (fs.existsSync(r.target)) {
      return { ok: false, name: r.name, error: '页面文件：' + ((e && e.message) || String(e)) };
    }
    warnings.push('页面文件：' + ((e && e.message) || String(e)));
  }
  if (r.resourceDir && fs.existsSync(r.resourceDir)) {
    try {
      await shell.trashItem(r.resourceDir);
    } catch (e) {
      if (fs.existsSync(r.resourceDir)) {
        warnings.push('资源目录：' + ((e && e.message) || String(e)));
      }
    }
  }

  const gone = !fs.existsSync(r.target) && !(r.resourceDir && fs.existsSync(r.resourceDir));
  if (!gone && !warnings.length) warnings.push('文件仍存在，可能正被占用');
  return { ok: gone, name: r.name, error: warnings.join('；') };
}

function setupSavedPages() {
  ipcMain.handle('mb-saved-pages-list', () => listSavedPages());

  ipcMain.handle('mb-saved-pages-reveal', (_event, targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath) {
      return { ok: false, error: '无效路径' };
    }
    const dir = path.resolve(getSavedPagesDir());
    const target = path.resolve(targetPath);
    // 允许两种目标：存档目录本身（打开目录），或它的直接子文件（定位并选中）。
    // 拒绝上级目录、子目录及任意路径，避免渲染进程借桥接探查别处文件系统。
    const isDir = target === dir;
    const isDirectChild = path.dirname(target) === dir;
    if (!isDir && !isDirectChild) {
      return { ok: false, error: '只允许打开存档目录中的文件' };
    }
    try {
      if (isDir) shell.openPath(target);
      else shell.showItemInFolder(target);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  ipcMain.handle('mb-saved-pages-delete', (_event, targetPath) => deleteSavedPage(targetPath));
}

module.exports = {
  setupSavedPages,
  listSavedPages,
  deleteSavedPage,
  resolveDeletableSavedPage,
  getSavedPagesDir,
  ensureSavedPagesDir,
  isSavedPageUrl,
  applySavedPagePolicy,
  extractSourceUrl,
  formatSize,
  formatTime
};
