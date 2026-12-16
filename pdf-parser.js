'use strict';
/**
 * PDF 解析子进程（Electron utility process）。
 *
 * 【为什么要单独一个进程】
 * 在主进程里用 pdf.js 解析大 PDF（50MB 级）会长时间占用主线程，
 * Chromium 的 PDF 阅读器会被判定无响应而销毁——用户正在看的那页 PDF
 * 会直接变成空白。实测：解析这份 55MB 的 PDF 会让阅读器帧立刻消失，
 * 而解析 2 页的小 PDF 则毫无影响。
 *
 * 所以这里把解析挪进独立进程：主进程只负责问「当前是第几页」，
 * 文字提取全部交给这个子进程做，互不干扰。
 *
 * 协议：
 *   父进程 postMessage { id, filePath, page: N }         → 子进程回 { id, ok, text, page, total }
 *   父进程 postMessage { id, filePath, pages: [a,b,c] }   → 子进程回 { id, ok, items:[{page,text}], total }
 *   父进程 postMessage { id, filePath, page: 0 }          → 子进程回 { id, ok, total }（只要总页数）
 *   父进程 postMessage { id, filePath, ocrPage: N }       → 子进程回 { id, ok, text, page, total,
 *                                                            renderedPng?:base64 }（空文本页顺带渲染成 PNG 供 OCR）
 *   出错时子进程回 { id, ok: false, error }。
 */

const fs = require('node:fs');
const path = require('node:path');

const pdfRender = require('./pdf-render.js');

const VENDOR_DIR = path.join(__dirname, 'vendor', 'pdfjs');

// 【关键坑】pdf.js 判断自己是不是在 Node 环境，用的是这行：
//   const isNodeJS = typeof process === "object" && process + "" === "[object process]"
//     && !process.versions.nw
//     && !(process.versions.electron && process.type && process.type !== "browser");
// 主进程的 process.type 是 "browser"，所以 isNodeJS 为 true；
// 但 utility 进程的 process.type 是 "utility" → isNodeJS 变成 false
// → pdf.js 以为自己在浏览器里，去找 GlobalWorkerOptions.workerSrc，找不到就抛
//   No "GlobalWorkerOptions.workerSrc" specified.
//
// 解法：先把 worker 代码挂到 globalThis.pdfjsWorker 上，pdf.js 会走
// 「同线程假 worker」这条路——不需要 workerSrc，也不需要 window/document。
globalThis.pdfjsWorker = require(path.join(VENDOR_DIR, 'pdf.worker.js'));

// 渲染图片页供 OCR 用：必须在 require pdf.js 之前把 DOM 类注入 globalThis，
// 否则 pdf.js 在 Node 下会去 require('canvas')（原生模块，打包麻烦）。
// pdf-render 不可用时 patch 是空操作，文本提取照常工作。
pdfRender.patchPdfjsGlobals();

const pdfjs = require(path.join(VENDOR_DIR, 'pdf.js'));

// 同线程假 worker：别让 pdf.js 再去找真正的 Worker（顺带省掉一句警告）。
if (pdfjs.PDFWorkerUtil) pdfjs.PDFWorkerUtil.isWorkerDisabled = true;

// filePath -> { doc, mtimeMs, size }，文档对象缓存住，避免反复解析大文件。
const docCache = new Map();

async function openDoc(filePath) {
  let st = null;
  try {
    st = fs.statSync(filePath);
  } catch (_) {
    throw new Error('无法访问 PDF 文件：' + filePath);
  }
  const hit = docCache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.doc;
  if (hit) {
    try { hit.doc.destroy(); } catch (_) { /* ignore */ }
    docCache.delete(filePath);
  }
  const data = new Uint8Array(fs.readFileSync(filePath));
  const doc = await pdfjs.getDocument(Object.assign({
    data,
    // 只取文字，不需要字体与渲染相关资源
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false
  }, pdfRender.documentOptions())).promise;
  docCache.set(filePath, { doc, mtimeMs: st.mtimeMs, size: st.size });
  return doc;
}

/** 取一页的文字。 */
async function textOfPage(doc, page) {
  const total = doc.numPages;
  let p = Number(page) || 1;
  if (p < 1) p = 1;
  if (p > total) p = total;
  const pdfPage = await doc.getPage(p);
  const tc = await pdfPage.getTextContent();
  let text = '';
  for (const item of tc.items || []) {
    if (!item || typeof item.str !== 'string') continue;
    text += item.str;
    if (item.hasEOL) text += '\n';
  }
  return { page: p, text: text.trim() };
}

/**
 * 处理父进程的一个请求。
 *   { filePath, page: N }        -> { ok, text, page, total }
 *   { filePath, pages: [a,b,c] } -> { ok, items: [{page,text}], total }
 *   { filePath, page: 0 }        -> { ok, total }（只要总页数）
 */
async function extract(msg) {
  const doc = await openDoc(msg.filePath);
  const total = doc.numPages;
  if (Array.isArray(msg.pages) && msg.pages.length) {
    const items = [];
    for (const p of msg.pages) {
      try {
        items.push(await textOfPage(doc, p));
      } catch (_) {
        /* 单页取不到就跳过，不影响其它页 */
      }
    }
    return { ok: true, total, items };
  }
  if (!msg.page && !msg.ocrPage) return { ok: true, total };

  // OCR 兜底请求：只有文本为空（扫描版 / 图片页 / 轮廓字）时才渲染成 PNG。
  // 渲染留在子进程，主进程只拿到 PNG 字节去调系统 OCR。
  if (msg.ocrPage) {
    const one = await textOfPage(doc, msg.ocrPage);
    const out = { ok: true, text: one.text, page: one.page, total };
    if (!one.text && pdfRender.available()) {
      try {
        const r = await pdfRender.renderPagePng(pdfjs, doc, one.page, { scale: msg.ocrScale });
        out.renderedPng = r.png.toString('base64');
        out.renderSize = { width: r.width, height: r.height };
      } catch (renderErr) {
        out.renderError = String((renderErr && renderErr.message) || renderErr);
      }
    }
    if (!one.text && !pdfRender.available()) {
      out.renderError = 'PDF 渲染不可用：' + pdfRender.unavailableReason();
    }
    return out;
  }

  const one = await textOfPage(doc, msg.page);
  return { ok: true, text: one.text, page: one.page, total };
}

const parentPort = process.parentPort;
if (!parentPort) {
  throw new Error('pdf-parser.js 只能作为 Electron utility process 运行');
}

parentPort.on('message', async (e) => {
  const msg = (e && e.data) || {};
  const id = msg.id;
  try {
    const r = await extract(msg);
    parentPort.postMessage(Object.assign({ id }, r));
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
});
