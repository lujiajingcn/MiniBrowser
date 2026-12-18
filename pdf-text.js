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
 * 1) 「当前是第几页」只由 Chromium 阅读器提供，主进程问它（不碰 pdf.js）：
 *    a. 阅读器工具栏的页码框 <input id="pageSelector">（用户眼睛看到的那个数字，
 *       它在 shadow DOM 里，用 executeJavaScript 直接读，不碰调试器协议）；
 *    b. window.viewer.pageNo_；
 *    c. 标签地址里的 #page=N 片段；
 *    d. 都没有 → 不猜，如实说明「阅读器尚未就绪」，绝不冒充第 1 页。
 * 2) 正文（当前页 + 相邻几页）交给独立的 utility process（pdf-parser.js），
 *    那边用内置的 pdf.js（vendor/pdfjs，Apache-2.0）按页取文字。
 *    【必须隔离】实测在主进程里解析 55MB 的 PDF 会让 PDF 阅读器帧当场消失，
 *    用户正在看的那页会变成空白——所以解析绝不能留在主进程。
 *
 * 阅读器跑在独立的 WebContents（chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/）里。
 * 解析只在需要时发生（模型每次调 read_current_page 时取一次），
 * 已解析的文档由子进程按「路径 + 修改时间 + 大小」缓存，避免反复解析 50MB 级别的文件。
 *
 * 读不到页码等异常会写进 userData/pdf-read.log，便于事后定位。
 */

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const OCR = require('./ocr.js');
const PDFURL = require('./pdf-url.js');

// Chromium PDF 阅读器扩展的 origin（内置，不可改）。
const PDF_VIEWER_ORIGIN = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';
const PAGE_TEXT_TIMEOUT_MS = 45000;
const VIEWER_STATE_TIMEOUT_MS = 3000;
const LOG_MAX_BYTES = 256 * 1024;

// ---------- PDF 解析子进程 ----------
//
// 【为什么不能放在主进程里解析】
// 实测：在 Electron 主进程里用 pdf.js 解析 55MB 的 PDF，会让 Chromium 的
// PDF 阅读器帧立刻消失——用户正在看的那页直接变成空白（2 页的小 PDF 则毫无影响）。
// 原因不明，但现象稳定，属于「不能接受」的回归。
//
// 所以解析全部放进独立进程（utility process）：
//   主进程：只负责问阅读器「当前第几页」（executeJavaScript，不碰 pdf.js）
//   子进程：pdf.js 解析文件、按页取文字（pdf-parser.js）
// 主进程不再 require pdf.js，两边互不干扰。

let parserProc = null;
let parserSeq = 0;
// id -> { resolve, reject, timer }
const parserPending = new Map();

/**
 * 解析子进程脚本的位置。
 *
 * 打包后文件在 app.asar 里，但 utility process 未必能加载 asar 内的文件；
 * 所以优先用 build.asarUnpack 放出来的磁盘副本（app.asar.unpacked），
 * 开发模式下没有解包副本，就用工作目录里的文件。
 */
function parserScriptPath() {
  const inApp = path.join(__dirname, 'pdf-parser.js');
  try {
    const res = process.resourcesPath;
    if (res) {
      const unpacked = path.join(res, 'app.asar.unpacked', 'pdf-parser.js');
      if (fs.existsSync(unpacked)) return unpacked;
    }
  } catch (_) { /* ignore */ }
  return inApp;
}

/** 拿到 Electron 的 utilityProcess（单元测试里没有 electron，返回 null）。 */
function electronUtilityProcess() {
  try {
    const electron = require('electron');
    return (electron && electron.utilityProcess) || null;
  } catch (_) {
    return null;
  }
}

/** 结束子进程并让所有等待中的请求失败（避免调用方永久挂起）。 */
function dropParser(reason) {
  const proc = parserProc;
  parserProc = null;
  if (proc) {
    try { proc.kill(); } catch (_) { /* ignore */ }
  }
  for (const [id, p] of parserPending) {
    parserPending.delete(id);
    try { clearTimeout(p.timer); } catch (_) { /* ignore */ }
    try { p.reject(new Error(reason)); } catch (_) { /* ignore */ }
  }
}

