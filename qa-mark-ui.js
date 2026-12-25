'use strict';

/**
 * 文档内「问答标记」UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 作用：本地文档里凡是「划词向智能体提过问」的原文，都常驻一层紫色虚线高亮
 * （guest 侧 .mb-qa-mark）；点击高亮 → 展开智能体面板并滚动到那条问答
 * （对应消息气泡短暂闪烁）。这是「智能体问答 ↔ 文档原文位置」的反向关联。
 *
 * 数据源是会话文件（AgentSessions/*.json 里带 anchor 的 user 消息），不另存副本：
 *  - 主进程 mb-agent-qa-markers(docKey) 扫会话返回 markers（key = sessionId:下标）
 *  - 本脚本按当前激活的本地文档取 markers，下发给 guest（mb-qa-apply）
 *  - guest 点击标记上报 mb-qa-click → 调 agent-panel 的 window.mbAgentOpenMessage
 *  - 新提问落盘/删除会话时 agent-panel 派发 mb-qa-markers-changed，本脚本刷新
 *
 * 约束（与 annotations-ui 同约定）：
 *  - 无 Node 能力，只经 window.electronAPI / window.MbLocalDocUI 访问宿主能力
 *  - 只服务当前激活的本地文档标签；PDF 等文本层全部就绪（mb-anno-text-ready）后再下发
 *  - 不改 index.html / styles.css / renderer.js，样式与 DOM 全内联
 */
