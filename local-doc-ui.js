'use strict';

/**
 * 本地文档 UI 判定层（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 背景：标注、全文索引、摘要、词典、阅读进度这些伴读 UI 只服务本地文档。
 * 过去各脚本各自判断 URL，且会记住上一次的 webview；切到网页标签或在同一标签
 * 从 PDF 跳到网页时，旧按钮/卡片可能残留。这里统一给出「当前激活标签」口径：
 *   - 必须是 webview.active（非 active 标签不参与）
 *   - 不能是 agent 的隐藏 webview
 *   - URL 必须是 mb-view:// 转换文档，或 file:// 下的受支持文档扩展名
 *   - 全文索引/摘要认本地 PDF 与文本类文档（txt/md/docx/epub 等），网页不参与
 *
 * 对外通过 window.MbLocalDocUI 暴露，并在状态变化时派发
 * mb-local-doc-change 事件；各伴读 UI 订阅后统一隐藏或恢复。
 */
(function () {
  if (window.__mbLocalDocUI) return;
  window.__mbLocalDocUI = true;

  const DOC_EXT = /\.(pdf|txt|text|md|markdown|epub|mobi|azw|azw3|docx|xlsx|pptx|rtf|csv)$/i;
  const EVENT = 'mb-local-doc-change';

  function pdfApi(name) {
    const api = window.electronAPI;
    return api && typeof api[name] === 'function' ? api[name] : null;
  }

  function isPdfViewUrl(url) {
    const fn = pdfApi('pdfIsViewUrl');
    if (fn) return !!fn(url);
    return /^mb-view:\/\/pdf\//i.test(String(url || ''));
  }

  function pdfFilePathOf(url) {
    const fn = pdfApi('pdfFilePathOf');
    return fn ? fn(url) : '';
  }

  function pdfFileUrlOf(url) {
    const fn = pdfApi('pdfFileUrlOf');
    return fn ? fn(url) : '';
  }

  function pdfDocKeyOf(url) {
    const fn = pdfApi('pdfDocKeyOf');
    return fn ? fn(url) : docKeyOf(url);
  }

  function isLocalDocumentUrl(url) {
    const s = String(url || '');
    if (/^mb-view:\/\//i.test(s)) return true;
    if (!/^file:\/\//i.test(s)) return false;
    let p = s;
    try { p = new URL(s).pathname; } catch (_) { /* 保留原串继续判断 */ }
    try { p = decodeURIComponent(p); } catch (_) { /* 非法编码时不解码 */ }
    if (/[\\/]SavedPages[\\/]/i.test(p)) return false;
    return DOC_EXT.test(p);
  }

  function isLocalPdfUrl(url) {
    if (isPdfViewUrl(url)) return true;
    return /^file:\/\//i.test(String(url || '')) && /\.pdf(?:[#?]|$)/i.test(String(url || ''));
  }

  function urlOf(wv) {
    try { return String(wv.getURL() || ''); } catch (_) { return ''; }
  }

  function isWebview(wv) {
    if (!wv || wv.tagName !== 'WEBVIEW') return false;
    try {
      if (wv.classList && wv.classList.contains('agent-hidden-webview')) return false;
    } catch (_) { /* ignore */ }
    return true;
  }

  function isVisible(wv) {
    // .active 的 webview 由 CSS 保证显示；不额外依赖 getBoundingClientRect，
    // 否则隐藏窗口 / 尚未完成布局时会误判成「没有本地文档」。
    try {
      return !!wv.classList && wv.classList.contains('active');
    } catch (_) {
      return false;
    }
  }

  function mbKeyOfUrl(url) {
    try {
      const u = new URL(String(url || ''));
      return u.searchParams.get('mbKey') || '';
    } catch (_) { return ''; }
  }

  function docKeyOf(url) {
    if (!url) return '';
    // 文档库副本带 ?mbKey=原 docKey：沿用原文档身份，标注/进度/索引不断链。
    const libKey = mbKeyOfUrl(url);
    if (libKey) return libKey;
    // 本地 PDF（自建阅读器）统一回落到 file:// docKey，兼容历史进度/标注/索引。
    if (isPdfViewUrl(url)) return pdfDocKeyOf(url);
    try {
      const u = new URL(url);
      u.hash = '';
      return u.href;
    } catch (_) {
      return String(url).split('#')[0];
    }
  }

  function activeWebview(options) {
    const pdfOnly = !!(options && options.pdfOnly);
    const match = (wv) => {
      if (!isWebview(wv) || !isVisible(wv)) return false;
      const url = urlOf(wv);
      return pdfOnly ? isLocalPdfUrl(url) : isLocalDocumentUrl(url);
    };

    const active = document.querySelector('webview.active');
    if (match(active)) return active;
    // 有激活标签但不是本地文档：明确返回空，不能回退到后台的文档标签。
    if (isWebview(active)) return null;

    // 初始化阶段可能还没有 .active；此时才按可见区域兜底一次。
    const all = document.querySelectorAll('webview');
    for (const wv of all) {
      if (!isWebview(wv)) continue;
      try {
        const r = wv.getBoundingClientRect();
        if (r.width <= 4 || r.height <= 4) continue;
      } catch (_) { continue; }
      const url = urlOf(wv);
      if (pdfOnly ? isLocalPdfUrl(url) : isLocalDocumentUrl(url)) return wv;
    }
    return null;
  }

  function snapshot(options) {
    const wv = activeWebview(options);
    const url = wv ? urlOf(wv) : '';
    return {
      webview: wv,
      url,
      key: docKeyOf(url),
      local: !!wv,
      pdf: !!wv && isLocalPdfUrl(url)
    };
  }

  // webview 元素从不会被赋 id（renderer.js 只设 className），原 sig 恒退化为
  // 'wv#key'——同一文档开两个标签时切换，sig 相同 → 事件被吞，伴读 UI/标注/
  // 进度模块会一直绑在已隐藏的旧 webview 上（划词高亮发去另一个标签）。
  // 用 WeakMap 给每个 webview 发唯一序号，元素销毁后自动回收。
  const wvSeqIds = new WeakMap();
  let wvSeqCounter = 0;
  function wvUnique(wv) {
    if (!wv) return 'none';
    let n = wvSeqIds.get(wv);
    if (!n) {
      n = 'wv' + (++wvSeqCounter);
      wvSeqIds.set(wv, n);
    }
    return n;
  }

  let lastSig = null;
  function refresh() {
    const s = snapshot();
    const sig = s.webview ? wvUnique(s.webview) + '#' + s.key : 'none';
    if (sig === lastSig) return false;
    lastSig = sig;
    try {
      window.dispatchEvent(new CustomEvent(EVENT, { detail: s }));
    } catch (_) { /* 事件派发失败不影响主流程 */ }
    return true;
  }

  function subscribe(cb, options) {
    const fn = (e) => {
      try { cb(e && e.detail ? e.detail : snapshot()); } catch (_) { /* ignore */ }
    };
    window.addEventListener(EVENT, fn);
    if (options && options.immediate) {
      try { cb(snapshot()); } catch (_) { /* ignore */ }
    }
    return () => window.removeEventListener(EVENT, fn);
  }

  // 绑定导航事件：同一标签从本地文档跳到网页时要立刻广播隐藏。
  const bound = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
  function bindWebview(wv) {
    if (!isWebview(wv) || !wv.addEventListener) return;
    if (bound && bound.has(wv)) return;
    if (bound) bound.add(wv);
    ['did-navigate', 'did-navigate-in-page', 'did-finish-load', 'did-start-loading'].forEach((evt) => {
      wv.addEventListener(evt, refresh);
    });
    if (wv.addEventListener) wv.addEventListener('destroyed', refresh);
  }

  let refreshTimer = 0;
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 0);
  }

  function scan() {
    const all = document.querySelectorAll('webview');
    for (const wv of all) bindWebview(wv);
    scheduleRefresh();
  }

  try {
    const mo = new MutationObserver(scan);
    mo.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'src']
    });
  } catch (_) { /* ignore */ }
  scan();
  refresh();

  window.MbLocalDocUI = {
    EVENT,
    isLocalDocumentUrl,
    isLocalPdfUrl,
    isPdfViewUrl,
    pdfFilePathOf,
    pdfFileUrlOf,
    pdfDocKeyOf,
    docKeyOf,
    activeWebview,
    snapshot,
    subscribe,
    refresh
  };
})();
