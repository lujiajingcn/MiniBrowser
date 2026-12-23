'use strict';

/**
 * 阅读进度 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 职责：
 *  - 监听可见 webview 的加载 / guest 滚动上报，经 IPC 落盘阅读进度
 *  - 重新打开同一文档时自动续读：PDF 跳到 #page=N，HTML 滚到上次的 scrollY
 *  - 显示进度卡片（位置、累计时长、最后阅读时间），支持手动续读与清除
 *  - 卡片默认停在文档页面底部（不再压住智能体对话栏），可拖动并吸附到页面左右边缘
 *  - 只跟踪本地文档（mb-view:// 转换文档、file:// 文档扩展名）；网页不显示也不落盘
 *  - PDF 页码由主进程 pdf-text.js 探测（guest 侧拿不到阅读器内部状态）
 *
 * 约束：与 annotations-ui.js 一样，样式和 DOM 全内联，
 * 不改 index.html / styles.css / renderer.js（工作树里有他人 WIP）。
 */

(function () {
  if (window.__mbReadingProgressUI) return;
  window.__mbReadingProgressUI = true;

  const API = window.electronAPI;
  if (!API || !API.progressGet) return; // 老环境/诊断窗口没有桥接，静默退出

  const LD = window.MbLocalDocUI || {
    isLocalDocumentUrl: (u) => /^(mb-view:|file:)/i.test(String(u || '')),
    activeWebview: () => {
      const active = document.querySelector('webview.active') || document.querySelector('webview');
      if (!active || active.tagName !== 'WEBVIEW') return null;
      try {
        const r = active.getBoundingClientRect();
        return r.width > 4 && r.height > 4 ? active : null;
      } catch (_) { return null; }
    },
    subscribe: (cb) => window.addEventListener('mb-local-doc-change', (e) => cb(e && e.detail ? e.detail : {}))
  };

  const SAVE_INTERVAL_MS = 30000;
  const PDF_POLL_MS = 3000;
  const MAX_ADD_MS = 120000;
  // 记录退出时正在阅读的本地文档，供下次启动直接回到该文档并续读。
  const LAST_READING_KEY = 'mb_last_reading_doc';

  let currentWebview = null;
  let currentDocKey = '';
  // 打开新文档的标记：下一次保存附带 countOpen（reading-progress.js 的合并
  // 逻辑据此 openCount+1）。旧实现没有任何生产调用点传 countOpen，
  // 卡片详情里的「打开 N 次」永远是 0。
  let pendingCountOpen = false;
  let currentTitle = '';
  let currentRecord = null;
  let lastPosition = null;   // 最近一次上报的位置，给定时累计时长复用
  let lastTickAt = 0;        // 上次计入时长的时间戳
  let lastSaveAt = 0;
  let lastPdfPage = 0;
  let toastTimer = 0;
  const dismissedDocKeys = new Set(); // 本次会话内手动关闭过提示条的文档
  // 提示条位置：相对文档区域（.app-main）的左上角；拖动后停靠到左右边缘并持久化。
  const CARD_POS_KEY = 'mb_progress_card_pos';
  let cardPos = null;
  let dragState = null;
  let lastDragAt = 0;

  const boundWvs = new WeakSet();
  const seenWvs = new WeakSet();
  const restoredOnce = new WeakMap(); // wv -> Set(docKey)，每个文档只自动续读一次
  const metricsWaiters = new Map();   // 退出前向 guest 查询滚动位置的 requestId -> resolve
  let metricsReqSeq = 0;
  // 页码型自动续读进行中：在目标页真正生效前，禁止轮询把临时页码（通常第 1 页）
  // 写回进度文件覆盖上次位置。wv -> { key, page, until }
  const pendingPageRestore = new WeakMap();

  // ---------------- DOM & 样式 ----------------
  const STYLE_ID = 'mb-reading-progress-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-progress-root{position:fixed;left:16px;bottom:16px;z-index:2147482990;',
      'font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328}',
      '#mb-progress-root.hidden,#mb-progress-toast.hidden{display:none}',
      '#mb-progress-card{background:#fff;border:1px solid #d0d7de;border-radius:10px;',
      'box-shadow:0 4px 18px rgba(0,0,0,.14);overflow:hidden;min-width:230px;max-width:330px;cursor:pointer}',
      '#mb-progress-summary{display:flex;align-items:center;gap:8px;padding:7px 11px;white-space:nowrap;cursor:grab}',
      // 拖动中：抓手光标 + 禁止选中文字 + 轻微抬升阴影
      '#mb-progress-root.dragging,#mb-progress-root.dragging #mb-progress-card{cursor:grabbing}',
      '#mb-progress-root.dragging{user-select:none}',
      '#mb-progress-root.dragging #mb-progress-card{box-shadow:0 10px 28px rgba(0,0,0,.24)}',
      '#mb-progress-summary .mark{font-weight:700;color:#0969da}',
      '#mb-progress-summary .text{flex:1;overflow:hidden;text-overflow:ellipsis}',
      '#mb-progress-summary .time{color:#57606a;font-size:11px}',
      '#mb-progress-summary .close{flex:0 0 auto;width:20px;height:20px;padding:0;margin-right:-4px;',
      'border:0;border-radius:5px;background:transparent;color:#8c959f;',
      'font:16px/20px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;',
      'text-align:center;cursor:pointer;pointer-events:auto}',
      '#mb-progress-summary .close:hover{background:rgba(208,215,222,.45);color:#cf222e}',
      '#mb-progress-detail{border-top:1px solid #eaeef2;padding:9px 11px;display:flex;flex-direction:column;gap:7px;cursor:default}',
      '#mb-progress-detail.hidden{display:none}',
      '#mb-progress-detail .line{color:#57606a;font-size:12px;word-break:break-all}',
      '#mb-progress-detail .row{display:flex;gap:6px}',
      '#mb-progress-detail button{border:1px solid #d0d7de;background:#f6f8fa;border-radius:6px;',
      'padding:4px 9px;cursor:pointer;font-size:12px;pointer-events:auto}',
      '#mb-progress-detail button:hover{background:#eaeef2}',
      '#mb-progress-toast{position:fixed;left:16px;bottom:70px;z-index:2147482991;',
      'background:#0d1117;color:#f0f6fc;border-radius:8px;padding:7px 12px;',
      'box-shadow:0 4px 18px rgba(0,0,0,.25);font:12px/1.5 -apple-system,BlinkMacSystemFont,',
      '"Segoe UI","Microsoft YaHei",sans-serif;pointer-events:none;max-width:420px}',
      '#mb-progress-bar{height:3px;background:#d8dee4}',
      '#mb-progress-bar>i{display:block;height:100%;background:#0969da;width:0}',
      '@media(prefers-color-scheme:dark){',
      '#mb-progress-card{background:#161b22;border-color:#30363d;color:#e6edf3}',
      '#mb-progress-summary .time,#mb-progress-detail .line{color:#8b949e}',
      '#mb-progress-summary .close{color:#8b949e}',
      '#mb-progress-summary .close:hover{background:rgba(240,246,252,.1);color:#f85149}',
      '#mb-progress-detail{border-color:#30363d}',
      '#mb-progress-detail button{background:#21262d;border-color:#30363d;color:#e6edf3}',
      '#mb-progress-bar{background:#30363d}',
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
    root.id = 'mb-progress-root';
    root.className = 'hidden';
    root.innerHTML = [
      '<div id="mb-progress-card">',
      '<div id="mb-progress-summary"><span class="mark">进度</span>',
      '<span class="text"></span><span class="time"></span>',
      '<button class="close" type="button" title="关闭进度提示" aria-label="关闭进度提示">×</button></div>',
      '<div id="mb-progress-bar"><i></i></div>',
      '<div id="mb-progress-detail" class="hidden">',
      '<div class="line"></div>',
      '<div class="row"><button data-act="go">回到上次位置</button>',
      '<button data-act="clear">清除进度</button></div>',
      '</div></div>'
    ].join('');
    (document.body || document.documentElement).appendChild(root);

    const toast = document.createElement('div');
    toast.id = 'mb-progress-toast';
    toast.className = 'hidden';
    (document.body || document.documentElement).appendChild(toast);

    root.querySelector('#mb-progress-summary').addEventListener('click', () => {
      // 刚拖动结束时松手产生的 click 不当作「展开详情」。
      if (Date.now() - lastDragAt < 250) return;
      const d = root.querySelector('#mb-progress-detail');
      d.classList.toggle('hidden');
      // 展开/收起会改变高度，重新收敛到文档区域内。
      if (!root.classList.contains('hidden')) {
        const r = root.getBoundingClientRect();
        applyCardPos(clampCardPos(r.left, r.top));
      }
    });
    // 关闭只隐藏提示条，不清除阅读进度；后续进度更新也不再把它弹出来。
    root.querySelector('#mb-progress-summary .close').addEventListener('click', (e) => {
      e.stopPropagation();
      if (!currentDocKey) return;
      dismissedDocKeys.add(currentDocKey);
      root.querySelector('#mb-progress-detail').classList.add('hidden');
      root.classList.add('hidden');
    });
    root.querySelector('#mb-progress-detail').addEventListener('click', onDetailClick);
  }

  buildUI();
  const $ = (sel) => document.querySelector(sel);
  const root = $('#mb-progress-root');
  const detail = $('#mb-progress-detail');
  const toastEl = $('#mb-progress-toast');

  // ---------------- 卡片位置 / 拖动停靠 ----------------
  /** 文档页面区域：优先 .app-main（浏览器主体），没有时退回整个窗口。 */
  function docAreaRect() {
    const main = document.querySelector('.app-main');
    return (main || document.body || document.documentElement).getBoundingClientRect();
  }

  function cardBox() {
    const r = root.getBoundingClientRect();
    return { w: r.width || 260, h: r.height || 42 };
  }

  /** 把卡片限制在文档区域内部，避免盖回智能体对话栏。 */
  function clampCardPos(left, top) {
    const m = docAreaRect();
    const { w, h } = cardBox();
    const pad = 10;
    const minLeft = Math.round(m.left + pad);
    const minTop = Math.round(m.top + pad);
    const maxLeft = Math.round(Math.max(minLeft, m.right - w - pad));
    const maxTop = Math.round(Math.max(minTop, m.bottom - h - pad));
    return {
      left: Math.min(maxLeft, Math.max(minLeft, Math.round(left))),
      top: Math.min(maxTop, Math.max(minTop, Math.round(top)))
    };
  }

  function applyCardPos(pos) {
    cardPos = { left: pos.left, top: pos.top };
    root.style.left = pos.left + 'px';
    root.style.top = pos.top + 'px';
    root.style.right = 'auto';
    root.style.bottom = 'auto';
  }

  function savedCardPos() {
    try {
      const o = JSON.parse(localStorage.getItem(CARD_POS_KEY) || 'null');
      if (o && Number.isFinite(o.dx) && Number.isFinite(o.dy)) return o;
    } catch (_) { /* 隐私模式或脏数据都按未保存处理 */ }
    return null;
  }

  /** 首次显示：恢复上次停靠位置；没有记录就放到文档页面底部左侧。 */
  function ensureCardPos() {
    if (cardPos) {
      applyCardPos(clampCardPos(cardPos.left, cardPos.top));
      return;
    }
    const m = docAreaRect();
    const saved = savedCardPos();
    if (saved) {
      applyCardPos(clampCardPos(m.left + saved.dx, m.top + saved.dy));
      return;
    }
    const { h } = cardBox();
    applyCardPos(clampCardPos(m.left + 16, m.bottom - h - 16));
  }

  function persistCardPos() {
    if (!cardPos) return;
    const m = docAreaRect();
    try {
      localStorage.setItem(CARD_POS_KEY, JSON.stringify({
        dx: Math.round(cardPos.left - m.left),
        dy: Math.round(cardPos.top - m.top)
      }));
    } catch (_) { /* 忽略 */ }
  }

  /** 松手后吸附到最近的左右边缘（停靠），纵向保持用户拖到的位置。 */
  function dockCard() {
    if (!cardPos) return;
    const m = docAreaRect();
    const { w } = cardBox();
    const pad = 16;
    const leftDock = Math.round(m.left + pad);
    // 右侧停靠位置不能比左侧更靠左（窗口很窄时退化为左侧）。 
    const rightDock = Math.round(Math.max(leftDock, m.right - w - pad));
    const center = cardPos.left + w / 2;
    const dockLeft = center < m.left + m.width / 2;
    applyCardPos(clampCardPos(dockLeft ? leftDock : rightDock, cardPos.top));
  }

  function onCardDragMove(e) {
    if (!dragState) return;
    const dx = e.clientX - dragState.x;
    const dy = e.clientY - dragState.y;
    if (!dragState.moved && Math.abs(dx) + Math.abs(dy) > 4) {
      dragState.moved = true;
      root.classList.add('dragging');
    }
    if (!dragState.moved) return;
    applyCardPos(clampCardPos(dragState.left + dx, dragState.top + dy));
    e.preventDefault();
  }

  function onCardDragUp() {
    window.removeEventListener('mousemove', onCardDragMove);
    window.removeEventListener('mouseup', onCardDragUp, true);
    if (!dragState) return;
    const moved = dragState.moved;
    dragState = null;
    root.classList.remove('dragging');
    if (!moved) return;
    lastDragAt = Date.now();
    dockCard();
    persistCardPos();
  }

  function onCardMouseDown(e) {
    if (e.button !== 0) return;
    // 关闭按钮等交互控件不触发拖动
    if (e.target && e.target.closest && e.target.closest('button')) return;
    const r = root.getBoundingClientRect();
    dragState = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
    window.addEventListener('mousemove', onCardDragMove);
    window.addEventListener('mouseup', onCardDragUp, true);
    e.preventDefault();
  }

  // 拖动用摘要栏作抓手：详情区保留文字选择，不与拖动冲突。
  const dragHandle = $('#mb-progress-summary');
  if (dragHandle) {
    dragHandle.title = '拖动可移动进度提示，松手自动停靠到页面左右边缘';
    dragHandle.addEventListener('mousedown', onCardMouseDown);
  }

  // 窗口 / 侧边栏 / 产物栏宽度变化都会改变文档区域，重新收敛卡片位置。
  try {
    const ro = new ResizeObserver(() => {
      if (!cardPos || root.classList.contains('hidden')) return;
      applyCardPos(clampCardPos(cardPos.left, cardPos.top));
    });
    ro.observe(document.querySelector('.app-main') || document.body);
  } catch (_) { /* 老环境无 ResizeObserver 时退回窗口 resize */ }
  window.addEventListener('resize', () => {
    if (!cardPos || root.classList.contains('hidden')) return;
    applyCardPos(clampCardPos(cardPos.left, cardPos.top));
  });

  // ---------------- 工具函数 ----------------
  function normalizeDocKey(url) {
    if (!url) return '';
    // 统一走 MbLocalDocUI：处理 PDF 回落与文档库副本的 ?mbKey= 原文档身份。
    if (LD.docKeyOf) {
      const k = LD.docKeyOf(url);
      if (k) return k;
    }
    // 本地 PDF（自建阅读器）统一回落 file:// docKey，历史进度记录继续命中。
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
    let t = '';
    try { t = String(wv.title || ''); } catch (_) { /* ignore */ }
    if (!t) {
      try { t = decodeURIComponent(String(url || '').split('/').pop() || ''); } catch (_) { /* ignore */ }
    }
    return t.slice(0, 200);
  }

  function isPdfUrl(url) {
    if (LD.isPdfViewUrl && LD.isPdfViewUrl(url)) return true;
    if (window.electronAPI && window.electronAPI.pdfIsViewUrl && window.electronAPI.pdfIsViewUrl(url)) return true;
    return /\.pdf(?:[#?]|$)/i.test(String(url || ''));
  }

  // 阅读进度只服务本地文档：mb-view:// 是内容转换通道，file:// 再看扩展名。
  // 刻意排除 html/htm/mhtml：网页与 SavedPages 存档不应该出现读书进度条。
  const LOCAL_DOC_EXT = /\.(pdf|txt|text|md|markdown|epub|mobi|azw|azw3|docx|xlsx|pptx|rtf|csv)$/i;
  function isLocalDocumentUrl(url) {
    const s = String(url || '');
    if (/^mb-view:\/\//i.test(s)) return true;
    if (!/^file:\/\//i.test(s)) return false;
    let p = s;
    try { p = new URL(s).pathname; } catch (_) { /* 保留原串继续判断 */ }
    try { p = decodeURIComponent(p); } catch (_) { /* 非法编码时不解码 */ }
    if (/[\\/]SavedPages[\\/]/i.test(p)) return false;
    return LOCAL_DOC_EXT.test(p);
  }

  function withPageHash(url, page) {
    const n = Math.max(1, Math.floor(Number(page) || 1));
    try {
      const u = new URL(url);
      u.hash = 'page=' + n;
      return u.href;
    } catch (_) {
      return String(url).replace(/[#&]page=\d+/gi, '') + '#page=' + n;
    }
  }

  function isRealWebview(wv) {
    if (!wv || wv.tagName !== 'WEBVIEW') return false;
    try {
      if (wv.classList && wv.classList.contains('agent-hidden-webview')) return false;
    } catch (_) { /* ignore */ }
    return true;
  }

  function safeGetUrl(wv) {
    try { return String(wv.getURL() || ''); } catch (_) { return ''; }
  }

  function rememberLastReading(wv, url, key) {
    if (!isLocalDocumentUrl(url)) return;
    try {
      localStorage.setItem(LAST_READING_KEY, JSON.stringify({
        url: String(url || ''),
        docKey: key || normalizeDocKey(url),
        title: docTitleOf(wv, url),
        updatedAt: new Date().toISOString()
      }));
    } catch (_) { /* ignore */ }
  }

  function clearLastReading() {
    try { localStorage.removeItem(LAST_READING_KEY); } catch (_) { /* ignore */ }
  }

  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = String(msg || '');
    toastEl.classList.remove('hidden');
    positionToast();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 3200);
  }

  /** 操作提示同样放在文档页面底部居中，不压住智能体对话栏。 */
  function positionToast() {
    if (!toastEl) return;
    const m = docAreaRect();
    const w = toastEl.offsetWidth || 200;
    const pad = 16;
    const left = Math.round(Math.min(
      Math.max(m.left + pad, m.left + (m.width - w) / 2),
      Math.max(m.left + pad, m.right - w - pad)
    ));
    toastEl.style.left = left + 'px';
    toastEl.style.top = Math.round(m.bottom - 70) + 'px';
    toastEl.style.right = 'auto';
    toastEl.style.bottom = 'auto';
  }

  function fmtDuration(ms) {
    const min = Math.floor((Number(ms) || 0) / 60000);
    if (min < 1) return '不足 1 分钟';
    if (min < 60) return min + ' 分钟';
    const h = Math.floor(min / 60);
    return h + ' 小时 ' + (min % 60) + ' 分钟';
  }

  function fmtTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (v) => String(v).padStart(2, '0');
    const now = new Date();
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm;
  }

  // ---------------- webview 绑定 ----------------
  function bindWebview(wv) {
    if (!isRealWebview(wv) || !wv.addEventListener) return;
    if (boundWvs.has(wv)) return;
    boundWvs.add(wv);

    wv.addEventListener('ipc-message', (e) => onGuestMessage(wv, e));
    wv.addEventListener('did-finish-load', () => loadAndApply(wv, true));
    wv.addEventListener('did-navigate-in-page', () => {
      // PDF 翻页只改 hash，不需要重新读进度；滚动文档也由 guest 自己上报
      currentWebview = currentWebview || wv;
    });
    // 启动恢复时如果 webview 在脚本注入前就已经加载完成，did-finish-load
    // 会错过；这里补一次续读，避免「重启后没跳到上次位置」。
    try {
      if (typeof wv.isLoading === 'function' && !wv.isLoading()) {
        setTimeout(() => {
          try { loadAndApply(wv, true); } catch (_) { /* ignore */ }
        }, 0);
      }
    } catch (_) { /* ignore */ }
  }

  function bindAllWebviews() {
    const all = document.querySelectorAll('webview');
    for (const wv of all) {
      if (seenWvs.has(wv)) continue;
      seenWvs.add(wv);
      bindWebview(wv);
    }
  }

  try {
    const mo = new MutationObserver(bindAllWebviews);
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (_) { /* ignore */ }
  bindAllWebviews();

  function activeWebview() {
    // 只认当前激活的本地文档；切到网页或后台标签时不再续读/计时。
    return LD.activeWebview() || null;
  }

  function leaveDoc() {
    currentWebview = null;
    currentDocKey = '';
    currentRecord = null;
    lastPosition = null;
    lastTickAt = 0;
    root.classList.add('hidden');
    detail.classList.add('hidden');
    toastEl.classList.add('hidden');
    // 切到网页/非本地文档后不再视为「正在阅读的本地文档」，
    // 下次启动按正常会话恢复，不强行拉回旧文档。
    clearLastReading();
  }

  LD.subscribe((state) => {
    if (!state || !state.local || !state.webview) {
      leaveDoc();
      return;
    }
    // 切回本地文档标签时重新读取进度卡片（不重复触发自动续读）。
    if (state.webview !== currentWebview || state.key !== currentDocKey) {
      loadAndApply(state.webview, false);
    }
  });

  // ---------------- 加载 / 续读 ----------------
  /**
   * 进度卡片焦点归属：只认「当前激活标签」。
   *
   * 启动恢复多个文档标签时，各标签的 did-finish-load 到达顺序是随机的；
   * 如果后台标签的加载事件也能设置卡片焦点，卡片就会停在「最后加载完的
   * 那个后台标签」上，与用户正在看的文档不一致。后台标签因此只对自己的
   * 位置做静默续读，不写卡片的任何状态。初始化阶段 .active 还没挂上时，
   * 退回共用判定层的可见性口径。
   */
  function hasCardFocus(wv) {
    const active = document.querySelector('webview.active');
    if (active) return isRealWebview(active) && active === wv;
    try { return LD.activeWebview() === wv; } catch (_) { return false; }
  }

  async function loadAndApply(wv, allowRestore, forceRestore) {
    if (!isRealWebview(wv)) return;
    const url = safeGetUrl(wv);
    if (!isLocalDocumentUrl(url)) {
      // 浏览网页时既不显示卡片，也不让旧文档的计时器继续累计；
      // 后台标签的加载完成事件不能清掉当前文档的进度卡片。
      const active = document.querySelector('webview.active');
      if (!active || active === wv) leaveDoc();
      return;
    }
    const key = normalizeDocKey(url);
    if (!key) return;

    let record = null;
    try {
      const r = await API.progressGet(key);
      if (r && r.ok) record = r.record || null;
    } catch (_) { /* ignore */ }

    // await 期间用户可能已经切入/切走这个标签，写状态前复核一次焦点，
    // 避免把过期标签的进度写成当前文档（启动恢复时尤其常见）。
    if (!hasCardFocus(wv)) {
      // 后台标签：只静默续读自己的位置，不抢卡片焦点、不弹提示。
      if (allowRestore) applyRestore(wv, url, key, record, true, forceRestore);
      return;
    }

    currentWebview = wv;
    const switched = key !== currentDocKey;
    if (switched) {
      currentDocKey = key;
      currentTitle = docTitleOf(wv, url);
      lastTickAt = 0;
      lastPdfPage = 0;
      // 旧文档的位置不能留着：否则 tickElapsed 会把它记到新文档头上。
      lastPosition = null;
      // 打开/切到新文档 = 计一次「打开」，由该文档的下一次保存消费。
      pendingCountOpen = true;
    }
    currentRecord = record;
    rememberLastReading(wv, url, key);
    renderCard();

    if (!allowRestore || !record) return;
    applyRestore(wv, url, key, record, false, forceRestore);
  }

  /** 续读：页码型跳页、滚动型下发恢复指令；每个 webview 对同一文档只自动续读一次。 */
  function applyRestore(wv, url, key, record, silent, forceRestore) {
    if (!record) return;
    let set = restoredOnce.get(wv);
    if (!set) { set = new Set(); restoredOnce.set(wv, set); }
    if (set.has(key)) return;
    set.add(key);
    // 显式带 #page=N 打开（比如智能体「在新标签页打开第 450 页」）时，
    // 以目标页为准，不要被历史阅读进度拉回上次停留的页；手动点续读时强制恢复。
    if (!forceRestore && /#page=\d+/i.test(String(url || ''))) return;

    const say = (msg) => { if (!silent) toast(msg); };
    const savedPage = Number(record.page) || 0;
    if (record.mode === 'page' && savedPage > 1) {
      // 在恢复落地前先挂起该文档的页码轮询，避免打开瞬间第 1 页把历史记录覆盖掉。
      pendingPageRestore.set(wv, { key, page: savedPage, until: Date.now() + 30000 });
      if (LD.isPdfViewUrl && LD.isPdfViewUrl(url)) {
        // 自建阅读器：不整页重载（会重建全部文本层），骨架就绪后直接跳页。
        gotoPdfPage(wv, savedPage).then((ok) => {
          if (!ok) return; // 未确认落地则继续挂起，避免后续轮询把历史页码覆盖
          const p = pendingPageRestore.get(wv);
          if (p && p.key === key && p.page === savedPage) pendingPageRestore.delete(wv);
          if (key === currentDocKey) lastPdfPage = savedPage;
          say('已续读：第 ' + savedPage + ' 页' + (record.totalPages ? ' / ' + record.totalPages : ''));
        });
        return;
      }
      const next = withPageHash(url, savedPage);
      if (next !== url) {
        try {
          wv.loadURL(next);
          say('已续读：第 ' + savedPage + ' 页' + (record.totalPages ? ' / ' + record.totalPages : ''));
        } catch (_) {
          pendingPageRestore.delete(wv);
        }
      } else {
        pendingPageRestore.delete(wv);
      }
      return;
    }
    if (record.mode === 'scroll') {
      const y = Number(record.scrollY) || 0;
      const ratio = Number(record.ratio) || 0;
      if (y > 8 || ratio > 0.01) {
        try {
          wv.send('mb-progress-restore', {
            scrollY: y, ratio,
            scrollHeight: Number(record.scrollHeight) || 0,
            viewportHeight: Number(record.viewportHeight) || 0
          });
        } catch (_) { /* ignore */ }
        say('已续读：' + (record.heading ? record.heading + ' · ' : '') +
          Math.round(ratio * 100) + '%');
      }
    }
  }

  // ---------------- 保存进度 ----------------
  function addMsNow() {
    const now = Date.now();
    const delta = lastTickAt ? Math.min(MAX_ADD_MS, Math.max(0, now - lastTickAt)) : 0;
    lastTickAt = now;
    return delta;
  }

  function savePosition(wv, position) {
    if (!isRealWebview(wv) || !position || !currentDocKey) return;
    const url = safeGetUrl(wv);
    if (!isLocalDocumentUrl(url)) return;
    const key = normalizeDocKey(url);
    if (!key || key !== currentDocKey) {
      // 后台标签上报时，只更新它自己的文档，不抢当前文档的焦点
      const payload = Object.assign({}, position, {
        docKey: key,
        title: docTitleOf(wv, url),
        addMs: 0
      });
      API.progressSave(payload).catch(() => {});
      return;
    }
    const now = Date.now();
    const addMs = addMsNow();
    const payload = Object.assign({}, position, {
      docKey: currentDocKey,
      title: currentTitle,
      addMs
    });
    if (pendingCountOpen) {
      payload.countOpen = true;
      pendingCountOpen = false;
    }
    lastPosition = Object.assign({}, position);
    lastSaveAt = now;
    API.progressSave(payload).then((r) => {
      if (r && r.ok && r.record) {
        currentRecord = r.record;
        renderCard();
      }
    }).catch(() => { /* ignore */ });
  }

  function onGuestMessage(wv, e) {
    const wvUrl = safeGetUrl(wv);
    if (!isLocalDocumentUrl(wvUrl)) return;
    const ch = e.channel;
    const payload = (e.args && e.args[0]) || {};
    if (ch === 'mb-progress-metrics') {
      const waiter = metricsWaiters.get(String(payload.reqId || ''));
      if (waiter) waiter(payload);
      return;
    }
    // 自建 PDF 阅读器用页码记进度；页面滚动的通用上报会覆盖成 scroll 模式。
    if (ch === 'mb-progress-report' && isPdfUrl(wvUrl)) return;
    if (ch === 'mb-progress-report') {
      savePosition(wv, {
        mode: 'scroll',
        scrollY: Number(payload.scrollY) || 0,
        scrollHeight: Number(payload.scrollHeight) || 0,
        viewportHeight: Number(payload.viewportHeight) || 0,
        ratio: Number(payload.ratio) || 0,
        heading: String(payload.heading || '')
      });
      return;
    }
    if (ch === 'mb-progress-restored') {
      // guest 完成滚动后可能会再次触发上报，忽略这条纯通知
      return;
    }
  }

  // PDF 页码：自建阅读器直接问 guest；Chromium 内置阅读器交给主进程探测。
  async function pdfViewerState(wv) {
    try {
      const st = await wv.executeJavaScript(
        'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
      );
      return st && st.total ? { ok: true, page: Number(st.page) || 0, total: Number(st.total) || 0 } : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * 等阅读器页面骨架就绪后跳页；期间不重载页面。
   * 不依赖 v.ready（全部页文本层建完）：大书文本层可能几分钟才建完，
   * 只要 goToPage 能命中页面元素即可滚动定位。
   */
  async function gotoPdfPage(wv, page) {
    const n = Math.max(1, Math.floor(Number(page) || 1));
    for (let i = 0; i < 120; i++) {
      try {
        const ok = await wv.executeJavaScript(
          '(() => { const v = window.__mbPdfViewer;' +
          ' if (!v || typeof v.goToPage !== "function") return false;' +
          ' if (v.goToPage(' + n + ') !== true) return false;' +
          ' const st = typeof v.getState === "function" ? v.getState() : null;' +
          ' return !!st && Number(st.page) === ' + n + '; })()'
        );
        if (ok) return true;
      } catch (_) { /* 阅读器还没加载好 */ }
      await new Promise((r) => setTimeout(r, i < 5 ? 120 : 250));
    }
    return false;
  }

  async function pollPdf() {
    const wv = activeWebview();
    if (!wv) return;
    const url = safeGetUrl(wv);
    if (!url || !isLocalDocumentUrl(url) || !isPdfUrl(url)) return;
    const key = normalizeDocKey(url);
    if (key !== currentDocKey) return;

    let st;
    try {
      if (LD.isPdfViewUrl && LD.isPdfViewUrl(url)) {
        st = await pdfViewerState(wv);
      } else {
        st = await API.progressPdfState({ url, totalPages: currentRecord && currentRecord.totalPages });
      }
    } catch (_) { return; }
    if (!st || !st.ok || !st.page) return;

    // 自动续读尚未落地：等到目标页出现再解除；期间不要把第 1 页写回去。
    const pending = pendingPageRestore.get(wv);
    if (pending && pending.key === key) {
      if (st.page === pending.page) {
        pendingPageRestore.delete(wv);
        lastPdfPage = st.page;
        return;
      }
      if (Date.now() < pending.until) return;
      pendingPageRestore.delete(wv);
    }

    const changed = st.page !== lastPdfPage;
    const due = Date.now() - lastSaveAt >= SAVE_INTERVAL_MS;
    if (!changed && !due) return;
    lastPdfPage = st.page;
    savePosition(wv, { mode: 'page', page: st.page, totalPages: st.total || 0, heading: '' });
  }

  // 没翻页也要累计阅读时长：每 30 秒把最近一次位置重写一遍（addMs 由时间差得出）。
  function tickElapsed() {
    if (!currentDocKey || !lastPosition) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    const wv = activeWebview();
    if (!wv) return;
    // 激活标签已经切到别的文档（卡片焦点还没来得及更新）时，
    // 不能把时长继续记到旧文档头上。
    if (normalizeDocKey(safeGetUrl(wv)) !== currentDocKey) return;
    if (Date.now() - lastSaveAt < SAVE_INTERVAL_MS) return;
    const addMs = addMsNow();
    if (addMs < 1000) return;
    lastSaveAt = Date.now();
    API.progressSave(Object.assign({}, lastPosition, {
      docKey: currentDocKey,
      title: currentTitle,
      addMs
    })).then((r) => {
      if (r && r.ok && r.record) { currentRecord = r.record; renderCard(); }
    }).catch(() => {});
  }

  setInterval(() => { pollPdf().catch(() => {}); }, PDF_POLL_MS);
  setInterval(() => { try { tickElapsed(); } catch (_) {} }, SAVE_INTERVAL_MS);

  // ---------------- 退出前保存 ----------------
  function queryGuestMetrics(wv, timeoutMs) {
    return new Promise((resolve) => {
      const reqId = 'prog-' + (++metricsReqSeq);
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        metricsWaiters.delete(reqId);
        resolve(v);
      };
      const timer = setTimeout(() => finish(null), timeoutMs || 450);
      metricsWaiters.set(reqId, (m) => finish(m));
      try {
        wv.send('mb-progress-query', { reqId });
      } catch (_) {
        finish(null);
      }
    });
  }

  async function capturePositionForExit(wv, url, key) {
    if (isPdfUrl(url)) {
      let st = null;
      try {
        const probe = (LD.isPdfViewUrl && LD.isPdfViewUrl(url))
          ? pdfViewerState(wv)
          : (API.progressPdfState
            ? API.progressPdfState({
                url,
                totalPages: (currentRecord && currentRecord.totalPages) || 0
              })
            : Promise.resolve(null));
        st = await Promise.race([
          Promise.resolve(probe),
          new Promise((r) => setTimeout(() => r(null), 700))
        ]);
      } catch (_) { /* 探测失败退回缓存值 */ }
      let page = st && st.ok !== false ? (Number(st.page) || 0) : 0;
      // 刚启动还没完成自动跳页就退出时，不要把临时的第 1 页覆盖历史目标页。
      const pending = pendingPageRestore.get(wv);
      if (pending && pending.key === key && pending.page > 1 &&
          page !== pending.page && Date.now() < pending.until) {
        page = pending.page;
      }
      if (!page && lastPdfPage) page = lastPdfPage;
      if (!page && key === currentDocKey && currentRecord) page = Number(currentRecord.page) || 0;
      if (!page) return null;
      const totalPages = (st && Number(st.total)) ||
        (currentRecord && Number(currentRecord.totalPages)) || 0;
      return { mode: 'page', page, totalPages, heading: '' };
    }
    const m = await queryGuestMetrics(wv, 500);
    if (m) {
      return {
        mode: 'scroll',
        scrollY: Number(m.scrollY) || 0,
        scrollHeight: Number(m.scrollHeight) || 0,
        viewportHeight: Number(m.viewportHeight) || 0,
        ratio: Number(m.ratio) || 0,
        heading: String(m.heading || '')
      };
    }
    if (lastPosition && lastPosition.mode !== 'page') return Object.assign({}, lastPosition);
    if (key === currentDocKey && currentRecord && currentRecord.mode === 'scroll') {
      return {
        mode: 'scroll',
        scrollY: currentRecord.scrollY || 0,
        scrollHeight: currentRecord.scrollHeight || 0,
        viewportHeight: currentRecord.viewportHeight || 0,
        ratio: currentRecord.ratio || 0,
        heading: currentRecord.heading || ''
      };
    }
    return null;
  }

  /**
   * 退出前采集并落盘当前本地文档的阅读位置。
   * 主进程在窗口 close 时调用并等待返回，随后再真正关闭窗口。
   */
  async function flushForExit() {
    const wv = activeWebview();
    if (!wv) return { ok: false, reason: 'no-local-doc' };
    const url = safeGetUrl(wv);
    if (!isLocalDocumentUrl(url)) return { ok: false, reason: 'not-local-doc' };
    const key = normalizeDocKey(url);
    if (!key) return { ok: false, reason: 'no-key' };
    const title = docTitleOf(wv, url);
    rememberLastReading(wv, url, key);
    const position = await capturePositionForExit(wv, url, key);
    if (!position) return { ok: false, reason: 'no-position' };
    const isCurrent = key === currentDocKey;
    const payload = Object.assign({}, position, {
      docKey: key,
      title,
      addMs: isCurrent ? addMsNow() : 0
    });
    if (isCurrent && pendingCountOpen) {
      payload.countOpen = true;
      pendingCountOpen = false;
    }
    if (isCurrent) {
      lastPosition = Object.assign({}, position);
      lastSaveAt = Date.now();
    }
    try {
      const r = await API.progressSave(payload);
      if (isCurrent && r && r.ok && r.record) {
        currentRecord = r.record;
        renderCard();
      }
      return r || { ok: false };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }

  // ---------------- 卡片渲染 ----------------
  function renderCard() {
    if (!currentRecord || dismissedDocKeys.has(currentDocKey)) {
      root.classList.add('hidden');
      return;
    }
    const wasHidden = root.classList.contains('hidden');
    root.classList.remove('hidden');
    if (wasHidden) {
      // 先算好尺寸再定位，避免在旧坐标闪一下。
      root.style.visibility = 'hidden';
      ensureCardPos();
      root.style.visibility = '';
    }
    const rec = currentRecord;
    let posText = '';
    let percent = 0;
    if (rec.mode === 'page') {
      posText = rec.totalPages
        ? '第 ' + rec.page + ' / ' + rec.totalPages + ' 页'
        : '第 ' + rec.page + ' 页';
      percent = rec.totalPages ? Math.round(rec.page / rec.totalPages * 100) : 0;
    } else {
      percent = Math.round((Number(rec.ratio) || 0) * 100);
      posText = (rec.heading ? rec.heading + ' · ' : '') + percent + '%';
    }
    root.querySelector('#mb-progress-summary .text').textContent = posText;
    root.querySelector('#mb-progress-summary .time').textContent = fmtDuration(rec.totalMs);
    root.querySelector('#mb-progress-bar>i').style.width = Math.min(100, Math.max(0, percent)) + '%';
    root.querySelector('#mb-progress-detail .line').textContent =
      '上次阅读：' + fmtTime(rec.updatedAt) +
      ' · 打开 ' + (Number(rec.openCount) || 0) + ' 次' +
      ' · 累计 ' + fmtDuration(rec.totalMs);
  }

  function onDetailClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-act]') : null;
    if (!btn || !currentRecord) return;
    const act = btn.getAttribute('data-act');
    if (act === 'clear') {
      const key = currentDocKey;
      API.progressClear(key).then((r) => {
        if (r && r.ok) {
          currentRecord = null;
          lastPosition = null;
          dismissedDocKeys.delete(key);
          renderCard();
          toast('已清除阅读进度');
        } else {
          toast('清除失败：' + ((r && r.error) || '未知错误'));
        }
      }).catch(() => toast('清除失败'));
      return;
    }
    if (act === 'go') {
      const wv = activeWebview();
      const rec = currentRecord;
      if (!wv || !rec) return;
      if (rec.mode === 'page' && rec.page > 1) {
        const wvUrl = safeGetUrl(wv);
        if (LD.isPdfViewUrl && LD.isPdfViewUrl(wvUrl)) {
          gotoPdfPage(wv, rec.page).then((ok) => {
            if (ok) toast('已跳转到第 ' + rec.page + ' 页');
          });
        } else {
          try {
            wv.loadURL(withPageHash(wvUrl, rec.page));
            toast('已跳转到第 ' + rec.page + ' 页');
          } catch (_) { /* ignore */ }
        }
      } else if (rec.mode === 'scroll') {
        try {
          wv.send('mb-progress-restore', {
            scrollY: rec.scrollY || 0, ratio: rec.ratio || 0,
            scrollHeight: rec.scrollHeight || 0, viewportHeight: rec.viewportHeight || 0
          });
          toast('已回到上次位置');
        } catch (_) { /* ignore */ }
      }
    }
  }

  // 暴露只读状态与纯工具函数，方便诊断脚本检查
  window.mbReadingProgress = {
    getDocKey: () => currentDocKey,
    getRecord: () => currentRecord,
    getDismissed: () => dismissedDocKeys.has(currentDocKey),
    getCardPos: () => (cardPos ? Object.assign({}, cardPos) : null),
    normalizeDocKey,
    withPageHash,
    isPdfUrl,
    isLocalDocumentUrl,
    restoreHint: () => { dismissedDocKeys.delete(currentDocKey); renderCard(); },
    flushForExit,
    refresh: () => loadAndApply(activeWebview(), false),
    restore: () => {
      const wv = activeWebview();
      if (!wv || !currentRecord) return;
      const set = restoredOnce.get(wv) || new Set();
      set.delete(currentDocKey);
      restoredOnce.set(wv, set);
      loadAndApply(wv, true, true);
    }
  };
})();
