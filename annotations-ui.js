'use strict';

/**
 * 文档标注 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 职责：
 *  - 监听所有标签 webview 的 ipc-message / did-navigate / did-finish-load
 *  - 选中文字 → 弹浮动工具栏（高亮 / 下划线 / 批注 / 书签）
 *  - 标注列表：跳转 / 删除 / 导出
 *  - 样式与 DOM 全内联创建，不改 index.html / styles.css / renderer.js
 *
 * 约束：
 *  - 无 Node 能力，只能通过 window.electronAPI（contextBridge）访问 IPC
 *  - agent 的隐藏 webview（.agent-hidden-webview）不参与标注
 *  - docKey 必须是文档稳定身份：mb-view://... 或 file:///http(s) URL
 */
(function () {
  if (window.__mbAnnotationsUI) return;
  window.__mbAnnotationsUI = true;

  const API = window.electronAPI;
  if (!API || !API.annoList) return; // 老环境/诊断窗口没有桥接，静默退出

  // 本地文档判定层（local-doc-ui.js 先于本脚本注入）。兜底实现只用于
  // 独立诊断页或注入顺序异常，不追求多标签精度。
  const LD = window.MbLocalDocUI || {
    isLocalDocumentUrl: (u) => /^(mb-view:|file:)/i.test(String(u || '')),
    activeWebview: () => {
      const all = document.querySelectorAll('webview');
      for (const wv of all) {
        if (wv.tagName !== 'WEBVIEW' || (wv.classList && wv.classList.contains('agent-hidden-webview'))) continue;
        try {
          const r = wv.getBoundingClientRect();
          if (r.width > 4 && r.height > 4) return wv;
        } catch (_) { /* ignore */ }
      }
      return null;
    },
    subscribe: (cb) => window.addEventListener('mb-local-doc-change', (e) => cb(e && e.detail ? e.detail : {}))
  };

  const TYPES = {
    highlight: { label: '高亮', icon: '▨' },
    underline: { label: '下划线', icon: '▁' },
    comment: { label: '批注', icon: '✎' },
    bookmark: { label: '书签', icon: '⚑' }
  };

  // ---------------- 状态 ----------------
  let currentWebview = null;   // 最近一次上报选区/加载完成的可见 webview
  let currentDocKey = '';
  let currentTitle = '';
  let currentItems = [];
  let annoLoadSeq = 0; // loadAndApply 序号：并发加载乱序返回时只允许最新一轮写状态
  let pendingAnchor = null;    // 当前选区缓存（工具栏点击时 guest 选区可能已丢）
  let pendingAnchorDocKey = ''; // 选区所属文档。两个本地文档标签间切换时工具栏
                                // 可能还挂着旧选区，书签只认同文档的选区
  let pendingType = '';        // 批注输入时记住要保存的类型
  let bookmarkTimer = 0;
  let rectReqSeq = 0;          // PDF 写回坐标采集的请求序号
  const rectWaiters = new Map(); // reqId -> { resolve, timer }

  const boundWvs = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
  const seenWvs = typeof WeakSet !== 'undefined' ? new WeakSet() : null;

  // ---------------- DOM & 样式 ----------------
  const STYLE_ID = 'mb-anno-ui-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-anno-root{position:fixed;inset:0;pointer-events:none;z-index:2147483000;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328}',
      '#mb-anno-root button,#mb-anno-root textarea,#mb-anno-root input{pointer-events:auto;font:inherit}',
      '#mb-anno-toolbar{position:absolute;display:flex;gap:2px;padding:4px;background:#fff;border:1px solid #d0d7de;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.18);white-space:nowrap}',
      '#mb-anno-toolbar.hidden,#mb-anno-note.hidden,#mb-anno-bubble.hidden,#mb-anno-panel.hidden,#mb-anno-fab.hidden{display:none}',
      '#mb-anno-toolbar button{border:0;background:transparent;border-radius:5px;padding:5px 9px;cursor:pointer;color:#24292f}',
      '#mb-anno-toolbar button:hover{background:#f1f3f5}',
      '#mb-anno-toolbar button[data-act="highlight"]:hover{background:#fff3b0}',
      '#mb-anno-toolbar button[data-act="underline"]:hover{background:#ffe3e3}',
      '#mb-anno-toolbar button[data-act="comment"]:hover{background:#dbeafe}',
      '#mb-anno-toolbar button[data-act="bookmark"]:hover{background:#ede9fe}',
      '#mb-anno-toolbar .sep{width:1px;background:#d8dee4;margin:2px 3px}',
      '#mb-anno-note{position:absolute;width:280px;background:#fff;border:1px solid #d0d7de;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.18);padding:10px}',
      '#mb-anno-note textarea{width:100%;min-height:74px;box-sizing:border-box;border:1px solid #d0d7de;border-radius:6px;padding:7px;resize:vertical;outline:none;background:#fff;color:#1f2328}',
      '#mb-anno-note textarea:focus{border-color:#0969da}',
      '#mb-anno-note .row{display:flex;justify-content:flex-end;gap:6px;margin-top:8px}',
      '#mb-anno-note button{border:1px solid #d0d7de;background:#f6f8fa;border-radius:6px;padding:4px 12px;cursor:pointer}',
      '#mb-anno-note button.primary{background:#0969da;color:#fff;border-color:#0969da}',
      '#mb-anno-bubble{position:absolute;max-width:320px;background:#fffbe6;border:1px solid #f0d98c;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.14);padding:8px 10px;white-space:pre-wrap;word-break:break-word}',
      '#mb-anno-bubble .close{float:right;border:0;background:transparent;cursor:pointer;color:#8b6b00;font-size:14px;line-height:1}',
      '#mb-anno-fab{position:absolute;right:16px;bottom:18px;pointer-events:auto;border:1px solid #d0d7de;background:#fff;border-radius:20px;padding:7px 13px;cursor:pointer;box-shadow:0 3px 12px rgba(0,0,0,.14);display:flex;align-items:center;gap:6px}',
      '#mb-anno-fab:hover{background:#f6f8fa}',
      '#mb-anno-fab .badge{background:#0969da;color:#fff;border-radius:9px;padding:0 6px;font-size:11px;min-width:18px;text-align:center}',
      // ★ 面板必须自行恢复 pointer-events：root 是全屏覆盖层（pointer-events:none
      // 避免挡页面），只有 button/textarea/input 被重新放开；面板行是 div（cursor:pointer
      // 的可点区域），不放开的话真实鼠标点击会穿过面板落到下层页面上——
      // 合成 .click() 绕过命中测试，测不出这一类缺陷。
      '#mb-anno-panel{position:absolute;right:16px;bottom:62px;width:360px;max-height:min(70vh,600px);background:#fff;border:1px solid #d0d7de;border-radius:10px;box-shadow:0 8px 32px rgba(0,0,0,.2);display:flex;flex-direction:column;overflow:hidden;pointer-events:auto}',
      '#mb-anno-panel header{display:flex;align-items:center;gap:6px;padding:9px 12px;border-bottom:1px solid #eaeef2;font-weight:600}',
      '#mb-anno-panel header .title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}',
      '#mb-anno-panel header button{border:1px solid #d0d7de;background:#f6f8fa;border-radius:5px;padding:3px 8px;cursor:pointer;font-size:12px}',
      '#mb-anno-list{overflow:auto;padding:6px;flex:1}',
      '#mb-anno-list .empty{color:#8b949e;text-align:center;padding:28px 10px}',
      '#mb-anno-item{border:1px solid #eaeef2;border-radius:8px;padding:8px 9px;margin-bottom:6px;cursor:pointer;background:#fff}',
      '#mb-anno-item:hover{border-color:#0969da;background:#f6faff}',
      '#mb-anno-item .meta{display:flex;align-items:center;gap:6px;font-size:11px;color:#57606a;margin-bottom:4px}',
      '#mb-anno-item .meta .kind{border-radius:4px;padding:1px 6px;font-weight:600}',
      '#mb-anno-item .kind.highlight{background:#fff3b0;color:#7a5b00}',
      '#mb-anno-item .kind.underline{background:#ffe3e3;color:#a40e26}',
      '#mb-anno-item .kind.comment{background:#dbeafe;color:#0a4f9c}',
      '#mb-anno-item .kind.bookmark{background:#ede9fe;color:#5b21b6}',
      '#mb-anno-item .txt{font-size:12px;color:#24292f;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#mb-anno-item .note{font-size:12px;color:#57606a;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#mb-anno-item .heading{font-size:11px;color:#8b949e;margin-top:2px}',
      '#mb-anno-item .del{border:0;background:transparent;color:#cf222e;cursor:pointer;font-size:12px;padding:0 3px}',
      '@media(prefers-color-scheme:dark){',
      '#mb-anno-toolbar,#mb-anno-note,#mb-anno-bubble,#mb-anno-fab,#mb-anno-panel{background:#161b22;border-color:#30363d;color:#e6edf3}',
      '#mb-anno-toolbar button,#mb-anno-note button{color:#e6edf3;background:transparent}',
      '#mb-anno-note textarea{background:#0d1117;border-color:#30363d;color:#e6edf3}',
      '#mb-anno-panel header,#mb-anno-item{border-color:#30363d}',
      '#mb-anno-item:hover{background:#1c2430}',
      '#mb-anno-list .empty,#mb-anno-item .meta,#mb-anno-item .note{color:#8b949e}',
      '#mb-anno-item .txt{color:#e6edf3}',
      '}'
    ].join('\n');
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function buildUI() {
    injectStyle();
    const root = document.createElement('div');
    root.id = 'mb-anno-root';
    root.innerHTML = [
      '<div id="mb-anno-toolbar" class="hidden">',
      '<button data-act="highlight" title="高亮选中文字">▨ 高亮</button>',
      '<button data-act="underline" title="给选中文字加下划线">▁ 下划线</button>',
      '<button data-act="comment" title="给选中文字写批注">✎ 批注</button>',
      '<button data-act="bookmark" title="在当前位置加书签">⚑ 书签</button>',
      '<span class="sep"></span>',
      '<button data-act="list" title="查看本文档全部标注">☰ 全部</button>',
      '</div>',
      '<div id="mb-anno-note" class="hidden">',
      '<textarea id="mb-anno-note-text" placeholder="写下你的批注…"></textarea>',
      '<div class="row"><button data-act="note-cancel">取消</button><button class="primary" data-act="note-save">保存</button></div>',
      '</div>',
      '<div id="mb-anno-bubble" class="hidden"><button class="close" data-act="bubble-close">×</button><span id="mb-anno-bubble-text"></span></div>',
      '<button id="mb-anno-fab" title="文档标注">⚑ 标注 <span class="badge" id="mb-anno-count">0</span></button>',
      '<div id="mb-anno-panel" class="hidden">',
      '<header><span class="title" id="mb-anno-panel-title">本文档标注</span>',
      '<button data-act="writeback" title="将标注写入原文档的副本（原文件不变）">写入副本</button>',
      '<button data-act="export" title="导出为 Markdown/JSON">导出</button>',
      '<button data-act="panel-close">×</button></header>',
      '<div id="mb-anno-list"></div>',
      '</div>'
    ].join('');
    (document.body || document.documentElement).appendChild(root);

    root.querySelector('#mb-anno-toolbar').addEventListener('click', onToolbarClick);
    root.querySelector('#mb-anno-note').addEventListener('click', onNoteClick);
    root.querySelector('#mb-anno-bubble').addEventListener('click', (e) => {
      if (e.target && e.target.getAttribute('data-act') === 'bubble-close') hideBubble();
    });
    root.querySelector('#mb-anno-fab').addEventListener('click', togglePanel);
    root.querySelector('#mb-anno-panel').addEventListener('click', onPanelClick);
    // 标注面板内的滚轮不许穿透到网页（webview 在下面，会跟着滚）
    root.querySelector('#mb-anno-panel').addEventListener('wheel', (e) => e.stopPropagation());
  }

  buildUI();
  const $ = (sel) => document.querySelector(sel);
  const toolbar = $('#mb-anno-toolbar');
  const noteBox = $('#mb-anno-note');
  const noteText = $('#mb-anno-note-text');
  const bubble = $('#mb-anno-bubble');
  const fab = $('#mb-anno-fab');
  const panel = $('#mb-anno-panel');
  const listEl = $('#mb-anno-list');
  const countEl = $('#mb-anno-count');

  // ---------------- 右下角浮动入口的位置 ----------------
  // 同一角落还可能有「全文索引」胶囊（book-index-ui 注入，right:16 / bottom:16）。
  // 标注入口自动让到它上方，标注面板再叠在标注入口上方，避免互相覆盖。
  const FAB_BASE_BOTTOM = 18;
  const FLOAT_GAP = 8;

  function bookIndexReserve() {
    const idx = document.getElementById('mb-book-index-root');
    if (!idx) return 0;
    const r = idx.getBoundingClientRect();
    if (r.height <= 0) return 0;
    return Math.max(0, Math.round(window.innerHeight - r.top + FLOAT_GAP));
  }

  function layoutFloating() {
    if (!fab) return;
    const bottom = Math.max(FAB_BASE_BOTTOM, bookIndexReserve());
    fab.style.bottom = bottom + 'px';
    if (panel && !panel.classList.contains('hidden')) {
      const h = Math.round(fab.getBoundingClientRect().height || 0);
      panel.style.bottom = (bottom + h + 8) + 'px';
    }
  }

  function watchBookIndex() {
    const idx = document.getElementById('mb-book-index-root');
    if (!idx) return false;
    if (idx.__mbAnnoWatched) return true;
    idx.__mbAnnoWatched = true;
    try {
      new ResizeObserver(layoutFloating).observe(idx);
      new MutationObserver(layoutFloating)
        .observe(idx, { attributes: true, attributeFilter: ['class', 'style'] });
    } catch (_) { /* 老环境没有观察器时只依赖窗口 resize */ }
    layoutFloating();
    return true;
  }

  if (!watchBookIndex()) {
    // book-index-ui 可能晚于本脚本注入：等它出现后再接管位置。
    try {
      const mo = new MutationObserver(() => { if (watchBookIndex()) mo.disconnect(); });
      mo.observe(document.body || document.documentElement, { childList: true });
      setTimeout(() => { try { mo.disconnect(); } catch (_) { /* ignore */ } }, 15000);
    } catch (_) { /* ignore */ }
  }
  window.addEventListener('resize', layoutFloating);

  // ---------------- 工具函数 ----------------
  function normalizeDocKey(url) {
    if (!url) return '';
    // 统一走 MbLocalDocUI：处理 PDF 回落与文档库副本的 ?mbKey= 原文档身份。
    if (LD.docKeyOf) {
      const k = LD.docKeyOf(url);
      if (k) return k;
    }
    // 本地 PDF（自建阅读器）的 docKey 统一回落到 file:// URL，历史标注继续命中。
    if (LD.pdfDocKeyOf && LD.isPdfViewUrl && LD.isPdfViewUrl(url)) {
      const key = LD.pdfDocKeyOf(url);
      if (key) return key;
    }
    try {
      const u = new URL(url);
      u.hash = '';
      return u.href;
    } catch (_) {
      return String(url).split('#')[0];
    }
  }

  function docTitleOf(wv, url) {
    if (!wv) return '';
    let t = '';
    try { t = String(wv.title || ''); } catch (_) { /* ignore */ }
    if (!t) {
      try { t = decodeURIComponent(String(url || '').split('/').pop() || ''); } catch (_) { /* ignore */ }
    }
    return t.slice(0, 200);
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  /**
   * guest（webview）坐标 → 宿主坐标。
   *
   * guest 上报的是**页面 CSS 像素**；宿主用 setZoomLevel() 放大页面后（PDF 阅读器的
   * 「适应宽度」也走这条路），guest 的 1 CSS px 在宿主上占 zoom 倍的像素 ——
   * 直接相加，标注工具栏在 215% 缩放下会偏到正文左上方几百像素处。
   * 换算细节见 guest-coords.js。
   */
  function guestPoint(wv, x, y, guestDpr) {
    const gc = window.MbGuestCoords;
    if (gc && typeof gc.toHost === 'function') return gc.toHost(wv, x, y, guestDpr);
    let rect = { left: 0, top: 0 };
    try {
      if (wv && typeof wv.getBoundingClientRect === 'function') rect = wv.getBoundingClientRect() || rect;
    } catch (_) { /* ignore */ }
    return { x: (rect.left || 0) + (Number(x) || 0), y: (rect.top || 0) + (Number(y) || 0) };
  }

  function placeAt(el, x, y) {
    el.classList.remove('hidden');
    // 等元素真正有尺寸再定位（刚 remove hidden 时 offsetWidth 可能为 0）
    requestAnimationFrame(() => {
      const w = el.offsetWidth || 200;
      const h = el.offsetHeight || 100;
      el.style.left = clamp(x, 6, Math.max(6, window.innerWidth - w - 6)) + 'px';
      el.style.top = clamp(y, 6, Math.max(6, window.innerHeight - h - 6)) + 'px';
    });
  }

  function newId() {
    return 'anno-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function toast(msg) {
    // 不依赖 renderer.js 的 toast（它是模块内私有函数）；用 FAB 标题短暂提示
    const fab = $('#mb-anno-fab');
    if (!fab) return;
    const old = fab.title;
    fab.title = msg;
    setTimeout(() => { try { fab.title = old; } catch (_) {} }, 2600);
  }

  // ---------------- webview 绑定 ----------------
  function isRealWebview(wv) {
    if (!wv || wv.tagName !== 'WEBVIEW') return false;
    // agent 的隐藏 webview 不参与标注
    try {
      if (wv.classList && wv.classList.contains('agent-hidden-webview')) return false;
    } catch (_) { /* ignore */ }
    return true;
  }

  function bindWebview(wv) {
    if (!isRealWebview(wv) || !wv.addEventListener) return;
    if (boundWvs && boundWvs.has(wv)) return;
    if (boundWvs) boundWvs.add(wv);

    wv.addEventListener('ipc-message', (e) => onGuestMessage(wv, e));
    // 主框架导航 = 换了文档或重载：文本层要重建，就绪标记必须作废，
    // 否则同一份 PDF 重载后仍按「已就绪」放行，标注又会落在半成品 DOM 上。
    wv.addEventListener('did-navigate', () => { clearPdfTextReady(wv); loadAndApply(wv); });
    wv.addEventListener('did-navigate-in-page', () => loadAndApply(wv));
    wv.addEventListener('did-finish-load', () => loadAndApply(wv));
  }

  function bindAllWebviews() {
    const all = document.querySelectorAll('webview');
    for (const wv of all) {
      if (seenWvs && seenWvs.has(wv)) continue;
      if (seenWvs) seenWvs.add(wv);
      bindWebview(wv);
    }
  }

  // 新标签由 renderer.js 动态 append，用 MutationObserver 兜住
  try {
    const mo = new MutationObserver(bindAllWebviews);
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (_) { /* ignore */ }
  bindAllWebviews();

  function safeUrl(wv) {
    try { return String(wv.getURL() || ''); } catch (_) { return ''; }
  }

  // ---------------- PDF 就绪门禁 ----------------
  // PDF 阅读器在**全部**页文本层建完之后才发 mb-pdf-text-ready（见 pdf-viewer.js：
  // 标注锚点是全文字符偏移，构建未完成就铺标注会包错偏移）。
  // 标注 UI 之前不等这个信号：启动初期 PDF 只渲染出前几页，点「书签」时
  // 锚点落在半成品 DOM 上，等全文渲染完再跳就落到别的页去了。
  // 这里记「哪个 webview 的哪份文档已就绪」，换文档/重载时作废重来。
  const pdfTextReadyKeys = new WeakMap();

  function markPdfTextReady(wv) {
    if (!wv) return;
    const key = normalizeDocKey(safeUrl(wv));
    if (key) pdfTextReadyKeys.set(wv, key);
  }

  function clearPdfTextReady(wv) {
    if (!wv) return;
    pdfTextReadyKeys.delete(wv);
  }

  /** 文档是否已可安全标注：PDF 需等文本层全部建好，其余本地文档照旧。 */
  function isDocReady(wv) {
    const url = safeUrl(wv);
    // 只有自建 PDF 阅读器（mb-view://pdf/）有「文本层就绪」信号；
    // file:// 的 PDF 由 Chromium 内置阅读器渲染，没有这个信号，保持原行为。
    if (!LD.isPdfViewUrl || !LD.isPdfViewUrl(url)) return true;
    const key = normalizeDocKey(url);
    return !!key && pdfTextReadyKeys.get(wv) === key;
  }

  function activeWebview() {
    // 只认当前激活的本地文档；网页标签和后台文档标签都不返回。
    return LD.activeWebview() || null;
  }

  function isActiveLocalDoc(wv) {
    if (!wv || !isRealWebview(wv)) return false;
    if (!LD.isLocalDocumentUrl(safeUrl(wv))) return false;
    // 多标签场景只认激活标签；单 webview 的诊断页没有 .active 时放行。
    if (!document.querySelector('webview.active')) return true;
    return LD.activeWebview() === wv;
  }

  function hideForNonDoc() {
    toolbar.classList.add('hidden');
    noteBox.classList.add('hidden');
    bubble.classList.add('hidden');
    panel.classList.add('hidden');
    fab.classList.add('hidden');
    pendingAnchor = null;
  }

  // ---------------- 加载 / 渲染 ----------------
  async function loadAndApply(wv) {
    if (!isActiveLocalDoc(wv)) {
      // 后台标签加载完成不应影响当前文档；只有激活标签本身不是本地文档时才隐藏。
      const active = document.querySelector('webview.active');
      if (!active || active === wv) {
        currentWebview = null;
        currentDocKey = '';
        currentTitle = '';
        currentItems = [];
        updateCount();
        hideForNonDoc();
      }
      return;
    }
    let url = safeUrl(wv);
    const key = normalizeDocKey(url);
    if (!key) return;

    if (key !== currentDocKey) {
      // 切到了另一篇文档：作废旧选区锚点与浮动工具栏。否则用户点高亮/下划线/批注
      // 会把上一篇文档的选区锚点写进当前文档的标注文件（书签路径早有同文档校验，
      // 其余路径历史上没有；而 Ctrl+W / 智能体 switch_tab 切标签不触发宿主
      // mousedown，「点外部收工具栏」的监听器拦不住这种切换）。
      pendingAnchor = null;
      pendingAnchorDocKey = '';
      pendingType = '';
      toolbar.classList.add('hidden');
      noteBox.classList.add('hidden');
    }
    const seq = ++annoLoadSeq;
    currentWebview = wv;
    currentDocKey = key;
    currentTitle = docTitleOf(wv, url);
    try {
      const r = await API.annoList(key);
      // 已有更新的 loadAndApply 在跑（切标签/切文档）：丢弃这份过期响应，
      // 否则 currentItems 与 currentDocKey 错配（面板在 B 文档下渲染 A 的
      // 标注、点删除会拿 A 的 id 去删 B）。
      if (seq !== annoLoadSeq) return;
      if (!r || !r.ok) {
        currentItems = [];
      } else {
        currentItems = Array.isArray(r.items) ? r.items : [];
        if (r.title) currentTitle = r.title;
      }
    } catch (_) {
      currentItems = [];
    }
    updateCount();
    if (!panel.classList.contains('hidden')) renderList();
    try {
      wv.send('mb-anno-apply', { items: currentItems });
    } catch (_) { /* ignore */ }
  }

  function updateCount() {
    if (countEl) countEl.textContent = String(currentItems.length);
  }

  function syncDocState(state) {
    if (!state || !state.local || !state.webview) {
      currentWebview = null;
      currentDocKey = '';
      currentTitle = '';
      currentItems = [];
      updateCount();
      hideForNonDoc();
      return;
    }
    // PDF 要等全部页文本层建好才露出标注入口：锚点是全文字符偏移，
    // 文档没建完就点「书签」，存下的偏移在全文渲染后会落到别的页上。
    if (isDocReady(state.webview)) fab.classList.remove('hidden');
    else fab.classList.add('hidden');
    layoutFloating();
    if (state.webview !== currentWebview || state.key !== currentDocKey) {
      loadAndApply(state.webview);
    }
  }

  LD.subscribe(syncDocState, { immediate: true });
  try { syncDocState(LD.snapshot ? LD.snapshot() : null); } catch (_) { /* ignore */ }

  // ---------------- 保存 ----------------
  async function saveAnno(type, anchor, note, restoreSelection) {
    if (!anchor || !currentDocKey) {
      toast('没有可用的选区锚点');
      return;
    }
    if (type === 'bookmark') {
      // 锚点来自选区缓存或 guest 捕获（PDF 没有标题，靠正文偏移定位）；只补默认值。
      anchor = {
        start: Number(anchor.start) || 0,
        end: Number(anchor.end) || 0,
        text: String(anchor.text || anchor.heading || '书签'),
        // 视点书签保存时捕获的「视口顶部首段正文」：解析时用它做偏移校验与
        // 前后文重定位（heading 在带目录的文档里会命中目录条目而非正文）。
        anchorText: String(anchor.anchorText || ''),
        prefix: String(anchor.prefix || ''),
        suffix: String(anchor.suffix || ''),
        scrollY: Number(anchor.scrollY) || 0,
        heading: String(anchor.heading || ''),
        probe: String(anchor.probe || '')
      };
    }
    const item = {
      id: newId(),
      type,
      text: String(anchor.text || ''),
      note: String(note || ''),
      color: type === 'highlight' ? 'yellow' : 'default',
      anchor,
      createdAt: new Date().toISOString()
    };
    try {
      const r = await API.annoSave({ docKey: currentDocKey, title: currentTitle, item });
      if (!r || !r.ok) {
        toast('保存失败：' + ((r && r.error) || '未知错误'));
        return;
      }
      currentItems.push(r.item || item);
      updateCount();
      if (!panel.classList.contains('hidden')) renderList();
      const wv = activeWebview();
      if (wv) {
        // 带上「本次保存用的选区锚点」，让 guest 铺完标注后能恢复真实选区。
        // 真实鼠标点宿主工具栏按钮会让 guest 失焦、当前 selection 坍缩到 1 字，
        // guest 自己读 getSelection() 拿到的是坏的；宿主 pendingAnchor 是
        // mouseup 那一刻序列化的完整选区，才是可信来源。
        const selAnchor = restoreSelection ? {
          start: anchor.start, end: anchor.end, text: String(anchor.text || '')
        } : null;
        try { wv.send('mb-anno-apply', { items: currentItems, selAnchor }); } catch (_) { /* ignore */ }
      }
      toast('已保存' + (TYPES[type] ? TYPES[type].label : '标注'));
    } catch (e) {
      toast('保存失败：' + ((e && e.message) || String(e)));
    }
  }


  function renderList() {
    if (!listEl) return;
    listEl.innerHTML = '';
    const titleEl = $('#mb-anno-panel-title');
    if (titleEl) titleEl.textContent = currentTitle ? '标注 · ' + currentTitle.slice(0, 30) : '本文档标注';
    // 逐条创建，避免 innerHTML 拼接用户文本带来注入
    for (const it of currentItems) {
      const row = document.createElement('div');
      row.id = 'mb-anno-item';
      row.setAttribute('data-id', String(it.id || ''));
      row.innerHTML = [
        '<div class="meta"><span class="kind ' + String(it.type || '') + '">' +
        ((TYPES[it.type] && TYPES[it.type].label) || it.type || '标注') +
        '</span><button class="del" data-act="del" title="删除这条标注">✕</button></div>',
        '<div class="txt"></div>',
        '<div class="note"></div>',
        '<div class="heading"></div>'
      ].join('');
      row.querySelector('.txt').textContent = String(it.text || '').replace(/\s+/g, ' ').slice(0, 120);
      row.querySelector('.note').textContent = it.note ? '批注：' + String(it.note).replace(/\s+/g, ' ').slice(0, 100) : '';
      row.querySelector('.heading').textContent = (it.anchor && it.anchor.heading)
        ? '位置：' + String(it.anchor.heading).slice(0, 60) : '';
      listEl.appendChild(row);
    }
    if (!currentItems.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '还没有标注。选中文字后右键或点浮动工具栏开始。';
      listEl.appendChild(empty);
    }
  }

  function togglePanel() {
    if (!activeWebview()) return;
    if (panel.classList.contains('hidden')) {
      renderList();
      panel.classList.remove('hidden');
      layoutFloating();
      loadAndApply(activeWebview()); // 打开时拉一次最新数据
    } else {
      panel.classList.add('hidden');
    }
  }

  /** 让 guest 按标注锚点采集 PDF 文本层坐标；非 PDF 直接返回空数组。 */
  function collectPdfRects(wv, items) {
    return new Promise((resolve) => {
      const reqId = 'rect-' + (++rectReqSeq) + '-' + Date.now().toString(36);
      const timer = setTimeout(() => {
        rectWaiters.delete(reqId);
        resolve({ hints: [], error: '坐标采集超时' });
      }, 8000);
      rectWaiters.set(reqId, { resolve, timer });
      try {
        wv.send('mb-anno-collect-rects', { reqId, items });
      } catch (err) {
        clearTimeout(timer);
        rectWaiters.delete(reqId);
        resolve({ hints: [], error: '坐标采集失败' });
      }
    });
  }

  async function doWriteback() {
    if (!currentDocKey || !currentItems.length) { toast('当前没有可写入的标注'); return; }
    const wv = activeWebview();
    const isPdf = /\.pdf(?:[?#]|$)/i.test(currentDocKey);
    let rectHints = [];
    if (wv && isPdf) {
      toast('正在定位 PDF 文本坐标…');
      try {
        const r = await collectPdfRects(wv, currentItems);
        rectHints = (r && r.hints) || [];
        if (r && r.error) toast('坐标采集：' + r.error);
      } catch (_) { /* 主流程继续，主进程会逐条报告定位失败 */ }
    }
    try {
      const r = await API.annoWriteback({
        docKey: currentDocKey,
        title: currentTitle,
        items: currentItems,
        rectHints
      });
      if (r && r.canceled) return;
      if (r && r.ok) {
        toast('已写入副本：' + r.written + '/' + r.total + ' 条 · ' + r.file);
        try { API.annoRevealFile(r.file); } catch (_) { /* ignore */ }
      } else {
        toast('写入失败：' + ((r && r.error) || '未知错误'));
      }
    } catch (e) {
      toast('写入失败：' + ((e && e.message) || String(e)));
    }
  }

  function onPanelClick(e) {
    const t = e.target;
    if (!t) return;
    const actEl = t.closest ? t.closest('button[data-act]') : null;
    if (actEl) {
      const act = actEl.getAttribute('data-act');
      if (act === 'panel-close') { panel.classList.add('hidden'); return; }
      if (act === 'writeback') { doWriteback(); return; }
      if (act === 'export') {
        if (!currentDocKey) return;
        API.annoExport(currentDocKey).then((r) => {
          if (r && r.ok) toast('已导出：' + r.file);
          else if (r && !r.canceled) toast('导出失败：' + (r.error || '未知错误'));
        }).catch(() => toast('导出失败'));
        return;
      }
      if (act === 'del') {
        const row = t.closest('#mb-anno-item');
        const id = row && row.getAttribute('data-id');
        if (!id) return;
        API.annoDelete({ docKey: currentDocKey, id }).then((r) => {
          if (r && r.ok) {
            currentItems = currentItems.filter((x) => x.id !== id);
            updateCount();
            renderList();
            const wv = activeWebview();
            if (wv) { try { wv.send('mb-anno-apply', { items: currentItems }); } catch (_) {} }
          }
        }).catch(() => toast('删除失败'));
        return;
      }
      return;
    }
    const row = t.closest ? t.closest('#mb-anno-item') : null;
    if (!row) return;
    const id = row.getAttribute('data-id');
    const wv = activeWebview();
    if (!wv || !id) return;
    try { wv.send('mb-anno-jump', { id }); } catch (_) { /* ignore */ }
  }

  function onNoteClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-act]') : null;
    if (!btn) return;
    const act = btn.getAttribute('data-act');
    if (act === 'note-cancel') {
      noteBox.classList.add('hidden');
      pendingAnchor = null;
      return;
    }
    if (act === 'note-save') {
      const note = String(noteText.value || '').trim();
      if (!note) { toast('批注内容不能为空'); return; }
      // 同文档校验的第二道防线：loadAndApply 切文档时已作废锚点，这里兜住
      // 批注框跨切换仍开着的极端时序（如智能体 switch_tab 切标签）。
      if (!pendingAnchor || pendingAnchorDocKey !== currentDocKey) {
        noteBox.classList.add('hidden');
        noteText.value = '';
        pendingAnchor = null;
        pendingAnchorDocKey = '';
        toast('文档已切换，批注作废');
        return;
      }
      const type = pendingType || 'comment';
      const anchor = pendingAnchor;
      noteBox.classList.add('hidden');
      noteText.value = '';
      pendingAnchor = null;
      saveAnno(type, anchor, note, true);
    }
  }

  function onToolbarClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-act]') : null;
    if (!btn) return;
    const act = btn.getAttribute('data-act');
    if (act === 'list') {
      toolbar.classList.add('hidden');
      togglePanel();
      return;
    }
    if (act === 'bookmark') {
      toolbar.classList.add('hidden');
      const wv = activeWebview();
      if (!wv) return;
      const url = safeGetUrl(wv);
      const key = normalizeDocKey(url);
      // 有选区时优先用选区当书签锚点：用户点书签时眼前的就是这段文字，
      // 比「视口顶部 140px 带内的第一条文本」精确得多——PDF 页顶常是
      // 节标题，旧路径会锚到标题上而不是正在读的句子。
      // 必须同文档才可用：两个本地文档标签间切换时工具栏可能还挂着旧选区。
      const sel = (pendingAnchor && pendingAnchorDocKey === key) ? pendingAnchor : null;
      if (sel && Number.isFinite(sel.start) && Number.isFinite(sel.end) &&
          sel.end > sel.start && String(sel.text || '').trim()) {
        currentDocKey = key;
        currentTitle = docTitleOf(wv, url);
        saveAnno('bookmark', sel, '', true);
        return;
      }
      // 没有可用选区：退回旧路径，向 guest 要滚动位置 + 最近标题
      clearTimeout(bookmarkTimer);
      bookmarkTimer = setTimeout(() => { toast('书签捕获超时'); }, 4000);
      pendingBookmarkWv = wv;
      try { wv.send('mb-anno-capture-bookmark'); } catch (_) { /* ignore */ }
      return;
    }
    // 同文档校验（与书签路径的 pendingAnchorDocKey 口径一致）：切文档后工具栏
    // 可能还挂着旧选区锚点，直接写入会把 A 文档的锚点存进 B 文档的标注文件。
    if (!pendingAnchor || pendingAnchorDocKey !== currentDocKey) {
      toast('选区已失效，请重新选中文字');
      toolbar.classList.add('hidden');
      pendingAnchor = null;
      pendingAnchorDocKey = '';
      return;
    }
    if (act === 'comment') {
      pendingType = 'comment';
      const r = toolbar.getBoundingClientRect();
      placeAt(noteBox, r.left, r.top + r.height + 6);
      toolbar.classList.add('hidden');
      noteText.focus();
      return;
    }
    const type = act === 'underline' ? 'underline' : 'highlight';
    const anchor = pendingAnchor;
    toolbar.classList.add('hidden');
    pendingAnchor = null;
    saveAnno(type, anchor, '', true);
  }

  let pendingBookmarkWv = null;

  function hideBubble() {
    bubble.classList.add('hidden');
  }

  // ---------------- guest 消息 ----------------
  function onGuestMessage(wv, e) {
    const payload = (e.args && e.args[0]) || {};
    const ch = e.channel;
    // PDF 写回的坐标采集回包（guest 侧异步，按 reqId 配对）
    if (ch === 'mb-anno-rects') {
      const waiter = rectWaiters.get(String(payload.reqId || ''));
      if (waiter) {
        rectWaiters.delete(String(payload.reqId || ''));
        clearTimeout(waiter.timer);
        waiter.resolve(payload);
      }
      return;
    }
    // 文档内容区右键：guest 的右键菜单（选中文字菜单 / 视频菜单）由宿主绘制，
    // 划词工具栏与批注气泡也是宿主浮层，右键时两者会叠在一起。
    // 右键意图是「换用右键菜单」，这里收起划词浮层，只保留右键菜单。
    if (ch === 'mb-context-menu' || ch === 'mb-video-context-menu') {
      toolbar.classList.add('hidden');
      hideBubble();
      return;
    }
    // PDF 文本层就绪信号要先处理、再做「是否激活标签」的过滤：
    // 后台标签就绪时同样要记下，否则切过去时标注入口永远不出现。
    if (ch === 'mb-anno-text-ready') {
      markPdfTextReady(wv);
      if (isActiveLocalDoc(wv)) {
        loadAndApply(wv);
        try { syncDocState(LD.snapshot ? LD.snapshot() : null); } catch (_) { /* ignore */ }
      }
      return;
    }
    // 网页 / 后台标签的上报一律忽略，避免弹出标注工具栏。
    if (!isActiveLocalDoc(wv)) {
      if (ch === 'mb-anno-selection-clear') toolbar.classList.add('hidden');
      return;
    }
    // 跳转结果：失败（标注没包住且 scrollY 兜底也不可用）旧版完全静默，
    // 用户点了没反应不知道原因；现在明确提示。
    if (ch === 'mb-anno-jumped') {
      if (payload && payload.ok === false) toast('未能定位这条标注，文档内容可能已变化');
      return;
    }
    if (ch === 'mb-anno-selection') {
      if (!isRealWebview(wv)) return;
      // 文档还没加载完（PDF 文本层未建齐）时不出工具栏：这时选区/书签锚点
      // 是半成品 DOM 上的偏移，存下来会跳到错误的页。
      if (!isDocReady(wv)) { toolbar.classList.add('hidden'); return; }
      currentWebview = wv;
      const url = safeGetUrl(wv);
      currentDocKey = normalizeDocKey(url);
      currentTitle = docTitleOf(wv, url);
      pendingAnchor = payload.anchor || null;
      pendingAnchorDocKey = currentDocKey;
      hideBubble();
      noteBox.classList.add('hidden');
      // 坐标换算：guest 上报的是页面 CSS px，页面被放大过时与宿主 px 不是一回事
      const pt = guestPoint(wv, payload.x, payload.y, payload.dpr);
      placeAt(toolbar, pt.x, pt.y + 12);
      return;
    }
    if (ch === 'mb-anno-selection-clear') {
      // 只隐藏工具栏；不清 pendingAnchor —— 用户点工具栏时 guest 也会发 mousedown
      toolbar.classList.add('hidden');
      return;
    }
    if (ch === 'mb-anno-anchor') {
      if (payload.anchor) pendingAnchor = payload.anchor;
      return;
    }
    if (ch === 'mb-anno-click') {
      // guest 发的是 {id, note}，id 不能丢：书签/高亮 span 没有 note，点击
      // 原先毫无反应（annotation-dom.js 注释称「可点击跳转」是半成品契约）。
      // 与面板列表点击同行为：发 mb-anno-jump 让 guest 滚动/高亮到该条标注。
      if (payload.id) {
        try { wv.send('mb-anno-jump', { id: String(payload.id) }); } catch (_) { /* ignore */ }
      }
      if (!payload.note) {
        hideBubble();
        return;
      }
      let r;
      try { r = wv.getBoundingClientRect(); } catch (_) { r = { left: 0, top: 0 }; }
      const txt = $('#mb-anno-bubble-text');
      if (txt) txt.textContent = String(payload.note);
      placeAt(bubble, (r.left || 0) + 20, (r.top || 0) + Math.max(10, (r.height || 600) - 130));
      return;
    }
    if (ch === 'mb-anno-bookmark-captured') {
      clearTimeout(bookmarkTimer);
      toolbar.classList.add('hidden');
      const w = pendingBookmarkWv || wv;
      pendingBookmarkWv = null;
      const url = safeGetUrl(w);
      currentDocKey = normalizeDocKey(url);
      currentTitle = docTitleOf(w, url);
      saveAnno('bookmark', payload.anchor || null, '');
      return;
    }
    if (ch === 'mb-anno-applied') {
      // 渲染完成，调试期可看 console；不打扰用户
      return;
    }
  }

  function safeGetUrl(wv) {
    try { return String(wv.getURL() || ''); } catch (_) { return ''; }
  }

  // 宿主点击网页其它区域时收起浮动层（不干扰 guest 自身的 mousedown 转发）
  document.addEventListener('mousedown', (e) => {
    if (!e.target || e.target.id === 'mb-anno-root' || (e.target.closest && e.target.closest('#mb-anno-root'))) return;
    toolbar.classList.add('hidden');
    hideBubble();
  }, true);

  // 宿主区域 / 浮层自身右键同样收起划词浮层：右键只保留右键菜单。
  // mousedown 监听器会跳过 #mb-anno-root，右键落在工具栏上时靠这里收起。
  document.addEventListener('contextmenu', () => {
    toolbar.classList.add('hidden');
    hideBubble();
  }, true);

  // 暴露只读状态，方便诊断脚本检查
  window.mbAnnotations = {
    getDocKey: () => currentDocKey,
    getItems: () => currentItems.slice(),
    getAnchor: () => pendingAnchor,
    refresh: () => loadAndApply(activeWebview())
  };
})();
