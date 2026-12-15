'use strict';
/**
 * PDF 正文提取（主进程）。
 *
 * 【为什么需要它】
 * Chromium 内置 PDF 阅读器把文字渲染在插件画布里，<webview> 的 DOM 中
 * 只有一个 <embed type="application/pdf">，innerText / textContent 都是空。
 * 所以智能体读本地 PDF 时只会得到「正文为空（DOM 205 字符……）」。
 *
 * 【怎么做】
 * 1) 用内置的 pdf.js（vendor/pdfjs，Apache-2.0）直接解析 PDF 文件，按页取文字；
 * 2) 「当前是第几页」由 Chromium PDF 阅读器给出：阅读器跑在独立的
 *    WebContents（chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/）里，
 *    其 window.viewer.pageNo_ 就是工具栏上「379 / 1384」那个数字，
 *    window.viewer.originalUrl 则标明它对应的是哪个 PDF。
 *
 * 解析只在需要时发生（模型每次调 read_current_page 时取一次），
 * 文档对象按「路径 + 修改时间」缓存，避免反复解析 50MB 级别的文件。
 */

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

const VENDOR_DIR = path.join(__dirname, 'vendor', 'pdfjs');
// Chromium PDF 阅读器扩展的 origin（内置，不可改）。
const PDF_VIEWER_ORIGIN = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';
const PAGE_TEXT_TIMEOUT_MS = 15000;
const VIEWER_STATE_TIMEOUT_MS = 3000;

let pdfjsPromise = null;
// path -> { doc, mtimeMs, size }
const docCache = new Map();

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.resolve().then(() => {
      // 绝对路径 require：打包后位于 app.asar 内，Electron 的 CJS 加载器支持 asar。
      return require(path.join(VENDOR_DIR, 'pdf.js'));
    }).catch((e) => {
      pdfjsPromise = null;
      throw e;
    });
  }
  return pdfjsPromise;
}

/** URL 是否看起来是 PDF（本地文件或远程 .pdf）。 */
function isPdfUrl(url) {
  const s = String(url || '').trim();
  if (!s) return false;
  const noQuery = s.split('#')[0].split('?')[0];
  return /\.pdf$/i.test(noQuery);
}

