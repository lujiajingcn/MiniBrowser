'use strict';

/**
 * 用户数据文件存储（Electron 主进程）。
 *
 * 把过去放在渲染进程 localStorage 里的用户数据迁到 userData 下的普通 JSON 文件：
 *   - bookmarks.json    收藏夹树（localStorage 旧键 mb_bookmarks）
 *   - history.json      浏览历史（旧键 mb_history）
 *   - ui-settings.json  界面设置（旧键 mb_settings：主题/主页/搜索引擎/缩放记忆等）
 *
 * 为什么不放程序目录：打包安装版通常装在 Program Files 等只读位置；
 * userData 是 Windows 用户可写的应用数据目录，且与 Chromium 配置隔离、便于备份。
 * 下载目录等主进程设置仍在 settings.json（settings-store.js），互不覆盖。
 *
 * 安全/健壮性：
 *   - 只接受白名单名称，渲染层不能指定任意路径
 *   - 写入前限制大小，临时文件 + rename 原子替换
 *   - 文件损坏时改名为 .corrupt-<时间戳>.json 再返回空数据，保留现场不静默丢数据
 *   - 首次迁移由渲染层完成：读到文件为空时使用旧 localStorage 值并写文件，成功后删旧键
 */

const { ipcMain, app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const STORE_FILES = {
  bookmarks: 'bookmarks.json',
  history: 'history.json',
  uiSettings: 'ui-settings.json'
};

const MAX_BYTES = {
  bookmarks: 8 * 1024 * 1024,
  history: 8 * 1024 * 1024,
  uiSettings: 2 * 1024 * 1024
};

function getStoreDir() {
  if (process.env.MB_USER_STORE_DIR) return path.resolve(process.env.MB_USER_STORE_DIR);
  return app.getPath('userData');
}

function storeNameValid(name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(STORE_FILES, name);
}

function storeFilePath(name) {
  if (!storeNameValid(name)) return null;
  return path.join(getStoreDir(), STORE_FILES[name]);
}

/** 读取一个存储文件：{ ok, exists, data, error? }。 */
function readStore(name) {
  if (!storeNameValid(name)) return { ok: false, exists: false, data: null, error: '不支持的数据类型' };
  const file = storeFilePath(name);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, exists: false, data: null };
    return { ok: false, exists: false, data: null, error: '读取失败：' + ((e && e.message) || String(e)) };
  }
  try {
    return { ok: true, exists: true, data: JSON.parse(raw) };
  } catch (e) {
    // 保留损坏文件现场，避免下一次写入直接覆盖用户数据
    try {
      const backup = file + '.corrupt-' + Date.now();
      fs.renameSync(file, backup);
    } catch (_) { /* 改名失败也继续返回空数据 */ }
    return { ok: false, exists: true, data: null, error: '文件损坏，已另存备份：' + ((e && e.message) || String(e)) };
  }
}

/** 写入一个存储文件（原子替换）；data 必须是可 JSON 序列化的值。 */
function writeStore(name, data) {
  if (!storeNameValid(name)) return { ok: false, error: '不支持的数据类型' };
  let text;
  try {
    text = JSON.stringify(data);
  } catch (e) {
    return { ok: false, error: '数据无法序列化：' + ((e && e.message) || String(e)) };
  }
  if (typeof text !== 'string') return { ok: false, error: '数据无法序列化' };
  const bytes = Buffer.byteLength(text, 'utf8');
  const limit = MAX_BYTES[name] || 4 * 1024 * 1024;
  if (bytes > limit) {
    return { ok: false, error: '数据超过大小上限（' + Math.round(limit / 1048576) + ' MB）' };
  }
  const file = storeFilePath(name);
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, bytes };
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) };
  }
}

function removeStore(name) {
  if (!storeNameValid(name)) return { ok: false, error: '不支持的数据类型' };
  const file = storeFilePath(name);
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: '删除失败：' + ((e && e.message) || String(e)) };
  }
}

/**
 * 界面设置 / 书签被改写后，广播给其它窗口刷新内存缓存（避免旧值写回覆盖）。
 * bookmarks 也广播：主进程侧的智能体书签工具写入后，渲染层必须重新读盘同步收藏夹树；
 * 其余数据集不广播，避免无谓的跨窗口刷新。
 */
function notifyStoreChanged(name, senderWc) {
  if (name !== 'uiSettings' && name !== 'bookmarks') return;
  try {
    const { BrowserWindow } = require('electron');
    if (!BrowserWindow || typeof BrowserWindow.getAllWindows !== 'function') return;
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w || w.isDestroyed() || !w.webContents || w.webContents.isDestroyed()) continue;
      if (senderWc && w.webContents.id === senderWc.id) continue;
      try { w.webContents.send('mb-user-store-changed', { name }); } catch (_) { /* ignore */ }
    }
  } catch (_) { /* 单测等非窗口环境忽略 */ }
}

function setupUserStoreIpc() {
  // 同步通道供渲染层启动时读取（主题需在首帧前套用）、beforeunload 时落盘。
  ipcMain.on('mb-user-store-get-sync', (event, name) => {
    event.returnValue = readStore(name);
  });
  ipcMain.on('mb-user-store-set-sync', (event, name, data) => {
    const r = writeStore(name, data);
    if (r && r.ok) notifyStoreChanged(name, event.sender);
    event.returnValue = r;
  });
  ipcMain.on('mb-user-store-remove-sync', (event, name) => {
    const r = removeStore(name);
    if (r && r.ok) notifyStoreChanged(name, event.sender);
    event.returnValue = r;
  });
  ipcMain.handle('mb-user-store-get', (_e, name) => readStore(name));
  ipcMain.handle('mb-user-store-set', (e, name, data) => {
    const r = writeStore(name, data);
    if (r && r.ok) notifyStoreChanged(name, e.sender);
    return r;
  });
  ipcMain.handle('mb-user-store-remove', (e, name) => {
    const r = removeStore(name);
    if (r && r.ok) notifyStoreChanged(name, e.sender);
    return r;
  });
}

module.exports = {
  setupUserStoreIpc,
  getStoreDir,
  storeFilePath,
  readStore,
  writeStore,
  removeStore,
  notifyStoreChanged,
  STORE_FILES,
  MAX_BYTES
};
