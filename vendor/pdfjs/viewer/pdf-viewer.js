'use strict';

/**
 * 本地 PDF 阅读器（mb-view://pdf/<编码路径>）。
 *
 * 目标不是复刻 Chromium 阅读器，而是把 PDF 渲染成「画布 + 文本层」的普通页面，
 * 让现有划词 → 标注 / 词典 / 阅读进度链路可以直接工作：
 *  - 所有页的文本层一次性建好（保证 document.body 文本顺序与偏移稳定），
 *    画布按可视区域懒渲染；
 *  - 页面正文区不产生任何额外文本（页码用 CSS ::before + 属性渲染），
 *    避免污染标注锚点的字符偏移；
 *  - 目录面板（PDF 原生 outline；原称「书签面板」——大纲是文档自带的
 *    「目录」，「书签」一词留给划线菜单里用户自建的阅读标记，避免歧义）
 *    同样不产生文本节点：文字全部走 data-* + CSS attr()，
 *    开合面板不改变 document.body.textContent；
 *  - 暴露 window.__mbPdfViewer.getState()/goToPage()，供宿主与主进程探测页码；
 *  - 支持 #page=N（打开时定位、hashchange 跳转）。
 */

(function () {
  if (window.__mbPdfViewer) return;
// >>> BEGIN INLINED pdf-speak-core.js (由 tools/inline-pdf-speak.js 生成，请勿手改) >>>
// 本段由 tools/inline-pdf-speak.js 从 pdf-speak-core.js 自动生成。
// PDF 阅读器页面（mb-view:// 自定义 scheme，CSP script-src self）不能 require，
// 不内联朗读纯逻辑就进不了阅读器。改 pdf-speak-core.js 后重新运行
// node tools/inline-pdf-speak.js 同步；单测直接 require 真源。
/**
 * PDF 朗读·纯逻辑（无 Electron / DOM 依赖，Node 可直接单测）。
 *
 * 【真源与内联】
 * 本文件是唯一真源：vendor/pdfjs/viewer/pdf-viewer.js 是普通页面脚本
 * （CSP script-src 'self'，不能 require），由 tools/inline-pdf-speak.js
 * 把本文件内联进去（仿 tools/inline-point-read.js 的做法）。
 * 改完本文件后运行 `node tools/inline-pdf-speak.js` 同步，--check 用于测试前校验。
 *
 * 【为什么朗读逻辑要单独一层】
 * vendor 阅读器里查找（mb-find-hit）已经趟出「页面文本 ↔ 文本层 span」
 * 的对齐路子，但它的匹配是「整段关键词 vs 整页文本」，粒度太粗。
 * 朗读需要**句子级**对齐：念到第几句就高亮那几个 span。本文件负责：
 *  - 切句（与 reader-mode.js 的 splitSentences 同一套规则：句末标点收尾，
 *    英文句点后必须跟空白才算句末，避免切开 3.14 / example.com）；
 *  - 句子 → 文本层字符区间定位（精确匹配优先，空白差异兜底——
 *    getPageText 的文本含 hasEOL 换行，而 textLayer.textContent 没有，
 *    跨行句子按原文匹配必然失配，必须走忽略空白）。
 *
 * 【与 reader-mode 的刻意差异】
 * reader-mode 是「改 DOM：把文本节点包成句子 span」；PDF 文本层是 pdf.js
 * 管理的（缩放/翻页会销毁重建，标注锚点依赖字符偏移），绝不能重构它的 DOM，
 * 只允许在现有 span 上加/去 class。所以这里输出**字符区间**而不是 span 列表，
 * 由 viewer 侧用与查找同款的 spansForRange 映射成 span。
 */

/** 语速档位（与工具栏 ± 步进共用；展示用 data-label + CSS attr()）。 */
const RATE_PRESETS = [0.8, 1, 1.2, 1.5, 2];

/** 单页句数安全上限：正常版面一页几十句，防御异常文档撑爆内存。 */
const MAX_SENTENCES_PER_PAGE = 2000;

/**
 * 断句：句末标点收尾；英文句点后必须跟空白/结尾才算句末。
 * 规则与 reader-mode.js splitSentences 逐字对齐（两处口径一旦分叉，
 * 「网页朗读」和「PDF 朗读」的断句听感会不一致）。
 */
function splitSentences(text) {
  const chars = String(text || '');
  const stops = '。！？!?；;…';
  const out = [];
  let buf = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    buf += ch;
    if (stops.indexOf(ch) >= 0) { out.push(buf); buf = ''; continue; }
    if (ch === '.') {
      const nextCode = i + 1 < chars.length ? chars.charCodeAt(i + 1) : 0;
      if (nextCode === 0 || nextCode === 32 || nextCode === 10 || nextCode === 9) { out.push(buf); buf = ''; }
    }
  }
  if (buf) out.push(buf);
  return out;
}

/**
 * 把整页文本切成带字符偏移的句子。
 * @returns {Array<{from:number,to:number,text:string}>} 区间 [from,to)，text 为原文切片
 */
function buildPageSentences(text) {
  const chars = String(text || '');
  const parts = splitSentences(chars);
  const out = [];
  let at = 0;
  for (let i = 0; i < parts.length && out.length < MAX_SENTENCES_PER_PAGE; i++) {
    const p = parts[i];
    const from = chars.indexOf(p, at);
    if (from < 0) { at += p.length; continue; } // 理论不可达（splitSentences 按序拼接）；防御性跳过
    at = from + p.length;
    if (!p.trim()) continue; // 纯空白/纯换行片段不进朗读队列
    out.push({ from: from, to: from + p.length, text: p });
  }
  return out;
}

/**
 * 在文本层全文里定位一段句子的字符区间（用于映射到 span）。
 *
 * 精确匹配优先；失配时走「忽略空白」兜底并带回原串偏移——
 * getPageText 的文本在 hasEOL 处插了 '\n'，textLayer.textContent 没有，
 * 跨行句子按原文匹配必然失配。
 *
 * @param {string} needle 句子原文（可含换行）
 * @param {string} haystack 文本层全文（textContent 拼接）
 * @returns {{from:number,to:number}|null} 区间 [from,to)；找不到返回 null
 */
function locateRange(needle, haystack) {
  const n = String(needle || '');
  const h = String(haystack || '');
  if (!n.trim() || !h) return null;
  const exact = h.toLowerCase().indexOf(n.toLowerCase());
  if (exact >= 0) return { from: exact, to: exact + n.length };

  // 兜底：两边都把空白去掉再匹配，用索引映射表还原到原串偏移。
  const flatChars = [];
  const map = []; // flat 下标 → haystack 原下标
  for (let i = 0; i < h.length; i++) {
    const ch = h[i];
    if (/\s/.test(ch)) continue;
    flatChars.push(ch.toLowerCase());
    map.push(i);
  }
  const flat = flatChars.join('');
  const needleFlat = n.replace(/\s+/g, '').toLowerCase();
  if (!needleFlat) return null;
  const at = flat.indexOf(needleFlat);
  if (at < 0) return null;
  const from = map[at];
  const lastFlat = at + needleFlat.length - 1;
  const to = map[lastFlat] + 1;
  return { from: from, to: to };
}

/** 语速钳制： SpeechSynthesisUtterance.rate 合法域 0.1~10，这里收紧到 0.5~3。 */
function clampRate(rate) {
  const v = Number(rate);
  if (!Number.isFinite(v)) return 1;
  return Math.min(3, Math.max(0.5, v));
}

/**
 * 语速 ± 步进：贴近当前值向 dir 方向走一档；超出预设范围时线性 ±0.1 兜底。
 * @returns {number} 新语速（已钳制）
 */
function rateStep(rate, dir) {
  const cur = clampRate(rate);
  const d = dir >= 0 ? 1 : -1;
  if (d > 0) {
    for (let i = 0; i < RATE_PRESETS.length; i++) {
      if (RATE_PRESETS[i] > cur + 1e-6) return RATE_PRESETS[i];
    }
    return clampRate(cur + 0.1);
  }
  for (let i = RATE_PRESETS.length - 1; i >= 0; i--) {
    if (RATE_PRESETS[i] < cur - 1e-6) return RATE_PRESETS[i];
  }
  return clampRate(cur - 0.1);
}

/** 粗判句子语言：CJK 占比过半按中文（zh-CN），否则英文（en-US）。 */
function isCjkDominant(text) {
  const s = String(text || '');
  let cjk = 0;
  let letters = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) cjk++;
    else if (/\p{L}/u.test(ch)) letters++;
  }
  return cjk * 2 > cjk + letters;
}