(function () {
  if (window.__mbQaMarkUI) return;
  window.__mbQaMarkUI = true;

  const API = window.electronAPI;
  if (!API || typeof API.agentQaMarkers !== 'function') return; // 老环境/诊断窗口没有桥接，静默退出

  const LD = window.MbLocalDocUI;
  if (!LD || typeof LD.subscribe !== 'function') return;

  const APPLY_CHANNEL = 'mb-qa-apply';
  const CLEAR_CHANNEL = 'mb-qa-clear';

  let currentWv = null;        // 最近一次下发了标记的 webview
  let currentKey = '';         // 对应的文档 docKey
  let currentMarkers = [];     // 最近一次取到的 markers
  let loadSeq = 0;             // 请求序号：并发/切文档时丢弃过期响应
  const pdfTextReady = new WeakMap(); // wv -> 已就绪的 docKey（PDF 文本层建齐信号）
  const boundWvs = typeof WeakSet !== 'undefined' ? new WeakSet() : null;

  function isWebview(wv) {
    if (!wv || wv.tagName !== 'WEBVIEW') return false;
    try {
      if (wv.classList && wv.classList.contains('agent-hidden-webview')) return false;
    } catch (_) { /* ignore */ }
    return true;
  }

  function safeUrl(wv) {
    try { return String(wv.getURL() || ''); } catch (_) { return ''; }
  }

  function docKeyOf(url) {
    if (!url) return '';
    if (typeof LD.docKeyOf === 'function') {
      const k = LD.docKeyOf(url);
      if (k) return k;
    }
    return String(url).split('#')[0];
  }

  function activeLocalWv() {
    try {
      if (typeof LD.activeWebview === 'function') return LD.activeWebview();
    } catch (_) { /* ignore */ }
    return null;
  }

  function isActiveDocWv(wv) {
    if (!isWebview(wv)) return false;
    const act = activeLocalWv();
    if (act) return act === wv;
    // 初始化阶段还没有 .active：与 annotations-ui 同口径，没有激活 webview 时才放行。
    return !document.querySelector('webview.active');
  }

  function isPdfViewUrl(url) {
    if (typeof LD.isPdfViewUrl === 'function') return !!LD.isPdfViewUrl(url);
    return /^mb-view:\/\/pdf\//i.test(String(url || ''));
  }

  function markPdfTextReady(wv) {
    if (!wv) return;
    const key = docKeyOf(safeUrl(wv));
    if (key) pdfTextReady.set(wv, key);
  }

  /** 文档是否可安全铺标记：PDF 需等全部页文本层建齐，其余本地文档照旧。 */
  function isDocReady(wv) {
    const url = safeUrl(wv);
    if (!isPdfViewUrl(url)) return true;
    const key = docKeyOf(url);
    return !!key && pdfTextReady.get(wv) === key;
  }

  function pushMarkers(wv, markers) {
    if (!wv) return;
    try { wv.send(APPLY_CHANNEL, { markers: markers || [] }); } catch (_) { /* ignore */ }
  }

  async function loadAndApply(wv) {
    if (!isWebview(wv) || !isActiveDocWv(wv)) return;
    const url = safeUrl(wv);
    const key = docKeyOf(url);
    if (!key) return;
    currentWv = wv;
    currentKey = key;
    const seq = ++loadSeq;
    let markers = [];
    try {
      const r = await API.agentQaMarkers(key);
      if (seq !== loadSeq) return;
      markers = r && r.ok && Array.isArray(r.markers) ? r.markers : [];
    } catch (_) {
      if (seq !== loadSeq) return;
      markers = [];
    }
    if (seq !== loadSeq) return;
    // 等待期间切到了别的文档/网页：丢弃这份过期结果。
    if (!isActiveDocWv(wv)) return;
    currentMarkers = markers;
    // PDF 文本层未齐：等 mb-anno-text-ready 到达后由事件重新触发下发。
    if (!isDocReady(wv)) return;
    pushMarkers(wv, markers);
  }

  let refreshTimer = 0;
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      const wv = activeLocalWv();
      if (wv) loadAndApply(wv);
    }, 120);
  }

  /** guest 点击问答标记：展开面板并定位到对应的问答消息。 */
  async function openQaMessage(payload) {
    const p = payload || {};
    const sessionId = String(p.sessionId || '');
    const index = Number(p.index);
    if (!sessionId || !Number.isFinite(index)) return;
    if (window.setSidebarCollapsed) {
      try { window.setSidebarCollapsed(false); } catch (_) { /* ignore */ }
    }
    const marker = currentMarkers.find((m) => m && m.key === p.key);
    const question = marker ? String(marker.question || '') : '';
    const opener = window.mbAgentOpenMessage;
    if (typeof opener !== 'function') return;
    try { await opener(sessionId, index, question); } catch (_) { /* 面板内部兜底 */ }
  }

  function onGuestMessage(wv, e) {
    const ch = e && e.channel;
    const payload = (e && e.args && e.args[0]) || {};
    if (ch === 'mb-anno-text-ready') {
      // PDF 文本层全部建齐（宿主侧标注/标记共用这个信号）。
      markPdfTextReady(wv);
      if (isActiveDocWv(wv)) loadAndApply(wv);
      return;
    }
    if (ch === 'mb-qa-click') {
      if (isActiveDocWv(wv)) openQaMessage(payload);
      return;
    }
    if (ch === 'mb-qa-applied') {
      // 渲染完成：诊断可经 window.mbQaMarks 观察，不打扰用户。
      return;
    }
  }

  function bindWebview(wv) {
    if (!isWebview(wv) || !wv.addEventListener) return;
    if (boundWvs && boundWvs.has(wv)) return;
    if (boundWvs) boundWvs.add(wv);
    wv.addEventListener('ipc-message', (e) => onGuestMessage(wv, e));
    // 主框架导航 = 换文档或重载：文本层重来，就绪标记作废，重新取标记。
    wv.addEventListener('did-navigate', () => {
      pdfTextReady.delete(wv);
      if (isActiveDocWv(wv)) loadAndApply(wv);
    });
    wv.addEventListener('did-navigate-in-page', () => {
      if (isActiveDocWv(wv)) loadAndApply(wv);
    });
    wv.addEventListener('did-finish-load', () => {
      if (isActiveDocWv(wv)) loadAndApply(wv);
    });
  }

  function bindAll() {
    const all = document.querySelectorAll('webview');
    for (const wv of all) bindWebview(wv);
  }

  try {
    const mo = new MutationObserver(bindAll);
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (_) { /* ignore */ }
  bindAll();

  // 激活的本地文档变化（切标签 / 标签内跳转）：取新文档的标记并下发。
  LD.subscribe((state) => {
    if (!state || !state.local || !state.webview) {
      currentWv = null;
      return;
    }
    loadAndApply(state.webview);
  }, { immediate: true });

  // 智能体新增提问/删除会话后刷新当前文档的标记。
  window.addEventListener('mb-qa-markers-changed', scheduleRefresh);

  // 只读状态（诊断用）+ 主动刷新入口。
  window.mbQaMarks = {
    refresh: scheduleRefresh,
    getDocKey: () => currentKey,
    getMarkers: () => currentMarkers.slice(),
    getWv: () => currentWv,
    clear: () => {
      const wv = currentWv;
      if (wv) { try { wv.send(CLEAR_CHANNEL); } catch (_) { /* ignore */ } }
    }
  };
})();
