'use strict';

/**
 * PDF 朗读·宿主 OCR 兜底 IPC（主进程）。
 *
 * 【链路】vendor 阅读器（guest）碰到无文本层的页（扫描件）→ 工具栏命令
 * speak_ocr 经 webview-preload 中继到 renderer.js → renderer 调
 * preload 的 pdfOcrPageText → 这里收到请求 → pdf-text.ocrPageText
 * （utility 子进程渲染 PNG + Windows OCR）→ 结果回给 renderer →
 * renderer 用 executeJavaScript 回注 guest 的 __mbPdfViewer.speakOcrResult。
 *
 * 【为什么放独立文件】pdf-text.js 是被 agent-core / book-index 等复用的
 * 纯逻辑+子进程模块，不宜绑 ipcMain；主进程侧所有 ipcMain.handle 都按
 * 功能拆文件（见 main.js 的 setup* 系列），本文件遵循同一惯例。
 * 新增主进程文件后记得同步 package.json 的 build.files 与 lint:pdf-speak。
 */

const fs = require('node:fs');

/** 本地路径是否像 PDF（防把任意路径喂给解析子进程）。 */
function looksLikePdfPath(p) {
  if (!p || typeof p !== 'string') return false;
  if (!/\.pdf$/i.test(p)) return false;
  return true;
}

/**
 * 注册 mb-pdf-ocr-page-text。
 * 请求：{ filePath: string, page: number }
 * 返回：{ ok, text?, error?, cached?, note? }
 */
function setupPdfSpeakIpc() {
  const { ipcMain } = require('electron');
  ipcMain.handle('mb-pdf-ocr-page-text', async (_e, payload) => {
    const p = payload || {};
    const filePath = String(p.filePath || '');
    const page = Math.floor(Number(p.page) || 0);
    if (!looksLikePdfPath(filePath)) {
      return { ok: false, error: '路径不是本地 PDF 文件' };
    }
    if (page < 1) {
      return { ok: false, error: '页码不合法' };
    }
    try {
      if (!fs.existsSync(filePath)) {
        return { ok: false, error: '文件不存在：' + filePath };
      }
    } catch (e) {
      return { ok: false, error: '文件状态检查失败：' + ((e && e.message) || e) };
    }
    try {
      const r = await require('./pdf-text').ocrPageText(filePath, page);
      if (r && r.ocr && r.text) {
        return { ok: true, text: r.text, cached: !!r.cached };
      }
      // ocr=false：渲染不可用 / OCR 不可用 / 识别失败——如实把原因带回去
      return { ok: false, error: (r && r.error) || 'OCR 未得到文本', note: (r && r.note) || '' };
    } catch (e) {
      return { ok: false, error: 'OCR 调用失败：' + ((e && e.message) || e) };
    }
  });
}

module.exports = { setupPdfSpeakIpc };
