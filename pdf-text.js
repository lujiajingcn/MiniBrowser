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
 *    a. 阅读器工具栏的页码框 <input id="pageSelector">（用户眼睛看到的那个数字，
 *       它在 shadow DOM 里，用 executeJavaScript 直接读，不碰调试器协议）；
 *    b. window.viewer.pageNo_；
 *    c. 标签地址里的 #page=N 片段；
 *    d. 都没有 → 不猜，如实说明「阅读器尚未就绪」，绝不冒充第 1 页。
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

/** 只取总页数（不取正文），用于「阅读器还没就绪」时也能说明文档规模。 */
async function readTotalPages(filePath) {
  try {
    const doc = await openDoc(filePath);
    return doc.numPages || 0;
  } catch (_) {
    return 0;
  }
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

/**
 * 在阅读器帧里问三件事：
 *   page   —— window.viewer.pageNo_
 *   tbPage —— 工具栏页码框（<input id="pageSelector">）里的数字，用户眼睛看到的那个
 *   total  —— 工具栏里的总页数
 *
 * 工具栏在 shadow DOM 里，所以要逐层找；全程只用 executeJavaScript，
 * 不碰调试器协议（给扩展帧 attach 调试器有把阅读器搞坏的风险）。
 */
const VIEWER_PROBE_JS = [
  '(function(){',
  'var v=window.viewer; if(!v) return "";',
  'function deep(root,pred,depth){',
  ' if(!root||depth>8) return null;',
  ' var all=root.querySelectorAll?root.querySelectorAll("*"):[];',
  ' for(var i=0;i<all.length;i++){ if(pred(all[i])) return all[i]; }',
  ' for(var j=0;j<all.length;j++){ if(all[j].shadowRoot){ var h=deep(all[j].shadowRoot,pred,depth+1); if(h) return h; } }',
  ' return null;',
  '}',
  'var host=document.getElementById("viewer")||document.querySelector("pdf-viewer");',
  'var root=host&&host.shadowRoot;',
  'var tb=0,total=0,hasTotal=false;',
  'try{',
  ' var sel=deep(root,function(e){',
  '  return e.id==="pageSelector"||(e.tagName==="INPUT"&&e.getAttribute&&e.getAttribute("aria-label")&&/页码|page/i.test(e.getAttribute("aria-label")));',
  ' },0);',
  ' if(sel) tb=parseInt(sel.value,10)||0;',
  '}catch(e){}',
  'try{',
  ' var len=deep(root,function(e){ return e.id==="pagelength"; },0);',
  ' if(len){ hasTotal=true; total=parseInt(String(len.textContent||"").trim(),10)||0; }',
  '}catch(e){}',
  'return JSON.stringify({page:Number(v.pageNo_)||0,tbPage:tb,total:total,hasTotal:hasTotal,url:v.originalUrl||""});',
  '})()'
].join('');

/** 问一个阅读器帧：当前页码 + 它对应的是哪个 PDF。 */
async function probeViewerFrame(frame) {
  try {
    const raw = await Promise.race([
      frame.executeJavaScript(VIEWER_PROBE_JS),
      new Promise((resolve) => setTimeout(() => resolve(''), VIEWER_STATE_TIMEOUT_MS))
    ]);
    if (!raw) return { page: 0, tbPage: 0, total: 0, hasTotal: false, url: '' };
    let st = null;
    try { st = JSON.parse(raw); } catch (_) { st = null; }
    return {
      page: Number(st && st.page) || 0,
      tbPage: Number(st && st.tbPage) || 0,
      total: Number(st && st.total) || 0,
      hasTotal: !!(st && st.hasTotal),
      url: String((st && st.url) || '')
    };
  } catch (e) {
    return { page: 0, tbPage: 0, total: 0, hasTotal: false, url: '', error: String((e && e.message) || e) };
  }
}

/**
 * 读取 Chromium PDF 阅读器当前停在第几页。
 *
 * 阅读器跑在独立 WebContents 里，这里在主进程里找到它并问它。
 * 找不到（阅读器还没就绪 / 地址对不上）时返回 0。
 */
async function readViewerPage(pdfUrl, expectTotal) {
  const st = await readViewerState(pdfUrl, expectTotal);
  return st.page;
}

/** 同 readViewerPage，但附带匹配来源与全部候选，便于诊断。 */
async function readViewerState(pdfUrl, expectTotal) {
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
      tbPage: info.tbPage,
      total: info.total,
      hasTotal: info.hasTotal,
      url: info.url,
      error: info.error || '',
      id,
      type,
      frameUrl: frameUrl.slice(0, 160)
    });
  }

  // 选定目标阅读器：优先按地址匹配，其次是唯一可用的那个
  let target = states.find((s) => s.url && sameUrl(s.url, pdfUrl));
  const matchedByUrl = !!target;
  if (!target) {
    const live = states.filter((s) => s.page > 0 || s.tbPage > 0);
    if (live.length === 1) target = live[0];
  }
  if (!target) return { page: 0, source: 'none', states };

  // 工具栏的总页数（pagelength）是「阅读器已就绪」的可靠信号：
  // 文档解析完之前它显示的是占位的 1，解析完才是真实总页数。
  // 用 pdf.js 解析出的真实页数做比对，才知道阅读器是不是真的读完了。
  if (target.hasTotal) {
    if (expectTotal > 0) {
      if (target.total < expectTotal) return { page: 0, source: 'loading', states };
    } else if (target.total <= 1) {
      return { page: 0, source: 'loading', states };
    }
  }
  // 就绪后：工具栏页码（用户眼睛看到的数字）优先，其次 pageNo_
  const page = target.tbPage > 0 ? target.tbPage : target.page;
  const source = target.tbPage > 0 ? 'toolbar' : (matchedByUrl ? 'url' : 'single');
  if (page > 0) return { page, source, states };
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
  // 真实总页数（pdf.js 解析，50MB 级文件也就几百毫秒），
  // 用来判断阅读器是不是已经把文档结构读完了。
  const expectTotal = await readTotalPages(filePath);
  // 阅读器可能要十几秒才建好（55MB 的 PDF 尤其慢），耐心轮询一下。
  let state = { page: 0, source: 'none', states: [] };
  for (let i = 0; i < 20; i++) {
    state = await readViewerState(url, expectTotal);
    if (state.page > 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  // 跳转（书签/地址片段）落定需要一点时间：再确认几轮，取稳定后的页码，
  // 避免读到「跳转前」的旧页码。
  if (state.page > 0) {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 800));
      const again = await readViewerState(url, expectTotal);
      if (again.page > 0 && again.page !== state.page) {
        state = again;
        continue;
      }
      if (again.page > 0) {
        state = again;
        break;
      }
    }
  }
  const fragPage = pageFromFragment(url);
  // 页码未知时不要假装是第 1 页：那是封面，读了也是白读，还会误导模型。
  if (!state.page && !fragPage) {
    const total = await readTotalPages(filePath);
    diagLog({ url, page: 0, total, source: state.source, states: state.states, note: 'reader-not-ready' });
    return {
      ok: true,
      text: '',
      page: 0,
      total,
      pageUnknown: true,
      pageError: 'PDF 阅读器尚未就绪（文件可能仍在加载），读不到当前页文字；请等 PDF 加载完成后重试',
      note: 'PDF 阅读器尚未就绪，未能读到当前页码'
    };
  }
  const page = state.page || fragPage;
  const r = await readPageText(filePath, page);
  if (!r.ok) {
    diagLog({ url, page, source: state.source, states: state.states, error: r.error });
    return r;
  }
  if (!state.page) {
    r.note = '未能从阅读器读到当前页码，按地址片段定位到第 ' + fragPage + ' 页';
  } else if (state.source === 'single') {
    r.note = '未按地址匹配到 PDF 阅读器实例，已按当前唯一的阅读器实例读取页码';
  }
  if (!r.text) {
    r.emptyReason = '第 ' + page + ' 页没有可提取的文字（可能是图片页）';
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
  readTotalPages,
  readViewerPage,
  readViewerState,
  readCurrentPageText
};
