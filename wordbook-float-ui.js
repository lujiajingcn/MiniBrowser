'use strict';

/**
 * 单词本悬浮释义 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 职责：
 *  1. 工具栏放一个「悬浮释义」开关按钮（只在当前激活标签是**本地文档**时出现，
 *     与点读按钮同口径 —— 网页上的词已由划词查词覆盖）
 *  2. 开关打开后：读取单词本全部条目，随开关下发给 guest
 *     （mb-wordbook-float-mode），guest 在正文里找到收藏词的每处出现、
 *     在其附近悬浮音标与释义（渲染在 webview-preload.js 的悬浮释义段）
 *  3. 切标签 / 页面重载：重新下发开关与最新单词本 —— 重载后 guest 的 preload
 *     是全新实例，状态会丢，必须重发
 *  4. 接收 guest 的命中统计（mb-wordbook-float-stats），把「命中 N 处 /
 *     无命中 / 单词本为空」写进按钮标题 —— 用户知道为什么屏幕上没有浮卡
 *
 * 约束（与 point-read-ui / wordbook-ui 同一约定）：
 *  - 无 Node 能力，只经 window.electronAPI / window.MbLocalDocUI 访问宿主能力
 *  - 不改 index.html / styles.css / renderer.js（工作树里有他人 WIP）
 *  - 样式与 DOM 全内联创建
 */
