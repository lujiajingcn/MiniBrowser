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
 *  - 暴露 window.__mbPdfViewer.getState()/goToPage()，供宿主与主进程探测页码；
 *  - 支持 #page=N（打开时定位、hashchange 跳转）。
 */

(function () {
  if (window.__mbPdfViewer) return;

  const BASE = 'mb-view://pdf';
  const pagesEl = document.getElementById('mbPdfPages');
  const hudEl = document.getElementById('mbPdfHud');
  const lib = window.pdfjsLib;

  let pdfDoc = null;
  let pages = [];
  let scale = 1;
  let currentPage = 1;
  let hudTimer = 0;
  let observer = null;
  let scrollTick = 0;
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
  }

  function computePage() {
    if (!pages.length) return 1;
    const y = window.scrollY + 24;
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
      }
    });
  }

  function goToPage(n) {
    const total = pages.length;
    let page = Math.max(1, Math.min(total || 1, Math.floor(Number(n) || 1)));
    const entry = pages[page - 1];
    if (!entry) return;
    window.scrollTo(0, entry.el.offsetTop - 12);
    currentPage = page;
    showHud();
  }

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
    try {
      const page = await pdfDoc.getPage(entry.number);
      const viewport = page.getViewport({ scale });
      const textContent = await page.getTextContent();
      // pdf.js 3.11：textContentSource 是当前参数；--scale-factor 必须与 viewport.scale 一致。
      entry.textLayer.style.setProperty('--scale-factor', String(scale));
      const params = { container: entry.textLayer, viewport, textDivs: [], textContentSource: textContent };
      const task = lib.renderTextLayer(params);
      await (task && task.promise ? task.promise : task);
      entry.textBuilt = true;
    } catch (_) {
      entry.textBuilt = false;
    }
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
      currentPage = Math.min(state.total, Math.max(1, pageFromHash() || 1));
      if (currentPage > 1) goToPage(currentPage);
      window.addEventListener('scroll', onScroll, { passive: true });
      window.addEventListener('hashchange', () => {
        const n = pageFromHash();
        if (n) goToPage(n);
      });

      // 文本层按顺序分批构建：首屏可以先看画布，全部完成后通知宿主可以铺标注。
      for (let i = 0; i < pages.length; i++) {
        await buildTextLayer(pages[i]);
        if (i % 4 === 3) await new Promise((r) => setTimeout(r, 0));
      }
      state.ready = true;
      window.__mbPdfViewer.ready = true;
      try { window.dispatchEvent(new Event('mb-pdf-text-ready')); } catch (_) { /* ignore */ }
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
    goToPage
  };
})();
