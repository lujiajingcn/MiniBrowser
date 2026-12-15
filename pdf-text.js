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
 * 2) 「当前是第几页」按以下顺序取，第一个能用就用：
 *    a. Chromium PDF 阅读器扩展帧里的 window.viewer.pageNo_（工具栏页码）；
 *    b. 阅读器工具栏「页码」输入框的无障碍值（用户眼睛看到的那个数字）；
 *    c. 标签地址里的 #page=N 片段；
 *    d. 都没有 → 退回第 1 页，并在结果里如实说明，绝不冒充当前页。
 *
 * 阅读器跑在独立的 WebContents（chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/）里。
 * 解析只在需要时发生（模型每次调 read_current_page 时取一次），
 * 文档对象按「路径 + 修改时间 + 大小」缓存，避免反复解析 50MB 级别的文件。
 *
 * 读不到页码等异常会写进 userData/pdf-read.log，便于事后定位。
 */

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

const VENDOR_DIR = path.join(__dirname, 'vendor', 'pdfjs');
// Chromium PDF 阅读器扩展的 origin（内置，不可改）。
const PDF_VIEWER_ORIGIN = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';
const PAGE_TEXT_TIMEOUT_MS = 15000;
const VIEWER_STATE_TIMEOUT_MS = 3000;
const AX_TIMEOUT_MS = 8000;
const LOG_MAX_BYTES = 256 * 1024;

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

