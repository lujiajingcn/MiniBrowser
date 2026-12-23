'use strict';

/**
 * 点读 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 职责：
 *  1. 工具栏放一个「点读」开关按钮（只在当前激活标签是**本地文档**时出现）
 *  2. 开关打开后，guest 单击正文里的英文单词 → 本模块收到上报 →
 *     弹词典卡（复用 dictionary-ui.js 的卡片）+ 朗读该词
 *
 * 【行为对齐 AudioBook Android 的「点读」】
 *  · 点读是**模式**：开关打开时单击正文 = 点词查词并朗读
 *  · 落点不是英文词（中文 / 标点 / 空白）→ guest 侧什么都不做（不猜词）
 *  · 先弹释义卡，**查到才朗读**（查不到就别出声，否则用户只听到读音却等不到
 *    释义，会以为功能坏了）
 *  · 关掉开关时立刻停掉正在念的词（否则会出现「关掉点读后声音还在继续」）
 *
 * 【为什么只对本地文档生效】
 * 用户拍板：点读是「读书」功能，只服务本地文档（txt/md/epub/docx/mobi/PDF）。
 * 网页上的词已经被划词查词（dictionary-ui.js）覆盖，再叠一层单击取词反而会
 * 抢掉网页自己的点击行为（链接、按钮、展开收起）。
 *
 * 约束：无 Node 能力，只经 window.electronAPI / window.MbLocalDocUI 访问宿主能力；
 * 不改 index.html / styles.css / renderer.js（工作树里有他人 WIP）。
 */