/** 惰性启动解析子进程；已启动则复用（子进程内部缓存已解析的文档）。 */
function ensureParser() {
  if (parserProc) return parserProc;
  const up = electronUtilityProcess();
  if (!up || typeof up.fork !== 'function') {
    throw new Error('当前运行环境不支持 utilityProcess，无法解析 PDF 正文');
  }
  const script = parserScriptPath();
  const proc = up.fork(script, [], {
    serviceName: 'minibrowser-pdf-parser',
    stdio: 'pipe'
  });
  parserProc = proc;
  proc.on('message', (msg) => {
    const m = msg || {};
    const p = parserPending.get(m.id);
    if (!p) return;
    parserPending.delete(m.id);
    try { clearTimeout(p.timer); } catch (_) { /* ignore */ }
    p.resolve(m);
  });
  proc.on('exit', (code) => {
    if (parserProc === proc) dropParser('PDF 解析进程已退出（code=' + code + '）');
  });
  // 子进程的输出只进诊断日志，不刷屏。
  try {
    if (proc.stdout) proc.stdout.on('data', (b) => diagLog({ parserOut: String(b).slice(0, 800) }));
    if (proc.stderr) proc.stderr.on('data', (b) => diagLog({ parserErr: String(b).slice(0, 800) }));
  } catch (_) { /* ignore */ }
  return proc;
}

/** 向子进程发一个请求并等它回话。 */
function callParser(payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let proc = null;
    try {
      proc = ensureParser();
    } catch (e) {
      reject(e);
      return;
    }
    const id = ++parserSeq;
    const timer = setTimeout(() => {
      parserPending.delete(id);
      reject(new Error('PDF 解析超时（' + Math.round((timeoutMs || PAGE_TEXT_TIMEOUT_MS) / 1000) + ' 秒）'));
    }, timeoutMs || PAGE_TEXT_TIMEOUT_MS);
    parserPending.set(id, { resolve, reject, timer });
    try {
      proc.postMessage(Object.assign({ id }, payload));
    } catch (e) {
      parserPending.delete(id);
      try { clearTimeout(timer); } catch (_) { /* ignore */ }
      reject(e);
    }
  });
}

/** URL 是否看起来是 PDF（本地文件、自建阅读器或远程 .pdf）。 */
function isPdfUrl(url) {
  const s = String(url || '').trim();
  if (!s) return false;
  if (PDFURL.isPdfViewUrl(s)) return true;
  const noQuery = s.split('#')[0].split('?')[0];
  return /\.pdf$/i.test(noQuery);
}