const psc = { RATE_PRESETS, MAX_SENTENCES_PER_PAGE, splitSentences, buildPageSentences, locateRange, clampRate, rateStep, isCjkDominant };
// <<< END INLINED pdf-speak-core.js <<<

  const BASE = 'mb-view://pdf';
  const pagesEl = document.getElementById('mbPdfPages');
  const hudEl = document.getElementById('mbPdfHud');
  const outlineBtnEl = document.getElementById('mbPdfOutlineBtn');
  const outlinePanelEl = document.getElementById('mbPdfOutline');
  // 顶部工具栏（跳页/翻页/缩放/查找/打开文件）
  const tbEl = document.getElementById('mbPdfToolbar');
  const tbPageInput = document.getElementById('mbTbPageInput');
  const tbTotalEl = tbEl ? tbEl.querySelector('.tb-total') : null;
  const tbZoomLabel = document.getElementById('mbTbZoomLabel');
  const tbFindInput = document.getElementById('mbTbFind');
  const tbFitWidthBtn = document.getElementById('mbTbFitWidth');
  // 按钮两态：适应宽度（左右边缘 + 向外箭头）与真实大小（中间竖线 +
  // 左右两侧箭头一起指向它）。先保存 HTML 原图标，切回时原样恢复；不插入文本节点。
  const FIT_WIDTH_ICON_HTML = tbFitWidthBtn ? tbFitWidthBtn.innerHTML : '';
  const ACTUAL_SIZE_ICON_HTML =
    '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">' +
    '<path d="M6 2.4v7.2" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>' +
    '<path d="M1.4 6h3.2M10.6 6H7.4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>' +
    '<path d="M3.4 4.8 4.6 6l-1.2 1.2M8.6 4.8 7.4 6l1.2 1.2" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>';
  let fitBtnUiIsActual = false;
  const lib = window.pdfjsLib;

  let pdfDoc = null;
  let pages = [];
  // baseScale 是打开文档时定下的布局基线；fit 模式下超过宿主缩放上下限时，
  // scale 会相对它临时放大/缩小页面布局，把多出来的倍率交给页面自身。
  let baseScale = 1;
  let scale = 1;
  let currentPage = 1;
  let hudTimer = 0;
  let observer = null;
  let releaseObserver = null;
  let scrollTick = 0;
  // 目录面板状态：outlineItems 为解析后的缓存（null=尚未解析，[]=无目录），
  // outlineActiveEl 是当前高亮的目录元素（面板重建后需重新匹配）。
  let outlineOpen = false;
  let outlineItems = null;
  let outlineLoading = null;
  let outlineActiveEl = null;
  // 折叠树展开状态：存「已展开的父条目下标」。默认收起——子级不在集合里就不渲染；
  // 下标属于当前文档的 outlineItems，换文档重新解析时清空。
  const outlineExpanded = new Set();
  const state = { ready: false, total: 0, filePath: '' };

  function decodePath() {
    let raw = String(location.pathname || '').replace(/^\/+/, '');
    if (raw.indexOf('__data__/') === 0 || raw.indexOf('__asset__/') === 0) return '';
    try { return decodeURIComponent(raw); } catch (_) { return raw; }
  }

  const filePath = decodePath();
  state.filePath = filePath;
  const fileName = (String(filePath).replace(/\\/g, '/').split('/').pop() || 'PDF');
  document.title = fileName.replace(/\.pdf$/i, '');

  function fatal(msg) {
    const div = document.createElement('div');
    div.className = 'page-error';
    div.textContent = msg;
    (pagesEl || document.body).appendChild(div);
  }

  if (!lib || !pagesEl) {
    fatal('PDF 阅读器加载失败（pdf.js 不可用）。');
    return;
  }
  if (!filePath) {
    fatal('无法识别 PDF 路径。');
    return;
  }

  const dataUrl = BASE + '/__data__/' + encodeURIComponent(filePath);
  const workerUrl = BASE + '/__asset__/pdf.worker.js';
  lib.GlobalWorkerOptions.workerSrc = workerUrl;

  function pageFromHash() {
    const m = /#page=(\d+)/i.exec(String(location.hash || ''));
    const n = m ? parseInt(m[1], 10) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function showHud() {
    if (!hudEl) return;
    hudEl.setAttribute('data-label', '第 ' + currentPage + ' / ' + state.total + ' 页');
    hudEl.classList.add('show');
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => hudEl.classList.remove('show'), 1400);
    syncToolbarPage();
  }

  // 工具栏是 fixed 覆盖层：跳页定位与「当前页」判定都要让出它的高度。
  // 工具栏屏幕高度恒为 34px，但页面被宿主缩放后 1 CSS px ≠ 1 屏幕 px，
  // 所以文档 CSS 高度要除以当前缩放倍数。
  function tbPad() {
    return tbEl && !tbEl.hidden ? 34 / (tbZoomFactor || 1) : 0;
  }

  function computePage() {
    if (!pages.length) return 1;
    const y = window.scrollY + 24 + tbPad();
    // .page 按文档顺序排布、offsetTop 单调递增：二分查找 O(log N)。
    // 大文档滚动时每帧都要算当前页，线性扫描会随页数增长反复读几百个 offsetTop。
    let lo = 0;
    let hi = pages.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (pages[mid].el.offsetTop <= y) { hit = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return hit >= 0 ? hit + 1 : 1;
  }

  function onScroll() {
    if (scrollTick) return;
    scrollTick = requestAnimationFrame(() => {
      scrollTick = 0;
      const p = computePage();
      if (p !== currentPage) {
        currentPage = p;
        showHud();
        syncOutlineActive();
      }
    });
  }

  let pendingPage = 0; // 骨架未建好时先记下目标页，建好后立即应用

  function goToPage(n) {
    const wanted = Math.max(1, Math.floor(Number(n) || 1));
    if (!pages.length) {
      pendingPage = wanted;
      return false;
    }
    const page = Math.max(1, Math.min(pages.length, wanted));
    const entry = pages[page - 1];
    // 只看骨架就绪即可，不必等全部页文本层建完（大书可能要数分钟）。
    if (!entry) return false;
    // 让出顶部工具栏高度，目标页标题不被盖住
    window.scrollTo(0, entry.el.offsetTop - tbPad() - 12);
    currentPage = page;
    showHud();
    syncOutlineActive();
    return true;
  }

  // ---------------- 顶部工具栏 ----------------
  // 硬约束与目录面板一致：不产生文本节点。按钮文字走 aria-label/title，
  // 总页数与缩放百分比用 data-* + attr()；翻页在阅读器内部完成，
  // 缩放/查找/打开文件经 webview-preload 中继给宿主执行。
  let tbZoomPct = 100;
  // 宿主推来的应用缩放倍数（Z = tbZoomPct / 100），用于工具栏反向缩放。
  let tbZoomFactor = 1;
  // 与宿主 renderer.js 的 ZOOM_PERCENT_PRESETS 保持一致，± 按档位走
  const TB_ZOOM_PRESETS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200];
  // 宿主 zoom 按钮与 Electron 页面缩放允许的范围（Electron 实测到 500%）。
  // 适配宽度优先只改宿主应用缩放，让按钮切换一步到位；只有超过 Electron
  // 上限的极端窗口才把多出的倍率转成文档布局 scale，避免卡在边界留空隙。
  const APP_ZOOM_MIN_PCT = 30;
  const APP_ZOOM_MAX_PCT = 500;

  function sendToolbarCmd(action, args) {
    try {
      window.dispatchEvent(new CustomEvent('mb-pdf-toolbar-cmd', {
        detail: { args: Object.assign({ action }, args || {}) }
      }));
    } catch (_) { /* ignore */ }
  }

  function syncToolbarPage() {
    if (tbPageInput && document.activeElement !== tbPageInput) {
      tbPageInput.value = String(currentPage);
    }
    if (tbTotalEl) tbTotalEl.setAttribute('data-label', '/ ' + state.total + ' 页');
  }

  /**
   * 标签口径：**文档实际放大倍数** = 布局缩放 scale × 应用缩放 tbZoomPct。
   *
   * PDF 有两层缩放：布局缩放（打开时的 baseScale，为了文本层字符偏移稳定
   * 不重建文本 DOM；适应宽度超过宿主缩放上限时仅等比调整页面几何）与应用
   * 缩放（宿主 setZoomLevel 整帧放大）。屏幕上文档的真实大小是两者之积；
   * 只显示应用缩放会漏掉布局缩放那一层——阅读区比页面窄时标签写着 100%，
   * 文档实际只有 67%。所以标签按文档倍数显示。
   */
  function docZoomPct() {
    return Math.max(1, Math.round((scale || 1) * tbZoomPct));
  }

  function updateZoomLabel() {
    if (tbZoomLabel) tbZoomLabel.setAttribute('data-label', docZoomPct() + '%');
  }

  /** 宿主推送的应用缩放百分比（菜单 / Ctrl+滚轮 / 智能体 zoom 都会推）。 */
  function setToolbarZoom(pct) {
    tbZoomPct = Math.max(APP_ZOOM_MIN_PCT, Math.min(APP_ZOOM_MAX_PCT,
      Math.round((Number(pct) || 100) * 100) / 100));
    tbZoomFactor = tbZoomPct / 100;
    // 工具栏反向缩放：页面被 setZoomLevel 整帧放大 Z 倍，工具栏按 1/Z 缩回去。
    try {
      const root = document.documentElement.style;
      root.setProperty('--mb-pdf-zoom', String(tbZoomFactor));
      root.setProperty('--mb-pdf-zoom-inv', String(1 / tbZoomFactor));
    } catch (_) { /* ignore */ }
    updateZoomLabel();
  }

  /**
   * 夜间阅读（黑底白字）：给 <html> 挂 mb-pdf-dark 类，canvas 反色由
   * pdf-viewer.css 的 filter 完成。
   * 状态由宿主持有（全局夜间模式开关），经 mb-pdf-dark-push → 'mb-pdf-dark'
   * 事件推下来，宿主也会用 executeJavaScript 直接调用本函数。
   */
  function setDark(on) {
    const dark = !!on;
    try {
      document.documentElement.classList.toggle('mb-pdf-dark', dark);
    } catch (_) { /* ignore */ }
  }

  /**
   * ± 按钮：按标签口径（文档倍数）步进，再换算回应用缩放百分比下发。
   * 应用缩放 = 文档倍数 ÷ 布局缩放。
   */
  function nextAppPct(dir) {
    const cur = docZoomPct();
    let next = null;
    if (dir > 0) {
      for (const p of TB_ZOOM_PRESETS) {
        if (p > cur + 0.5) { next = p; break; }
      }
      if (next == null) next = Math.min(APP_ZOOM_MAX_PCT, cur + 10);
    } else {
      for (let i = TB_ZOOM_PRESETS.length - 1; i >= 0; i--) {
        if (TB_ZOOM_PRESETS[i] < cur - 0.5) { next = TB_ZOOM_PRESETS[i]; break; }
      }
      if (next == null) next = Math.max(APP_ZOOM_MIN_PCT, cur - 10);
    }
    const appPct = Math.round(next / (scale || 1));
    return Math.max(APP_ZOOM_MIN_PCT, Math.min(APP_ZOOM_MAX_PCT, appPct));
  }

  /**
   * 「适应宽度」：让页面宽度撑满阅读区宽度。
   *
   * 常规范围走**宿主缩放**（webview.setZoomLevel，30%~500%），不改页面布局：
   * 浏览器级缩放把画布与文本层一起等比放大，两者始终对齐，且是即时的。
   * 窗口继续变大、所需应用缩放超过宿主上限时，只靠宿主缩放必然停在 500%
   * 并在页面左右留下空隙。这时把超出的倍率转成 PDF 布局 scale 的增长：
   * pdf.js 文本层的字号由 --scale-factor 驱动、位置按页宽百分比定位，画布
   * 由 CSS 100% 拉伸，因此不用重建文本 DOM 或破坏标注字符偏移；视口尺寸
   * 变化后再按需重绘可见页即可恢复清晰度。
   *
   * 不能固定派发 100%：baseScale 只在打开时按当时宽度算一次，之后
   * 窗口缩放 / 侧边栏开合 / 并排视图都会改变阅读区宽度，此时 100% 既可能
   * 超出阅读区出现横向滚动，也可能留下大片空白。
   *
   * 推导（记当前应用缩放 Z = tbZoomPct / 100）：
   *   Chromium 页面缩放会改变布局视口：clientWidth 与 Z 大致成反比，
   *   所以阅读区在 100% 口径下的宽度 Wd = clientWidth * Z（与缩放无关，只随
   *   宿主给的 webview 宽度变化）；页面元素 CSS 宽 P 在打开后固定不变。
   *   目标态要求页面与阅读区等宽（不留左右间隙），对应 100% 口径宽度：
   *     Z' * P = Wd  →  pct' = pct * clientWidth / P。
   * 对外的 fitWidthPercent() 仍按宿主允许的 30%~500% 返回；真正应用时由
   * computeFitPlan() 分配「宿主缩放 + 布局缩放」的组合。
   */

  function fitWidthRawPercent() {
    const entry = pages[0];
    if (!pdfDoc || !entry || !entry.el) return null;
    // 页面实际 CSS 宽度（.page 元素宽度 = 画布宽度，最贴近渲染值）
    const pageCssWidth = entry.el.offsetWidth;
    if (!pageCssWidth) return null;
    const clientW = document.documentElement.clientWidth || 900;
    const pct = tbZoomPct || 100;
    return pct * clientW / pageCssWidth;
  }

  async function fitWidthPercent() {
    const raw = fitWidthRawPercent();
    if (raw == null) return null;
    // 保留两位小数并向下取整：1% 一档在 900px 宽页面上约差 9px，
    // 会出现肉眼可见的左右间隙；向上取整又会超出阅读区出现横向滚动条。
    const next = Math.floor(raw * 100) / 100;
    return Math.max(APP_ZOOM_MIN_PCT, Math.min(APP_ZOOM_MAX_PCT, next));
  }

  // 「适应宽度」保持态：点击后记住，窗口/阅读区尺寸变化（含侧边栏过渡、
  // 缩放本身引起的布局视口变化）时自动重新适配，避免调整窗口后仍留间隙。
  // 拖动窗口期间会连续变化，必须等尺寸稳定后再一次性套用；否则每来一个
  // resize/轮询事件就改一次缩放，用户会看到页面连续跳动多次。
  const FIT_SETTLE_MS = 160;
  let fitMode = false;
  let fitSentPcts = [];
  let refitTimer = 0;
  let fitWatchTimer = 0;
  let fitLastSent = { pct: 0, at: 0 };
  let fitViewportWidth = 0;
  let atomicRevealTimer = 0;

  /**
   * 极端窗口下，一次点击可能既要改布局 scale、又要等宿主应用缩放落地。
   * 这两步之间若先画出新布局，会看到两次尺寸变化；因此仅在「两者都变」时
   * 暂隐正文页，等宿主缩放回执到达后在同一个恢复点直接露出最终结果。
   */
  function hidePagesUntilZoom() {
    pagesEl.style.visibility = 'hidden';
    clearTimeout(atomicRevealTimer);
    atomicRevealTimer = setTimeout(revealPagesNow, 700);
  }

  function revealPagesNow() {
    if (atomicRevealTimer) {
      clearTimeout(atomicRevealTimer);
      atomicRevealTimer = 0;
    }
    if (pagesEl) pagesEl.style.visibility = '';
  }

  /** 切换「适应宽度」保持态并通知宿主持久化（恢复时不回传，避免循环）。 */
  function setFitMode(on, notify) {
    const next = !!on;
    const changed = fitMode !== next;
    fitMode = next;
    updateFitButtonUi();
    if (changed && notify !== false) {
      try { sendToolbarCmd('fit_state', { fit: fitMode }); } catch (_) { /* ignore */ }
    }
    fitViewportWidth = document.documentElement.clientWidth;
    if (fitMode) startFitWatch();
    else {
      stopFitWatch();
      revealPagesNow();
    }
  }

  /** 适应宽度激活时，按钮变成「真实大小」动作；退出后恢复「适应宽度」。 */
  function updateFitButtonUi() {
    if (!tbFitWidthBtn || fitBtnUiIsActual === fitMode) return;
    fitBtnUiIsActual = fitMode;
    const label = fitMode ? '真实大小' : '适应宽度';
    tbFitWidthBtn.setAttribute('aria-label', label);
    tbFitWidthBtn.title = label;
    tbFitWidthBtn.innerHTML = fitMode ? ACTUAL_SIZE_ICON_HTML : FIT_WIDTH_ICON_HTML;
  }

  /** 下一帧执行；文档隐藏时 rAF 不触发，退回定时器，保证后台标签也能完成重排。 */
  function nextFrame(fn) {
    if (typeof requestAnimationFrame === 'function' && !document.hidden) {
      return requestAnimationFrame(fn) || 1;
    }
    return setTimeout(fn, 16) || 1;
  }

  let viewportRaf = 0;

  /**
   * resize / ResizeObserver / 兜底轮询的统一入口：同一帧内最多测一次阅读区宽度。
   * 拖动窗口时事件可能一帧内来多次，全部合并到一次 rAF 里读 clientWidth，
   * 避免在事件回调中同步触发布局测量；随后仍走 160ms 尾随 debounce。
   */
  function onViewportMaybeChanged() {
    if (!fitMode || viewportRaf) return;
    viewportRaf = nextFrame(() => {
      viewportRaf = 0;
      noteFitViewportChange();
    });
  }

  /** 只在阅读区宽度真的变化时重置尾随定时器；布局高度变化不触发重算。 */
  function noteFitViewportChange() {
    if (!fitMode) return;
    const width = document.documentElement.clientWidth;
    if (!width || width === fitViewportWidth) return;
    fitViewportWidth = width;
    // 交互期间让后台文本层构建让路，手停后再继续（最终仍全量建完）
    textBuildPauseUntil = Date.now() + 400;
    scheduleRefit();
  }

  function startFitWatch() {
    if (fitWatchTimer) return;
    // 仅靠 resize 事件在拖拽时可能被合并/节流，补一个兜底检查。
    // 这里只发现变化并重置尾随定时器，不能直接改缩放——否则拖动过程中
    // 每 200ms 都会跳一次。
    fitWatchTimer = setInterval(() => {
      if (!fitMode) { stopFitWatch(); return; }
      onViewportMaybeChanged();
    }, 200);
  }

  function stopFitWatch() {
    if (fitWatchTimer) {
      clearInterval(fitWatchTimer);
      fitWatchTimer = 0;
    }
    clearTimeout(refitTimer);
    refitTimer = 0;
  }

  function scheduleRefit(delay) {
    if (!fitMode) return;
    clearTimeout(refitTimer);
    refitTimer = setTimeout(() => { refitTimer = 0; applyFitWidth(); }, delay == null ? FIT_SETTLE_MS : delay);
  }

  /**
   * 把「当前应用缩放 + 当前布局 scale」换算成适配宽度所需的组合。
   * 优先用 baseScale 保持页面布局稳定；若所需应用缩放超出宿主 30%~500%，
   * 则让 scale 吸收超出部分，把应用缩放固定在最近的边界上。
   */
  function computeFitPlan() {
    const entry = pages[0];
    const raw = fitWidthRawPercent();
    if (raw == null || !entry || !entry.baseWidth) return null;
    const clientW = document.documentElement.clientWidth || 900;
    const pct = tbZoomPct || 100;
    // H = 页面撑满宽度时应有的「文档实际缩放百分比」= scale × 应用缩放%。
    const wantedDocPct = scale * raw;
    const appAtBase = wantedDocPct / baseScale;
    let nextScale = baseScale;
    let appPct = appAtBase;
    if (appAtBase > APP_ZOOM_MAX_PCT) {
      appPct = APP_ZOOM_MAX_PCT;
      // 按「宿主缩放到上限后」的阅读区宽度取整后再设布局 scale，一步贴合；
      // 若用当前旧宽度反推小数，页面与视口会差 1px，触发第二次微调。
      const targetCssW = Math.max(1, Math.floor(clientW * pct / APP_ZOOM_MAX_PCT));
      nextScale = targetCssW / entry.baseWidth;
    } else if (appAtBase < APP_ZOOM_MIN_PCT) {
      appPct = APP_ZOOM_MIN_PCT;
      const targetCssW = Math.max(1, Math.floor(clientW * pct / APP_ZOOM_MIN_PCT));
      nextScale = targetCssW / entry.baseWidth;
    } else {
      appPct = Math.floor(appPct * 100) / 100;
    }
    if (!(nextScale > 0) || !Number.isFinite(nextScale)) return null;
    return { nextScale, appPct };
  }

  function applyFitWidth() {
    if (!fitMode) return;
    const entry = pages[0];
    // 响应完成的缩放事件和尾随校验只需确认结果：已经与视口贴齐（允许
    // 1px 取整误差）且当前应用缩放就是拟合目标时，不能再来一次微调。
    if (entry && entry.el && Math.abs(entry.el.offsetWidth - document.documentElement.clientWidth) <= 1 &&
        fitSentPcts.some((p) => Math.abs(p - tbZoomPct) <= 0.06)) return;
    const plan = computeFitPlan();
    if (!plan) return;
    const scaleNeeded = Math.abs(plan.nextScale - scale) > 1e-6;
    const appNeeded = Math.abs(plan.appPct - tbZoomPct) >= 0.06;
    if (!scaleNeeded && !appNeeded) return;
    if (appNeeded && Math.abs(plan.appPct - fitLastSent.pct) < 0.06 && Date.now() - fitLastSent.at < 300) return;
    if (scaleNeeded && appNeeded) hidePagesUntilZoom();
    if (scaleNeeded) setLayoutScale(plan.nextScale);
    // 只有布局 scale 需要变化（应用缩放已经到位）：布局调整本身就是一次到位。
    if (!appNeeded) return;
    fitLastSent = { pct: plan.appPct, at: Date.now() };
    fitSentPcts.push(plan.appPct);
    if (fitSentPcts.length > 8) fitSentPcts.shift();
    sendToolbarCmd('zoom', { percent: plan.appPct, source: 'fit' });
  }

  /** 适应宽度状态下再点一次按钮：退出保持态并恢复 PDF 原始大小的 100%。 */
  function applyActualSize() {
    if (!pages.length || !(baseScale > 0)) return;
    setFitMode(false);
    // 真实大小由「文档实际缩放 = 布局 scale × 应用缩放」为 100% 反推应用缩放。
    // 优先保持当前布局 scale 不动，只让宿主缩放一步到位；避免先改页面布局
    // （第一次视觉变化）再等宿主缩放回来（第二次变化）。
    let targetScale = scale;
    let actualAppPct = 100 / targetScale;
    let needLayoutChange = false;
    if (actualAppPct < APP_ZOOM_MIN_PCT || actualAppPct > APP_ZOOM_MAX_PCT) {
      // 极端窗口下适配宽度曾把布局 scale 拉得过大/过小，宿主缩放到不了所需
      // 范围时才退回打开时的布局基线（该回退本身仍比正常两步更少见）。
      targetScale = baseScale;
      actualAppPct = 100 / targetScale;
      needLayoutChange = Math.abs(targetScale - scale) > 1e-6;
    }
    actualAppPct = Math.max(APP_ZOOM_MIN_PCT, Math.min(APP_ZOOM_MAX_PCT,
      Math.round(actualAppPct * 100) / 100));
    const needZoomChange = Math.abs(actualAppPct - tbZoomPct) >= 0.06;
    if (needLayoutChange && needZoomChange) hidePagesUntilZoom();
    if (needLayoutChange) setLayoutScale(targetScale);
    sendToolbarCmd('zoom', { percent: actualAppPct });
  }

  // 页面缩放会改布局视口 → resize 必到；顺带按新像素倍率重画（onViewportMaybeChanged 在非
  // 「适应宽度」模式下会直接 return，所以 DPR 兜底必须独立挂）。
  window.addEventListener('resize', () => { onViewportMaybeChanged(); noteDprChange(); });
  if (typeof ResizeObserver === 'function') {
    try {
      const ro = new ResizeObserver(() => onViewportMaybeChanged());
      ro.observe(document.documentElement);
    } catch (_) { /* ignore */ }
  }

  function jumpToInputPage() {
    if (!tbPageInput) return;
    const n = parseInt(tbPageInput.value, 10);
    if (Number.isFinite(n) && n > 0) goToPage(n);
    else tbPageInput.value = String(currentPage);
  }

  if (tbEl) {
    const onBtn = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', fn);
    };
    onBtn('mbTbFirst', () => goToPage(1));
    onBtn('mbTbLast', () => goToPage(pages.length || state.total || 1));
    onBtn('mbTbPrev', () => goToPage(currentPage - 1));
    onBtn('mbTbNext', () => goToPage(currentPage + 1));
    onBtn('mbTbZoomOut', () => { setFitMode(false); sendToolbarCmd('zoom', { percent: nextAppPct(-1) }); });
    // 「适应宽度」：常规范围交给宿主缩放，超出上下限的倍率由布局缩放吸收。
    if (tbFitWidthBtn) {
      tbFitWidthBtn.addEventListener('click', () => {
        if (fitMode) {
          applyActualSize();
          return;
        }
        setFitMode(true);
        fitSentPcts = [];
        fitLastSent = { pct: 0, at: 0 };
        applyFitWidth();
      });
    }
    onBtn('mbTbZoomIn', () => { setFitMode(false); sendToolbarCmd('zoom', { percent: nextAppPct(1) }); });
    if (tbPageInput) {
      tbPageInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          jumpToInputPage();
          tbPageInput.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          tbPageInput.value = String(currentPage);
          tbPageInput.blur();
        }
      });
      tbPageInput.addEventListener('blur', jumpToInputPage);
      tbPageInput.addEventListener('focus', () => tbPageInput.select());
    }
    if (tbFindInput) {
      tbFindInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const text = tbFindInput.value.trim();
          if (text) sendToolbarCmd('find', { text });
        } else if (e.key === 'Escape') {
          e.preventDefault();
          tbFindInput.value = '';
          sendToolbarCmd('find_stop', {});
        }
      });
    }
  }
  // 宿主推送的夜间阅读状态（toolbar_ready 首推 / 切换后回推）→ 应用类名。
  window.addEventListener('mb-pdf-dark', (e) => {
    setDark(e && e.detail ? e.detail.on : false);
  });
  window.addEventListener('mb-pdf-zoom', (e) => {
    const pct = e && e.detail ? Number(e.detail.percent) : NaN;
    if (!Number.isFinite(pct)) return;
    // 非「适应宽度」发起的缩放（菜单、Ctrl+滚轮、±）：退出保持态。
    // 注意：不能“匹配一次就移除”——宿主 ResizeObserver 与 guest 侧兜底
    // 可能各自派发过同一个目标百分比，回推会重复到达；只要匹配到本次
    // 适应宽度期间发过的任意目标就保持态，按手动缩放值才退出。
    let matchedFit = false;
    if (fitMode) {
      matchedFit = fitSentPcts.some((p) => Math.abs(p - pct) <= 0.2);
      if (!matchedFit) setFitMode(false);
    }
    setToolbarZoom(pct);
    // 宿主缩放落地后像素倍率可能已变：立刻让可见页按新倍率重画。
    noteDprChange();
    if (fitMode && matchedFit) {
      // 宿主缩放落地后，以此刻真实的 clientWidth 一步校正布局 scale（不靠
      // 预测取整）；在同一个事件里完成，避免 160ms 后再补一次可见微调。
      const plan = computeFitPlan();
      if (plan && Math.abs(plan.nextScale - scale) > 1e-6) setLayoutScale(plan.nextScale);
      revealPagesNow();
    } else if (!fitMode) {
      revealPagesNow();
    }
    // 缩放会改变阅读区 CSS 宽度；作为一次新的尺寸变化走同一个尾随入口。
    if (fitMode) noteFitViewportChange();
  });
  // 宿主在工具栏就绪时按标签记住的状态恢复「适应宽度」。
  window.addEventListener('mb-pdf-fit', (e) => {
    const want = !!(e && e.detail && e.detail.fit);
    setFitMode(want, false);
    if (want) {
      fitSentPcts = [];
      scheduleRefit(20);
    }
  });

  let canvasRerenderTimer = 0;
  let canvasRerenderRaf = 0;
  // 交互（resize / 适应宽度 / 布局缩放）期间让后台文本层构建暂停的截止时间。
  // 文本层最终仍要全量建完（标注锚点是全文字符偏移），只是不抢交互帧的主线程。
  let textBuildPauseUntil = 0;

  /**
   * 调整阅读器的布局缩放，并原地更新已有页面/文本层/画布尺寸。
   *
   * 不重建文本 DOM：pdf.js 文本 span 的 left/top 是相对页面的百分比，字号
   * 走 calc(var(--scale-factor) * Npx)，所以同步改页面宽高与 CSS 变量就能
   * 让正文、选区、标注和搜索高亮一起等比缩放，标注依赖的字符偏移不变。
   */
  function setLayoutScale(nextScale) {
    if (!pages.length || !(nextScale > 0) || !Number.isFinite(nextScale)) return false;
    if (Math.abs(nextScale - scale) < 1e-7) return false;
    const anchorPage = Math.min(pages.length, Math.max(1, computePage()));
    const before = pages[anchorPage - 1];
    let anchorRel = 0;
    if (before && before.el.offsetHeight > 0) {
      anchorRel = (window.scrollY - before.el.offsetTop) / before.el.offsetHeight;
      anchorRel = Math.max(0, Math.min(1, anchorRel));
    }
    scale = nextScale;
    // 交互期间先暂停后台文本层构建，避免与整文档重排抢主线程
    textBuildPauseUntil = Date.now() + 400;
    // 写阶段一次性完成：宽高没变就不写；canvas 的 100% 尺寸由 pdf-viewer.css
    // 的 .page canvas 规则保证（渲染时也写过），不再每页重复写内联样式。
    for (const p of pages) {
      const w = Math.max(1, Math.round(p.baseWidth * scale));
      const h = Math.max(1, Math.round(p.baseHeight * scale));
      if (p.styleW !== w) { p.el.style.width = w + 'px'; p.styleW = w; }
      if (p.styleH !== h) { p.el.style.height = h + 'px'; p.styleH = h; }
      p.textLayer.style.setProperty('--scale-factor', String(scale));
      if (p.rendered && p.renderedScale !== scale) p.rendered = false;
    }
    updateZoomLabel();
    // 保持当前页与页内相对阅读位置，不让调大窗口把目光所在段滚跑。
    // 所有写完成后才读 after 的几何（读写分离，一次强制布局拿到最终位置）。
    const after = pages[anchorPage - 1];
    if (after && after.el) {
      window.scrollTo(0, Math.max(0, after.el.offsetTop + anchorRel * after.el.offsetHeight));
    }
    scheduleCanvasRerender(180);
    return true;
  }

  // ---------------- 画布像素倍率（DPR）----------------
  // 宿主用 webview.setZoomLevel() 放大页面时，Chromium 会同步改 guest 的 devicePixelRatio；
  // canvas 位图必须按新倍率重画，否则旧位图被浏览器硬拉伸 → 文字发虚。
  // 上限从 2.5 提到 4：宿主缩放可到 500%，2.5 会让 300% 以上的页面边缘发虚。
  const MAX_CANVAS_DPR = 4;
  const MAX_CANVAS_SIDE = 16000;   // Chromium 单边上限约 16384，留余量
  const MAX_CANVAS_PIXELS = 24e6;  // 单页位图上限（约 96 MB RGBA），超出按比例降倍率

  /** 当前目标像素倍率（不含单页尺寸保护；保护在 canvasDprFor 里按 viewport 算）。 */
  function deviceDpr() {
    const raw = Number(window.devicePixelRatio) || 1;
    return Math.min(MAX_CANVAS_DPR, Math.max(1, raw));
  }

  /** 按页面实际尺寸夹一次：单边与总像素都不得超限，否则超大页的 canvas 会整页空白。 */
  function canvasDprFor(viewport) {
    let dpr = deviceDpr();
    const w = viewport ? Number(viewport.width) || 0 : 0;
    const h = viewport ? Number(viewport.height) || 0 : 0;
    if (w > 0 && h > 0) {
      const bySide = Math.min(MAX_CANVAS_SIDE / w, MAX_CANVAS_SIDE / h);
      const byArea = Math.sqrt(MAX_CANVAS_PIXELS / (w * h));
      dpr = Math.min(dpr, bySide, byArea);
      if (!(dpr >= 0.5)) dpr = 0.5; // 极端大页宁可降倍率，也不要整页空白
    }
    return dpr;
  }

  /** 该页位图是否已过期：布局 scale 或像素倍率变了都要重画。 */
  function isStale(entry) {
    if (!entry || !entry.rendered) return true;
    return entry.renderedScale !== scale || entry.renderedDpr !== deviceDpr();
  }

  /** 像素倍率变化 → 立刻让可见页重画（真正判据在 isStale，未变化的页不会重绘）。 */
  function noteDprChange() {
    scheduleCanvasRerender(0);
  }

  /** matchMedia 监听 DPR 变化：每次变化后按新倍率重新挂监听（老浏览器退到 addListener）。 */
  let dprMql = null;
  let dprMqlHandler = null;
  function watchDpr() {
    try {
      if (dprMql && dprMqlHandler) {
        if (typeof dprMql.removeEventListener === 'function') dprMql.removeEventListener('change', dprMqlHandler);
        else if (typeof dprMql.removeListener === 'function') dprMql.removeListener(dprMqlHandler);
      }
      dprMql = window.matchMedia('(resolution: ' + (Number(window.devicePixelRatio) || 1) + 'dppx)');
      dprMqlHandler = function () { noteDprChange(); watchDpr(); };
      if (typeof dprMql.addEventListener === 'function') dprMql.addEventListener('change', dprMqlHandler);
      else if (typeof dprMql.addListener === 'function') dprMql.addListener(dprMqlHandler);
    } catch (_) { /* 不支持 matchMedia 时靠 resize / 缩放事件兜底 */ }
  }
  // 必须放在 dprMql / dprMqlHandler 这两个 let 声明之后调用：提前调用会踩暂时性死区，
  // 在 IIFE 顶层抛错会让整个阅读器脚本中断。
  watchDpr();

  /**
   * 可见页重绘统一入口：尾随 debounce + 单次 rAF。
   * 连续缩放/适应宽度切换只在最后一次事件后调度一次；rAF 回调里按当时最新
   * scale 遍历一次并派发，避免同一帧内重复重绘（旧实现的 setTimeout 回调
   * 不在帧节奏上，可能紧跟布局改动在同一帧里反复渲染）。
   */
  function scheduleCanvasRerender(delay) {
    clearTimeout(canvasRerenderTimer);
    canvasRerenderTimer = setTimeout(() => {
      canvasRerenderTimer = 0;
      if (canvasRerenderRaf) return; // 已有一帧在排队，届时会读最新 scale
      canvasRerenderRaf = nextFrame(() => {
        canvasRerenderRaf = 0;
        if (!pdfDoc) return;
        for (const p of pages) {
          if (p.visible && isStale(p)) renderCanvas(p);
        }
      });
    }, delay == null ? 180 : delay);
  }

  /** 释放画布像素缓冲，只清零 backing store；.page 的 CSS 宽高占位不动，滚动条不跳。 */
  function clearCanvasPixels(entry) {
    const c = entry && entry.canvas;
    if (c && (c.width || c.height)) {
      c.width = 0;
      c.height = 0;
    }
  }

  /**
   * 作废当前渲染任务：递增 generation 并取消 pdf.js RenderTask。
   * 旧任务回来时因 token 不匹配，不会再写 entry 状态或覆盖新结果。
   */
  function abortCanvasRender(entry) {
    if (!entry) return;
    entry.renderGen = (entry.renderGen || 0) + 1;
    const task = entry.renderTask;
    entry.renderTask = null;
    if (task) {
      try { task.cancel(); } catch (_) { /* ignore */ }
    }
    entry.rendered = false;
    entry.renderedScale = 0;
    entry.renderedDpr = 0;
  }

  /**
   * 页面离开视口足够远时释放该页 canvas 像素缓冲。
   * 数百页文档滚过后若每页 canvas 都保留整页位图，内存随访问页数线性膨胀；
   * 这里只清像素（保留 .page 占位与文本层，标注/书签锚点不受影响），
   * 滚回来由 IntersectionObserver 重新触发 renderCanvas。
   */
  function releaseCanvas(entry) {
    if (!entry) return;
    entry.renderDirty = false;
    if (entry.renderBusy) {
      // 渲染还在进行：只取消，等它在 finally 里收尾后再释放像素
      abortCanvasRender(entry);
      return;
    }
    abortCanvasRender(entry);
    clearCanvasPixels(entry);
  }

  /**
   * 单页画布渲染：
   * - 同一页同一时刻只跑一个 pdf.js 渲染任务（pdf.js 同一 canvas 不允许并发 render）；
   * - 渲染期间如果 scale 又变，取消旧任务并在同一循环里按最新 scale 重画；
   * - 渲染期间页面滚出视口，结果作废并释放像素缓冲。
   */
  async function renderCanvas(entry) {
    if (!entry || !pdfDoc) return;
    if (entry.renderBusy) {
      if (!isStale(entry)) return;
      entry.renderDirty = true;
      // 正在跑的是旧 scale / 旧倍率的任务：立刻取消让位（getPage 等待也一并作废）
      if (entry.renderingScale !== scale || entry.renderingDpr !== deviceDpr()) abortCanvasRender(entry);
      return;
    }
    if (!isStale(entry)) return;
    if (!entry.visible) return;
    entry.renderBusy = true;
    entry.renderDirty = false;
    try {
      while (pdfDoc && entry.visible) {
        entry.renderDirty = false;
        const renderScale = scale;
        const renderDpr = deviceDpr();
        if (!isStale(entry)) break;
        const gen = (entry.renderGen || 0) + 1;
        entry.renderGen = gen;
        entry.renderingScale = renderScale;
        entry.renderingDpr = renderDpr;
        let ok = false;
        try {
          const page = await pdfDoc.getPage(entry.number);
          if (gen !== entry.renderGen) continue; // 等待期间被取消：按最新状态重来
          const viewport = page.getViewport({ scale: renderScale });
          // 倍率按当前 viewport 再夹一次上限（单边 / 总像素），避免超大页把 canvas 撑成空白
          const dpr = canvasDprFor(viewport);
          const canvas = entry.canvas;
          canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
          canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
          canvas.style.width = '100%';
          canvas.style.height = '100%';
          const ctx = canvas.getContext('2d', { alpha: false });
          const task = page.render({
            canvasContext: ctx,
            viewport,
            transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null
          });
          entry.renderTask = task;
          await task.promise;
          if (entry.renderTask === task) entry.renderTask = null;
          if (gen !== entry.renderGen) continue; // 期间被取消/抢占，结果作废
          entry.rendered = true;
          entry.renderedScale = renderScale;
          entry.renderedDpr = renderDpr;
          ok = true;
        } catch (_) {
          /* 单页渲染失败（含被 cancel 拒绝）不影响其它页 */
          if (gen === entry.renderGen) {
            entry.renderTask = null;
            entry.rendered = false;
            entry.renderedScale = 0;
            entry.renderedDpr = 0;
          }
        }
        if (!ok) break;
        // 渲染期间 scale 若又变了，while 条件会按最新 scale 再画一轮
      }
    } finally {
      entry.renderBusy = false;
      entry.renderingScale = 0;
      entry.renderingDpr = 0;
      entry.renderTask = null;
      if (!entry.visible) {
        // 渲染期间已滚出视口：本次结果没人看得到，直接释放像素缓冲
        entry.rendered = false;
        entry.renderedScale = 0;
        entry.renderedDpr = 0;
        entry.renderDirty = false;
        clearCanvasPixels(entry);
      } else if (entry.renderDirty && isStale(entry)) {
        // 循环结束后又来了新请求：经同一 debounce 入口补一次（不递归调用自身）
        entry.renderDirty = false;
        scheduleCanvasRerender(0);
      }
    }
  }

  async function buildTextLayer(entry) {
    if (!entry) return;
    // 已经建好就别再渲染一次：文档查找可能提前建了某一页的文本层，
    // 重复渲染会让该页正文在 DOM 里出现两遍 → 标注字符偏移全错。
    if (entry.textBuilt) return;
    try {
      const page = await pdfDoc.getPage(entry.number);
      // 文本层与文档查找共用同一份页面文本缓存：同一页只解析一次内容流。
      const rec = await getPageText(entry);
      // 取 await 后的当前 scale：等待期间窗口可能已经变化并触发过布局缩放。
      const textScale = scale;
      const viewport = page.getViewport({ scale: textScale });
      // pdf.js 3.11：textContentSource 是当前参数；--scale-factor 必须与 viewport.scale 一致。
      entry.textLayer.style.setProperty('--scale-factor', String(textScale));
      const params = { container: entry.textLayer, viewport, textDivs: [], textContentSource: rec.content };
      const task = lib.renderTextLayer(params);
      await (task && task.promise ? task.promise : task);
      entry.textBuilt = true;
    } catch (_) {
      entry.textBuilt = false;
    }
  }

  // ---------------- 文档内查找 ----------------
  /**
   * 为什么不用 Chromium 的 findInPage：
   * 文本层是**懒加载**的（见 boot 里的 idle 调度）——还没建文本层的页面里
   * 根本没有文字，findInPage 搜不到，于是「书级 PDF 搜索无结果、也不跳转」。
   * 这里自己按页取文本（带缓存，与文本层构建共用同一份），定位命中页 →
   * 建好该页文本层 → 高亮命中并滚动到命中位置。
   */
  const pageTextCache = new Map();   // 页码 → { text, lower, content }
  const pageTextPending = new Map(); // 页码 → Promise（并发去重）
  // hits：命中页列表（升序），{ p: 页码, n: 该页出现次数 }
  const findState = { term: '', raw: '', hits: [], scanned: 0, done: false, cursor: -1 };
  let findToken = 0;

  /** 取某页纯文本（带缓存）。查找与文本层构建共用，避免同一页解析两次。 */
  function getPageText(entry) {
    const num = entry.number;
    const cached = pageTextCache.get(num);
    if (cached) return Promise.resolve(cached);
    const inflight = pageTextPending.get(num);
    if (inflight) return inflight;
    const p = (async () => {
      const page = await pdfDoc.getPage(num);
      const content = await page.getTextContent();
      let text = '';
      const items = content.items || [];
      for (let i = 0; i < items.length; i++) {
        text += (items[i].str || '');
        if (items[i].hasEOL) text += '\n';
      }
      const rec = { text, lower: text.toLowerCase(), content };
      pageTextCache.set(num, rec);
      pageTextPending.delete(num);
      return rec;
    })();
    pageTextPending.set(num, p);
    p.catch(() => { pageTextPending.delete(num); });
    return p;
  }

  /** 该页是否命中关键词，并给出出现次数；原文匹配不上时退化到忽略空白。 */
  function pageHitInfo(rec, needle) {
    if (!rec) return null;
    let n = 0;
    let from = 0;
    for (;;) {
      const at = rec.lower.indexOf(needle, from);
      if (at < 0) break;
      n++;
      from = at + needle.length;
    }
    if (n > 0) return { n };
    // 忽略空白再试一次：PDF 文本层里空格/换行位置与原文常不一致。
    const flat = rec.lower.replace(/\s+/g, '');
    const nf = needle.replace(/\s+/g, '');
    if (!nf) return null;
    let m = 0;
    let f2 = 0;
    for (;;) {
      const at = flat.indexOf(nf, f2);
      if (at < 0) break;
      m++;
      f2 = at + nf.length;
    }
    return m > 0 ? { n: m, loose: true } : null;
  }

  /** 升序扫描页面，把命中页记进 hits；stop 返回真或扫完全文即停。 */
  async function scanPages(token, stop) {
    const st = findState;
    const term = st.term; // 扫描开始时的关键词：换了词就别再往 hits 里塞旧结果
    let batch = 0;
    while (!st.done && st.scanned < pages.length) {
      if (token !== findToken) return; // 被新的搜索取代
      const idx = st.scanned;
      const entry = pages[idx];
      let rec = null;
      try { rec = await getPageText(entry); } catch (_) { rec = null; }
      st.scanned = idx + 1;
      if (rec && st.term === term) {
        const hit = pageHitInfo(rec, term);
        if (hit) st.hits.push({ p: entry.number, n: hit.n });
      }
      if (stop(st)) return;
      // 大文档扫描时让出主线程，滚动/输入不被卡住
      if (++batch >= 6) { batch = 0; await new Promise((r) => setTimeout(r, 0)); }
    }
    st.done = true;
  }

  /** 清除上一次查找的高亮。 */
  function clearFindHighlight() {
    const marks = document.querySelectorAll('.textLayer span.mb-find-hit');
    for (let i = 0; i < marks.length; i++) marks[i].classList.remove('mb-find-hit');
  }

  /** 把文本层里的字符区间映射到覆盖它的 span 列表。 */
  function spansForRange(spans, from, to) {
    const out = [];
    let pos = 0;
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i];
      const t = sp.textContent || '';
      const s = pos;
      const e = pos + t.length;
      pos = e;
      if (e <= from) continue;
      if (s >= to) break;
      out.push(sp);
    }
    return out;
  }

  /** 在命中页里高亮命中处并滚动过去。 */
  function highlightMatch(entry, raw) {
    clearFindHighlight();
    const layer = entry && entry.textLayer;
    if (!layer) return false;
    const spans = layer.querySelectorAll('span');
    if (!spans.length) return false;
    const text = layer.textContent || '';
    const at = text.toLowerCase().indexOf(raw.toLowerCase());
    if (at < 0) return false;
    const hitSpans = spansForRange(spans, at, at + raw.length);
    if (!hitSpans.length) return false;
    for (let i = 0; i < hitSpans.length; i++) hitSpans[i].classList.add('mb-find-hit');
    // 滚动到命中处：目标落在视口 40% 高度，避开顶部固定工具栏
    let rect = null;
    try { rect = hitSpans[0].getBoundingClientRect(); } catch (_) { /* ignore */ }
    if (rect) {
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      const pageTop = entry.el ? entry.el.offsetTop : 0;
      let top = Math.round(window.scrollY + rect.top - Math.round(vh * 0.4));
      const minTop = Math.max(0, pageTop - tbPad());
      if (top < minTop) top = minTop;
      window.scrollTo(0, Math.max(0, top));
    }
    return true;
  }

  /**
   * 文档内查找：定位命中页 → 建文本层 → 高亮并跳转。
   * @param {string} text 关键词
   * @param {{forward?:boolean}} opts forward=false 表示找上一处
   */
  async function findInDocument(text, opts) {
    const o = opts || {};
    const forward = o.forward !== false;
    // restart：不管是不是同一个词，都从头找第一处（新搜索语义）。
    const restart = !!o.restart;
    const raw = String(text || '').trim();
    const needle = raw.toLowerCase();
    if (!needle) return { found: false, reason: 'empty' };
    const token = ++findToken;
    const st = findState;
    const changed = st.term !== needle;
    if (changed || restart) {
      st.term = needle;
      st.raw = raw;
      st.hits = [];
      st.scanned = 0;
      st.done = false;
      st.cursor = -1;
      if (changed) clearFindHighlight();
    }
    // 新关键词（或要求重来）→ 从文档开头找第一处；同一个词 → 按方向接着走。
    const cur = (changed || restart)
      ? 0
      : (st.cursor >= 0 && st.hits[st.cursor] ? st.hits[st.cursor].p : currentPage);
    let target = 0;
    if (forward) {
      for (let i = 0; i < st.hits.length; i++) {
        if (st.hits[i].p > cur) { target = st.hits[i].p; break; }
      }
      if (!target) {
        await scanPages(token, (s) => s.hits.some((h) => h.p > cur));
        if (token !== findToken) return { found: false, cancelled: true }; // 已被新搜索取代
        for (let i = 0; i < st.hits.length; i++) {
          if (st.hits[i].p > cur) { target = st.hits[i].p; break; }
        }
        if (!target && st.done && st.hits.length) target = st.hits[0].p; // 绕回第一处
      }
    } else {
      // 反向查找要知道当前页之前有哪些命中 → 升序扫描必须先扫过当前页
      if (!st.done && st.scanned <= cur) {
        await scanPages(token, (s) => s.scanned > cur);
        if (token !== findToken) return { found: false, cancelled: true }; // 已被新搜索取代
      }
      for (let i = st.hits.length - 1; i >= 0; i--) {
        if (st.hits[i].p < cur) { target = st.hits[i].p; break; }
      }
      if (!target && st.done && st.hits.length) target = st.hits[st.hits.length - 1].p;
    }
    if (!target) {
      clearFindHighlight();
      return { found: false, page: cur, hits: st.hits.length, scanned: st.scanned, total: pages.length, done: st.done };
    }
    const entry = pages[target - 1];
    if (entry && !entry.textBuilt) {
      try { await buildTextLayer(entry); } catch (_) { /* 建不了就只跳页 */ }
    }
    const exact = highlightMatch(entry, raw);
    st.cursor = -1;
    for (let i = 0; i < st.hits.length; i++) {
      if (st.hits[i].p === target) { st.cursor = i; break; }
    }
    currentPage = target;
    showHud();
    syncOutlineActive();
    let total = 0;
    for (let i = 0; i < st.hits.length; i++) total += st.hits[i].n || 1;
    return {
      found: true, page: target, index: st.cursor, hits: st.hits.length, total: total,
      scanned: st.scanned, pages: pages.length, done: st.done, exact
    };
  }

  /** 清空查找状态与高亮（宿主关闭查找栏时调用）。 */
  function clearFind() {
    findToken++;
    findState.term = '';
    findState.raw = '';
    findState.hits = [];
    findState.scanned = 0;
    findState.done = false;
    findState.cursor = -1;
    clearFindHighlight();
  }

  // ---------------- 朗读（TTS） ----------------
  // 用 Chromium 内置 speechSynthesis 逐句念整个文档。关键取舍：
  //  - 文本直接取 getPageText（与文本层共用同一份 getTextContent 缓存），
  //    句子字符区间用 pdf-speak-core.locateRange 对齐回文本层——
  //    getPageText 在 hasEOL 处插了 '\n' 而 textLayer.textContent 没有，
  //    所以精确匹配失配时要走忽略空白兜底（core 里已实现）；
  //  - 高亮只在现有 span 上加/去 class（同 mb-find-hit），绝不能重构
  //    文本层 DOM：标注锚点按 document.body 字符偏移计算，pdf.js 还会
  //    在缩放/翻页时销毁重建文本层；
  //  - 控制条/工具栏按钮都不产生文本节点（与工具栏同一条硬约束），
  //    语速与状态文字全走 data-* + CSS attr()；
  //  - 扫描件页（文本层无字）经宿主 OCR 兜底：工具栏命令 speak_ocr 由
  //    webview-preload 中继给宿主 → 主进程 ocrPageText → 宿主用
  //    executeJavaScript 回注 speakOcrResult。OCR 慢（数秒/页），期间
  //    控制条显示「OCR 中」，30 秒超时按跳过处理。
  // 切句/定位/语速档位是纯逻辑，真源在 pdf-speak-core.js（内联块在文件顶部，
  // 以 psc.* 引用），单测与内联同步见 tools/inline-pdf-speak.js。

  const SPEAK_RATE_MIN = 0.5;
  const SPEAK_RATE_MAX = 3;
  const SPEAK_OCR_TIMEOUT_MS = 30000;

  const speakState = {
    on: false,
    paused: false,
    page: 0,
    idx: 0,
    sents: [],
    rate: 1,
    token: 0,          // 会话代号：stop 后旧 utterance 的收尾事件不再驱动新会话
    jump: false,       // 手动跳句标记：本轮 utterance 结束后不自动前进
    replay: false,     // 暂停打断本句标记：恢复后整句重念（见 speakGate/speakPauseResume）
    pendingOcr: null,  // { page, resolve }：等待宿主回注 OCR 文本
    status: ''
  };
  let speakBarEl = null;

  function speakSupported() {
    try { return !!(window.speechSynthesis && typeof window.speechSynthesis.speak === 'function'); }
    catch (_) { return false; }
  }

  function pickSpeakVoice(lang) {
    let voices = [];
    try { voices = window.speechSynthesis.getVoices() || []; } catch (_) { voices = []; }
    if (!voices.length) return null;
    const want = String(lang || '').toLowerCase();
    for (let i = 0; i < voices.length; i++) {
      if (String(voices[i].lang || '').toLowerCase() === want) return voices[i];
    }
    const pre = want.split('-')[0];
    for (let i = 0; i < voices.length; i++) {
      if (String(voices[i].lang || '').toLowerCase().indexOf(pre) === 0) return voices[i];
    }
    return null;
  }

  function speakClearHighlight() {
    const marks = document.querySelectorAll('.textLayer span.mb-speak-hit');
    for (let i = 0; i < marks.length; i++) marks[i].classList.remove('mb-speak-hit');
  }

  /** 把当前念到的句子映射到文本层 span 并高亮、滚动到可视区（同 highlightMatch 的滚动口径）。 */
  function speakHighlight(entry, sent) {
    speakClearHighlight();
    if (!entry || !entry.textLayer || !sent) return false;
    const layer = entry.textLayer;
    const spans = layer.querySelectorAll('span');
    if (!spans.length) return false;
    const range = psc.locateRange(sent.text, layer.textContent || '');
    if (!range) return false;
    const hit = spansForRange(spans, range.from, range.to);
    if (!hit.length) return false;
    for (let i = 0; i < hit.length; i++) hit[i].classList.add('mb-speak-hit');
    let rect = null;
    try { rect = hit[0].getBoundingClientRect(); } catch (_) { rect = null; }
    if (rect) {
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      const pageTop = entry.el ? entry.el.offsetTop : 0;
      let top = Math.round(window.scrollY + rect.top - Math.round(vh * 0.4));
      const minTop = Math.max(0, pageTop - tbPad());
      if (top < minTop) top = minTop;
      window.scrollTo(0, Math.max(0, top));
    }
    return true;
  }

  function speakStatus() {
    return {
      on: speakState.on,
      paused: speakState.paused,
      page: speakState.page,
      idx: speakState.idx,
      sents: speakState.sents.length,
      rate: speakState.rate,
      total: pages.length,
      status: speakState.status
    };
  }

  /** 控制条与工具栏按钮的状态同步（全部是属性更新，不产生文本节点）。 */
  function speakSyncBar() {
    if (speakBarEl) {
      const play = document.getElementById('mbSpeakPlay');
      if (play) {
        const svgs = play.querySelectorAll('svg');
        // svgs[0] = 播放图标（当前停着，按下继续）；svgs[1] = 暂停图标（正在念）
        const showPlay = !speakState.on || speakState.paused;
        for (let i = 0; i < svgs.length; i++) {
          try { svgs[i].hidden = (i === 0) !== showPlay; } catch (_) { /* ignore */ }
        }
      }
      const rate = speakBarEl.querySelector('.speak-rate');
      if (rate) rate.setAttribute('data-label', speakState.rate.toFixed(1) + 'x');
      const st = speakBarEl.querySelector('.speak-status');
      if (st) st.setAttribute('data-label', speakState.status || '');
      try { speakBarEl.hidden = !speakState.on; } catch (_) { /* ignore */ }
    }
    const btn = document.getElementById('mbPdfSpeakBtn');
    if (btn) {
      try { btn.setAttribute('aria-pressed', speakState.on ? 'true' : 'false'); } catch (_) { /* ignore */ }
    }
  }

  /** 创建底部控制条（懒创建；按钮/标签全无文本节点，见 CSS 注释）。 */
  function speakEnsureBar() {
    if (speakBarEl && speakBarEl.isConnected) return speakBarEl;
    const bar = document.createElement('div');
    bar.id = 'mbPdfSpeakBar';
    bar.className = 'speak-bar';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', '朗读控制');
    const mkBtn = (id, label, svg) => {
      const b = document.createElement('button');
      b.id = id;
      b.type = 'button';
      b.className = 'tb-btn speak-btn';
      b.setAttribute('aria-label', label);
      b.title = label;
      b.innerHTML = svg;
      bar.appendChild(b);
      return b;
    };
    const sv = (d) => '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">' + d + '</svg>';
    mkBtn('mbSpeakPrev', '上一句',
      sv('<path d="M3 2.4v7.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M9.3 2.6 5.4 6l3.9 3.4z" fill="currentColor"/>'));
    mkBtn('mbSpeakPlay', '暂停 / 继续',
      sv('<path d="M3.4 2.2v7.6L9.6 6z" fill="currentColor"/>' /* 播放 */) +
      sv('<path d="M3.4 2.4v7.2M8.6 2.4v7.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' /* 暂停 */));
    mkBtn('mbSpeakNext', '下一句',
      sv('<path d="M9 2.4v7.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M2.7 2.6 6.6 6 2.7 9.4z" fill="currentColor"/>'));
    mkBtn('mbSpeakStop', '停止朗读',
      sv('<rect x="3" y="3" width="6" height="6" rx="1" fill="currentColor"/>'));
    mkBtn('mbSpeakRateDown', '减慢语速',
      sv('<path d="M2.2 6h7.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'));
    const rate = document.createElement('span');
    rate.className = 'speak-rate';
    rate.setAttribute('data-label', speakState.rate.toFixed(1) + 'x');
    bar.appendChild(rate);
    mkBtn('mbSpeakRateUp', '加快语速',
      sv('<path d="M6 2.2v7.6M2.2 6h7.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'));
    const st = document.createElement('span');
    st.className = 'speak-status';
    st.setAttribute('data-label', '');
    bar.appendChild(st);
    (document.body || document.documentElement).appendChild(bar);
    speakBarEl = bar;
    const on = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', fn);
    };
    on('mbSpeakPrev', () => speakJump(-1));
    on('mbSpeakPlay', () => speakPauseResume());
    on('mbSpeakNext', () => speakJump(1));
    on('mbSpeakStop', () => speakStop());
    on('mbSpeakRateDown', () => speakSetRate(psc.rateStep(speakState.rate, -1)));
    on('mbSpeakRateUp', () => speakSetRate(psc.rateStep(speakState.rate, 1)));
    return bar;
  }

  function speakSetRate(rate) {
    speakState.rate = Math.min(SPEAK_RATE_MAX, Math.max(SPEAK_RATE_MIN, Number(rate) || 1));
    speakSyncBar();
  }

  // ---------- 暂停恢复闸门 ----------
  // 【为什么需要】Chromium + Windows 语音下 speechSynthesis.pause() 常会直接让当前
  // utterance 触发 end 事件（平台行为差异），主循环若照常消费这次"结束"就会 idx++、
  // 高亮下一句——音频停了高亮却一路推进（用户实测踩到的正是这个）。
  // 约定：暂停时主循环在 speakGate() 处停住不放行；恢复时放行，并按 replay 标记
  // 把被打断的句子整句重念（pause 触发 end 意味着这句的后半段音频已丢失）。
  let speakResumeGate = null; // { promise, resolve } | null：null = 没有循环停在这里
  function speakGate() {
    if (!speakState.paused) return Promise.resolve();
    if (!speakResumeGate) {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      speakResumeGate = { promise: promise, resolve: resolve };
    }
    return speakResumeGate.promise;
  }
  function speakReleaseGate() {
    if (speakResumeGate) {
      const g = speakResumeGate;
      speakResumeGate = null;
      g.resolve();
    }
  }

  function speakStop() {
    speakState.token++;
    speakState.on = false;
    speakState.paused = false;
    speakState.jump = false;
    speakState.pendingOcr = null;
    speakState.sents = [];
    speakState.page = 0;
    speakState.idx = 0;
    speakState.status = '';
    speakReleaseGate(); // 停止时必须放行闸门，否则停在闸门上的旧循环永远不退出
    speakState.replay = false;
    try { window.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    // cancel 不保证清掉 paused 控制态（平台差异）：不清的话「暂停中停止→再开」
    // 的新 utterance 会排队却永远不出声。resume 空队列是幂等无害的。
    try { window.speechSynthesis.resume(); } catch (_) { /* ignore */ }
    speakClearHighlight();
    speakSyncBar();
  }

  /** 请求宿主 OCR 一页（扫描件兜底）；宿主回注 speakOcrResult 时 resolve。 */
  function speakOcrRequest(page) {
    return new Promise((resolve) => {
      speakState.pendingOcr = { page: page, resolve: resolve };
      sendToolbarCmd('speak_ocr', { page: page });
      setTimeout(() => {
        if (speakState.pendingOcr && speakState.pendingOcr.page === page) {
          speakState.pendingOcr = null;
          resolve({ text: '', error: 'OCR 请求超时' });
        }
      }, SPEAK_OCR_TIMEOUT_MS);
    });
  }

  /** 宿主回注 OCR 结果（executeJavaScript 调用）；返回是否已对上等待中的请求。 */
  function speakOcrResult(page, text, error) {
    const p = speakState.pendingOcr;
    if (!p || p.page !== Number(page)) return false;
    speakState.pendingOcr = null;
    p.resolve({ text: String(text || ''), error: String(error || '') });
    return true;
  }

  /** 念一句话；resolve 时机 = utterance 结束/出错/兜底超时（防事件丢失卡死链条）。 */
  function speakUtter(text) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try {
        const u = new SpeechSynthesisUtterance(text);
        u.rate = speakState.rate;
        u.lang = psc.isCjkDominant(text) ? 'zh-CN' : 'en-US';
        const v = pickSpeakVoice(u.lang);
        if (v) u.voice = v;
        u.onend = finish;
        u.onerror = finish;
        window.speechSynthesis.speak(u);
        // 兜底：onend/onerror 都可能丢（Chromium 的已知毛病），超时放行让
        // 高亮跟上下文继续走；念长句时给足时间（0.9s/字，再随语速折算）。
        setTimeout(finish, Math.max(10000, Math.round(text.length * 900 / speakState.rate)));
      } catch (_) {
        finish();
      }
    });
  }

  /** 前进一页（朗读顺序推进）；返回 false 表示朗读已结束/被停止。 */
  function speakAdvance() {
    speakClearHighlight();
    if (!speakState.on) return false;
    if (speakState.page >= pages.length) {
      speakState.status = '全文读完';
      speakSyncBar();
      speakStop();
      return false;
    }
    speakState.page += 1;
    speakState.idx = 0;
    goToPage(speakState.page);
    return true;
  }

  /** 朗读主循环：逐句 → 念完一页自动翻页 → 直到全文结束或被停止。 */
  async function speakRun() {
    const myToken = speakState.token; // 防陈旧循环：stop→start 连按后，被放行的旧循环必须退出
    const stale = () => !speakState.on || speakState.token !== myToken;
    for (;;) {
      if (stale()) return;
      const pageNo = speakState.page;
      const entry = pages[pageNo - 1];
      if (!entry) { speakStop(); return; }
      let sents = [];
      let ocrOnly = false;
      try { await buildTextLayer(entry); } catch (_) { /* 建不了按无文本层处理 */ }
      if (stale()) return;
      try {
        const rec = await getPageText(entry);
        sents = psc.buildPageSentences(rec && rec.text || '');
      } catch (_) { sents = []; }
      if (stale()) return;
      if (!sents.length) {
        // 扫描件页：文本层无字 → 宿主 OCR 兜底；OCR 拿不到文本就跳过该页。
        speakState.status = '第' + pageNo + '页 · OCR 中…';
        speakSyncBar();
        const r = await speakOcrRequest(pageNo);
        if (stale()) return;
        const text = String(r.text || '').trim();
        if (!text) {
          speakState.status = '第' + pageNo + '页 · ' + (r.error || '无文本，已跳过');
          speakSyncBar();
          if (!speakAdvance()) return;
          continue;
        }
        sents = psc.buildPageSentences(text);
        ocrOnly = true; // OCR 文本没有文本层 span，只念不高亮，状态条显示进度
      }
      speakState.sents = sents;
      if (speakState.idx >= sents.length) speakState.idx = 0;
      while (speakState.on && speakState.idx < sents.length) {
        // 暂停期间不推进：停在当前句上（含"暂停点击发生在两句之间"的情形）。
        if (speakState.paused) {
          await speakGate();
          if (stale()) return;
          if (speakState.replay) { speakState.replay = false; continue; }
        }
        const sent = sents[speakState.idx];
        if (!ocrOnly) speakHighlight(entry, sent);
        speakState.status = '第' + pageNo + '页 · 第' + (speakState.idx + 1) + '/' + sents.length + '句';
        speakSyncBar();
        await speakUtter(sent.text);
        if (stale()) return;
        if (speakState.jump) { speakState.jump = false; continue; }
        // 暂停若打断了本句朗读（pause 触发了 end），恢复后整句重念而不是跳下一句。
        if (speakState.paused) {
          await speakGate();
          if (stale()) return;
          if (speakState.replay) { speakState.replay = false; continue; }
        }
        speakState.idx++;
      }
      if (stale()) return;
      if (!speakAdvance()) return;
    }
  }

  async function speakStart() {
    if (!pages.length) return speakStatus();
    if (!speakSupported()) {
      speakState.status = '当前环境不支持朗读';
      speakEnsureBar();
      speakSyncBar();
      return speakStatus();
    }
    speakEnsureBar();
    speakState.token++;
    speakState.on = true;
    speakState.paused = false;
    speakState.jump = false;
    speakState.page = Math.max(1, Math.min(pages.length, currentPage));
    speakState.idx = 0;
    speakState.status = '准备中…';
    speakSyncBar();
    speakRun();
    return speakStatus();
  }

  function speakToggle() {
    if (speakState.on) speakStop();
    else speakStart();
    return speakStatus();
  }

  function speakPauseResume() {
    if (!speakState.on || speakState.pendingOcr) return speakStatus();
    try {
      if (speakState.paused) {
        window.speechSynthesis.resume();
        speakState.paused = false;
        if (speakResumeGate) {
          // 循环停在闸门上 = 暂停时本句 utterance 已经被 end 掉（后半段音频丢失），
          // 放行闸门让循环消费 replay 标记、整句重念。不能在这里清 replay——
          // 闸门唤醒是微任务，若先清标记循环会误以为没被打断而跳到下一句。
          speakReleaseGate();
        } else {
          // 闸门未启用 = 当前 utterance 还挂着（pause 真正挂起了它），resume 后
          // onend 会在念完时自然到来，无需重念，清掉没用上的 replay 标记。
          speakState.replay = false;
        }
      } else {
        speakState.replay = true; // 暂停可能吞掉本句后半段；由闸门处决定是否重念
        window.speechSynthesis.pause();
        speakState.paused = true;
      }
    } catch (_) { /* ignore */ }
    speakSyncBar();
    return speakStatus();
  }

  /** 手动跳句：cancel 掉当前 utterance（其收尾事件会放行等待中的循环），
   *  循环看到 jump 标记不自动前进、直接从新 idx 继续；idx 越过页尾时由
   *  主循环自然翻页。向后跨页回上一页第一句。 */
  function speakJump(dir) {
    if (!speakState.on) return speakStatus();
    if (dir > 0) {
      speakState.idx = speakState.idx + 1;
    } else if (speakState.idx > 0) {
      speakState.idx = speakState.idx - 1;
    } else if (speakState.page > 1) {
      speakState.page -= 1;
      goToPage(speakState.page);
      speakState.idx = 0;
    } else {
      return speakStatus(); // 已在第一页第一句，往后跳没有上一句
    }
    speakState.jump = true;
    speakState.paused = false;
    speakState.replay = false; // 跳句语义覆盖重念语义
    speakReleaseGate();        // 暂停中跳句：放行停在闸门上的循环，让它消费 jump
    try { window.speechSynthesis.cancel(); } catch (_) { /* ignore */ }
    try { window.speechSynthesis.resume(); } catch (_) { /* ignore */ }
    speakSyncBar();
    return speakStatus();
  }

  // 工具栏「朗读」开关
  (function () {
    const btn = document.getElementById('mbPdfSpeakBtn');
    if (btn) btn.addEventListener('click', () => speakToggle());
  })();

  async function fitScale() {
    const first = await pdfDoc.getPage(1);
    const base = first.getViewport({ scale: 1 });
    const avail = Math.max(320, (document.documentElement.clientWidth || 900) - 36);
    // 打开时定一个布局基线，后续 resize 不重建文本层（字符偏移因此保持稳定）。
    return Math.min(2.4, Math.max(0.6, avail / base.width));
  }

  async function buildSkeleton() {
    state.total = pdfDoc.numPages;
    baseScale = await fitScale();
    scale = baseScale;
    // 布局缩放定下来后立刻刷新标签（此时才知道文档实际放大倍数）
    updateZoomLabel();
    // 分批并发取页 + 每批用 DocumentFragment 一次挂载：
    // 数百页时逐页串行 await getPage 会把打开拖成 O(N) 次往返，逐页 appendChild
    // 还会反复触发布局；页面节点、顺序、尺寸口径与原来完全一致。
    // 未渲染的 canvas 先设 0×0：默认 300×150 的 backing store 会随页数线性占用内存
    // （显示尺寸由 pdf-viewer.css 的 .page canvas{width:100%;height:100%} 决定）。
    const BATCH = 8;
    for (let start = 0; start < pdfDoc.numPages; start += BATCH) {
      const end = Math.min(pdfDoc.numPages, start + BATCH);
      const nums = [];
      for (let n = start + 1; n <= end; n++) nums.push(n);
      const loaded = await Promise.all(nums.map((n) => pdfDoc.getPage(n)));
      const frag = document.createDocumentFragment();
      for (let k = 0; k < loaded.length; k++) {
        const i = start + k;
        const page = loaded[k];
        const baseViewport = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale });
        const el = document.createElement('div');
        el.className = 'page';
        el.dataset.pageNumber = String(i + 1);
        const w0 = Math.round(viewport.width);
        const h0 = Math.round(viewport.height);
        el.style.width = w0 + 'px';
        el.style.height = h0 + 'px';
        const canvas = document.createElement('canvas');
        canvas.width = 0;
        canvas.height = 0;
        const textLayer = document.createElement('div');
        textLayer.className = 'textLayer';
        el.appendChild(canvas);
        el.appendChild(textLayer);
        frag.appendChild(el);
        pages.push({
          number: i + 1, el, canvas, textLayer,
          baseWidth: baseViewport.width, baseHeight: baseViewport.height,
          styleW: w0, styleH: h0,
          rendered: false, renderedScale: 0, renderedDpr: 0, renderingScale: 0, renderingDpr: 0,
          renderBusy: false, renderTask: null, renderGen: 0, renderDirty: false,
          visible: false, farAway: false, textBuilt: false
        });
      }
      pagesEl.appendChild(frag);
    }
  }

  function watchCanvases() {
    if (!('IntersectionObserver' in window)) {
      pages.forEach((p) => { p.visible = true; renderCanvas(p); });
      return;
    }
    // 渲染触发区沿用 800px；另开一个 2400px 的「保留区」观察器决定何时释放
    // 画布像素缓冲。两个阈值错开形成滞回：小幅来回滚动不会反复释放/重建，
    // 真正远离视口的页面才释放，内存不随访问过的页数线性增长。
    observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const entry = pages[Number(e.target.dataset.pageIndex)];
        if (!entry) continue;
        entry.visible = !!e.isIntersecting;
        if (entry.visible) {
          entry.farAway = false;
          renderCanvas(entry);
        } else if (entry.farAway) {
          releaseCanvas(entry);
        }
      }
    }, { rootMargin: '800px 0px' });
    releaseObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const entry = pages[Number(e.target.dataset.pageIndex)];
        if (!entry) continue;
        entry.farAway = !e.isIntersecting;
        if (entry.farAway && !entry.visible) releaseCanvas(entry);
      }
    }, { rootMargin: '2400px 0px' });
    pages.forEach((p, i) => {
      p.el.dataset.pageIndex = String(i);
      observer.observe(p.el);
      releaseObserver.observe(p.el);
    });
  }

  // ---------------- 目录面板（PDF 原生 outline） ----------------
  // Chrome 的 PDF 阅读器有目录边栏，这里用 pdf.js 的 getOutline() 读原生目录树。
  // 两条硬约束：
  //  1. 面板里的文字一律用 data-* + CSS attr() 渲染，不产生文本节点——
  //     标注锚点是 document.body.textContent 的字符偏移，文本流必须保持干净；
  //  2. 抽屉是 fixed 覆盖层，不参与布局——offsetTop / fitScale / 标注偏移
  //     都不受开合影响。
  const MAX_OUTLINE_ITEMS = 2000;

  /** 把 getOutline() 的 {title,dest,items[]} 树按深度优先拍平。
   *  条目带 parent（父条目在 out 中的下标，顶层 -1）与 hasKids，供折叠树
   *  判断可见性；默认收起：有子级的条目要显式展开后才渲染子级。 */
  function flattenOutline(nodes, depth, out, parent) {
    if (!Array.isArray(nodes) || out.length >= MAX_OUTLINE_ITEMS) return;
    for (const n of nodes) {
      if (out.length >= MAX_OUTLINE_ITEMS) return;
      // 嵌套数组是旧版 pdf.js 的树形表示，这里只做防御性兼容。
      if (Array.isArray(n)) { flattenOutline(n, depth, out, parent); continue; }
      if (!n || typeof n !== 'object') continue;
      const title = String(n.title == null ? '' : n.title)
        .replace(/\s+/g, ' ').trim().slice(0, 200);
      const kids = Array.isArray(n.items) ? n.items : null;
      if (title) {
        const idx = out.length;
        out.push({ title, dest: n.dest || null, depth, parent, hasKids: false });
        if (kids && kids.length) {
          out[idx].hasKids = true;
          flattenOutline(kids, depth + 1, out, idx);
        }
      } else if (kids && kids.length) {
        // 无标题条目不占槽位，子级直接按原层级继续递归。
        flattenOutline(kids, depth + 1, out, parent);
      }
    }
  }

  /** 目录目标 → 1 起的页码；解析不出返回 0（条目保留但置灰、不可点）。 */
  async function outlineDestToPage(dest) {
    if (!pdfDoc || !dest) return 0;
    let d = dest;
    try {
      if (typeof d === 'string') d = await pdfDoc.getDestination(d);
    } catch (_) { return 0; }
    if (!Array.isArray(d) || !d.length) return 0;
    const first = d[0];
    try {
      if (typeof first === 'number') return first + 1;
      if (first && typeof first === 'object' && pdfDoc.getPageIndex) {
        const idx = await pdfDoc.getPageIndex(first);
        return Number.isFinite(idx) && idx >= 0 ? idx + 1 : 0;
      }
    } catch (_) { return 0; }
    return 0;
  }

  /** 首次打开才解析（getOutline + dest→页码），结果缓存；分批并发避免阻塞。 */
  function loadOutline() {
    if (outlineItems) return Promise.resolve(outlineItems);
    if (outlineLoading) return outlineLoading;
    outlineLoading = (async () => {
      let raw = null;
      try { raw = await pdfDoc.getOutline(); } catch (_) { raw = null; }
      const flat = [];
      flattenOutline(Array.isArray(raw) ? raw : [], 0, flat, -1);
      const items = [];
      for (let i = 0; i < flat.length; i += 24) {
        const batch = flat.slice(i, i + 24);
        const pagesOf = await Promise.all(batch.map((it) =>
          it.dest ? outlineDestToPage(it.dest) : Promise.resolve(0)));
        for (let k = 0; k < batch.length; k++) {
          items.push({
            title: batch[k].title, page: pagesOf[k] || 0, depth: batch[k].depth,
            parent: batch[k].parent, hasKids: batch[k].hasKids
          });
        }
      }
      // 展开状态下标属于当前文档的 items，重新解析时全部收起（默认收起）。
      outlineExpanded.clear();
      outlineItems = items;
      return items;
    })();
    return outlineLoading;
  }

  function outlineMsg(label) {
    const msg = document.createElement('div');
    msg.className = 'outline-msg';
    msg.setAttribute('data-label', label);
    return msg;
  }

  /** 折叠树可见性：整条祖先链都展开才显示（默认全收起，只见顶层）。 */
  function outlineItemVisible(it) {
    let p = it ? it.parent : -1;
    let guard = 0;
    while (p != null && p >= 0 && guard++ < 64) {
      if (!outlineExpanded.has(p)) return false;
      p = outlineItems[p] ? outlineItems[p].parent : -1;
    }
    return true;
  }

  function buildOutlineItem(it, idx) {
    const el = document.createElement('div');
    el.className = it.page ? 'outline-item' : 'outline-item no-page';
    el.setAttribute('data-title', it.title);
    el.setAttribute('data-level', String(it.depth + 1));
    el.setAttribute('data-idx', String(idx));
    el.style.paddingLeft = (12 + it.depth * 14) + 'px';
    if (it.hasKids) {
      el.setAttribute('data-children', '1');
      if (outlineExpanded.has(idx)) el.classList.add('expanded');
      // 展开箭头：真实空元素 + CSS ::before content（纯图形，不产生文本节点）。
      // left 落在本级缩进的留白槽里（正文起点 12+depth*14 减去 12px 槽宽）。
      const tw = document.createElement('span');
      tw.className = 'twisty';
      tw.style.left = Math.max(0, it.depth * 14) + 'px';
      el.appendChild(tw);
    }
    if (it.page) {
      el.setAttribute('data-page', String(it.page));
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.setAttribute('aria-label', it.title + '，第 ' + it.page + ' 页');
    } else {
      el.setAttribute('aria-label', it.title);
    }
    return el;
  }

  function renderOutline() {
    if (!outlinePanelEl) return;
    while (outlinePanelEl.firstChild) outlinePanelEl.removeChild(outlinePanelEl.firstChild);
    outlineActiveEl = null;
    if (!outlineItems) {
      outlinePanelEl.appendChild(outlineMsg('正在解析目录…'));
      return;
    }
    if (!outlineItems.length) {
      outlinePanelEl.appendChild(outlineMsg('此文档没有目录'));
      return;
    }
    const frag = document.createDocumentFragment();
    outlineItems.forEach((it, idx) => {
      if (outlineItemVisible(it)) frag.appendChild(buildOutlineItem(it, idx));
    });
    outlinePanelEl.appendChild(frag);
  }

  /** 高亮当前章节目录（页码 ≤ 当前页的最后一条），并只在面板内滚动它。 */
  function syncOutlineActive() {
    if (!outlineOpen || !outlinePanelEl) return;
    const els = outlinePanelEl.querySelectorAll('.outline-item[data-page]');
    let active = null;
    for (const el of els) {
      const p = Number(el.getAttribute('data-page')) || 0;
      if (p > 0 && p <= currentPage) active = el;
    }
    if (active === outlineActiveEl) return;
    if (outlineActiveEl) outlineActiveEl.classList.remove('active');
    outlineActiveEl = active;
    if (!active) return;
    active.classList.add('active');
    // 手动滚面板自身：scrollIntoView 可能连带滚动窗口，干扰阅读位置。
    const pr = outlinePanelEl.getBoundingClientRect();
    const ir = active.getBoundingClientRect();
    if (ir.top < pr.top + 4 || ir.bottom > pr.bottom - 4) {
      outlinePanelEl.scrollTop += Math.round(ir.top - pr.top - (pr.height - ir.height) / 2);
    }
  }

  function setOutlineOpen(open) {
    if (!outlineBtnEl || !outlinePanelEl) return;
    outlineOpen = !!open;
    outlineBtnEl.classList.toggle('active', outlineOpen);
    outlineBtnEl.setAttribute('aria-expanded', outlineOpen ? 'true' : 'false');
    if (!outlineOpen) {
      outlinePanelEl.classList.remove('open');
      return;
    }
    outlinePanelEl.hidden = false;
    // 先让关闭态（translateX(-100%)）生效一次再加 .open，滑入过渡才会播放。
    void outlinePanelEl.offsetWidth;
    outlinePanelEl.classList.add('open');
    renderOutline(); // 未解析时先显示「正在解析目录…」
    if (outlineItems) {
      syncOutlineActive();
      return;
    }
    loadOutline().then(() => {
      if (!outlineOpen) return; // 解析期间已被关掉：不必再渲染
      renderOutline();
      syncOutlineActive();
    });
  }

  if (outlineBtnEl) {
    // 按钮是纯图标（内联 SVG 三行列表 = 目录图形），不显示文字；
    // 可访问性靠 aria-label/title 属性，不产生文本节点。
    outlineBtnEl.addEventListener('click', () => setOutlineOpen(!outlineOpen));
  }
  if (outlinePanelEl) {
    // 事件委托：一个监听器服务全部目录条目（条目多时省内存）。
    const onActivate = (e) => {
      // 点在展开箭头上不算「跳页」——那是折叠/展开操作。
      if (e.target && e.target.closest && e.target.closest('.twisty')) return;
      const item = e.target && e.target.closest
        ? e.target.closest('.outline-item[data-page]') : null;
      if (!item) return;
      const p = Number(item.getAttribute('data-page')) || 0;
      if (p > 0) goToPage(p);
    };
    outlinePanelEl.addEventListener('click', onActivate);
    // 有子级的条目：点箭头展开/收起该子树（默认收起），不触发跳页。
    outlinePanelEl.addEventListener('click', (e) => {
      const tw = e.target && e.target.closest ? e.target.closest('.twisty') : null;
      if (!tw) return;
      const item = tw.closest('.outline-item[data-children]');
      if (!item) return;
      const idx = Number(item.getAttribute('data-idx'));
      if (!Number.isFinite(idx)) return;
      if (outlineExpanded.has(idx)) outlineExpanded.delete(idx);
      else outlineExpanded.add(idx);
      renderOutline();
      syncOutlineActive();
    });
    outlinePanelEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (!e.target || !e.target.closest) return;
      if (e.target.closest('.twisty')) return;
      if (!e.target.closest('.outline-item[data-page]')) return;
      e.preventDefault();
      onActivate(e);
    });
  }
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && outlineOpen) setOutlineOpen(false);
  });

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('load failed: ' + src));
      document.head.appendChild(s);
    });
  }

  async function openDocument() {
    const res = await fetch(dataUrl);
    if (!res.ok) throw new Error('PDF 读取失败（' + res.status + '）');
    const bytes = new Uint8Array(await res.arrayBuffer());
    const opts = {
      data: bytes,
      isEvalSupported: false,
      disableRange: true,
      disableStream: true,
      useSystemFonts: true
    };
    try {
      return await lib.getDocument(opts).promise;
    } catch (e) {
      // 自定义 scheme 下 Worker 若不可用，退回 fake worker（预加载 worker 脚本）。
      if (!window.pdfjsWorker) {
        try { await loadScript(workerUrl); } catch (_) { /* ignore */ }
      }
      if (lib.PDFWorkerUtil) lib.PDFWorkerUtil.isWorkerDisabled = true;
      return await lib.getDocument(opts).promise;
    }
  }

  (async function boot() {
    try {
      pdfDoc = await openDocument();
      await buildSkeleton();
      watchCanvases();
      // 文档骨架就绪后才露出目录按钮；fatal 路径（打开失败）不会走到这里。
      if (outlineBtnEl) outlineBtnEl.hidden = false;
      // 工具栏同步露出：此时总页数已知，页码框/总数有值；
      // 并让宿主把当前缩放百分比推过来（新开标签时标签不停留在默认 100%）。
      if (tbEl) {
        tbEl.hidden = false;
        syncToolbarPage();
        try { window.dispatchEvent(new Event('mb-pdf-toolbar-ready')); } catch (_) { /* ignore */ }
      }
      currentPage = Math.min(state.total, Math.max(1, pageFromHash() || 1));
      if (currentPage > 1) goToPage(currentPage);
      if (pendingPage) {
        const queued = pendingPage;
        pendingPage = 0;
        goToPage(queued);
      }
      window.addEventListener('scroll', onScroll, { passive: true });
      window.addEventListener('hashchange', () => {
        const n = pageFromHash();
        if (n) goToPage(n);
      });

      // 文本层逐页构建、每页让出事件循环，首屏页优先：书级 PDF（数百页）原先
      // 一口气跑完整个循环要数分钟，渲染进程被饿死（滚动/输入/CDP evaluate
      // 全部排队），标签像冻住。现在当前页及邻近页先建，其余经
      // requestIdleCallback（回退 setTimeout）排队，主线程全程保持响应。
      // 注意：mb-pdf-text-ready 仍然等**全部**页建完才发——标注锚点是全文字符
      // 偏移，构建未完成就铺标注会在部分文本上包错偏移。
      const used = new Array(pages.length).fill(false);
      const order = [];
      for (let d = 0; d <= 3 && order.length < pages.length; d++) {
        for (const n of [currentPage - d, currentPage + d]) {
          const idx = n - 1;
          if (idx >= 0 && idx < pages.length && !used[idx]) { used[idx] = true; order.push(idx); }
        }
      }
      for (let i = 0; i < pages.length; i++) {
        if (!used[i]) { used[i] = true; order.push(i); }
      }
      let built = 0;
      let lastTextProgressAt = 0;
      const schedule = (fn) => {
        if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 500 });
        else setTimeout(fn, 0);
      };
      // 每建好一页文本层就通知宿主（节流 ≥1 秒）：书级 PDF 全量文本层要数分钟，
      // 宿主据此让问答标记等「不等全书建完」先落地。
      const notifyTextProgress = () => {
        const now = Date.now();
        if (now - lastTextProgressAt < 1000) return;
        lastTextProgressAt = now;
        try { window.dispatchEvent(new Event('mb-pdf-text-progress')); } catch (_) { /* ignore */ }
      };
      const buildNext = () => {
        if (built >= order.length) {
          state.ready = true;
          window.__mbPdfViewer.ready = true;
          try { window.dispatchEvent(new Event('mb-pdf-text-ready')); } catch (_) { /* ignore */ }
          return;
        }
        // resize / 适应宽度 / 布局缩放期间先让路：后台文本层构建不抢交互帧的
        // 主线程，手停后继续排空队列（最终仍全部建完并发 mb-pdf-text-ready）。
        if (Date.now() < textBuildPauseUntil) { schedule(buildNext); return; }
        buildTextLayer(pages[order[built++]]).then(() => { notifyTextProgress(); schedule(buildNext); });
      };
      schedule(buildNext);
    } catch (e) {
      fatal('PDF 打开失败：' + ((e && e.message) || String(e)));
    }
  })();

  /** 宿主检测到 webview 尺寸变化时直接调用（不依赖 guest 的 resize 事件/定时器）。 */
  function refitWidth() {
    if (!pages.length) return false;
    // 标签隐藏（display:none）时视口宽度为 0：此时 clientWidth 兜底成 900、
    // 拟合算出的百分比没有意义，直接跳过；等宿主重新显示标签、尺寸真实恢复
    // 后由 ResizeObserver / fitWatch 再触发一轮。
    if (!document.documentElement.clientWidth) return false;
    if (!fitMode) setFitMode(true, false);
    noteFitViewportChange();
    return true;
  }

  window.__mbPdfViewer = {
    ready: false,
    getState() {
      return {
        page: computePage(),
        total: state.total,
        ready: state.ready,
        filePath: state.filePath,
        fitWidth: fitMode,
        dark: document.documentElement.classList.contains('mb-pdf-dark')
      };
    },
    goToPage,
    // 宿主直接下发夜间阅读状态（executeJavaScript 调用；与 mb-pdf-dark 推送等效）。
    setDark,
    // 宿主推送缩放百分比（更新工具栏标签）；不存在时宿主的推送脚本会跳过。
    setZoomPercent: setToolbarZoom,
    // 「适应宽度」所需的缩放百分比：只算不改，实际缩放仍由宿主执行。
    fitWidthPercent,
    // 宿主侧 ResizeObserver 触发的适应宽度重算。
    refitWidth,
    // 文档内查找：文本层懒加载，未建页面 Chromium 的 findInPage 搜不到，
    // 由阅读器自己扫文档定位命中页并跳转高亮（宿主通过 executeJavaScript 调用）。
    find: findInDocument,
    clearFind,
    // 朗读（TTS）：宿主/诊断经 executeJavaScript 调用；speakOcrResult 由宿主
    // 在 OCR 兜底完成后回注（见 renderer.js 的 speak_ocr 分支）。
    speakToggle: speakToggle,
    speakStop: speakStop,
    speakStatus: speakStatus,
    speakPauseResume: speakPauseResume,
    speakNext: () => speakJump(1),
    speakPrev: () => speakJump(-1),
    speakSetRate: speakSetRate,
    speakOcrResult: speakOcrResult
  };
})();