(function () {
  if (window.__mbPointReadUI) return;
  window.__mbPointReadUI = true;

  const API = window.electronAPI;
  if (!API) return;

  const LD = window.MbLocalDocUI || {
    isLocalDocumentUrl: (u) => /^(mb-view:|file:)/i.test(String(u || '')),
    activeWebview: () => document.querySelector('webview.active') || document.querySelector('webview'),
    subscribe: (cb) => window.addEventListener('mb-local-doc-change', (e) => cb(e && e.detail ? e.detail : {}))
  };

  const BTN_ID = 'mb-point-read';
  const STYLE_ID = 'mb-point-read-ui-style';

  /**
   * 「点读」图标：手背朝外、食指竖起上指的手型（👆）。
   *
   * 形状与 AudioBook 的 ic_point_read.xml 完全一致 —— 那是 Material Icons
   * pan_tool_alt 的 round 变体（Apache-2.0），AudioBook 里带一段 scale/translate
   * 的 group 把图形撑到 24dp 按钮里居中。移植时保留同样的变换，
   * 免得两个工程的同一个功能长得不一样。
   *
   * 这里只把原填充轮廓改为线性描边（不填充），路径本身不变，
   * 以便与工具栏其它 24x24 线性图标风格统一。
   */
  const ICON_HTML =
    '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<g transform="translate(-1.25,-1.2) scale(1.1)">' +
    '<path d="M5.2,15.43c0,-0.65,0.6,-1.13,1.24-0.99L10,15.24V4.5C10,3.67,10.67,3,11.5,3S13,3.67,13,4.5v6h0.91' +
    'c0.31,0,0.62,0.07,0.89,0.21l4.09,2.04c0.77,0.38,1.21,1.22,1.09,2.07l-0.63,4.46C19.21,20.27,18.36,21,17.37,21h-6.16' +
    'c-0.53,0,-1.29,-0.21,-1.66,-0.59l-4.07,-4.29C5.3,15.94,5.2,15.69,5.2,15.43z"/>' +
    '</g></svg>';

  let enabled = false;   // 点读模式（对所有本地文档生效）
  let currentWv = null;  // 当前被下发了模式的 webview

  // ---------------- 样式 & 按钮 ----------------

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-point-read{display:none}',
      '#mb-point-read.mb-point-read-visible{display:flex}',
      // 与其它工具栏图标一致的线性风格：不填充、圆头描边。
      // 组内 scale(1.1) 会把线宽同步放大，这里按 1.7 / 1.1 反向补偿，视觉粗细一致。
      '.toolbar .extra-buttons #mb-point-read .icon{fill:none;stroke:currentColor;' +
      'stroke-width:1.55;stroke-linecap:round;stroke-linejoin:round}',
      // 激活态：与橡皮擦 / 去粗体 / 黑白模式同款「页面处理开关」按钮
      '#mb-point-read[aria-pressed="true"]{background:var(--eraser-active-bg);color:var(--eraser-active-fg);' +
      'box-shadow:inset 0 0 0 1px var(--eraser-active-border)}',
      '#mb-point-read[aria-pressed="true"]:hover{background:var(--eraser-active-bg-hover)}'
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
    btn.title = '点读：单击单词查词并朗读';
    btn.setAttribute('aria-label', '点读');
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
    // 标题写「当前动作」而不是笼统的「点读」：这样鼠标悬停与读屏软件
    // 念出来的是「关闭点读」/「开启点读」。
    btn.title = enabled ? '关闭点读（当前：单击单词查词并朗读）' : '点读：单击单词查词并朗读';
  }

  function updateVisibility(visible) {
    injectStyle();
    const btn = ensureButton();
    if (!btn) return;
    btn.classList.toggle('mb-point-read-visible', !!visible);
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

  /**
   * guest（webview）坐标 → 宿主坐标。
   *
   * guest 上报的是**页面 CSS 像素**；页面被宿主放大后（setZoomLevel），
   * guest 的 1 CSS px 在宿主上占 zoom 倍的像素 —— 直接相加会让点读卡偏到
   * 左上角。换算细节见 guest-coords.js。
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

  function stopSpeech() {
    try {
      if (window.speechSynthesis && typeof window.speechSynthesis.cancel === 'function') {
        window.speechSynthesis.cancel();
      }
    } catch (_) { /* ignore */ }
  }

  /**
   * 把当前模式同步给「当前激活的本地文档」。
   *
   * 切走标签时先给旧标签发关闭 —— 否则旧标签里的点读还开着，
   * 用户切回去会发现单击不再取词，却找不到原因。
   */
  function applyMode() {
    const wv = activeDocWv();
    if (currentWv && currentWv !== wv) {
      try { currentWv.send('mb-point-read-mode', { enabled: false }); } catch (_) { /* ignore */ }
    }
    currentWv = wv;
    if (!wv) return;
    try { wv.send('mb-point-read-mode', { enabled: enabled }); } catch (_) { /* ignore */ }
  }

  function setEnabled(on) {
    const next = !!on;
    if (next === enabled) return;
    enabled = next;
    updateButtonState();
    applyMode();
    // 切换时必须停掉正在念的词，否则会出现「关掉点读后声音还在继续」
    if (!enabled) stopSpeech();
  }

  function onToggleClick() {
    if (!activeDocWv()) return;   // 当前不是本地文档：忽略（按钮本不该出现）
    setEnabled(!enabled);
  }

  // ---------------- guest 上报 ----------------

  function onGuestMessage(wv, e) {
    if (!e || e.channel !== 'mb-point-read-click') return;
    const payload = (e.args && e.args[0]) || {};
    const word = String(payload.word || '').trim();
    if (!word) return;

    // 只有当前激活的本地文档才响应：后台标签的点击不该弹卡片
    const active = activeDocWv();
    if (!active || active !== wv) return;

    const dictUI = window.mbDictionaryUI;
    if (!dictUI || typeof dictUI.lookupAt !== 'function') return;

    // 坐标换算：guest 上报的是页面 CSS px，页面被放大过时与宿主 px 不是一回事
    const pt = guestPoint(wv, payload.x, payload.y, payload.dpr);
    dictUI.lookupAt(
      word,
      pt.x,
      pt.y,
      {
        // 单词在正文中的位置锚点：卡片「收藏单词」据此记录来源与位置
        anchor: payload.anchor || null,
        wv: wv,
        onResult: (r) => {
          // 查到才朗读（先弹窗再出声）：词典未收录时别只听见读音，
          // 用户会以为「点读的朗读坏了」。
          if (r && r.found && typeof dictUI.speak === 'function') {
            dictUI.speak(word, 'en-US');
          }
        }
      }
    );
  }

  // ---------------- webview 绑定 ----------------

  const bound = typeof WeakSet !== 'undefined' ? new WeakSet() : null;

  function bindWebview(wv) {
    if (!wv || wv.tagName !== 'WEBVIEW') return;
    if (bound && bound.has(wv)) return;
    if (bound) bound.add(wv);
    try { wv.addEventListener('ipc-message', (e) => onGuestMessage(wv, e)); } catch (_) { /* ignore */ }
    // 页面重新加载后 guest 的 preload 是新的（开关状态会丢），
    // 所以加载完成后要把模式重新下发一次。
    try {
      wv.addEventListener('did-finish-load', () => {
        if (currentWv === wv) applyMode();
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
  LD.subscribe((state) => {
    const visible = !!activeDocWv();
    updateVisibility(visible);
    if ((state && state.webview) !== currentWv) {
      applyMode();
      if (!visible) stopSpeech();
    }
  });

  // 诊断脚本用的只读入口
  window.mbPointRead = {
    isEnabled: () => enabled,
    toggle: () => onToggleClick(),
    current: () => currentWv
  };
})();
