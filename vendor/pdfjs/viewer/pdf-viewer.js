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
  const lib = window.pdfjsLib;

  let pdfDoc = null;
  let pages = [];
  let scale = 1;
  let currentPage = 1;
  let hudTimer = 0;
  let observer = null;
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
    let page = 1;
    for (let i = 0; i < pages.length; i++) {
      const el = pages[i].el;
      if (el.offsetTop <= y) page = i + 1;
      else break;
    }
    return page;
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
   * PDF 有两层缩放：布局缩放（打开时按宽度铺满算出的固定比例，为了文本层
   * 字符偏移稳定不再变）与应用缩放（宿主 setZoomLevel 整帧放大）。屏幕上文档
   * 的真实大小是两者之积；只显示应用缩放会漏掉布局缩放那一层——阅读区比
   * 页面窄时标签写着 100%，文档实际只有 67%。所以标签按文档倍数显示。
   */
  function docZoomPct() {
    return Math.max(1, Math.round((scale || 1) * tbZoomPct));
  }

  function updateZoomLabel() {
    if (tbZoomLabel) tbZoomLabel.setAttribute('data-label', docZoomPct() + '%');
  }

  /** 宿主推送的应用缩放百分比（菜单 / Ctrl+滚轮 / 智能体 zoom 都会推）。 */
  function setToolbarZoom(pct) {
    tbZoomPct = Math.max(30, Math.min(300, Math.round(Number(pct) || 100)));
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
      if (next == null) next = Math.min(300, cur + 10);
    } else {
      for (let i = TB_ZOOM_PRESETS.length - 1; i >= 0; i--) {
        if (TB_ZOOM_PRESETS[i] < cur - 0.5) { next = TB_ZOOM_PRESETS[i]; break; }
      }
      if (next == null) next = Math.max(30, cur - 10);
    }
    const appPct = Math.round(next / (scale || 1));
    return Math.max(30, Math.min(300, appPct));
  }

  /**
   * 「适应宽度」：让页面宽度撑满阅读区宽度。
   *
   * 实现走**宿主缩放**（webview.setZoomLevel），而不是改阅读器内部 scale
   * 重建页面：文本层的 --scale-factor 必须与画布 scale 一致，重建文本层在
   * 书级 PDF 上要几分钟，还会动到标注锚点依赖的字符偏移；浏览器级缩放把
   * 画布与文本层一起等比放大，两者始终对齐，且是即时的。
   *
   * 不能固定派发 100%：布局缩放 scale 只在打开时按当时宽度算一次，之后
   * 窗口缩放 / 侧边栏开合 / 并排视图都会改变阅读区宽度，此时 100% 既可能
   * 超出阅读区出现横向滚动，也可能留下大片空白。
   *
   * 推导（记当前应用缩放 Z = tbZoomPct / 100）：
   *   Chromium 页面缩放会改变布局视口：clientWidth 与 Z 大致成反比，
   *   所以阅读区在 100% 口径下的宽度 Wd = clientWidth * Z（与缩放无关，只随
   *   宿主给的 webview 宽度变化）；页面元素 CSS 宽 P 在打开后固定不变。
   *   目标态要求「P = 视口 CSS 宽 - 边距」，对应 100% 口径宽度：
   *     Z' * (P + TB_FIT_MARGIN) = Wd  →  pct' = pct * clientWidth / (P + 边距)。
   * 结果按宿主允许的 30%~300% 夹取。
   */
  const TB_FIT_MARGIN = 36;

  async function fitWidthPercent() {
    const entry = pages[0];
    if (!pdfDoc || !entry || !entry.el) return null;
    // 页面实际 CSS 宽度（.page 元素宽度 = 画布宽度，最贴近渲染值）
    const pageCssWidth = entry.el.offsetWidth;
    if (!pageCssWidth) return null;
    const clientW = document.documentElement.clientWidth || 900;
    const pct = tbZoomPct || 100;
    const next = Math.round(pct * clientW / (pageCssWidth + TB_FIT_MARGIN));
    return Math.max(30, Math.min(300, next));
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
    onBtn('mbTbZoomOut', () => sendToolbarCmd('zoom', { percent: nextAppPct(-1) }));
    // 「适应宽度」：算出撑满宽度所需的百分比，交给宿主按该比例缩放。
    if (tbFitWidthBtn) {
      tbFitWidthBtn.addEventListener('click', async () => {
        const pct = await fitWidthPercent();
        if (pct == null) return;
        sendToolbarCmd('zoom', { percent: pct });
      });
    }
    onBtn('mbTbZoomIn', () => sendToolbarCmd('zoom', { percent: nextAppPct(1) }));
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
  window.addEventListener('mb-pdf-zoom', (e) => {
    const pct = e && e.detail ? Number(e.detail.percent) : NaN;
    if (Number.isFinite(pct)) setToolbarZoom(pct);
  });

  async function renderCanvas(entry) {
    if (!entry || entry.rendered || entry.rendering || !pdfDoc) return;
    entry.rendering = true;
    try {
      const page = await pdfDoc.getPage(entry.number);
      const viewport = page.getViewport({ scale });
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      const canvas = entry.canvas;
      canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
      canvas.style.width = Math.round(viewport.width) + 'px';
      canvas.style.height = Math.round(viewport.height) + 'px';
      const ctx = canvas.getContext('2d', { alpha: false });
      await page.render({
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null
      }).promise;
      entry.rendered = true;
    } catch (_) {
      /* 单页渲染失败不影响其它页 */
    }
    entry.rendering = false;
  }

  async function buildTextLayer(entry) {
    if (!entry) return;
    // 已经建好就别再渲染一次：文档查找可能提前建了某一页的文本层，
    // 重复渲染会让该页正文在 DOM 里出现两遍 → 标注字符偏移全错。
    if (entry.textBuilt) return;
    try {
      const page = await pdfDoc.getPage(entry.number);
      const viewport = page.getViewport({ scale });
      // 文本层与文档查找共用同一份页面文本缓存：同一页只解析一次内容流。
      const rec = await getPageText(entry);
      // pdf.js 3.11：textContentSource 是当前参数；--scale-factor 必须与 viewport.scale 一致。
      entry.textLayer.style.setProperty('--scale-factor', String(scale));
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

  async function fitScale() {
    const first = await pdfDoc.getPage(1);
    const base = first.getViewport({ scale: 1 });
    const avail = Math.max(320, (document.documentElement.clientWidth || 900) - 36);
    // 固定一个布局缩放，不随窗口 resize 重建文本层（字符偏移因此保持稳定）。
    return Math.min(2.4, Math.max(0.6, avail / base.width));
  }

  async function buildSkeleton() {
    state.total = pdfDoc.numPages;
    scale = await fitScale();
    // 布局缩放定下来后立刻刷新标签（此时才知道文档实际放大倍数）
    updateZoomLabel();
    for (let i = 0; i < pdfDoc.numPages; i++) {
      const page = await pdfDoc.getPage(i + 1);
      const viewport = page.getViewport({ scale });
      const el = document.createElement('div');
      el.className = 'page';
      el.dataset.pageNumber = String(i + 1);
      el.style.width = Math.round(viewport.width) + 'px';
      el.style.height = Math.round(viewport.height) + 'px';
      const canvas = document.createElement('canvas');
      const textLayer = document.createElement('div');
      textLayer.className = 'textLayer';
      el.appendChild(canvas);
      el.appendChild(textLayer);
      pagesEl.appendChild(el);
      pages.push({ number: i + 1, el, canvas, textLayer, rendered: false, rendering: false, textBuilt: false });
    }
  }

  function watchCanvases() {
    if (!('IntersectionObserver' in window)) {
      pages.forEach((p) => renderCanvas(p));
      return;
    }
    observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const entry = pages[Number(e.target.dataset.pageIndex)];
        if (entry) renderCanvas(entry);
      }
    }, { rootMargin: '800px 0px' });
    pages.forEach((p, i) => {
      p.el.dataset.pageIndex = String(i);
      observer.observe(p.el);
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
      const schedule = (fn) => {
        if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 500 });
        else setTimeout(fn, 0);
      };
      const buildNext = () => {
        if (built >= order.length) {
          state.ready = true;
          window.__mbPdfViewer.ready = true;
          try { window.dispatchEvent(new Event('mb-pdf-text-ready')); } catch (_) { /* ignore */ }
          return;
        }
        buildTextLayer(pages[order[built++]]).then(() => schedule(buildNext));
      };
      schedule(buildNext);
    } catch (e) {
      fatal('PDF 打开失败：' + ((e && e.message) || String(e)));
    }
  })();

  window.__mbPdfViewer = {
    ready: false,
    getState() {
      return {
        page: computePage(),
        total: state.total,
        ready: state.ready,
        filePath: state.filePath
      };
    },
    goToPage,
    // 宿主推送缩放百分比（更新工具栏标签）；不存在时宿主的推送脚本会跳过。
    setZoomPercent: setToolbarZoom,
    // 「适应宽度」所需的缩放百分比：只算不改，实际缩放仍由宿主执行。
    fitWidthPercent,
    // 文档内查找：文本层懒加载，未建页面 Chromium 的 findInPage 搜不到，
    // 由阅读器自己扫文档定位命中页并跳转高亮（宿主通过 executeJavaScript 调用）。
    find: findInDocument,
    clearFind
  };
})();