/** URL → 本地路径；不是本地 PDF 返回空串（支持 file:// 与自建阅读器 URL）。 */
function localPathOf(url) {
  return PDFURL.filePathOf(String(url || '').trim());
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

/** 把子进程的错误翻译成人话。 */
function parserError(msg) {
  const s = String(msg || '未知错误');
  // 加密 PDF：pdf.js 会要求口令
  if (/password/i.test(s)) return 'PDF 已加密，需要口令才能读取文字';
  return 'PDF 解析失败：' + s;
}

/** 只取总页数（不取正文），用于「阅读器还没就绪」时也能说明文档规模。 */
async function readTotalPages(filePath) {
  try {
    const res = await callParser({ filePath, page: 0 });
    return Number(res && res.total) || 0;
  } catch (_) {
    return 0;
  }
}

/**
 * 取指定页（1 起）的正文。
 * @returns {Promise<{ok:boolean, text?:string, page?:number, total?:number, error?:string}>}
 */
async function readPageText(filePath, pageNumber) {
  let res = null;
  try {
    res = await callParser({ filePath, page: Math.max(1, Number(pageNumber) || 1) });
  } catch (e) {
    return { ok: false, error: parserError((e && e.message) || e) };
  }
  if (!res || res.ok === false) {
    return { ok: false, error: parserError((res && res.error) || '未知错误') };
  }
  return {
    ok: true,
    text: String(res.text || ''),
    page: Number(res.page) || 0,
    total: Number(res.total) || 0
  };
}

/**
 * 对「文本为空」的页做 OCR 兜底：
 *   让解析子进程把该页渲染成 PNG（复用已缓存的文档对象），
 *   主进程把 PNG 交给 Windows 系统 OCR，识别出的文字回填。
 *
 * @returns {Promise<{text:string, ocr:boolean, error?:string, note?:string}>}
 *   ocr=false 表示没做 OCR（无渲染能力 / OCR 不可用 / 识别失败），
 *   调用方据此保留原有的 emptyReason。
 */
async function ocrPageText(filePath, pageNumber) {
  if (!OCR.isAvailable()) {
    return { text: '', ocr: false, error: 'Windows OCR 不可用' };
  }
  let res = null;
  try {
    res = await callParser({ filePath, ocrPage: Math.max(1, Number(pageNumber) || 1) });
  } catch (e) {
    return { text: '', ocr: false, error: 'OCR 渲染请求失败：' + ((e && e.message) || e) };
  }
  if (!res || res.ok === false) {
    return { text: '', ocr: false, error: 'OCR 渲染失败：' + ((res && res.error) || '未知错误') };
  }
  if (!res.renderedPng) {
    // 页本身有文字（并发下文本已变化）或渲染不可用。
    return { text: '', ocr: false, error: res.renderError || '未生成页面图片' };
  }
  let png;
  try {
    png = Buffer.from(res.renderedPng, 'base64');
  } catch (e) {
    return { text: '', ocr: false, error: '页面图片解码失败' };
  }
  const ocr = await OCR.recognize(png);
  if (!ocr.ok) return { text: '', ocr: false, error: ocr.error };
  const text = String(ocr.text || '').trim();
  return {
    text,
    ocr: true,
    cached: !!ocr.cached,
    ...(text ? {} : { note: '该页 OCR 未识别出文字' })
  };
}

/**
 * 一次取多页正文（相邻页用，避免多次进程往返）。
 * @returns {Promise<{ok:boolean, total?:number, items?:Array<{page:number,text:string}>, error?:string}>}
 */
async function readPagesText(filePath, pages) {
  const list = (pages || []).map((n) => Number(n) || 0).filter((n) => n > 0);
  if (!list.length) return { ok: true, total: 0, items: [] };
  let res = null;
  try {
    res = await callParser({ filePath, pages: list });
  } catch (e) {
    return { ok: false, error: parserError((e && e.message) || e) };
  }
  if (!res || res.ok === false) {
    return { ok: false, error: parserError((res && res.error) || '未知错误') };
  }
  return {
    ok: true,
    total: Number(res.total) || 0,
    items: Array.isArray(res.items) ? res.items : []
  };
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

/** 同 readViewerState：自建阅读器页面直接读取 window.__mbPdfViewer.getState()。 */
async function readHostedViewerState(viewerUrl) {
  const target = String(viewerUrl || '').split('#')[0].split('?')[0].toLowerCase();
  let list = [];
  try {
    const { webContents } = require('electron');
    list = webContents.getAllWebContents();
  } catch (_) {
    return { page: 0, source: 'none', states: [] };
  }
  for (const wc of list) {
    try {
      if (wc.getType() !== 'webview') continue;
      const u = String(wc.getURL() || '').split('#')[0].split('?')[0].toLowerCase();
      if (u !== target) continue;
      const st = await wc.executeJavaScript(
        'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
      );
      if (st && Number(st.total) > 0) {
        return { page: Number(st.page) || 0, total: Number(st.total) || 0, source: 'viewer', states: [] };
      }
    } catch (_) { /* 下一个 */ }
  }
  return { page: 0, source: 'none', states: [] };
}

/** 同 readViewerPage，但附带匹配来源与全部候选，便于诊断。 */
async function readViewerState(pdfUrl, expectTotal) {
  // 自建 pdf.js 阅读器不是 Chromium 扩展帧，直接问对应 webview 的阅读器状态。
  if (PDFURL.isPdfViewUrl(pdfUrl)) return await readHostedViewerState(pdfUrl);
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

  // 就绪判据：
  //  a) viewer.pageNo_ 有值 —— 阅读器已经初始化，页码可信；
  //  b) 工具栏总页数 > 1（文档没解析完时是占位的 1）且页码框显示的不是占位的第 1 页，
  //     覆盖「pageNo_ 读不到、但用户眼睛看到的页码是对的」这种情况；
  // 已知真实总页数时，还要求工具栏总页数不能小于它（排除上一个文档留下的旧值）。
  const totalLooksReal = !(expectTotal > 0) || !target.hasTotal || target.total >= expectTotal;
  const parsed = target.page > 0 ||
    (target.hasTotal && target.total > 1 && target.tbPage > 1 && totalLooksReal);
  if (!parsed) {
    return { page: 0, source: 'loading', states };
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
async function readCurrentPageText(url, opts) {
  const o = opts || {};
  // 相邻页数量：默认当前页前后各 1 页，最多 3 页；显式传 0 要尊重（只要当前页）。
  // || 1 会把 0 吞成 1，与工具 schema（0~3）和校验层（保留 0）矛盾。
  const nn = parseInt(o.neighbors, 10);
  const wantNeighbors = Math.max(0, Math.min(3, Number.isFinite(nn) ? nn : 1));
  // OCR 兜底默认开启；调用方可以显式关闭（如纯文本场景省开销）。
  const ocrEnabled = o.ocr !== false;
  const filePath = localPathOf(url);
  if (!filePath) {
    return { ok: false, error: '暂不支持远程 PDF 的正文读取（当前仅支持本地 PDF 文件）' };
  }

  // 第一步：只问阅读器当前停在第几页。
  // 这一步完全不碰 pdf.js（只 executeJavaScript），所以既快又不会影响阅读器。
  let state = { page: 0, source: 'none', states: [] };
  for (let i = 0; i < 12; i++) {
    state = await readViewerState(url, 0);
    if (state.page > 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }

  // 第二步：还没就绪，就用真实总页数再判一次（真实总页数由子进程解析，不影响阅读器）。
  let total = 0;
  if (!state.page) {
    total = await readTotalPages(filePath);
    if (total > 0) {
      for (let i = 0; i < 6; i++) {
        state = await readViewerState(url, total);
        if (state.page > 0) break;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  // 跳转（书签/地址片段）落定需要一点时间：再确认几轮，取稳定后的页码，
  // 避免读到「跳转前」的旧页码。
  if (state.page > 0) {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 800));
      const again = await readViewerState(url, total);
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
    if (!total) total = await readTotalPages(filePath);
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
  // 第三步：取正文（子进程里的 pdf.js，主进程不受影响）。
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
  if (!r.text && ocrEnabled) {
    // 扫描版 / 图片页 / 轮廓字：pdf.js 取不到文字，渲染成图后走系统 OCR。
    const ocr = await ocrPageText(filePath, page);
    if (ocr.ocr && ocr.text) {
      r.text = ocr.text;
      r.ocr = true;
      if (ocr.cached) r.ocrCached = true;
      if (ocr.note) r.ocrNote = ocr.note;
      diagLog({ url, page, ocr: true, textLen: ocr.text.length, cached: !!ocr.cached });
    } else {
      // OCR 没做或失败：保留原有 emptyReason，并附加原因便于诊断。
      r.ocrError = ocr.error || ocr.note || '';
      diagLog({ url, page, ocr: false, ocrError: r.ocrError });
    }
  }
  if (!r.text) {
    r.emptyReason = '第 ' + page + ' 页没有可提取的文字（可能是图片页）';
  }
  // 相邻页正文：用户常问「这一段前后是怎么说的」，一起给模型，省得再翻页。
  r.context = [];
  if (wantNeighbors > 0 && r.total) {
    const want = [];
    for (let d = -wantNeighbors; d <= wantNeighbors; d++) {
      if (d === 0) continue;
      const n = page + d;
      if (n < 1 || n > r.total) continue;
      want.push(n);
    }
    if (want.length) {
      const nb = await readPagesText(filePath, want);
      if (nb.ok) {
        for (const it of nb.items) {
          if (!it) continue;
          let text = String(it.text || '');
          let ocrFlag = false;
          // 相邻页同样做 OCR 兜底：只处理空文本页，避免给每页都增加识别开销。
          if (!text && ocrEnabled) {
            const ocr = await ocrPageText(filePath, it.page);
            if (ocr.ocr && ocr.text) {
              text = ocr.text;
              ocrFlag = true;
            }
          }
          if (!text) continue;
          const entry = { page: Number(it.page) || 0, text: text.slice(0, 4000) };
          if (ocrFlag) entry.ocr = true;
          r.context.push(entry);
        }
        r.context.sort((a, b) => a.page - b.page);
      }
    }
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
  readPagesText,
  readTotalPages,
  readViewerPage,
  readViewerState,
  readCurrentPageText
};
