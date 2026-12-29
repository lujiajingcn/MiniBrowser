'use strict';

/**
 * 打印 / 导出 PDF（Electron 主进程）。
 *
 * 面向的是 <webview> 的 guest webContents：渲染层只传 webContentsId，
 * 具体用 print() 还是 printToPDF() 由这里决定，避免渲染层直接碰 Electron API。
 *
 * 导出走系统保存对话框（默认落在下载目录），不静默写盘——
 * 导出 PDF 会覆盖同名文件，必须让用户看见目标路径。
 */

const { ipcMain, webContents, dialog, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const settingsStore = require('./settings-store');

function wcOf(id) {
  const n = Number(id);
  if (!Number.isFinite(n)) return null;
  try { return webContents.fromId(n) || null; } catch (_) { return null; }
}

function safeFilePart(s, maxLen) {
  let out = String(s == null ? '' : s)
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > (maxLen || 60)) out = out.slice(0, maxLen || 60);
  return out || 'page';
}

function setupPagePrint() {
  // 打印：弹出系统打印对话框（silent:false），用户取消时如实回传原因。
  ipcMain.handle('mb-print-page', (event, webContentsId) => {
    const wc = wcOf(webContentsId);
    if (!wc || wc.isDestroyed()) return { ok: false, error: '页面不存在或已关闭' };
    return new Promise((resolve) => {
      try {
        wc.print({ silent: false, printBackground: true }, (success, reason) => {
          if (success) resolve({ ok: true });
          else resolve({ ok: false, error: String(reason || '打印已取消') });
        });
      } catch (e) {
        resolve({ ok: false, error: (e && e.message) || String(e) });
      }
    });
  });

  // 导出 PDF：先选路径，再 printToPDF 写盘。
  ipcMain.handle('mb-export-pdf', async (event, webContentsId, opts) => {
    const wc = wcOf(webContentsId);
    if (!wc || wc.isDestroyed()) return { ok: false, error: '页面不存在或已关闭' };
    const o = opts || {};
    const win = BrowserWindow.fromWebContents(event.sender);

    let dir = '';
    try { dir = settingsStore.getDownloadDir() || ''; } catch (_) { dir = ''; }
    let title = 'page';
    try { title = wc.getTitle() || 'page'; } catch (_) { /* ignore */ }
    const defaultPath = path.join(dir || '', safeFilePart(title, 60) + '.pdf');

    let picked;
    try {
      const dialogOpts = {
        title: '导出为 PDF',
        defaultPath: defaultPath,
        filters: [{ name: 'PDF 文档', extensions: ['pdf'] }]
      };
      picked = win ? await dialog.showSaveDialog(win, dialogOpts) : await dialog.showSaveDialog(dialogOpts);
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
    if (!picked || picked.canceled || !picked.filePath) return { ok: false, canceled: true };

    try {
      const data = await wc.printToPDF({
        printBackground: o.printBackground !== false,
        landscape: !!o.landscape,
        preferCSSPageSize: true
      });
      fs.writeFileSync(picked.filePath, data);
      return { ok: true, path: picked.filePath, bytes: data.length };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
}

module.exports = { setupPagePrint };