/** file:// URL → 本地路径；不是本地文件返回空串。 */
function localPathOf(url) {
  const s = String(url || '').trim();
  if (!/^file:\/\//i.test(s)) return '';
  try {
    return fileURLToPath(s);
  } catch (_) {
    return '';
  }
}

/** 归一化地址用于比较（忽略大小写、末尾斜杠、#片段）。 */
function sameUrl(a, b) {
  const norm = (s) => {
    const raw = String(s || '').trim();
    if (!raw) return '';
    try {
      const u = new URL(raw);
      u.hash = '';
      return u.origin + u.pathname.replace(/\/+$/, '') + u.search;
    } catch (_) {
      return raw.replace(/#.*$/, '').replace(/\/+$/, '');
    }
  };
  const x = norm(a);
  const y = norm(b);
  return !!x && !!y && x === y;
}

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
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(fs.readFileSync(filePath));
  const doc = await pdfjs.getDocument({
    data,
    // 只取文字，不需要字体与渲染相关资源
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false
  }).promise;
  docCache.set(filePath, { doc, mtimeMs: st.mtimeMs, size: st.size });
  return doc;
}

/**
 * 取指定页（1 起）的正文。
 * @returns {Promise<{ok:boolean, text?:string, page?:number, total?:number, error?:string}>}
 */
async function readPageText(filePath, pageNumber) {
  try {
    const doc = await openDoc(filePath);
    const total = doc.numPages;
    let page = Number(pageNumber) || 1;
    if (page < 1) page = 1;
    if (page > total) page = total;
    const pdfPage = await doc.getPage(page);
    const tc = await pdfPage.getTextContent();
    let text = '';
    for (const item of tc.items || []) {
      if (!item || typeof item.str !== 'string') continue;
      text += item.str;
      if (item.hasEOL) text += '\n';
    }
    return { ok: true, text: text.trim(), page, total };
  } catch (e) {
    const msg = (e && e.message) || String(e);
    // 加密 PDF：pdf.js 会要求口令
    if (/password/i.test(msg)) {
      return { ok: false, error: 'PDF 已加密，需要口令才能读取文字' };
    }
    return { ok: false, error: 'PDF 解析失败：' + msg };
  }
}

/**
 * 读取 Chromium PDF 阅读器当前停在第几页。
 *
 * 阅读器跑在独立 WebContents 里，这里在主进程里找到它并问它。
 * 找不到（阅读器还没就绪 / 地址对不上）时返回 0。
 */
/** 读出所有 PDF 阅读器扩展帧的当前页信息。 */
async function readViewerStates() {
  let webContents = null;
  try {
    // 延迟 require：单元测试里不需要 electron。
    webContents = require('electron').webContents;
  } catch (_) {
    return [];
  }
  let frames = [];
  try {
    frames = webContents.getAllWebContents();
  } catch (_) {
    return [];
  }
  const out = [];
  for (const wc of frames) {
    let url = '';
    try { url = String(wc.getURL() || ''); } catch (_) { continue; }
    if (url.indexOf(PDF_VIEWER_ORIGIN) !== 0) continue;
    let raw = '';
    try {
      raw = await Promise.race([
        wc.executeJavaScript(
          '(function(){var v=window.viewer; if(!v) return "";' +
          'return JSON.stringify({page: v.pageNo_, url: v.originalUrl || ""});})()'
        ),
        new Promise((resolve) => setTimeout(() => resolve(''), VIEWER_STATE_TIMEOUT_MS))
      ]);
    } catch (_) {
      out.push({ page: 0, url: '' });
      continue;
    }
    if (!raw) {
      out.push({ page: 0, url: '' });
      continue;
    }
    let st = null;
    try { st = JSON.parse(raw); } catch (_) { st = null; }
    out.push({ page: Number(st && st.page) || 0, url: String((st && st.url) || '') });
  }
  return out;
}

/**
 * 读取 Chromium PDF 阅读器当前停在第几页。
 *
 * 阅读器跑在独立 WebContents 里，这里在主进程里找到它并问它。
 * 找不到（阅读器还没就绪 / 地址对不上）时返回 0。
 */
async function readViewerPage(pdfUrl) {
  const st = await readViewerState(pdfUrl);
  return st.page;
}

/** 同 readViewerPage，但附带匹配来源与全部阅读器实例，便于诊断。 */
async function readViewerState(pdfUrl) {
  const states = await readViewerStates();
  const matched = states.find((s) => s.url && sameUrl(s.url, pdfUrl) && s.page > 0);
  if (matched) return { page: matched.page, source: 'url', states };
  // 只开着一个 PDF 时，退而使用唯一实例，避免因地址形态差异读不到页码。
  if (states.length === 1 && states[0].page > 0) {
    return { page: states[0].page, source: 'single', states };
  }
  return { page: 0, source: 'none', states };
}

/**
 * 取「当前 PDF 标签页正在显示的那一页」的正文。
 *
 * @param {string} url 当前标签页地址（应当是 PDF）
 * @returns {Promise<{ok:boolean, text?:string, page?:number, total?:number, error?:string, note?:string}>}
 */
async function readCurrentPageText(url) {
  const filePath = localPathOf(url);
  if (!filePath) {
    return { ok: false, error: '暂不支持远程 PDF 的正文读取（当前仅支持本地 PDF 文件）' };
  }
  // 阅读器可能要几秒才就绪，轮询一下再放弃。
  let state = { page: 0, source: 'none' };
  for (let i = 0; i < 12; i++) {
    state = await readViewerState(url);
    if (state.page > 0) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  const r = await readPageText(filePath, state.page || 1);
  if (!r.ok) return r;
  if (!state.page) {
    // 读不到当前页码时退回第 1 页，并如实说明，避免模型误以为是当前页。
    r.note = '未能读取阅读器当前页码，以下为第 1 页内容';
  } else if (state.source === 'single') {
    r.note = '未按地址匹配到 PDF 阅读器实例，已按当前唯一的阅读器实例读取页码';
  }
  return r;
}

module.exports = {
  isPdfUrl,
  localPathOf,
  sameUrl,
  readPageText,
  readViewerPage,
  readViewerState,
  readCurrentPageText
};
