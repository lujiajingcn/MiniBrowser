(function () {
  'use strict';

  if (window.__mbFeaturesUI) return;
  const API = window.electronAPI;
  if (!API) return; // 老环境 / 诊断窗口没有桥接，静默退出
  // 必须立刻置位：preload 的注入是幂等的，但页面若被重复注入（热重载、诊断脚本二次加载），
  // 没有这个标记就会叠出第二套工具栏按钮、面板与全局监听器。
  window.__mbFeaturesUI = { version: 1 };

  const STYLE_ID = 'mb-feat-style';
  const PANEL_ID = 'mb-feat-panel';
  const BAR_ID = 'mb-feat-bar';
  const LS_VTABS = 'mb_feat_vtabs';
  const LS_GESTURE_ON = 'mb_feat_gesture_on';
  const LS_GESTURE_MAP = 'mb_feat_gesture_map';
  const LS_GROUPS = 'mb_feat_groups';
  const LS_READER = 'mb_feat_reader_opts';
  const LS_HIBERNATE_IDLE = 'mb_feat_hibernate_idle';

  const state = {
    section: 'page',
    open: false,
    subtitles: {},      // tabId -> [{url,label,lang,kind,format,source}]
    loginForms: {},     // tabId -> { url, origin, entries }
    candidates: [],     // 主进程暂存的密码捕获候选（无明文）
    groups: [],
    scripts: [],
    adblock: null,
    readingList: [],
    passwords: [],
    pwAvailable: true,
    videos: [],
    selectedVideos: {},
    editingScript: null,
    busy: {}
  };

  // ------------------------------------------------------------ 页面级状态（按标签隔离）
  // 阅读模式 / 整页翻译 / 整页摘要的内容都属于具体某一个页面：全局只存一份时，
  // 切到别的标签仍显示旧标签的摘要、按钮高亮，A 标签的异步结果也会写到 B 标签头上。
  // 这里以 tabId 为键分开存；gen 在页面导航（guest ready）时递增，
  // 进行中的翻译/摘要据此判断结果是否已过期，避免落到导航后的新页面上。
  const pageStates = new Map(); // tabId -> { readerOn, translating, summarizing, summary, summaryNote, translateNote, gen }
  function emptyPageState() {
    return {
      readerOn: false,
      translating: false,
      summarizing: false,
      summary: '',
      summaryNote: '',
      translateNote: '',
      gen: 0
    };
  }
  function pageState(tab) {
    const id = tab && tab.id;
    if (id == null) return emptyPageState();
    let s = pageStates.get(id);
    if (!s) { s = emptyPageState(); pageStates.set(id, s); }
    return s;
  }
  function activePageState() { return pageState(hostActiveTab()); }
  function prunePageStates() {
    try {
      const live = new Set(hostTabs().map(function (t) { return t.id; }));
      pageStates.forEach(function (_v, id) { if (!live.has(id)) pageStates.delete(id); });
    } catch (_) { /* ignore */ }
  }

  // ------------------------------------------------------------ 宿主桥接
  // renderer.js 的顶层 let/const 属于全局词法作用域，同为经典脚本的这里能直接引用；
  // 但它万一没加载成功，裸引用会抛 ReferenceError，所以统一包一层。
  function hostTabs() { try { return tabs; } catch (_) { return []; } }
  function hostActiveId() { try { return activeTabId; } catch (_) { return null; } }
  function hostActiveTab() { try { return activeTab(); } catch (_) { return null; } }
  function hostCreateTab(url, setActive, opts) { try { return createTab(url, setActive, opts); } catch (_) { return null; } }
  function hostCloseTab(id) { try { closeTab(id); } catch (_) { /* ignore */ } }
  function hostSetActive(id) { try { setActiveTab(id); } catch (_) { /* ignore */ } }
  function hostHomeUrl() { try { return homeUrl(); } catch (_) { return 'about:blank'; } }
  // renderer.js 的 toast 是全局词法绑定（同为经典脚本，可直接引用）。
  // 这里刻意不声明同名函数：一旦声明就会把自己遮蔽成无限递归。
  function hostToast(msg) {
    try { toast(msg); } catch (_) { console.log('[mb-features] ' + msg); }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function errText(e) { return (e && e.message) || String(e); }
  function lsGet(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch (_) { return fallback; }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* 隐私模式下可能写不进去 */ }
  }

  function tabUrl(tab) {
    if (!tab) return '';
    try {
      const wv = tab.webview;
      const u = wv && typeof wv.getURL === 'function' ? wv.getURL() : '';
      return u || tab.url || '';
    } catch (_) { return tab.url || ''; }
  }
  function tabTitle(tab) {
    if (!tab) return '';
    try {
      const wv = tab.webview;
      const t = wv && typeof wv.getTitle === 'function' ? wv.getTitle() : '';
      return t || tab.title || '';
    } catch (_) { return tab.title || ''; }
  }
  // 批量下载的文件名：嗅探候选只描述网络请求，本身没有标题。
  // 用页面级智能标题（og:title 优先，剥掉站点后缀）兜底，
  // 否则这批文件会统统存成 video.mp4。
  function videoBatchTitle(tab) {
    if (!tab) return '';
    var smart = '';
    try {
      var wv = tab.webview;
      smart = typeof pageSmartTitleFor === 'function' ? pageSmartTitleFor(wv) : '';
    } catch (_) { smart = ''; }
    return smart || tabTitle(tab) || '';
  }
  function tabWcId(tab) {
    try {
      const wv = tab && tab.webview;
      return wv && typeof wv.getWebContentsId === 'function' ? wv.getWebContentsId() : 0;
    } catch (_) { return 0; }
  }
  function tabEl(tab) { return tab ? document.getElementById('tab-' + tab.id) : null; }

  // ------------------------------------------------------------ 样式
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '.mb-feat-btn{display:inline-flex;align-items:center;justify-content:center;background:transparent;border:0;cursor:pointer;padding:4px;border-radius:6px;color:inherit}',
      '.mb-feat-btn:hover{background:var(--toolbar-hover,rgba(127,127,127,.15))}',
      '.mb-feat-btn.active{background:var(--toolbar-active,rgba(127,127,127,.28))}',
      '.mb-feat-btn.mb-off{opacity:.38;cursor:not-allowed}',
      '.mb-feat-btn.mb-off:hover{background:transparent}',
      '.mb-feat-btn svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}',
      '#' + PANEL_ID + '{position:fixed;right:14px;top:92px;width:440px;max-width:calc(100vw - 28px);max-height:78vh;display:flex;flex-direction:column;background:#fff;border:1px solid #d0d7de;border-radius:10px;box-shadow:0 10px 32px rgba(0,0,0,.24);z-index:10020;font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328;-webkit-app-region:no-drag}',
      '#' + PANEL_ID + '.hidden{display:none}',
      '#' + PANEL_ID + ' *{box-sizing:border-box}',
      '#' + PANEL_ID + ' header{display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid #eaeef2;font-weight:600;flex:0 0 auto}',
      '#' + PANEL_ID + ' header .mb-feat-close{margin-left:auto;border:0;background:transparent;font-size:16px;cursor:pointer;color:#57606a;padding:2px 6px;border-radius:5px}',
      '#' + PANEL_ID + ' header .mb-feat-close:hover{background:#eef1f4}',
      '#' + PANEL_ID + ' .mb-feat-main{flex:1 1 auto;min-height:0;display:flex}',
      '#' + PANEL_ID + ' nav{flex:0 0 104px;border-right:1px solid #eaeef2;overflow:auto;padding:6px 0}',
      '#' + PANEL_ID + ' nav button{display:block;width:100%;text-align:left;border:0;background:transparent;padding:7px 12px;font:inherit;font-size:12px;color:#24292f;cursor:pointer}',
      '#' + PANEL_ID + ' nav button:hover{background:#f6f8fa}',
      '#' + PANEL_ID + ' nav button.active{background:#e8f0fe;color:#0969da;font-weight:600}',
      '#' + PANEL_ID + ' .mb-feat-body{flex:1 1 auto;min-width:0;overflow:auto;padding:10px 12px}',
      '#' + PANEL_ID + ' h4{margin:0 0 6px;font-size:12px;color:#57606a;font-weight:600}',
      '#' + PANEL_ID + ' .mb-row{display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap}',
      '#' + PANEL_ID + ' button.mb-b{border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:12px;white-space:nowrap}',
      '#' + PANEL_ID + ' button.mb-b:hover{background:#eef1f4}',
      '#' + PANEL_ID + ' button.mb-b.primary{border-color:#0969da;background:#0969da;color:#fff}',
      '#' + PANEL_ID + ' button.mb-b.primary:hover{background:#0860c9}',
      '#' + PANEL_ID + ' button.mb-b.danger{border-color:#f0c3c7;color:#cf222e}',
      '#' + PANEL_ID + ' button.mb-b[disabled]{opacity:.55;cursor:default}',
      '#' + PANEL_ID + ' input[type=text],#' + PANEL_ID + ' input[type=search],#' + PANEL_ID + ' input[type=password],#' + PANEL_ID + ' select,#' + PANEL_ID + ' textarea{border:1px solid #d0d7de;border-radius:6px;padding:5px 8px;font:inherit;font-size:12px;background:#fff;color:#1f2328;outline:none;min-width:0}',
      '#' + PANEL_ID + ' textarea{width:100%;font-family:ui-monospace,SFMono-Regular,Consolas,"Microsoft YaHei",monospace;line-height:1.6;resize:vertical}',
      '#' + PANEL_ID + ' input:focus,#' + PANEL_ID + ' textarea:focus,#' + PANEL_ID + ' select:focus{border-color:#0969da}',
      '#' + PANEL_ID + ' .mb-note{font-size:11px;color:#8b949e;margin:4px 0 8px;word-break:break-all}',
      '#' + PANEL_ID + ' .mb-warn{font-size:11px;color:#9a6700;background:#fff8c5;border:1px solid #d4a72c;border-radius:6px;padding:5px 8px;margin-bottom:8px}',
      '#' + PANEL_ID + ' .mb-out{white-space:pre-wrap;word-break:break-word;background:#f6f8fa;border:1px solid #eaeef2;border-radius:6px;padding:8px;font-size:12px;line-height:1.7;max-height:260px;overflow:auto;user-select:text}',
      '#' + PANEL_ID + ' .mb-list{border:1px solid #eaeef2;border-radius:8px;overflow:hidden;margin-bottom:8px}',
      '#' + PANEL_ID + ' .mb-item{display:flex;align-items:center;gap:8px;padding:7px 9px;border-bottom:1px solid #f0f2f4;font-size:12px}',
      '#' + PANEL_ID + ' .mb-item:last-child{border-bottom:0}',
      '#' + PANEL_ID + ' .mb-item .mb-grow{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#' + PANEL_ID + ' .mb-item .mb-sub{color:#8b949e;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#' + PANEL_ID + ' .mb-empty{color:#8b949e;text-align:center;padding:22px 8px;font-size:12px}',
      '#' + PANEL_ID + ' .mb-dot{display:inline-block;width:9px;height:9px;border-radius:50%;flex:0 0 auto}',
      '#' + PANEL_ID + ' .mb-colors{display:flex;gap:5px}',
      '#' + PANEL_ID + ' .mb-colors i{width:14px;height:14px;border-radius:50%;cursor:pointer;border:2px solid transparent}',
      '#' + PANEL_ID + ' .mb-colors i.on{border-color:#1f2328}',
      // 标签上的分组标记：不改标签顺序，只加一条左侧色条 + 分组名。
      '.tab.mb-has-group{box-shadow:inset 3px 0 0 var(--mb-group-color,#0969da)}',
      '.tab .mb-tab-group{font-size:10px;padding:0 5px;border-radius:8px;background:var(--mb-group-color,#0969da);color:#fff;white-space:nowrap;flex:0 0 auto;max-width:70px;overflow:hidden;text-overflow:ellipsis}',
      '.tab.mb-group-hidden{display:none !important}',
      '.tab.mb-hibernated .tab-title{opacity:.55;font-style:italic}',
      // 垂直标签：标签栏改成左侧竖排一列，网页区整体右移。
      'body.mb-vtabs .app-main{position:relative}',
      // height/max-height 必须一并覆盖：原 .tab-bar 写死了 max-height:38px，
      // 绝对定位下它会压过 top/bottom，把竖列压成一条 38px 的窄带。
      'body.mb-vtabs #tab-bar{position:absolute;left:0;top:var(--mb-vtabs-top,84px);bottom:0;width:208px;height:auto;min-height:0;max-height:none;padding:4px 6px;flex-direction:column;align-items:stretch;overflow-x:hidden;overflow-y:auto;border-right:1px solid var(--surface-border,#d0d7de);z-index:6}',
      'body.mb-vtabs #tab-bar .tab{max-width:none;width:100%}',
      'body.mb-vtabs #loading,body.mb-vtabs #find-bar,body.mb-vtabs #webview-container,body.mb-vtabs #tile-view{margin-left:208px}',
      // 顶部提示条（密码保存候选 / 登录表单填充 / 手势识别提示）
      '#' + BAR_ID + '{position:fixed;left:50%;transform:translateX(-50%);top:96px;z-index:10021;display:flex;align-items:center;gap:8px;background:#1f2328;color:#fff;border-radius:8px;padding:7px 10px;font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 6px 22px rgba(0,0,0,.3);max-width:calc(100vw - 40px);-webkit-app-region:no-drag}',
      '#' + BAR_ID + '.hidden{display:none}',
      '#' + BAR_ID + ' .mb-bar-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:420px}',
      '#' + BAR_ID + ' button{border:1px solid rgba(255,255,255,.35);background:transparent;color:#fff;border-radius:5px;padding:3px 8px;cursor:pointer;font-size:12px;white-space:nowrap}',
      '#' + BAR_ID + ' button.primary{background:#2da44e;border-color:#2da44e}',
      '#' + BAR_ID + ' button:hover{background:rgba(255,255,255,.14)}',
      '#' + BAR_ID + ' button.primary:hover{background:#2c974b}',
      '@media(prefers-color-scheme:dark){',
      '#' + PANEL_ID + '{background:#161b22;border-color:#30363d;color:#e6edf3}',
      '#' + PANEL_ID + ' header,#' + PANEL_ID + ' nav{border-color:#30363d}',
      '#' + PANEL_ID + ' nav button{color:#e6edf3}',
      '#' + PANEL_ID + ' nav button:hover{background:#21262d}',
      '#' + PANEL_ID + ' nav button.active{background:#1f2d3d;color:#58a6ff}',
      '#' + PANEL_ID + ' button.mb-b{background:#21262d;border-color:#30363d;color:#e6edf3}',
      '#' + PANEL_ID + ' button.mb-b.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}',
      '#' + PANEL_ID + ' button.mb-b.danger{border-color:#5d2327;color:#ff7b72}',
      '#' + PANEL_ID + ' input[type=text],#' + PANEL_ID + ' input[type=search],#' + PANEL_ID + ' input[type=password],#' + PANEL_ID + ' select,#' + PANEL_ID + ' textarea{background:#0d1117;border-color:#30363d;color:#e6edf3}',
      '#' + PANEL_ID + ' .mb-out{background:#0d1117;border-color:#30363d}',
      '#' + PANEL_ID + ' .mb-list{border-color:#30363d}',
      '#' + PANEL_ID + ' .mb-item{border-color:#21262d}',
      '#' + PANEL_ID + ' .mb-note,#' + PANEL_ID + ' .mb-item .mb-sub,#' + PANEL_ID + ' .mb-empty{color:#8b949e}',
      '#' + PANEL_ID + ' .mb-warn{background:#2d2410;border-color:#6b5a1e;color:#e3b341}',
      '}'
    ].join('');
    const el = document.createElement('style');
    el.id = STYLE_ID;
    el.textContent = css;
    (document.head || document.documentElement).appendChild(el);
  }

  // ------------------------------------------------------------ 工具栏按钮
  const ICONS = {
    reader: '<path d="M4 5h16v14H4z"/><path d="M8 9h8M8 13h8M8 17h5"/>',
    translate: '<path d="M4 6h10M9 4v2M6 6c1 4 4 7 8 9M13 6c-1 4-4 7-8 9"/><path d="M13 20l4-9 4 9M14.6 17h4.8"/>',
    readlater: '<path d="M6 3h12v18l-6-4-6 4z"/>',
    hub: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>'
  };

  function makeBtn(id, title, icon, onClick) {
    const b = document.createElement('button');
    b.id = id;
    b.className = 'mb-feat-btn';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + ICONS[icon] + '</svg>';
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      try { onClick(e); } catch (err) { hostToast('操作失败：' + errText(err)); }
    });
    return b;
  }

  function mountToolbar() {
    const host = document.querySelector('.extra-buttons');
    if (!host || document.getElementById('mb-feat-hub')) return;
    host.appendChild(makeBtn('mb-feat-reader', '阅读模式', 'reader', function () { toggleReader(); }));
    host.appendChild(makeBtn('mb-feat-translate', '整页翻译', 'translate', function () { translatePage(); }));
    updateTranslateAvailability();
    host.appendChild(makeBtn('mb-feat-readlater', '加入稍后读', 'readlater', function () { addCurrentToReadingList(); }));
    host.appendChild(makeBtn('mb-feat-hub', '更多功能', 'hub', function () { togglePanel(); }));
  }

  // ------------------------------------------------------------ 面板外壳
  const SECTIONS = [
    { id: 'page', label: '页面' },
    { id: 'readlater', label: '稍后读' },
    { id: 'groups', label: '标签组' },
    { id: 'gesture', label: '鼠标手势' },
    { id: 'privacy', label: '隐私与拦截' },
    { id: 'hibernate', label: '标签休眠' },
    { id: 'userscript', label: '用户脚本' },
    { id: 'sitetools', label: '站点功能' },
    { id: 'password', label: '密码' },
    { id: 'video', label: '视频' }
  ];

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'hidden';
    panel.innerHTML =
      '<header><span>功能面板</span><button class="mb-feat-close" title="关闭">✕</button></header>' +
      '<div class="mb-feat-main"><nav></nav><div class="mb-feat-body"></div></div>';
    panel.querySelector('.mb-feat-close').addEventListener('click', function () { closePanel(); });
    // 面板内的点击不能冒泡到「点击外部关闭」的监听上。
    panel.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    (document.body || document.documentElement).appendChild(panel);
    return panel;
  }

  function renderNav() {
    const panel = ensurePanel();
    const nav = panel.querySelector('nav');
    nav.innerHTML = '';
    SECTIONS.forEach(function (s) {
      const b = document.createElement('button');
      b.textContent = s.label;
      b.className = s.id === state.section ? 'active' : '';
      b.addEventListener('click', function () { openSection(s.id); });
      nav.appendChild(b);
    });
  }

  function bodyEl() {
    const panel = ensurePanel();
    return panel.querySelector('.mb-feat-body');
  }

  function openSection(id) {
    state.section = id;
    if (!state.open) {
      state.open = true;
      if (window.mbFloatPanels) window.mbFloatPanels.open(PANEL_ID);
      ensurePanel().classList.remove('hidden');
    }
    renderNav();
    runSection();
  }

  function togglePanel() {
    if (state.open) closePanel();
    else openSection(state.section);
  }

  function closePanel() {
    state.open = false;
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.classList.add('hidden');
  }

  function renderSection() {
    const body = bodyEl();
    body.innerHTML = '';
    const fn = SECTION_RENDERERS[state.section];
    if (typeof fn !== 'function') {
      body.innerHTML = '<div class="mb-empty">该功能尚未就绪</div>';
      return;
    }
    try {
      fn(body);
    } catch (e) {
      body.innerHTML = '<div class="mb-warn">渲染失败：' + esc(errText(e)) + '</div>';
    }
  }

  // 面板打开时刷新当前分区（数据可能在别处被改动）。
  function refreshIfOpen(section) {
    if (!state.open) return;
    if (section && section !== state.section) return;
    renderSection();
  }

  // 外部点击关闭与 Esc 关闭统一由 float-panels.js 调度（见 boot 里的注册）

  // ------------------------------------------------------------ 顶部提示条
  function showBar(text, actions) {
    let bar = document.getElementById(BAR_ID);
    if (!bar) {
      bar = document.createElement('div');
      bar.id = BAR_ID;
      (document.body || document.documentElement).appendChild(bar);
    }
    bar.innerHTML = '<span class="mb-bar-text"></span>';
    bar.querySelector('.mb-bar-text').textContent = text;
    (actions || []).forEach(function (a) {
      const b = document.createElement('button');
      b.textContent = a.label;
      if (a.primary) b.className = 'primary';
      b.addEventListener('click', function () {
        try { a.onClick(); } catch (e) { hostToast('操作失败：' + errText(e)); }
      });
      bar.appendChild(b);
    });
    bar.classList.remove('hidden');
    return bar;
  }

  function hideBar() {
    const bar = document.getElementById(BAR_ID);
    if (bar) bar.classList.add('hidden');
  }

  // ------------------------------------------------------------ guest 侧脚本
  function guestExec(tab, code) {
    const wv = tab && tab.webview;
    if (!wv || typeof wv.executeJavaScript !== 'function') return Promise.reject(new Error('页面不可用'));
    return Promise.resolve(wv.executeJavaScript(code));
  }

  // 收集可见文本节点：只取正文，跳过脚本/样式/表单控件与已翻译过的节点。
  // 节点引用暂存在页面主世界的 window.__mbTransNodes，写回时按下标对齐。
  const GUEST_COLLECT_TEXT = [
    '(function(){',
    'var out=[];var nodes=[];',
    'var root=document.body||document.documentElement;if(!root)return out;',
    'var w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{acceptNode:function(n){',
    'var p=n.parentElement;if(!p)return NodeFilter.FILTER_REJECT;',
    'var t=p.tagName;if(t==="SCRIPT"||t==="STYLE"||t==="NOSCRIPT"||t==="TEXTAREA"||t==="INPUT"||t==="OPTION")return NodeFilter.FILTER_REJECT;',
    'var v=n.nodeValue;if(!v||!v.trim())return NodeFilter.FILTER_REJECT;',
    'if(n.__mbTranslated)return NodeFilter.FILTER_REJECT;',
    'var cs=window.getComputedStyle(p);if(!cs||cs.display==="none"||cs.visibility==="hidden")return NodeFilter.FILTER_REJECT;',
    'return NodeFilter.FILTER_ACCEPT;}});',
    'var n;while((n=w.nextNode())){if(out.length>=120)break;out.push(n.nodeValue.trim());nodes.push(n);}',
    'window.__mbTransNodes=nodes;return out;})()'
  ].join('');

  const GUEST_APPLY_TEXT = [
    '(function(list){',
    'var nodes=window.__mbTransNodes||[];var done=0;',
    'for(var i=0;i<nodes.length&&i<list.length;i++){',
    'var n=nodes[i];if(!n||!n.parentElement)continue;',
    'if(n.__mbOrig===undefined)n.__mbOrig=n.nodeValue;',
    'n.nodeValue=list[i];n.__mbTranslated=true;done++;}',
    'window.__mbTransNodes=null;return done;})'
  ].join('');

  const GUEST_RESTORE_TEXT = [
    '(function(){',
    'var root=document.body||document.documentElement;if(!root)return 0;',
    'var w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,null);var n;var c=0;',
    'while((n=w.nextNode())){if(n.__mbOrig!==undefined){n.nodeValue=n.__mbOrig;n.__mbTranslated=false;c++;}}',
    'return c;})()'
  ].join('');

  // 取页面正文：优先用阅读模式已提取的干净文本，否则退回 innerText。
  const GUEST_PAGE_TEXT = [
    '(function(){',
    'var t="";',
    'try{if(window.__mbReaderMode&&window.__mbReaderMode.isOn&&window.__mbReaderMode.isOn()){t=window.__mbReaderMode.getText(12000)||"";}}catch(e){}',
    'if(!t){var el=document.body||document.documentElement;t=(el&&el.innerText)||"";}',
    'return String(t).replace(/\\n{3,}/g,"\\n\\n").slice(0,12000);})()'
  ].join('');

  const GUEST_META = [
    '(function(){',
    'var d="";try{var m=document.querySelector(\'meta[name="description"]\');if(m)d=m.getAttribute("content")||"";}catch(e){}',
    'return {title:document.title||"",excerpt:String(d).slice(0,400)};})()'
  ].join('');

  // ------------------------------------------------------------ 阅读模式
  let readerSrcCache = null;
  function loadReaderSource() {
    if (readerSrcCache !== null) return readerSrcCache;
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', 'reader-mode.js', false); // 同步：注入必须一次完成
      xhr.send(null);
      readerSrcCache = xhr.responseText || '';
    } catch (_) { readerSrcCache = ''; }
    return readerSrcCache;
  }

  function readerOpts() {
    const o = lsGet(LS_READER, {}) || {};
    return {
      theme: o.theme === 'sepia' || o.theme === 'dark' ? o.theme : 'light',
      fontSize: Number(o.fontSize) > 8 ? Number(o.fontSize) : 18,
      fontFamily: o.fontFamily === 'sans' ? 'sans' : 'serif',
      maxWidth: Number(o.maxWidth) > 200 ? Number(o.maxWidth) : 720,
      lineHeight: Number(o.lineHeight) > 1 ? Number(o.lineHeight) : 1.8,
      paragraphGap: Number(o.paragraphGap) >= 0 ? Number(o.paragraphGap) : 1.15,
      textIndent: Number(o.textIndent) > 0 ? Math.min(3, Math.round(Number(o.textIndent))) : 0,
      justify: o.justify === true,
      columns: Number(o.columns) === 2 ? 2 : 1,
      hideImages: o.hideImages === true
    };
  }

  /**
   * 阅读模式开着时把新参数热更新进去：不退出重进，滚动位置与朗读进度都不丢。
   */
  async function applyReaderOpts() {
    const tab = hostActiveTab();
    if (!tab || !tab.webview) return;
    try {
      const on = await guestExec(tab, '!!(window.__mbReaderMode&&window.__mbReaderMode.isOn&&window.__mbReaderMode.isOn())');
      if (!on) return;
      await guestExec(tab, 'window.__mbReaderMode.applyOptions(' + JSON.stringify(readerOpts()) + ')');
    } catch (_) { /* 应用失败不影响面板本身 */ }
  }

  function updateToolbarState() {
    const b = document.getElementById('mb-feat-reader');
    if (b) b.classList.toggle('active', !!activePageState().readerOn);
  }

  // 页面级状态只在它所属的标签仍是当前标签时才刷新面板，避免把后台标签的变更画到当前面板上。
  function refreshPageIfActive(tab) {
    try {
      if (tab && tab.id === hostActiveId()) refreshIfOpen('page');
    } catch (_) { /* ignore */ }
  }

  // 当前页面是否处于阅读模式（guest 主世界）
  const READER_ON_EXPR = '!!(window.__mbReaderMode&&window.__mbReaderMode.isOn&&window.__mbReaderMode.isOn())';

  async function toggleReader() {
    const tab = hostActiveTab();
    if (!tab || !tab.webview) return hostToast('没有可操作的页面');
    const ps = pageState(tab);
    try {
      const has = await guestExec(tab, '!!(window.__mbReaderMode)');
      if (!has) {
        const src = loadReaderSource();
        if (!src) return hostToast('阅读模式脚本加载失败');
        await guestExec(tab, 'try{' + src + '\n;window.__mbReaderInjected=true;}catch(e){console.error("[mb] reader inject failed", e);}');
      }
      const r = await guestExec(tab, 'window.__mbReaderMode.toggle(' + JSON.stringify(readerOpts()) + ')');
      const on = await guestExec(tab, READER_ON_EXPR);
      ps.readerOn = !!on;
      if (r && r.ok === false) hostToast('无法进入阅读模式：' + ((r && r.reason) || '未知原因'));
    } catch (e) {
      ps.readerOn = false;
      hostToast('阅读模式不可用：' + errText(e));
    }
    updateToolbarState();
    refreshPageIfActive(tab); // 面板里的按钮文案要跟着变（阅读模式 ⇄ 退出阅读模式）
  }

  // ------------------------------------------------------------ 整页翻译的场景限制
  // 整页翻译靠「改写页面真实文本节点」生效，只有正文确实在主文档 DOM 里的页面才支持：
  //  - 自带 PDF 阅读器（mb-view://pdf/）：正文画在 canvas 上，文本层是 transparent 的选择层，
  //    改写后一个字都看不见，还会打乱标注的字符偏移；
  //  - file:// 纯文本 / 代码页：Chromium 内建渲染成单个 <pre> 文本节点，配合 4000 字符截断
  //    只能翻到开头一段，却提示「已翻译 1 段文字」，属于误导；
  //  - 其他非内容协议（about: / data: 等）：没有可翻译的正文。
  const FILE_TEXT_EXT_RE = /\.(txt|text|md|markdown|json|jsonl|ndjson|xml|log|yaml|yml|toml|ini|conf|cfg|env|properties|sql|rst|tex|srt|vtt|css|js|mjs|cjs|jsx|tsx|ts|py|sh|c|cpp|h|hpp|java|go|rs|kt|php|rb|lua|tsv|csv|rtf)$/i;

  // 支持整页翻译的场景：正文确实在页面真实文本节点里，译文才显示得出来。
  // 提示里直接写清楚，用户不用猜哪些页面能整页翻译。
  const TRANSLATE_SUPPORTED_HINT = '支持：网页、本地 HTML 文档、内置文档查看器（docx/epub/rtf 等）。';

  function translateSupport(tab) {
    if (!tab || !tab.webview) return { ok: false, reason: '没有可翻译的页面' };
    let url = '';
    try { url = String(tabUrl(tab) || ''); } catch (_) { url = ''; }
    if (/^mb-view:\/\/pdf\//i.test(url)) {
      return { ok: false, reason: 'PDF 阅读器的正文画在画布上，译文不会显示，还会打乱标注位置；请改用划词翻译或智能体侧边栏。' };
    }
    if (/^file:\/\//i.test(url)) {
      let path = url.split(/[?#]/)[0];
      try { path = decodeURIComponent(path); } catch (_) { /* 非法编码时按原串判断 */ }
      if (/\.pdf$/i.test(path)) {
        return { ok: false, reason: 'PDF 正文不在页面文本节点里，译文不会显示；请改用划词翻译或智能体侧边栏。' };
      }
      if (FILE_TEXT_EXT_RE.test(path)) {
        return { ok: false, reason: '整篇通常只有一个文本节点，只会翻到开头一段；请改用划词翻译。' };
      }
    }
    if (!/^(https?:|file:|mb-view:)/i.test(url)) {
      return { ok: false, reason: '该页面没有可翻译的正文。' };
    }
    return { ok: true, reason: '' };
  }

  /** 工具栏「整页翻译」按钮的可用态：不支持的页面上置灰，悬停说明原因（点击仍会给出原因）。 */
  function updateTranslateAvailability() {
    const b = document.getElementById('mb-feat-translate');
    if (!b) return;
    const sup = translateSupport(hostActiveTab());
    b.classList.toggle('mb-off', !sup.ok);
    b.setAttribute('aria-disabled', sup.ok ? 'false' : 'true');
    b.title = sup.ok ? '整页翻译' : ('整页翻译（当前页面不支持）：' + sup.reason + ' ' + TRANSLATE_SUPPORTED_HINT);
    b.setAttribute('aria-label', b.title);
  }

  // ------------------------------------------------------------ 整页翻译 / 摘要
  async function translatePage() {
    const tab = hostActiveTab();
    if (!tab || !tab.webview) return hostToast('没有可翻译的页面');
    const ps = pageState(tab);
    // 场景限制：只在译文能真正显示出来的页面开放（判定见 translateSupport）。
    const sup = translateSupport(tab);
    if (!sup.ok) {
      ps.translateNote = sup.reason;
      hostToast(sup.reason);
      refreshPageIfActive(tab);
      return;
    }
    if (ps.translating) return hostToast('正在翻译…');
    const gen = ps.gen;
    ps.translating = true;
    ps.translateNote = '正在收集页面文字…';
    refreshPageIfActive(tab);
    try {
      const texts = await guestExec(tab, GUEST_COLLECT_TEXT);
      if (ps.gen !== gen) return; // 页面已导航，结果作废
      const list = Array.isArray(texts) ? texts : [];
      if (!list.length) {
        ps.translateNote = '页面上没有可翻译的文字（或已全部翻译过，可先还原原文）';
        return;
      }
      ps.translateNote = '正在翻译 ' + list.length + ' 段文字…';
      refreshPageIfActive(tab);
      const r = await API.translateBatch(list);
      if (ps.gen !== gen) return;
      if (!r || !r.ok) {
        ps.translateNote = '翻译失败：' + ((r && r.error) || '未知错误');
        return;
      }
      const done = await guestExec(tab, GUEST_APPLY_TEXT + '(' + JSON.stringify(r.translations || []) + ')');
      if (ps.gen !== gen) return;
      ps.translateNote = '已翻译 ' + (done || 0) + ' 段文字。';
    } catch (e) {
      if (ps.gen === gen) ps.translateNote = '翻译失败：' + errText(e);
    } finally {
      if (ps.gen === gen) ps.translating = false;
      refreshPageIfActive(tab);
    }
  }

  async function restorePageText() {
    const tab = hostActiveTab();
    if (!tab || !tab.webview) return;
    const ps = pageState(tab);
    const gen = ps.gen;
    try {
      const n = await guestExec(tab, GUEST_RESTORE_TEXT);
      if (ps.gen === gen) ps.translateNote = '已还原 ' + (n || 0) + ' 段原文。';
    } catch (e) {
      if (ps.gen === gen) ps.translateNote = '还原失败：' + errText(e);
    }
    refreshPageIfActive(tab);
  }

  // 整页摘要：主进程按「页面 URL + 正文哈希」缓存结果，内容没变时直接读缓存、不调模型。
  // force=true（「重新生成」）跳过缓存重新调模型并覆盖缓存。
  async function summarizePage(force) {
    const tab = hostActiveTab();
    if (!tab || !tab.webview) return hostToast('没有可摘要的页面');
    const ps = pageState(tab);
    if (ps.summarizing) return hostToast('正在生成摘要…');
    const gen = ps.gen;
    ps.summarizing = true;
    ps.summary = '';
    ps.summaryNote = '正在读取页面正文…';
    refreshPageIfActive(tab);
    try {
      const text = await guestExec(tab, GUEST_PAGE_TEXT);
      if (ps.gen !== gen) return;
      if (!text || !String(text).trim()) {
        ps.summaryNote = '页面没有可摘要的正文';
        return;
      }
      ps.summaryNote = force ? '正在重新生成摘要…' : '正在生成摘要…';
      refreshPageIfActive(tab);
      const r = await API.summarizePage({
        url: tabUrl(tab),
        title: tabTitle(tab),
        text: String(text),
        force: !!force
      });
      if (ps.gen !== gen) return;
      if (!r || !r.ok) {
        ps.summaryNote = '摘要失败：' + ((r && r.error) || '未知错误');
        return;
      }
      ps.summary = r.summary || '';
      if (r.cached) ps.summaryNote = '摘要完成（来自缓存，未调用模型；点「重新生成」可强制刷新）';
      else if (r.truncated) ps.summaryNote = '摘要完成（正文过长，已截断后送入模型）';
      else ps.summaryNote = '摘要完成';
    } catch (e) {
      if (ps.gen === gen) ps.summaryNote = '摘要失败：' + errText(e);
    } finally {
      if (ps.gen === gen) ps.summarizing = false;
      refreshPageIfActive(tab);
    }
  }

  // 把当前页的整页摘要送进笔记面板：与选区右键「存为笔记」同一路径（createFrom），
  // 由用户在笔记面板里确认内容后保存到 Notes/。
  function saveSummaryAsNote() {
    const tab = hostActiveTab();
    if (!tab) return hostToast('没有可保存的页面');
    const ps = pageState(tab);
    if (!ps.summary || !ps.summary.trim()) return hostToast('还没有可保存的摘要');
    const ui = window.__mbNotesUI;
    if (!ui || typeof ui.createFrom !== 'function') return hostToast('笔记面板未就绪');
    const url = tabUrl(tab);
    const pageTitle = tabTitle(tab) || url || '当前页面';
    ui.createFrom({
      title: String(pageTitle + ' · 摘要').slice(0, 200),
      content: '> 来源：' + (url || '当前页面') + '\n\n' + ps.summary.trim() + '\n',
      source: { url: String(url || ''), title: String(pageTitle) }
    });
    hostToast('摘要已送进笔记面板，确认后保存');
  }

  // ------------------------------------------------------------ 稍后读
  async function loadReadingList() {
    const r = await API.readingListGet();
    state.readingList = (r && r.list) || [];
  }

  async function addCurrentToReadingList() {
    const tab = hostActiveTab();
    const url = tabUrl(tab);
    if (!/^https?:\/\//i.test(url)) return hostToast('当前页面不是网页，无法加入稍后读');
    let meta = { title: '', excerpt: '' };
    try { meta = (await guestExec(tab, GUEST_META)) || meta; } catch (_) { /* 读不到就用标签标题 */ }
    const r = await API.readingListAdd({
      url: url,
      title: meta.title || tabTitle(tab) || url,
      excerpt: meta.excerpt || ''
    });
    if (r && r.ok) {
      state.readingList = r.list || state.readingList;
      hostToast(r.existed ? '已在稍后读队列中（已更新）' : '已加入稍后读');
    } else {
      hostToast('加入失败：' + ((r && r.error) || '未知错误'));
    }
    refreshIfOpen('readlater');
  }

  // ------------------------------------------------------------ 标签组
  const GROUP_COLORS = {
    blue: '#0969da', cyan: '#0e7490', green: '#1a7f37',
    yellow: '#9a6700', orange: '#bc4c00', purple: '#8250df', red: '#cf222e'
  };
  let groupsLoaded = false;

  function groupsCore() { return window.TabGroupsCore || null; }

  // 持久化按「标签 URL」记归属：标签 id 每次会话都会重新分配，存 id 跨会话必然失效。
  function saveGroups() {
    const list = hostTabs();
    const out = state.groups.map(function (g) {
      return {
        id: g.id, name: g.name, color: g.color, collapsed: g.collapsed,
        urls: g.tabIds.map(function (id) {
          const t = list.find(function (x) { return x.id === id; });
          return t ? tabUrl(t) : '';
        }).filter(Boolean)
      };
    });
    lsSet(LS_GROUPS, out);
  }

  function loadGroupsFromStorage() {
    const core = groupsCore();
    const raw = lsGet(LS_GROUPS, []);
    const list = hostTabs();
    const byUrl = {};
    list.forEach(function (t) { const u = tabUrl(t); if (u) byUrl[u] = t.id; });
    const seeded = (Array.isArray(raw) ? raw : []).map(function (g) {
      return {
        id: g && g.id, name: g && g.name, color: g && g.color, collapsed: !!(g && g.collapsed),
        tabIds: ((g && g.urls) || []).map(function (u) { return byUrl[u]; }).filter(Boolean)
      };
    });
    state.groups = core ? core.normalize(seeded, list.map(function (t) { return t.id; })) : seeded;
  }

  function pruneGroups() {
    const core = groupsCore();
    if (!core) return;
    const ids = hostTabs().map(function (t) { return t.id; });
    state.groups = core.normalize(state.groups, ids);
    const dropped = core.dropEmpty(state.groups);
    if (dropped.removed) state.groups = dropped.groups;
  }

  function ensureGroups() {
    const ids = hostTabs().map(function (t) { return t.id; });
    if (!groupsLoaded && ids.length) { loadGroupsFromStorage(); groupsLoaded = true; }
    pruneGroups();
  }

  function applyGroupMarks() {
    const core = groupsCore();
    const activeId = hostActiveId();
    hostTabs().forEach(function (t) {
      const el = tabEl(t);
      if (!el) return;
      const g = core ? core.groupOf(state.groups, t.id) : null;
      let badge = el.querySelector('.mb-tab-group');
      if (g) {
        el.classList.add('mb-has-group');
        el.style.setProperty('--mb-group-color', GROUP_COLORS[g.color] || GROUP_COLORS.blue);
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'mb-tab-group';
          const closeEl = el.querySelector('.tab-close');
          if (closeEl) el.insertBefore(badge, closeEl);
          else el.appendChild(badge);
        }
        badge.textContent = g.name;
        badge.title = '分组：' + g.name;
        // 折叠时隐藏该组标签，但当前活动标签必须留着，否则用户会「看不见自己在哪」。
        el.classList.toggle('mb-group-hidden', !!g.collapsed && t.id !== activeId);
      } else {
        el.classList.remove('mb-has-group', 'mb-group-hidden');
        el.style.removeProperty('--mb-group-color');
        if (badge) badge.remove();
      }
      el.classList.toggle('mb-hibernated', !!t._mbHibernated);
      if (t._mbHibernated) {
        const titleEl = el.querySelector('.tab-title');
        if (titleEl) titleEl.textContent = (t._mbHibernated.title || t._mbHibernated.url) + '（已休眠）';
      }
    });
  }

  // ------------------------------------------------------------ 垂直标签
  function vtabsOn() { return !!lsGet(LS_VTABS, false); }

  function updateVtabsTop() {
    const main = document.getElementById('app-main');
    const bar = document.getElementById('tab-bar');
    if (!main || !bar) return;
    if (!document.body.classList.contains('mb-vtabs')) return;
    // 用标签栏的前一个兄弟节点定位：标签栏自身变成绝对定位后，它的高度不再可信。
    const prev = bar.previousElementSibling;
    const mainRect = main.getBoundingClientRect();
    const top = prev ? (prev.getBoundingClientRect().bottom - mainRect.top) : 84;
    main.style.setProperty('--mb-vtabs-top', Math.max(0, Math.round(top)) + 'px');
  }

  function applyVerticalTabs(on) {
    document.body.classList.toggle('mb-vtabs', !!on);
    if (on) updateVtabsTop();
  }

  // ------------------------------------------------------------ 鼠标手势
  const GESTURE_ACTIONS = ['back', 'forward', 'reload', 'newTab', 'closeTab', 'nextTab', 'prevTab', 'lastTab', 'scrollTop', 'scrollBottom', 'none'];
  const GESTURE_LABELS = {
    back: '后退', forward: '前进', reload: '刷新', newTab: '新建标签页', closeTab: '关闭标签页',
    nextTab: '下一个标签页', prevTab: '上一个标签页', lastTab: '最后一个标签页',
    scrollTop: '回到页面顶部', scrollBottom: '滚到页面底部', none: '（不绑定）'
  };
  const GESTURE_DIRS = ['L', 'R', 'U', 'D', 'UL', 'UR', 'DL', 'DR'];

  function gestureEnabled() { return lsGet(LS_GESTURE_ON, true) !== false; }

  function gestureMap() {
    const base = (window.GestureCore && window.GestureCore.DEFAULT_BINDINGS) || {};
    return Object.assign({}, base, lsGet(LS_GESTURE_MAP, {}) || {});
  }

  // guest 上报的采样点可能是 [x,y] 也可能是 {x,y}，两种都收。
  function normalizePoints(raw) {
    const out = [];
    (Array.isArray(raw) ? raw : []).forEach(function (p) {
      if (!p) return;
      if (Array.isArray(p) && p.length >= 2) {
        const x = Number(p[0]);
        const y = Number(p[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x: x, y: y });
        return;
      }
      if (typeof p === 'object') {
        const x = Number(p.x);
        const y = Number(p.y);
        if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x: x, y: y });
      }
    });
    return out;
  }

  function runGestureAction(action, tab) {
    const list = hostTabs();
    const wv = tab && tab.webview;
    switch (action) {
      case 'back': if (wv && wv.canGoBack && wv.canGoBack()) wv.goBack(); break;
      case 'forward': if (wv && wv.canGoForward && wv.canGoForward()) wv.goForward(); break;
      case 'reload': if (wv) wv.reload(); break;
      case 'newTab': hostCreateTab(hostHomeUrl(), true); break;
      case 'closeTab': if (tab) hostCloseTab(tab.id); break;
      case 'nextTab': {
        if (!list.length) break;
        const i = list.findIndex(function (t) { return t.id === tab.id; });
        const n = list[(i + 1) % list.length];
        if (n) hostSetActive(n.id);
        break;
      }
      case 'prevTab': {
        if (!list.length) break;
        const i = list.findIndex(function (t) { return t.id === tab.id; });
        const n = list[(i - 1 + list.length) % list.length];
        if (n) hostSetActive(n.id);
        break;
      }
      case 'lastTab': { const n = list[list.length - 1]; if (n) hostSetActive(n.id); break; }
      case 'scrollTop': guestExec(tab, 'window.scrollTo(0,0)').catch(function () {}); break;
      case 'scrollBottom': guestExec(tab, 'window.scrollTo(0, document.documentElement.scrollHeight)').catch(function () {}); break;
      default: return false;
    }
    return true;
  }

  function onGesture(tab, payload) {
    if (!gestureEnabled()) return;
    const core = window.GestureCore;
    if (!core) return;
    const pts = normalizePoints(payload && payload.points);
    if (pts.length < 2) return;
    if (core.pathLength(pts) < 30) return; // 抖动不算手势，右键菜单照常
    const dirs = core.toDirections(pts, 40);
    if (!dirs) return;
    const action = core.matchAction(dirs, gestureMap());
    if (!action || action === 'none') return;
    if (!runGestureAction(action, tab)) return;
    showBar('手势 ' + dirs + ' → ' + (GESTURE_LABELS[action] || action), [
      { label: '知道了', onClick: hideBar }
    ]);
    setTimeout(hideBar, 1600);
  }

  // ------------------------------------------------------------ 标签休眠
  function hibernateTab(tab) {
    if (!tab || !tab.webview || tab._mbHibernated) return false;
    const url = tabUrl(tab);
    if (!/^(https?|file|mb-view):/i.test(url)) return false;
    tab._mbHibernated = { url: url, title: tabTitle(tab) || url };
    try { tab.webview.src = 'about:blank'; } catch (_) { tab._mbHibernated = null; return false; }
    applyGroupMarks();
    return true;
  }

  function wakeTab(tab) {
    if (!tab || !tab._mbHibernated) return false;
    const info = tab._mbHibernated;
    tab._mbHibernated = null;
    try { tab.webview.src = info.url; } catch (_) { /* ignore */ }
    const el = tabEl(tab);
    if (el) {
      const titleEl = el.querySelector('.tab-title');
      if (titleEl) titleEl.textContent = info.title;
      el.classList.remove('mb-hibernated');
    }
    return true;
  }

  function startIdleHibernateTimer() {
    setInterval(function () {
      try {
        const mins = Number(lsGet(LS_HIBERNATE_IDLE, 0));
        const activeId = hostActiveId();
        const now = Date.now();
        hostTabs().forEach(function (t) {
          if (t.id === activeId) { t._mbLastActive = now; return; }
          if (t._mbHibernated || !t._mbLastActive) return;
          if (mins > 0 && now - t._mbLastActive > mins * 60000) hibernateTab(t);
        });
        // 休眠标签被导航事件改掉的标题要补回来（它们不会成为活动标签，用户看不到地址栏）。
        applyGroupMarks();
      } catch (_) { /* 定时任务出错不影响浏览 */ }
    }, 15000);
  }

  // ------------------------------------------------------------ 用户脚本
  async function injectUserscripts(tab) {
    try {
      if (!tab || !tab.webview) return;
      const url = tabUrl(tab);
      if (!/^https?:/i.test(url)) return;
      if (API.isIncognito && API.isIncognito()) return; // 无痕窗口不跑用户脚本
      const r = await API.userscriptForUrl(url);
      const list = (r && r.scripts) || [];
      for (const s of list) {
        if (!s || !s.code) continue;
        const code = 'try{(function(){' + s.code + '\n})();}catch(e){console.error("[mb-userscript]", ' +
          JSON.stringify(String(s.name || s.id || '')) + ', e);}';
        tab.webview.executeJavaScript(code).catch(function () {});
      }
    } catch (_) { /* 脚本注入失败不影响页面 */ }
  }

  // ------------------------------------------------------------ 密码
  async function loadPasswords() {
    const r = await API.passwordList();
    state.passwords = (r && r.entries) || [];
    state.pwAvailable = !!(r && r.available);
  }

  function setupPasswordCandidates() {
    if (!API.onPasswordCandidate) return;
    API.onPasswordCandidate(function (c) {
      if (!c || !c.id) return;
      // 无痕窗口里的凭据一律不保存：用户开无痕就是为了不留痕。
      if (API.isIncognito && API.isIncognito()) {
        try { API.passwordDismissCandidate(c.id); } catch (_) { /* ignore */ }
        return;
      }
      state.candidates.unshift(c);
      showBar('保存 ' + c.origin + ' 的密码（用户名：' + (c.username || '未填写') + '）？', [
        {
          label: '保存', primary: true,
          onClick: async function () {
            const r = await API.passwordSaveCandidate(c.id);
            hideBar();
            hostToast(r && r.ok ? '密码已保存' : '保存失败：' + ((r && r.error) || '未知错误'));
            refreshIfOpen('password');
          }
        },
        {
          label: '忽略',
          onClick: function () {
            try { API.passwordDismissCandidate(c.id); } catch (_) { /* ignore */ }
            hideBar();
          }
        }
      ]);
    });
  }

  async function onLoginForm(tab, payload) {
    try {
      if (!tab || !tab.webview) return;
      const url = (payload && payload.url) || tabUrl(tab);
      if (!/^https?:/i.test(url)) return;
      const r = await API.passwordForUrl(url);
      const entries = (r && r.entries) || [];
      if (!entries.length) return;
      state.loginForms[tab.id] = { url: url, entries: entries };
      if (tab.id !== hostActiveId()) return;
      const first = entries[0];
      showBar('检测到登录表单，可用已保存账号：' + (first.username || first.origin), [
        {
          label: '填充', primary: true,
          onClick: async function () {
            const fr = await API.passwordFill(first.id, tabWcId(tab));
            hideBar();
            hostToast(fr && fr.ok ? '已填充账号密码' : '填充失败：' + ((fr && fr.error) || '未知错误'));
          }
        },
        { label: '取消', onClick: hideBar }
      ]);
    } catch (_) { /* 登录表单提示失败不影响页面 */ }
  }

  // ------------------------------------------------------------ 视频
  function onSubtitles(tab, payload) {
    if (!tab) return;
    state.subtitles[tab.id] = (payload && payload.tracks) || [];
    refreshIfOpen('video');
  }

  async function loadVideos() {
    const tab = hostActiveTab();
    if (!tab || !tab.webview || !API.listSniffedVideos) { state.videos = []; return; }
    const r = await API.listSniffedVideos(tabWcId(tab));
    state.videos = (r && r.candidates) || [];
  }

  // ------------------------------------------------------------ guest 通道
  // 页面内（退出按钮 / Esc）改变阅读模式状态时，主世界派发的 mb-reader-state 会经
  // webview-preload 回传到这里：按钮高亮与面板文案必须跟着真实状态走，不能只认宿主自己发起的切换。
  function onReaderState(tab, payload) {
    try {
      if (!tab) return;
      pageState(tab).readerOn = !!(payload && payload.on);
      if (tab.id !== hostActiveId()) return; // 后台标签的状态不该改当前按钮
      updateToolbarState();
      refreshIfOpen('page');
    } catch (_) { /* 状态同步失败不影响页面 */ }
  }

  window.__mbOnGuestMessage = function (tab, channel, payload) {
    try {
      if (channel === 'mb-gesture') onGesture(tab, payload);
      else if (channel === 'mb-subtitles-found') onSubtitles(tab, payload);
      else if (channel === 'mb-login-form-detected') onLoginForm(tab, payload);
      else if (channel === 'mb-reader-state') onReaderState(tab, payload);
      // 网页内容区左键点击（mb-page-pointer-down）收起面板由 renderer 的
      // closePanelsOnOutsideClick → mbFloatPanels.closeAll() 统一处理，这里不再单独处理。
    } catch (_) { /* 新增能力出错不能影响既有功能 */ }
  };

  window.__mbOnGuestReady = function (tab) {
    try {
      if (tab) {
        // 导航会带走阅读模式覆盖层、译文 DOM 与旧摘要：该标签的页面级状态复位。
        // 进行中的翻译/摘要不改 translating/summarizing：回调结束时会按 gen 自行收尾，
        // 避免过早放开按钮让用户对同一任务重复发起。
        const ps = pageState(tab);
        ps.gen += 1;
        ps.readerOn = false;
        ps.translateNote = '';
        ps.summary = '';
        ps.summaryNote = '';
        if (tab.id === hostActiveId()) {
          updateToolbarState();
          refreshIfOpen('page');
        }
      }
      updateTranslateAvailability();
      injectUserscripts(tab);
    } catch (_) { /* ignore */ }
  };

  // 切换标签时：改用新标签自己的页面级状态刷新按钮 / 面板，并异步对齐 guest 里的阅读模式状态
  // （renderer.js 的 setActiveTab 会调用，并传入新标签）。
  window.__mbOnTabActivated = function (tab) {
    try {
      prunePageStates();
      const cur = tab || hostActiveTab();
      updateTranslateAvailability();
      updateToolbarState();
      refreshIfOpen('page');
      if (cur && cur.webview) {
        const ps = pageState(cur);
        // 页面可能在后台期间已经被打开/关闭了阅读模式（或切换回来后状态不同），
        // 面板状态不能只靠缓存的旧值。读取失败（guest 尚未就绪等）时保留缓存。
        guestExec(cur, READER_ON_EXPR).then(function (on) {
          if (pageStates.get(cur.id) !== ps) return;
          const next = !!on;
          if (ps.readerOn === next) return;
          ps.readerOn = next;
          if (cur.id === hostActiveId()) {
            updateToolbarState();
            refreshIfOpen('page');
          }
        }).catch(function () { /* guest 尚未就绪 */ });
      }
    } catch (_) { /* ignore */ }
  };

  // ------------------------------------------------------------ 动作表
  const ACTIONS = {
    print: async function () {
      const tab = hostActiveTab();
      if (!tab || !tab.webview) return hostToast('没有可打印的页面');
      const r = await API.printPage(tabWcId(tab));
      if (r && r.ok) hostToast('已发送到打印机');
      else hostToast('打印未完成：' + ((r && r.error) || '已取消'));
    },
    exportPdf: async function () {
      const tab = hostActiveTab();
      if (!tab || !tab.webview) return hostToast('没有可导出的页面');
      const r = await API.exportPdf(tabWcId(tab), { printBackground: true });
      if (r && r.ok) hostToast('已导出：' + r.path);
      else if (r && r.canceled) hostToast('已取消导出');
      else hostToast('导出失败：' + ((r && r.error) || '未知错误'));
    },
    reader: function () { toggleReader(); },
    translate: function () { translatePage(); },
    restoreText: function () { restorePageText(); },
    summarize: function () { summarizePage(false); },
    summarizeRegen: function () { summarizePage(true); },
    summarizeToNote: function () { saveSummaryAsNote(); },
    readerOpt: function (ds, t) {
      const o = readerOpts();
      const key = ds.key;
      let v = t.value;
      if (key === 'justify') v = (t.value === 'justify');
      else if (key === 'hideImages') v = !!(t.checked);
      else if (key === 'fontSize' || key === 'maxWidth' || key === 'lineHeight' ||
               key === 'paragraphGap' || key === 'textIndent' || key === 'columns') v = Number(t.value);
      o[key] = v;
      lsSet(LS_READER, o);
      applyReaderOpts(); // 阅读模式开着时立刻生效
    },
    readAloud: async function () {
      const tab = hostActiveTab();
      if (!tab || !tab.webview) return hostToast('没有可操作的页面');
      try {
        const on = await guestExec(tab, '!!(window.__mbReaderMode&&window.__mbReaderMode.isOn&&window.__mbReaderMode.isOn())');
        if (!on) return hostToast('先进入阅读模式，再朗读');
        const r = await guestExec(tab, 'window.__mbReaderMode.toggleSpeak()');
        hostToast(r && r.on ? '开始朗读（阅读视图里点「停止」可结束）' : '已停止朗读');
      } catch (e) { hostToast('朗读失败：' + errText(e)); }
    },

    rlAdd: function () { addCurrentToReadingList(); },
    rlOpen: function (ds) { hostCreateTab(ds.url, true); },
    rlToggle: async function (ds) {
      const r = await API.readingListSetRead(ds.id, ds.read !== '1');
      if (r && r.ok) state.readingList = r.list || state.readingList;
      renderSection();
    },
    rlRemove: async function (ds) {
      const r = await API.readingListRemove(ds.id);
      if (r && r.ok) state.readingList = r.list || state.readingList;
      renderSection();
    },
    rlClearRead: async function () {
      const r = await API.readingListClearRead();
      if (r && r.ok) {
        state.readingList = r.list || [];
        hostToast('已清除 ' + (r.removed || 0) + ' 条已读条目');
      }
      renderSection();
    },

    gCreate: function () {
      const core = groupsCore();
      const tab = hostActiveTab();
      if (!core) return hostToast('标签组内核未加载');
      const r = core.createGroup(state.groups, { name: '新分组', color: 'blue' });
      state.groups = r.groups;
      if (tab) core.addTab(state.groups, r.group.id, tab.id);
      saveGroups();
      applyGroupMarks();
      renderSection();
    },
    gRename: function (ds, t) {
      const core = groupsCore();
      if (!core) return;
      core.renameGroup(state.groups, ds.id, t.value);
      saveGroups();
      applyGroupMarks();
    },
    gColor: function (ds) {
      const core = groupsCore();
      if (!core) return;
      core.setColor(state.groups, ds.id, ds.color);
      saveGroups();
      applyGroupMarks();
      renderSection();
    },
    gCollapse: function (ds) {
      const core = groupsCore();
      if (!core) return;
      core.setCollapsed(state.groups, ds.id, ds.collapsed !== '1');
      saveGroups();
      applyGroupMarks();
      renderSection();
    },
    gRemove: function (ds) {
      const core = groupsCore();
      if (!core) return;
      core.removeGroup(state.groups, ds.id);
      saveGroups();
      applyGroupMarks();
      renderSection();
    },
    gAssign: function (ds, t) {
      const core = groupsCore();
      const tab = hostActiveTab();
      if (!core || !tab) return;
      if (t.value) core.addTab(state.groups, t.value, tab.id);
      else core.removeTab(state.groups, tab.id);
      saveGroups();
      applyGroupMarks();
      renderSection();
    },

    vtabs: function (ds, t) {
      const on = !!t.checked;
      lsSet(LS_VTABS, on);
      applyVerticalTabs(on);
    },

    gestureEnable: function (ds, t) { lsSet(LS_GESTURE_ON, !!t.checked); },
    gestureBind: function (ds, t) {
      const map = lsGet(LS_GESTURE_MAP, {}) || {};
      map[ds.dir] = t.value;
      lsSet(LS_GESTURE_MAP, map);
    },
    gestureReset: function () {
      lsSet(LS_GESTURE_MAP, {});
      hostToast('已恢复默认手势绑定');
      renderSection();
    },

    incognito: function () {
      API.createWindow(hostHomeUrl(), '', { incognito: true });
    },
    abEnable: async function (ds, t) {
      const r = await API.adblockSet({ enabled: !!t.checked });
      state.adblock = r && r.ok ? r : state.adblock;
      renderSection();
    },
    abBuiltin: async function (ds, t) {
      const r = await API.adblockSet({ useBuiltin: !!t.checked });
      state.adblock = r && r.ok ? r : state.adblock;
      renderSection();
    },
    abSaveRules: async function () {
      const ta = bodyEl().querySelector('[data-role="ab-rules"]');
      if (!ta) return;
      const r = await API.adblockSet({ customRules: ta.value });
      if (r && r.ok) { state.adblock = r; hostToast('自定义规则已保存'); }
      else hostToast('保存失败：' + ((r && r.error) || '未知错误'));
      renderSection();
    },
    abResetStats: async function () {
      const r = await API.adblockResetStats();
      if (r && r.ok) state.adblock = r;
      renderSection();
    },
    abTest: async function () {
      const inp = bodyEl().querySelector('[data-role="ab-test"]');
      if (!inp || !inp.value.trim()) return hostToast('先填一个要测试的地址');
      const r = await API.adblockTest(inp.value.trim(), tabUrl(hostActiveTab()));
      hostToast(r && r.blocked ? '会被拦截' : '不会拦截');
    },

    hibOne: function (ds) {
      const t = hostTabs().find(function (x) { return String(x.id) === String(ds.id); });
      if (!t) return;
      if (t._mbHibernated) wakeTab(t); else hibernateTab(t);
      renderSection();
    },
    hibAll: function () {
      const activeId = hostActiveId();
      let n = 0;
      hostTabs().forEach(function (t) {
        if (t.id === activeId) return;
        if (hibernateTab(t)) n++;
      });
      hostToast('已休眠 ' + n + ' 个后台标签');
      renderSection();
    },
    hibIdle: function (ds, t) { lsSet(LS_HIBERNATE_IDLE, Number(t.value) || 0); },

    usNew: function () { state.editingScript = { id: '', code: '', enabled: true }; renderSection(); },
    usEdit: async function (ds) {
      const r = await API.userscriptGet(ds.id);
      if (!r || !r.ok) return hostToast('读取失败：' + ((r && r.error) || '未知错误'));
      state.editingScript = { id: r.script.id, code: r.script.code, enabled: r.script.enabled };
      renderSection();
    },
    usCancel: function () { state.editingScript = null; renderSection(); },
    usSave: async function () {
      const ta = bodyEl().querySelector('[data-role="us-code"]');
      if (!ta || !ta.value.trim()) return hostToast('脚本内容为空');
      const r = await API.userscriptSave({
        id: state.editingScript && state.editingScript.id ? state.editingScript.id : undefined,
        code: ta.value,
        enabled: true
      });
      if (!r || !r.ok) return hostToast('保存失败：' + ((r && r.error) || '未知错误'));
      hostToast('脚本已保存');
      state.editingScript = null;
      await loadScripts();
      renderSection();
    },
    usToggle: async function (ds, t) {
      const r = await API.userscriptToggle(ds.id, !!t.checked);
      if (!r || !r.ok) hostToast('切换失败：' + ((r && r.error) || '未知错误'));
      await loadScripts();
      renderSection();
    },
    usRemove: async function (ds) {
      const r = await API.userscriptRemove(ds.id);
      if (!r || !r.ok) return hostToast('删除失败：' + ((r && r.error) || '未知错误'));
      await loadScripts();
      renderSection();
    },

    pwReveal: async function (ds, t) {
      const box = t.parentElement.querySelector('[data-role="pw-mask"]');
      if (!box) return;
      if (box.getAttribute('data-shown') === '1') {
        box.textContent = box.getAttribute('data-mask');
        box.setAttribute('data-shown', '0');
        t.textContent = '显示';
        return;
      }
      const r = await API.passwordReveal(ds.id);
      if (!r || !r.ok) return hostToast('读取失败：' + ((r && r.error) || '未知错误'));
      box.setAttribute('data-mask', box.textContent);
      box.textContent = r.password;
      box.setAttribute('data-shown', '1');
      t.textContent = '隐藏';
    },
    pwFill: async function (ds) {
      const tab = hostActiveTab();
      if (!tab || !tab.webview) return hostToast('没有可填充的页面');
      const r = await API.passwordFill(ds.id, tabWcId(tab));
      hostToast(r && r.ok ? '已填充到当前页面' : '填充失败：' + ((r && r.error) || '未知错误'));
    },
    pwRemove: async function (ds) {
      const r = await API.passwordRemove(ds.id);
      if (!r || !r.ok) return hostToast('删除失败：' + ((r && r.error) || '未知错误'));
      await loadPasswords();
      renderSection();
    },
    pwAdd: async function () {
      const body = bodyEl();
      const origin = body.querySelector('[data-role="pw-origin"]');
      const user = body.querySelector('[data-role="pw-user"]');
      const pass = body.querySelector('[data-role="pw-pass"]');
      if (!origin || !pass || !pass.value) return hostToast('请填写站点与密码');
      const r = await API.passwordSave({
        url: origin.value.trim(),
        username: user ? user.value.trim() : '',
        password: pass.value
      });
      if (!r || !r.ok) return hostToast('保存失败：' + ((r && r.error) || '未知错误'));
      hostToast('已保存');
      await loadPasswords();
      renderSection();
    },

    subDl: async function (ds) {
      const tab = hostActiveTab();
      const list = state.subtitles[tab ? tab.id : 0] || [];
      const t = list[Number(ds.i)];
      if (!t || !t.url) return hostToast('这条字幕没有可下载的地址（浏览器内嵌轨道）');
      const r = await API.subtitleDownload({
        track: t,
        title: tabTitle(tab),
        referer: tabUrl(tab),
        ua: navigator.userAgent
      });
      hostToast(r && r.ok ? '字幕已保存：' + r.path : '下载失败：' + ((r && r.error) || '未知错误'));
    },
    vidRefresh: async function () { await loadVideos(); renderSection(); },
    vidAll: function () {
      const all = state.videos.every(function (v, i) { return state.selectedVideos[i]; });
      state.selectedVideos = {};
      if (!all) state.videos.forEach(function (v, i) { state.selectedVideos[i] = true; });
      renderSection();
    },
    vidBatch: async function () {
      const tab = hostActiveTab();
      if (!tab || !tab.webview) return hostToast('没有可下载的页面');
      const items = state.videos.filter(function (v, i) { return state.selectedVideos[i]; }).slice(0, 20);
      if (!items.length) return hostToast('先勾选要下载的视频');
      const batchTitle = videoBatchTitle(tab);
      const payload = items.map(function (v) {
        return Object.assign({}, v, { title: v.title || batchTitle });
      });
      const r = await API.videoDownloadBatch({ webContentsId: tabWcId(tab), items: payload });
      if (!r || !r.ok) return hostToast('批量下载失败：' + ((r && r.error) || '未知错误'));
      const results = r.results || [];
      const okCount = results.filter(function (x) { return x.ok; }).length;
      hostToast('已提交 ' + okCount + '/' + results.length + ' 个下载');
    }
  };

  function wireBodyDelegation() {
    const panel = ensurePanel();
    const body = panel.querySelector('.mb-feat-body');
    if (body.__mbWired) return;
    body.__mbWired = true;
    body.addEventListener('click', function (e) {
      const t = e.target.closest('[data-act]');
      if (!t || !body.contains(t)) return;
      const fn = ACTIONS[t.getAttribute('data-act')];
      if (typeof fn !== 'function') return;
      try { fn(t.dataset || {}, t); } catch (err) { hostToast('操作失败：' + errText(err)); }
    });
    body.addEventListener('change', function (e) {
      const t = e.target.closest('[data-change]');
      if (!t || !body.contains(t)) return;
      const fn = ACTIONS[t.getAttribute('data-change')];
      if (typeof fn !== 'function') return;
      try { fn(t.dataset || {}, t); } catch (err) { hostToast('操作失败：' + errText(err)); }
    });
  }

  // ------------------------------------------------------------ 分区渲染
  async function loadScripts() {
    const r = await API.userscriptList();
    state.scripts = (r && r.scripts) || [];
  }

  const SECTION_LOADERS = {
    readlater: loadReadingList,
    userscript: loadScripts,
    password: loadPasswords,
    privacy: async function () {
      const r = await API.adblockGet();
      state.adblock = r && r.ok ? r : null;
    },
    video: loadVideos
  };

  function runSection() {
    const body = bodyEl();
    const ld = SECTION_LOADERS[state.section];
    if (typeof ld !== 'function') { renderSection(); return; }
    body.innerHTML = '<div class="mb-empty">加载中…</div>';
    Promise.resolve()
      .then(ld)
      .then(function () { if (state.open) renderSection(); })
      .catch(function (e) {
        body.innerHTML = '<div class="mb-warn">加载失败：' + esc(errText(e)) + '</div>';
      });
  }

  const SECTION_RENDERERS = {
    page: function (body) {
      const o = readerOpts();
      const sup = translateSupport(hostActiveTab());
      const ps = activePageState(); // 只渲染当前标签自己的页面级状态
      body.innerHTML =
        '<h4>当前页面</h4>' +
        '<div class="mb-row">' +
        '<button class="mb-b" data-act="print">打印…</button>' +
        '<button class="mb-b" data-act="exportPdf">导出 PDF…</button>' +
        '<button class="mb-b" data-act="reader">' + (ps.readerOn ? '退出阅读模式' : '阅读模式') + '</button>' +
        '</div>' +
        '<div class="mb-row">' +
        '<button class="mb-b primary" data-act="translate"' + (ps.translating || !sup.ok ? ' disabled' : '') + '>整页翻译</button>' +
        '<button class="mb-b" data-act="restoreText">还原原文</button>' +
        '<button class="mb-b" data-act="summarize"' + (ps.summarizing ? ' disabled' : '') + '>整页摘要</button>' +
        (ps.summary ? '<button class="mb-b" data-act="summarizeRegen"' + (ps.summarizing ? ' disabled' : '') + '>重新生成</button>' : '') +
        (ps.summary ? '<button class="mb-b" data-act="summarizeToNote">存为笔记</button>' : '') +
        '</div>' +
        '<div class="mb-note">翻译与摘要复用侧边栏智能体的模型通道，需要先配置好模型；整页摘要按页面缓存，内容不变时不会重复调用模型；打印与导出 PDF 会先弹系统对话框。</div>' +
        (sup.ok ? '' : '<div class="mb-warn">' + esc(sup.reason + ' ' + TRANSLATE_SUPPORTED_HINT) + '</div>') +
        (ps.translateNote ? '<div class="mb-note">' + esc(ps.translateNote) + '</div>' : '') +
        (ps.summaryNote ? '<div class="mb-note">' + esc(ps.summaryNote) + '</div>' : '') +
        (ps.summary ? '<div class="mb-out">' + esc(ps.summary) + '</div>' : '') +
        '<h4 style="margin-top:12px">阅读模式外观</h4>' +
        '<div class="mb-row">' +
        '<select data-change="readerOpt" data-key="theme">' +
        ['light', 'sepia', 'dark'].map(function (v) {
          return '<option value="' + v + '"' + (o.theme === v ? ' selected' : '') + '>' +
            ({ light: '浅色', sepia: '护眼', dark: '深色' })[v] + '</option>';
        }).join('') +
        '</select>' +
        '<select data-change="readerOpt" data-key="fontFamily">' +
        '<option value="serif"' + (o.fontFamily === 'serif' ? ' selected' : '') + '>衬线</option>' +
        '<option value="sans"' + (o.fontFamily === 'sans' ? ' selected' : '') + '>无衬线</option>' +
        '</select>' +
        '<select data-change="readerOpt" data-key="fontSize">' +
        [14, 16, 18, 20, 24].map(function (v) {
          return '<option value="' + v + '"' + (Number(o.fontSize) === v ? ' selected' : '') + '>' + v + 'px</option>';
        }).join('') +
        '</select>' +
        '<select data-change="readerOpt" data-key="maxWidth">' +
        [560, 720, 860, 1000].map(function (v) {
          return '<option value="' + v + '"' + (Number(o.maxWidth) === v ? ' selected' : '') + '>栏宽 ' + v + '</option>';
        }).join('') +
        '</select>' +
        '</div>' +
        '<div class="mb-row">' +
        '<select data-change="readerOpt" data-key="lineHeight">' +
        [[1.5, '紧凑'], [1.8, '舒适'], [2.2, '宽松']].map(function (p) {
          return '<option value="' + p[0] + '"' + (Number(o.lineHeight) === p[0] ? ' selected' : '') + '>行高 ' + p[1] + '</option>';
        }).join('') +
        '</select>' +
        '<select data-change="readerOpt" data-key="paragraphGap">' +
        [[0.6, '紧凑'], [1.15, '舒适'], [1.8, '宽松']].map(function (p) {
          return '<option value="' + p[0] + '"' + (Number(o.paragraphGap) === p[0] ? ' selected' : '') + '>段距 ' + p[1] + '</option>';
        }).join('') +
        '</select>' +
        '<select data-change="readerOpt" data-key="textIndent">' +
        [[0, '无缩进'], [2, '首行缩进 2 字']].map(function (p) {
          return '<option value="' + p[0] + '"' + (Number(o.textIndent) === p[0] ? ' selected' : '') + '>' + p[1] + '</option>';
        }).join('') +
        '</select>' +
        '</div>' +
        '<div class="mb-row">' +
        '<select data-change="readerOpt" data-key="columns">' +
        [[1, '单栏'], [2, '双栏（自动加宽）']].map(function (p) {
          return '<option value="' + p[0] + '"' + (Number(o.columns) === p[0] ? ' selected' : '') + '>' + p[1] + '</option>';
        }).join('') +
        '</select>' +
        '<select data-change="readerOpt" data-key="justify">' +
        '<option value="left"' + (!o.justify ? ' selected' : '') + '>左对齐</option>' +
        '<option value="justify"' + (o.justify ? ' selected' : '') + '>两端对齐</option>' +
        '</select>' +
        '<label style="font-size:12px"><input type="checkbox" data-change="readerOpt" data-key="hideImages"' +
        (o.hideImages ? ' checked' : '') + ' /> 隐藏图片</label>' +
        '</div>' +
        '<div class="mb-row">' +
        '<button class="mb-b" data-act="readAloud">朗读本文</button>' +
        '</div>' +
        '<div class="mb-note">阅读视图右上角还有「目录 / 搜索 / 朗读」：目录按正文标题生成，搜索可上一处、下一处，朗读会逐句高亮。改排版时阅读模式不必退出。</div>';
    },

    sitetools: function (body) {
      // 管理面板由 site-tools-panel.js 提供（依赖 site-tools-ui.js 暴露的 window.__mbSiteTools）。
      if (typeof window.__mbSiteToolsRender === 'function') {
        try { window.__mbSiteToolsRender(body); return; } catch (err) {
          body.innerHTML = '<div class="mb-warn">站点功能面板出错：' + esc(errText(err)) + '</div>';
          return;
        }
      }
      body.innerHTML = '<div class="mb-empty">站点功能模块没有加载（site-tools-panel.js）</div>';
    },

    readlater: function (body) {
      const list = state.readingList || [];
      let html = '<h4>稍后读（' + list.length + '）</h4>' +
        '<div class="mb-row">' +
        '<button class="mb-b primary" data-act="rlAdd">加入当前页</button>' +
        '<button class="mb-b" data-act="rlClearRead">清除已读</button>' +
        '</div>';
      if (!list.length) {
        html += '<div class="mb-empty">队列是空的</div>';
      } else {
        html += '<div class="mb-list">' + list.map(function (it) {
          return '<div class="mb-item">' +
            '<span class="mb-grow" title="' + esc(it.url) + '">' +
            (it.read ? '<span style="opacity:.55">' + esc(it.title) + '</span>' : esc(it.title)) +
            '<div class="mb-sub">' + esc(it.url) + '</div></span>' +
            '<button class="mb-b" data-act="rlOpen" data-url="' + esc(it.url) + '">打开</button>' +
            '<button class="mb-b" data-act="rlToggle" data-id="' + esc(it.id) + '" data-read="' + (it.read ? '1' : '0') + '">' +
            (it.read ? '标为未读' : '标为已读') + '</button>' +
            '<button class="mb-b danger" data-act="rlRemove" data-id="' + esc(it.id) + '">移除</button>' +
            '</div>';
        }).join('') + '</div>';
      }
      body.innerHTML = html;
    },

    groups: function (body) {
      const core = groupsCore();
      const tab = hostActiveTab();
      if (!core) { body.innerHTML = '<div class="mb-warn">标签组内核未加载</div>'; return; }
      const cur = tab ? core.groupOf(state.groups, tab.id) : null;
      let html = '<h4>标签组</h4>' +
        '<div class="mb-row">' +
        '<button class="mb-b primary" data-act="gCreate">把当前标签放进新分组</button>' +
        '</div>' +
        '<div class="mb-row"><span style="font-size:12px">当前标签所属：</span>' +
        '<select data-change="gAssign"><option value="">（不属于任何分组）</option>' +
        state.groups.map(function (g) {
          return '<option value="' + esc(g.id) + '"' + (cur && cur.id === g.id ? ' selected' : '') + '>' + esc(g.name) + '</option>';
        }).join('') +
        '</select></div>';
      if (!state.groups.length) {
        html += '<div class="mb-empty">还没有分组</div>';
      } else {
        html += '<div class="mb-list">' + state.groups.map(function (g) {
          const dots = core.COLORS.map(function (c) {
            return '<i data-act="gColor" data-id="' + esc(g.id) + '" data-color="' + c + '" class="' +
              (g.color === c ? 'on' : '') + '" style="background:' + (GROUP_COLORS[c] || '#888') + '" title="' + c + '"></i>';
          }).join('');
          return '<div class="mb-item" style="flex-wrap:wrap">' +
            '<input type="text" data-change="gRename" data-id="' + esc(g.id) + '" value="' + esc(g.name) + '" style="flex:1 1 120px" />' +
            '<span class="mb-colors">' + dots + '</span>' +
            '<button class="mb-b" data-act="gCollapse" data-id="' + esc(g.id) + '" data-collapsed="' + (g.collapsed ? '1' : '0') + '">' +
            (g.collapsed ? '展开' : '折叠') + '</button>' +
            '<button class="mb-b danger" data-act="gRemove" data-id="' + esc(g.id) + '">删除</button>' +
            '<span class="mb-sub" style="flex:1 1 100%">' + g.tabIds.length + ' 个标签</span>' +
            '</div>';
        }).join('') + '</div>';
      }
      html += '<div class="mb-note">分组只记录归属、不改变标签顺序；折叠后该组标签隐藏，但当前活动标签始终可见。</div>';
      body.innerHTML = html;
    },

    gesture: function (body) {
      const map = gestureMap();
      let html = '<h4>鼠标手势</h4>' +
        '<div class="mb-row"><label style="font-size:12px">' +
        '<input type="checkbox" data-change="gestureEnable"' + (gestureEnabled() ? ' checked' : '') + ' /> 启用手势（按住鼠标右键拖动）' +
        '</label></div>' +
        '<div class="mb-list">';
      GESTURE_DIRS.forEach(function (d) {
        const cur = map[d] || 'none';
        html += '<div class="mb-item"><span style="width:38px;font-weight:600">' + d + '</span>' +
          '<select data-change="gestureBind" data-dir="' + d + '" style="flex:1 1 auto">' +
          GESTURE_ACTIONS.map(function (a) {
            return '<option value="' + a + '"' + (cur === a ? ' selected' : '') + '>' + GESTURE_LABELS[a] + '</option>';
          }).join('') +
          '</select></div>';
      });
      html += '</div>' +
        '<div class="mb-row"><button class="mb-b" data-act="gestureReset">恢复默认绑定</button></div>' +
        '<div class="mb-note">右键「原地点击」仍然弹菜单，只有拖出明显轨迹才算手势；输入框内不触发。</div>';
      body.innerHTML = html;
    },

    privacy: function (body) {
      const ab = state.adblock;
      const cfg = (ab && ab.config) || { enabled: false, useBuiltin: true, customRules: '' };
      const stats = (ab && ab.stats) || { blocked: 0, since: 0, lastUrl: '' };
      const rc = (ab && ab.ruleCount) || { block: 0, allow: 0 };
      const incog = API.isIncognito ? API.isIncognito() : false;
      let html = '<h4>无痕窗口</h4>' +
        '<div class="mb-row"><button class="mb-b primary" data-act="incognito">打开无痕窗口</button>' +
        (incog ? '<span class="mb-note" style="margin:0">当前窗口即无痕窗口</span>' : '') +
        '</div>' +
        '<div class="mb-note">无痕窗口使用内存分区：cookie、本地存储与缓存都不落盘，关闭窗口即销毁；不会保存密码、不运行用户脚本。</div>' +
        '<h4 style="margin-top:12px">广告 / 跟踪拦截</h4>' +
        '<div class="mb-row"><label style="font-size:12px">' +
        '<input type="checkbox" data-change="abEnable"' + (cfg.enabled ? ' checked' : '') + ' /> 启用拦截' +
        '</label>' +
        '<label style="font-size:12px"><input type="checkbox" data-change="abBuiltin"' + (cfg.useBuiltin ? ' checked' : '') + ' /> 使用内置规则</label>' +
        '</div>' +
        '<div class="mb-warn">默认关闭。开启后个别站点可能白屏或功能异常（登录、支付、验证码），遇到这种情况先关掉开关。</div>' +
        '<div class="mb-note">已拦截 ' + (stats.blocked || 0) + ' 个请求；当前规则：拦截 ' + rc.block + ' 条 / 放行 ' + rc.allow + ' 条' +
        (stats.lastUrl ? '<br>最近拦截：' + esc(stats.lastUrl) : '') + '</div>' +
        '<div class="mb-row"><button class="mb-b" data-act="abResetStats">清零统计</button></div>' +
        '<h4 style="margin-top:10px">自定义规则</h4>' +
        '<textarea data-role="ab-rules" rows="6" placeholder="每行一条，例如：||ads.example.com^&#10;@@||good.example.com^">' + esc(cfg.customRules) + '</textarea>' +
        '<div class="mb-row" style="margin-top:6px"><button class="mb-b" data-act="abSaveRules">保存规则</button></div>' +
        '<h4 style="margin-top:10px">测试一条地址</h4>' +
        '<div class="mb-row"><input type="text" data-role="ab-test" placeholder="https://ads.example.com/a.js" style="flex:1 1 auto" />' +
        '<button class="mb-b" data-act="abTest">测试</button></div>';
      body.innerHTML = html;
    },

    hibernate: function (body) {
      const list = hostTabs();
      const activeId = hostActiveId();
      const idle = Number(lsGet(LS_HIBERNATE_IDLE, 0)) || 0;
      let html = '<h4>标签休眠</h4>' +
        '<div class="mb-row"><button class="mb-b primary" data-act="hibAll">休眠全部后台标签</button></div>' +
        '<div class="mb-row"><span style="font-size:12px">后台闲置自动休眠：</span>' +
        '<select data-change="hibIdle">' +
        [0, 5, 15, 30, 60].map(function (v) {
          return '<option value="' + v + '"' + (idle === v ? ' selected' : '') + '>' + (v ? v + ' 分钟' : '关闭') + '</option>';
        }).join('') +
        '</select></div>' +
        '<div class="mb-note">休眠会把标签换成空白页以释放内存，切回该标签时自动恢复原地址。</div>';
      html += '<div class="mb-list">' + list.map(function (t) {
        const asleep = !!t._mbHibernated;
        return '<div class="mb-item">' +
          '<span class="mb-grow">' + esc(tabTitle(t) || tabUrl(t) || '新标签页') +
          (t.id === activeId ? ' <span class="mb-sub">（当前）</span>' : '') +
          '<div class="mb-sub">' + esc(tabUrl(t)) + '</div></span>' +
          '<button class="mb-b" data-act="hibOne" data-id="' + t.id + '"' +
          (t.id === activeId && !asleep ? ' disabled' : '') + '>' + (asleep ? '唤醒' : '休眠') + '</button>' +
          '</div>';
      }).join('') + '</div>';
      body.innerHTML = html;
    },

    userscript: function (body) {
      if (state.editingScript) {
        body.innerHTML =
          '<h4>' + (state.editingScript.id ? '编辑脚本' : '新建脚本') + '</h4>' +
          '<textarea data-role="us-code" rows="16" placeholder="// ==UserScript==&#10;// @name 示例&#10;// @match https://example.com/*&#10;// @run-at document-end&#10;// ==/UserScript==&#10;console.log(\'hi\');">' +
          esc(state.editingScript.code) + '</textarea>' +
          '<div class="mb-row" style="margin-top:6px">' +
          '<button class="mb-b primary" data-act="usSave">保存</button>' +
          '<button class="mb-b" data-act="usCancel">取消</button>' +
          '</div>' +
          '<div class="mb-note">脚本在页面主世界执行，不提供 GM_* API；因注入时机是 dom-ready，@run-at document-start 无法真正早于页面解析执行。</div>';
        return;
      }
      const list = state.scripts || [];
      let html = '<h4>用户脚本（' + list.length + '）</h4>' +
        '<div class="mb-row"><button class="mb-b primary" data-act="usNew">新建脚本</button></div>' +
        '<div class="mb-note">按 @match / @include / @exclude 在页面主世界执行任意 JS；站点配套的勾选保存、样式注入请用「站点功能」。</div>';
      if (!list.length) {
        html += '<div class="mb-empty">还没有脚本</div>';
      } else {
        html += '<div class="mb-list">' + list.map(function (s) {
          const m = s.meta || {};
          const matches = (m.match || []).concat(m.include || []).join(' , ');
          return '<div class="mb-item">' +
            '<input type="checkbox" data-change="usToggle" data-id="' + esc(s.id) + '"' + (s.enabled ? ' checked' : '') + ' />' +
            '<span class="mb-grow">' + esc(m.name || s.id) +
            '<div class="mb-sub">' + esc(matches || '（未声明 @match）') + '</div></span>' +
            '<button class="mb-b" data-act="usEdit" data-id="' + esc(s.id) + '">编辑</button>' +
            '<button class="mb-b danger" data-act="usRemove" data-id="' + esc(s.id) + '">删除</button>' +
            '</div>';
        }).join('') + '</div>';
      }
      body.innerHTML = html;
    },

    password: function (body) {
      let html = '<h4>密码管理器</h4>';
      if (!state.pwAvailable) {
        html += '<div class="mb-warn">系统安全存储不可用，密码管理器已停用（不会以明文保存）。</div>';
      }
      const list = state.passwords || [];
      if (!list.length) {
        html += '<div class="mb-empty">还没有保存的密码</div>';
      } else {
        html += '<div class="mb-list">' + list.map(function (e) {
          return '<div class="mb-item">' +
            '<span class="mb-grow">' + esc(e.username || '（无用户名）') +
            '<div class="mb-sub">' + esc(e.origin || e.url || '') + '</div></span>' +
            '<span data-role="pw-mask" style="font-family:ui-monospace,Consolas,monospace">' + esc(e.masked || '••••') + '</span>' +
            '<button class="mb-b" data-act="pwReveal" data-id="' + esc(e.id) + '">显示</button>' +
            '<button class="mb-b" data-act="pwFill" data-id="' + esc(e.id) + '">填充</button>' +
            '<button class="mb-b danger" data-act="pwRemove" data-id="' + esc(e.id) + '">删除</button>' +
            '</div>';
        }).join('') + '</div>';
      }
      html += '<h4 style="margin-top:12px">手动添加</h4>' +
        '<div class="mb-row"><input type="text" data-role="pw-origin" placeholder="站点地址，如 https://example.com" style="flex:1 1 auto" /></div>' +
        '<div class="mb-row"><input type="text" data-role="pw-user" placeholder="用户名" style="flex:1 1 auto" />' +
        '<input type="password" data-role="pw-pass" placeholder="密码" style="flex:1 1 auto" /></div>' +
        '<div class="mb-row"><button class="mb-b primary" data-act="pwAdd">保存</button></div>' +
        '<div class="mb-note">密码用系统安全存储加密落盘；列表只显示脱敏值，「显示」才会取明文；自动填充由主进程直接注入网页，不经过本界面。</div>';
      body.innerHTML = html;
    },

    video: function (body) {
      const tab = hostActiveTab();
      const subs = (tab && state.subtitles[tab.id]) || [];
      let html = '<h4>字幕（' + subs.length + '）</h4>';
      if (!subs.length) {
        html += '<div class="mb-empty">当前页面没有探测到字幕</div>';
      } else {
        html += '<div class="mb-list">' + subs.map(function (t, i) {
          const name = t.label || t.lang || ('字幕 ' + (i + 1));
          return '<div class="mb-item">' +
            '<span class="mb-grow">' + esc(name) +
            '<div class="mb-sub">' + esc((t.format || '') + ' · ' + (t.source || '') + (t.url ? ' · ' + t.url : ' · 内嵌轨道，无下载地址')) + '</div></span>' +
            '<button class="mb-b" data-act="subDl" data-i="' + i + '"' + (t.url ? '' : ' disabled') + '>下载</button>' +
            '</div>';
        }).join('') + '</div>';
      }
      html += '<h4 style="margin-top:12px">页面视频（' + state.videos.length + '）</h4>' +
        '<div class="mb-row">' +
        '<button class="mb-b" data-act="vidRefresh">重新扫描</button>' +
        '<button class="mb-b" data-act="vidAll">全选 / 取消全选</button>' +
        '<button class="mb-b primary" data-act="vidBatch">批量下载所选</button>' +
        '</div>';
      if (!state.videos.length) {
        html += '<div class="mb-empty">没有嗅探到可下载的视频；播放一下视频再回来刷新</div>';
      } else {
        html += '<div class="mb-list">' + state.videos.map(function (v, i) {
          const label = (v.kind || '') + (v.sizeText ? ' · ' + v.sizeText : '') + (v.durationText ? ' · ' + v.durationText : '');
          return '<div class="mb-item">' +
            '<input type="checkbox" data-role="vid-pick" data-i="' + i + '"' + (state.selectedVideos[i] ? ' checked' : '') + ' />' +
            '<span class="mb-grow">' + esc(label || v.url) +
            '<div class="mb-sub">' + esc(v.url) + '</div></span>' +
            '</div>';
        }).join('') + '</div>';
      }
      html += '<div class="mb-note">批量下载复用既有下载管线，单次最多 20 个；勾选状态在刷新列表后会清空。</div>';
      body.innerHTML = html;
      body.querySelectorAll('[data-role="vid-pick"]').forEach(function (box) {
        box.addEventListener('change', function () {
          state.selectedVideos[Number(box.getAttribute('data-i'))] = !!box.checked;
        });
      });
    }
  };

  // ------------------------------------------------------------ 启动
  function observeTabs() {
    const bar = document.getElementById('tab-bar');
    if (!bar || bar.__mbObserved) return;
    bar.__mbObserved = true;
    let raf = 0;
    const schedule = function () {
      if (raf) return;
      raf = requestAnimationFrame(function () {
        raf = 0;
        try {
          const activeId = hostActiveId();
          hostTabs().forEach(function (t) {
            if (t.id === activeId) t._mbLastActive = Date.now();
          });
          const act = hostActiveTab();
          if (act && act._mbHibernated) wakeTab(act); // 切到休眠标签时自动唤醒
          ensureGroups();
          applyGroupMarks();
          updateVtabsTop();
        } catch (_) { /* 观察回调出错不影响浏览 */ }
      });
    };
    new MutationObserver(function (muts) {
      for (let i = 0; i < muts.length; i++) {
        const m = muts[i];
        if (m.type === 'childList' || (m.type === 'attributes' && m.attributeName === 'class')) {
          schedule();
          return;
        }
      }
    }).observe(bar, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  }

  function boot() {
    try {
      injectStyle();
      mountToolbar();
      ensurePanel();
      if (window.mbFloatPanels) {
        window.mbFloatPanels.register(PANEL_ID, {
          close: closePanel,
          getPanel: function () { return document.getElementById(PANEL_ID); },
          getTriggers: function () {
            var hub = document.getElementById('mb-feat-hub');
            return hub ? [hub] : [];
          }
        });
      }
      wireBodyDelegation();
      observeTabs();
      applyVerticalTabs(vtabsOn());
      setupPasswordCandidates();
      startIdleHibernateTimer();
      window.addEventListener('resize', function () { try { updateVtabsTop(); } catch (_) { /* ignore */ } });
      hostTabs().forEach(function (t) { t._mbLastActive = Date.now(); });
    } catch (e) {
      console.error('[mb-features] boot failed', e);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

})();