(function () {
  if (window.__mbWordbookFloatUI) return;
  window.__mbWordbookFloatUI = true;

  const API = window.electronAPI;
  if (!API || typeof API.wordbookList !== 'function') return; // 老环境/诊断窗口没有桥接，静默退出

  const LD = window.MbLocalDocUI || {
    isLocalDocumentUrl: (u) => /^(mb-view:|file:)/i.test(String(u || '')),
    activeWebview: () => document.querySelector('webview.active') || document.querySelector('webview'),
    subscribe: (cb) => window.addEventListener('mb-local-doc-change', (e) => cb(e && e.detail ? e.detail : {}))
  };

  const BTN_ID = 'mb-wordbook-float';
  const STYLE_ID = 'mb-wordbook-float-ui-style';
  const MODE_CHANNEL = 'mb-wordbook-float-mode';
  const STATS_CHANNEL = 'mb-wordbook-float-stats';

  /**
   * 「悬浮释义」图标：对话气泡 + 字母 A —— 「给单词挂一张释义气泡」。
   * 与工具栏其它 24x24 线性图标同风格（不填充、圆头描边）。
   */
  const ICON_HTML =
    '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"' +
    ' fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 3.5c-4.7 0-8.5 3.13-8.5 7 0 2.19 1.17 4.14 3 5.4L5.8 20l4.13-1.86' +
    'c.66.11 1.35.16 2.07.16 4.7 0 8.5-3.13 8.5-7s-3.8-7-8.5-7z"/>' +
    '<path d="M9.6 14.2l2.4-5.6 2.4 5.6"/>' +
    '<path d="M10.5 12.3h3"/>' +
    '</svg>';

  let enabled = false;      // 悬浮释义模式（对当前激活的本地文档生效）
  let currentWv = null;     // 当前被下发了模式的 webview
  let wordsCache = [];      // 最近一次读取的单词本条目 {word, phonetic, translation}
  let wordsLoaded = false;  // 是否已成功读过一次单词本：避免开启瞬间误报「单词本是空的」
  let loadSeq = 0;          // 读取序号：丢弃过期的单词本响应
  let pushSeq = 0;          // 下发序号：丢弃过期的下发
  let lastStats = null;     // guest 最近一次回报的命中统计

  // ---------------- 样式 & 按钮 ----------------

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#' + BTN_ID + '{display:none}',
      '#' + BTN_ID + '.mb-wordbook-float-visible{display:flex}',
      // 激活态：与橡皮擦 / 去粗体 / 点读同款「页面处理开关」按钮
      '#' + BTN_ID + '[aria-pressed="true"]{background:var(--eraser-active-bg);color:var(--eraser-active-fg);' +
      'box-shadow:inset 0 0 0 1px var(--eraser-active-border)}',
      '#' + BTN_ID + '[aria-pressed="true"]:hover{background:var(--eraser-active-bg-hover)}'
    ].join('');
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  function ensureButton() {
    let btn = document.getElementById(BTN_ID);
    if (btn) return btn;
    const host = document.querySelector('.extra-buttons');
    if (!host) return null;
    btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.setAttribute('aria-label', '悬浮释义');
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = ICON_HTML;
    btn.addEventListener('click', onToggleClick);
    host.appendChild(btn);
    return btn;
  }

  function updateButtonState() {
    const btn = document.getElementById(BTN_ID);
    if (!btn) return;
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    // 标题写「当前动作」+ 命中情况：悬停与读屏软件念出来的就是现状，
    // 用户也知道为什么屏幕上有没有浮卡。
    let title;
    if (!enabled) {
      title = '悬浮释义：收藏的单词在原文对应词附近悬浮显示音标与释义';
    } else {
      title = '关闭悬浮释义';
      if (wordsLoaded && !wordsCache.length) title += '（单词本是空的，先收藏单词）';
      else if (lastStats && lastStats.marks > 0) title += '（当前文档命中 ' + lastStats.marks + ' 处）';
      else if (lastStats) title += '（当前文档没有命中收藏词）';
    }
    btn.title = title;
  }

  function updateVisibility(visible) {
    injectStyle();
    const btn = ensureButton();
    if (!btn) return;
    btn.classList.toggle('mb-wordbook-float-visible', !!visible);
    updateButtonState();
  }

  // ---------------- 状态 ----------------

  /** 当前激活的**本地文档** webview；不是本地文档返回 null。 */
  function activeDocWv() {
    let wv = null;
    try { wv = LD.activeWebview(); } catch (_) { wv = null; }
    if (!wv) return null;
    try {
      const url = String(wv.getURL() || '');
      if (!LD.isLocalDocumentUrl(url)) return null;
    } catch (_) {
      return null;
    }
    return wv;
  }

  async function loadWords() {
    const seq = ++loadSeq;
    try {
      const res = await API.wordbookList();
      if (seq !== loadSeq) return wordsCache; // 有过期的读取在后到：丢弃
      const items = (res && res.ok && Array.isArray(res.items)) ? res.items : [];
      wordsCache = items.map((it) => ({
        word: it && it.word,
        phonetic: it && it.phonetic,
        translation: it && it.translation
      }));
      wordsLoaded = true;   // 读到了（哪怕空）才允许按钮标题断言「单词本是空的」
    } catch (_) { /* 读取失败：保留旧缓存，下发旧条目总好过空手 */ }
    return wordsCache;
  }

  function sendMode(wv, on, items) {
    if (!wv) return false;
    try {
      wv.send(MODE_CHANNEL, { enabled: !!on, items: on ? (items || []) : [] });
      return true;
    } catch (_) { return false; }
  }

  /** 下发当前状态给「当前激活的本地文档」：下发前重读单词本，新收藏的词立即生效。 */
  async function pushMode() {
    const wv = activeDocWv();
    if (!wv || !enabled) return;
    lastStats = null;   // 旧文档的命中统计作废，等 guest 重新回报
    const seq = ++pushSeq;
    const items = await loadWords();
    if (seq !== pushSeq || !enabled) return;      // 被更新的点击/切换顶掉
    if (wv !== activeDocWv()) return;             // 读词期间用户已切走
    sendMode(wv, true, items);
    updateButtonState();
  }

  /**
   * 把当前模式同步给「当前激活的本地文档」。
   *
   * 切走标签时先给旧标签发关闭 —— 否则旧标签里的悬浮释义还开着，
   * 用户切回去会被一堆浮卡吓一跳，也白耗渲染。
   */
  function applyMode() {
    const wv = activeDocWv();
    if (currentWv && currentWv !== wv && enabled) {
      sendMode(currentWv, false, []);
    }
    currentWv = wv;
    lastStats = null;
    updateButtonState();
    if (!wv || !enabled) return;
    pushMode();
  }

  function setEnabled(on) {
    const next = !!on;
    if (next === enabled) return;
    enabled = next;
    if (!enabled) {
      // 关闭：立刻清掉当前文档的标记与浮卡，并重置统计提示
      lastStats = null;
      updateButtonState();
      sendMode(currentWv || activeDocWv(), false, []);
      return;
    }
    updateButtonState();
    applyMode();
  }

  function onToggleClick() {
    if (!activeDocWv()) return;   // 当前不是本地文档：忽略（按钮本不该出现）
    setEnabled(!enabled);
  }

  // ---------------- webview 绑定 ----------------

  const bound = typeof WeakSet !== 'undefined' ? new WeakSet() : null;

  function bindWebview(wv) {
    if (!wv || wv.tagName !== 'WEBVIEW') return;
    if (bound && bound.has(wv)) return;
    if (bound) bound.add(wv);
    // guest 回报命中统计 → 更新按钮标题（只有当前激活的文档才认领）
    try {
      wv.addEventListener('ipc-message', (e) => {
        if (!e || e.channel !== STATS_CHANNEL) return;
        if (wv !== activeDocWv()) return;
        lastStats = (e.args && e.args[0]) || null;
        updateButtonState();
      });
    } catch (_) { /* ignore */ }
    // 页面重新加载后 guest 的 preload 是新的（开关状态会丢），
    // 所以加载完成后要把模式与单词本重新下发一次。
    try {
      wv.addEventListener('did-finish-load', () => {
        if (currentWv === wv && enabled) pushMode();
      });
    } catch (_) { /* ignore */ }
  }

  // 上一次算出来的「当前是本地文档吗」。
  // 观察器是 subtree 级监听，智能体面板每次流式更新都会改 class ——
  // 没有这个守卫的话，一天下来会做上万次无谓的可见性刷新。
  let lastVisible = null;

  function scan() {
    const all = document.querySelectorAll('webview');
    for (let i = 0; i < all.length; i++) bindWebview(all[i]);
    const visible = !!activeDocWv();
    if (visible === lastVisible) return;
    lastVisible = visible;
    updateVisibility(visible);
  }

  // ---------------- 启动 ----------------

  injectStyle();
  scan();

  try {
    const mo = new MutationObserver(scan);
    mo.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'src']
    });
  } catch (_) { /* ignore */ }

  // 切标签 / 切文档：按钮显隐跟着变，模式重新下发
  LD.subscribe(() => {
    const visible = !!activeDocWv();
    if (visible !== lastVisible) {
      lastVisible = visible;
      updateVisibility(visible);
    }
    applyMode();
  });

  // 诊断脚本用的只读入口
  window.mbWordbookFloat = {
    isEnabled: () => enabled,
    toggle: () => onToggleClick(),
    current: () => currentWv,
    stats: () => lastStats,
    words: () => wordsCache.slice()
  };
})();