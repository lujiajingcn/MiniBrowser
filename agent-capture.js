'use strict';

/**
 * 应用窗口截图（主进程）。
 *
 * 【为什么必须放在主进程】
 * 智能体的网页类工具（web_interact / read_current_page）跑在页面 guest 里，
 * guest 只能看到网页自身的 DOM：拿不到标签栏、地址栏，也拿不到宿主渲染进程里的
 * 智能体侧边栏；guest 里的 getDisplayMedia 也被宿主禁用（NotSupportedError）。
 * 宿主窗口的 webContents.capturePage() 截的是**整窗合成画面**：
 * 宿主 DOM（含智能体侧边栏）与 <webview> 的网页画面都在同一张位图里，
 * 因此「截取整个应用窗口」只能在主进程做。
 *
 * 产物落在智能体工作区的 screenshots/ 目录（PNG），同时返回
 * 工作区相对路径（对话里的产物入口用）与绝对路径（给模型如实转述给用户）。
 */

const fs = require('node:fs');
const path = require('node:path');

const SHOT_SUBDIR = 'screenshots';
const SHOT_PREFIX = 'minibrowser-';
// 单张截图的像素上限：超宽窗口 + 高缩放时别把内存吃穿
const MAX_PIXELS = 40e6;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 截图文件名：minibrowser-20261221-150433.png */
function shotName(date) {
  const d = date instanceof Date ? date : new Date();
  return SHOT_PREFIX +
    d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
    '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds()) +
    '.png';
}

/** 截图目录：<工作区>/screenshots */
function shotDir(workspaceRoot) {
  return path.join(String(workspaceRoot || ''), SHOT_SUBDIR);
}

/**
 * 工作区相对路径（正斜杠）；工作区为空、或文件不在工作区内时返回绝对路径。
 * 产物面板按「展示路径（相对工作区）」匹配条目，所以这里必须给相对路径。
 */
function relativeShotPath(workspaceRoot, file) {
  const abs = path.resolve(String(file || ''));
  const root = String(workspaceRoot || '').trim();
  if (!root) return abs;
  const rel = path.relative(path.resolve(root), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return abs;
  return rel.split(path.sep).join('/');
}

/**
 * 同名文件自动加后缀：xxx.png → xxx (1).png。
 * 用独占创建（'wx'）原子预留路径，避免同一秒连拍两张互相覆盖。
 *
 * 这里没有复用 downloads.js 的 uniquePath：那个模块依赖 electron，
 * 而本文件要能在纯 Node 单测里直接 require（下面的纯函数都要可测）。
 */
function uniqueFilePath(dir, filename) {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext) || 'screenshot';
  let n = 1;
  while (n < 1000) {
    const candidate = path.join(dir, base + (n === 1 ? '' : ' (' + n + ')') + ext);
    try {
      const fd = fs.openSync(candidate, 'wx');
      fs.closeSync(fd);
      return candidate;
    } catch (e) {
      if (e && e.code === 'EEXIST') {
        n += 1;
        continue;
      }
      return candidate;
    }
  }
  return path.join(dir, filename);
}

/**
 * 截取整个应用窗口并保存为 PNG。
 * @param {Electron.BrowserWindow} win 宿主窗口
 * @param {{workspaceRoot?: string}} [options]
 * @returns {Promise<{ok:boolean, path?:string, file?:string, width?:number,
 *                    height?:number, bytes?:number, note?:string, error?:string}>}
 */
async function captureAppWindow(win, options) {
  const opts = options || {};
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
    return { ok: false, error: '窗口已关闭，无法截图' };
  }
  const wc = win.webContents;
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
    return { ok: false, error: '窗口已关闭，无法截图' };
  }
  let image;
  try {
    image = await wc.capturePage();
  } catch (e) {
    return { ok: false, error: '截图失败：' + ((e && e.message) || String(e)) };
  }
  if (!image || typeof image.isEmpty !== 'function' || image.isEmpty()) {
    return { ok: false, error: '截图结果为空：窗口可能已最小化或隐藏，请先显示窗口再试' };
  }
  const size = image.getSize();
  if (!size || !size.width || !size.height) {
    return { ok: false, error: '截图尺寸异常（' + (size ? size.width + '×' + size.height : '未知') + '）' };
  }
  if (size.width * size.height > MAX_PIXELS) {
    return { ok: false, error: '窗口尺寸过大（' + size.width + '×' + size.height + '），已跳过截图' };
  }
  const png = image.toPNG();
  let file = '';
  try {
    const dir = shotDir(opts.workspaceRoot);
    fs.mkdirSync(dir, { recursive: true });
    file = uniqueFilePath(dir, shotName(new Date()));
    fs.writeFileSync(file, png);
  } catch (e) {
    return { ok: false, error: '保存截图失败：' + ((e && e.message) || String(e)) };
  }
  return {
    ok: true,
    path: relativeShotPath(opts.workspaceRoot, file),
    file: file,
    width: size.width,
    height: size.height,
    bytes: png.length,
    note: '已截取 MiniBrowser 应用窗口（标签栏、地址栏、网页内容与右侧智能体侧边栏），PNG 已保存：' + file
  };
}

/**
 * 把一段 PNG buffer（标签页/元素截图）保存到工作区 screenshots 目录。
 * 与 captureAppWindow 共用命名与去重逻辑；纯 Node，便于单测。
 */
function savePngBuffer(workspaceRoot, buffer, opts) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { ok: false, error: '图片数据为空' };
  const o = opts || {};
  let file = '';
  try {
    const dir = shotDir(workspaceRoot);
    fs.mkdirSync(dir, { recursive: true });
    file = uniqueFilePath(dir, o.name || shotName(new Date()));
    fs.writeFileSync(file, buffer);
  } catch (e) {
    return { ok: false, error: '保存截图失败：' + ((e && e.message) || String(e)) };
  }
  return {
    ok: true,
    path: relativeShotPath(workspaceRoot, file),
    file: file,
    bytes: buffer.length
  };
}

module.exports = {
  SHOT_SUBDIR,
  MAX_PIXELS,
  shotName,
  shotDir,
  relativeShotPath,
  uniqueFilePath,
  captureAppWindow,
  savePngBuffer
};