/** 地址里的 #page=N 片段。 */
function pageFromFragment(url) {
  const m = /[#&]page=(\d+)/i.exec(String(url || ''));
  return m ? Number(m[1]) || 0 : 0;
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

/** 诊断日志：写进 userData/pdf-read.log，便于事后定位读不到页码的原因。 */
function diagLog(obj) {
  try {
    const electron = require('electron');
    const dir = electron.app.getPath('userData');
    const file = path.join(dir, 'pdf-read.log');
    let line;
    try {
      line = JSON.stringify(Object.assign({ at: new Date().toISOString() }, obj)) + '\n';
    } catch (_) {
      line = JSON.stringify({ at: new Date().toISOString(), note: 'unserializable' }) + '\n';
    }
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.writeFileSync(file, '');
    } catch (_) { /* 文件不存在时忽略 */ }
    fs.appendFileSync(file, line);
  } catch (_) {
    /* 日志失败不影响主流程 */
  }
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

/** 取 electron.webContents（单元测试里没有 electron，返回 null）。 */
function electronWebContents() {
  try {
    return require('electron').webContents;
  } catch (_) {
    return null;
  }
}

/**
 * 找出候选的 PDF 阅读器帧。
 *
 * 不能只看地址：帧刚创建时 getURL() 可能还是空的，会被漏掉；
 * 因此同时把类型为 remote（扩展页）的一并纳入候选。
 */
function findViewerFrames() {
  const webContents = electronWebContents();
  if (!webContents) return [];
  let list = [];
  try {
    list = webContents.getAllWebContents();
  } catch (_) {
    return [];
  }
  const out = [];
  for (const wc of list) {
    let url = '';
    let type = '';
    try { url = String(wc.getURL() || ''); } catch (_) { /* ignore */ }
    try { type = String(wc.getType() || ''); } catch (_) { /* ignore */ }
    if (url.indexOf(PDF_VIEWER_ORIGIN) === 0 || type === 'remote') out.push(wc);
  }
  return out;
}

const VIEWER_PROBE_JS =
  '(function(){var v=window.viewer; if(!v) return "";' +
  'return JSON.stringify({page: v.pageNo_, url: v.originalUrl || ""});})()';

/** 问一个阅读器帧：当前页码 + 它对应的是哪个 PDF。 */
async function probeViewerFrame(frame) {
  try {
    const raw = await Promise.race([
      frame.executeJavaScript(VIEWER_PROBE_JS),
      new Promise((resolve) => setTimeout(() => resolve(''), VIEWER_STATE_TIMEOUT_MS))
    ]);
    if (!raw) return { page: 0, url: '' };
    let st = null;
    try { st = JSON.parse(raw); } catch (_) { st = null; }
    return { page: Number(st && st.page) || 0, url: String((st && st.url) || '') };
  } catch (e) {
    return { page: 0, url: '', error: String((e && e.message) || e) };
  }
}

/**
 * 用无障碍树读工具栏「页码」输入框的值。
 *
 * 工具栏上的页码就是用户眼睛看到的那个数字，
 * 比 window.viewer.pageNo_ 更接近「当前可见页」。
 */
async function readAxPage(frame) {
  let attached = false;
  try {
    frame.debugger.attach('1.3');
    attached = true;
  } catch (_) {
    // 可能已被附加过；先断开再试一次
    try { frame.debugger.detach(); } catch (_) { /* ignore */ }
    try {
      frame.debugger.attach('1.3');
      attached = true;
    } catch (e) {
      return { page: 0, error: String((e && e.message) || e) };
    }
  }
  try {
    const tree = await Promise.race([
      frame.debugger.sendCommand('Accessibility.getFullAXTree'),
      new Promise((resolve) => setTimeout(() => resolve(null), AX_TIMEOUT_MS))
    ]);
    const nodes = (tree && tree.nodes) || [];
    let hit = 0;
    // 首选：名字里带「页码 / page」的输入框
    for (const n of nodes) {
      const role = String((n.role && (n.role.value || n.role)) || '');
      if (role !== 'textbox') continue;
      const name = String((n.name && n.name.value) || '');
      const value = String((n.value && n.value.value) || '').trim();
      if (!value || !/^\d+$/.test(value)) continue;
      if (/页码|page/i.test(name)) { hit = Number(value); break; }
    }
    // 兜底：页码框后面紧跟着「/」分隔符
    if (!hit) {
      for (let i = 0; i < nodes.length && !hit; i++) {
        const n = nodes[i];
        const role = String((n.role && (n.role.value || n.role)) || '');
        if (role !== 'textbox') continue;
        const value = String((n.value && n.value.value) || '').trim();
        if (!/^\d+$/.test(value)) continue;
        for (let j = i + 1; j < Math.min(i + 4, nodes.length); j++) {
          const m = nodes[j];
          const mrole = String((m.role && (m.role.value || m.role)) || '');
          const mname = String((m.name && m.name.value) || '');
          if (mrole === 'StaticText' && mname.trim() === '/') { hit = Number(value); break; }
        }
      }
    }
    return { page: hit };
  } catch (e) {
    return { page: 0, error: String((e && e.message) || e) };
  } finally {
    if (attached) {
      try { frame.debugger.detach(); } catch (_) { /* ignore */ }
    }
  }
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

/** 同 readViewerPage，但附带匹配来源与全部候选，便于诊断。 */
async function readViewerState(pdfUrl) {
  const frames = findViewerFrames();
  const states = [];
  for (const f of frames) {
    const info = await probeViewerFrame(f);
    let id = 0;
    let type = '';
    let frameUrl = '';
    try { id = f.id; } catch (_) { /* ignore */ }
    try { type = String(f.getType() || ''); } catch (_) { /* ignore */ }
    try { frameUrl = String(f.getURL() || ''); } catch (_) { /* ignore */ }
    states.push({
      page: info.page,
      url: info.url,
      error: info.error || '',
      id,
      type,
      frameUrl: frameUrl.slice(0, 160)
    });
  }
  const byId = (id) => frames.find((f) => {
    try { return f.id === id; } catch (_) { return false; }
  });

  // 选定目标阅读器：优先按地址匹配，其次是唯一可用的那个
  let target = states.find((s) => s.url && sameUrl(s.url, pdfUrl));
  let matchedByUrl = !!target;
  if (!target) {
    const live = states.filter((s) => s.page > 0);
    if (live.length === 1) target = live[0];
  }
  // 工具栏上的页码就是用户眼睛看到的那个数字，比 pageNo_ 更权威
  // （书签跳转、缩放、重排时 pageNo_ 可能来不及更新或读不到）。
  if (target) {
    const frame = byId(target.id);
    if (frame) {
      const ax = await readAxPage(frame);
      if (ax.page > 0) return { page: ax.page, source: 'ax', states, ax };
    }
  }
  // 工具栏读不到 → 退回 pageNo_
  if (target && target.page > 0) {
    return { page: target.page, source: matchedByUrl ? 'url' : 'single', states };
  }
  // 其余情况：逐个用工具栏再试一次
  for (const s of states) {
    const frame = byId(s.id);
    if (!frame) continue;
    const ax = await readAxPage(frame);
    if (ax.page > 0) return { page: ax.page, source: 'ax', states, ax };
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
  let state = { page: 0, source: 'none', states: [] };
  for (let i = 0; i < 12; i++) {
    state = await readViewerState(url);
    if (state.page > 0) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  const fragPage = pageFromFragment(url);
  const page = state.page || fragPage;
  const r = await readPageText(filePath, page || 1);
  if (!r.ok) {
    diagLog({ url, page, source: state.source, states: state.states, error: r.error });
    return r;
  }
  if (!state.page) {
    if (fragPage) {
      r.note = '未能从阅读器读到当前页码，按地址片段定位到第 ' + fragPage + ' 页';
    } else {
      r.note = '未能读取 PDF 阅读器当前页码（阅读器可能仍在加载或刚跳转），以下为第 1 页内容';
    }
  } else if (state.source === 'single') {
    r.note = '未按地址匹配到 PDF 阅读器实例，已按当前唯一的阅读器实例读取页码';
  }
  if (!r.text) {
    r.emptyReason = page
      ? ('第 ' + page + ' 页没有可提取的文字（可能是图片页）')
      : '该页没有可提取的文字';
  }
  diagLog({
    url,
    page: r.page,
    total: r.total,
    source: state.source,
    textLen: (r.text || '').length,
    states: state.states
  });
  return r;
}

module.exports = {
  isPdfUrl,
  localPathOf,
  sameUrl,
  pageFromFragment,
  readPageText,
  readViewerPage,
  readViewerState,
  readCurrentPageText
};
