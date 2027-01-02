'use strict';

const tabBar = document.getElementById('tab-bar');
const container = document.getElementById('webview-container');
const urlInput = document.getElementById('url');
const backBtn = document.getElementById('back');
const forwardBtn = document.getElementById('forward');
const reloadBtn = document.getElementById('reload');
const homeBtn = document.getElementById('home');
const openFileBtn = document.getElementById('open-file');
const goBtn = document.getElementById('go');
const bookmarkBtn = document.getElementById('bookmark');
const historyBtn = document.getElementById('history');
const historyPanel = document.getElementById('history-panel');
const historyListEl = document.getElementById('history-list');
const historyClearBtn = document.getElementById('history-clear');
const contextMenu = document.getElementById('context-menu');
const contextMenuList = document.getElementById('context-menu-list');
const lockEl = document.getElementById('lock');
const faviconEl = document.getElementById('favicon');
const loadingBar = document.getElementById('loading');
const bookmarksBar = document.getElementById('bookmarks-bar');
const findBtn = document.getElementById('find');
const findBar = document.getElementById('find-bar');
const findInput = document.getElementById('find-input');
const findCountEl = document.getElementById('find-count');
const findPrevBtn = document.getElementById('find-prev');
const findNextBtn = document.getElementById('find-next');
const findCloseBtn = document.getElementById('find-close');
const downloadsBtn = document.getElementById('downloads');
const downloadsPanel = document.getElementById('downloads-panel');
const downloadsList = document.getElementById('downloads-list');
const downloadsClearBtn = document.getElementById('downloads-clear');
const dlBadge = document.getElementById('dl-badge');
const settingsBtn = document.getElementById('settings');
const zoomBtn = document.getElementById('zoom');
const pinBtn = document.getElementById('pin');
const deboldBtn = document.getElementById('debold');
const grayscaleBtn = document.getElementById('grayscale');
const nightModeBtn = document.getElementById('night-mode');
const zoomMenu = document.getElementById('zoom-menu');
const zoomMenuList = document.getElementById('zoom-menu-list');
const settingsPanel = document.getElementById('settings-panel');
const setHomeInput = document.getElementById('set-home');
const setEngineSel = document.getElementById('set-engine');
const setRestoreChk = document.getElementById('set-restore');
const setNewTabChk = document.getElementById('set-newtab');
const setClearHistoryBtn = document.getElementById('set-clear-history');
const setClearBookmarksBtn = document.getElementById('set-clear-bookmarks');
const setClearAllBtn = document.getElementById('set-clear-all');
const setDlDirLabel = document.getElementById('set-dl-dir');
const setDlChooseBtn = document.getElementById('set-dl-choose');
const setAskSaveChk = document.getElementById('set-ask-save');
const setFfmpegInput = document.getElementById('set-ffmpeg');
const setFfmpegStatusLabel = document.getElementById('set-ffmpeg-status');
const setFfmpegChooseBtn = document.getElementById('set-ffmpeg-choose');
const setBackupEnabledChk = document.getElementById('set-backup-enabled');
const setBackupIntervalSel = document.getElementById('set-backup-interval');
const setBackupDirLabel = document.getElementById('set-backup-dir');
const setBackupDirChooseBtn = document.getElementById('set-backup-dir-choose');
const setBackupNowBtn = document.getElementById('set-backup-now');
const setBackupRestoreBtn = document.getElementById('set-backup-restore');
const setBackupLastLabel = document.getElementById('set-backup-last');
const setSyncUrlInput = document.getElementById('set-sync-url');
const setSyncUserInput = document.getElementById('set-sync-user');
const setSyncPassInput = document.getElementById('set-sync-pass');
const setSyncEnabledChk = document.getElementById('set-sync-enabled');
const setSyncLastLabel = document.getElementById('set-sync-last');
const setSyncSaveBtn = document.getElementById('set-sync-save');
const setSyncNowBtn = document.getElementById('set-sync-now');
const videoDlBtn = document.getElementById('video-dl');
const savePageBtn = document.getElementById('save-page');
const savedPagesBtn = document.getElementById('saved-pages');
const savedPagesPanel = document.getElementById('saved-pages-panel');
const savedPagesList = document.getElementById('saved-pages-list');
const savedPagesRefreshBtn = document.getElementById('saved-pages-refresh');
const savedPagesDirBtn = document.getElementById('saved-pages-dir');
const savedPagesDirPath = document.getElementById('saved-pages-dirpath');
const docLibraryBtn = document.getElementById('doc-library');
const docLibraryPanel = document.getElementById('doc-library-panel');
const docLibraryList = document.getElementById('doc-library-list');
const docLibrarySaveCurrentBtn = document.getElementById('doc-library-save-current');
const docLibraryRefreshBtn = document.getElementById('doc-library-refresh');
const docLibraryDirBtn = document.getElementById('doc-library-dir');
const docLibraryDirPath = document.getElementById('doc-library-dirpath');
const textClipsBtn = document.getElementById('text-clips');
const textClipsPanel = document.getElementById('text-clips-panel');
const textClipsList = document.getElementById('text-clips-list');
const textClipsRefreshBtn = document.getElementById('text-clips-refresh');
const textClipsDirBtn = document.getElementById('text-clips-dir');
const textClipsDirPath = document.getElementById('text-clips-dirpath');
const textClipsDetail = document.getElementById('text-clips-detail');
const textClipsBackBtn = document.getElementById('text-clips-back');
const textClipsDetailTitle = document.getElementById('text-clips-detail-title');
const textClipsDetailMeta = document.getElementById('text-clips-detail-meta');
const textClipsDetailBody = document.getElementById('text-clips-detail-body');
const textClipsOpenSourceBtn = document.getElementById('text-clips-open-source');
const textClipsCopyBtn = document.getElementById('text-clips-copy');
const textClipsLocateBtn = document.getElementById('text-clips-locate');
const textClipsDeleteBtn = document.getElementById('text-clips-delete');
const eraserBtn = document.getElementById('eraser');
const setImportBookmarksBtn = document.getElementById('set-import-bookmarks');
const setExportBookmarksBtn = document.getElementById('set-export-bookmarks');
const impFileInput = document.getElementById('set-import-file');
const toastEl = document.getElementById('toast');
// 并排显示所有标签页（整窗平铺视图）
const tileBtn = document.getElementById('tile-tabs');
const tileView = document.getElementById('tile-view');
const tileDragShield = document.getElementById('tile-drag-shield');
// 收藏夹弹出层
const bmPopover = document.getElementById('bm-popover');
const bmCrumbs = document.getElementById('bm-crumbs');
const bmList = document.getElementById('bm-list');
const bmHeader = document.getElementById('bm-header');
const bmNewFolderBtn = document.getElementById('bm-new-folder');
const bmAddCurrentBtn = document.getElementById('bm-add-current');
const bmCloseBtn = document.getElementById('bm-popover-close');

const WEBVIEW_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// 默认收藏只放真实站点，不再带 example.com 这类占位条目。
const DEFAULT_BOOKMARKS = [
  { title: 'Bing', url: 'https://www.bing.com' },
  { title: 'GitHub', url: 'https://github.com' },
  { title: 'Electron', url: 'https://www.electronjs.org' }
];

// ---------- 用户数据文件存储（书签 / 历史 / 界面设置） ----------
// 正式窗口通过 preload 同步读写 userData 下的 JSON 文件；诊断窗口（未注册同步 IPC）
// 或文件通道不可用时退回 localStorage，保持功能可用。
// 首次从旧版本升级时自动迁移：读到文件为空 → 取 localStorage 旧值 → 写文件成功 → 删旧键。
function userStoreApi() {
  try { return window.electronAPI || null; } catch (_) { return null; }
}

function userStoreReadFile(name) {
  const api = userStoreApi();
  if (!api || typeof api.userStoreGetSync !== 'function') return null;
  try {
    const r = api.userStoreGetSync(name);
    if (r && r.ok) return r; // { ok, exists, data }
  } catch (_) { /* 文件通道不可用 */ }
  return null;
}

function userStoreWriteSync(name, data) {
  const api = userStoreApi();
  if (!api || typeof api.userStoreSetSync !== 'function') return false;
  try {
    const r = api.userStoreSetSync(name, data);
    return !!(r && r.ok);
  } catch (_) {
    return false;
  }
}

function userStoreRemoveSync(name) {
  const api = userStoreApi();
  if (!api || typeof api.userStoreRemoveSync !== 'function') return false;
  try {
    const r = api.userStoreRemoveSync(name);
    return !!(r && r.ok);
  } catch (_) {
    return false;
  }
}

function loadUserStoreMigrated(name, legacyKey) {
  const file = userStoreReadFile(name);
  if (file && file.exists && file.data != null) return file.data;
  let legacy = null;
  try {
    const raw = localStorage.getItem(legacyKey);
    if (raw) legacy = JSON.parse(raw);
  } catch (_) {
    legacy = null;
  }
  if (legacy != null) {
    // 迁移成功才删旧键；文件写入失败时保留旧数据，避免丢失
    if (userStoreWriteSync(name, legacy)) {
      try { localStorage.removeItem(legacyKey); } catch (_) { /* ignore */ }
    }
    return legacy;
  }
  return null;
}

function persistUserStore(name, legacyKey, data) {
  if (userStoreWriteSync(name, data)) {
    try { localStorage.removeItem(legacyKey); } catch (_) { /* ignore */ }
    return true;
  }
  // 降级：文件通道不可用时仍写 localStorage
  try { localStorage.setItem(legacyKey, JSON.stringify(data)); } catch (_) { /* ignore */ }
  return false;
}

function deleteUserStore(name, legacyKey) {
  userStoreRemoveSync(name);
  try { localStorage.removeItem(legacyKey); } catch (_) { /* ignore */ }
}

let tabSeq = 0;
let tabs = [];
let activeTabId = null;
let closedTabs = []; // 最近关闭的标签（用于 Ctrl+Shift+T 恢复）
// 并排显示（内容区平铺）状态：tileMode 表示当前处于平铺视图；tileWeights 是各列宽度权重（和为 1）。
// 进入/退出并排都只替换浏览器内容区，不改变窗口大小、不最大化/还原窗口。
// tileSet 为 null 表示平铺全部标签（默认，工具栏按钮左键）；为 Set<tabId> 表示只平铺勾选的标签
// （按钮右键弹出选择浮层，≥2 个才能开始）。并排中新建的标签会自动加入集合并成为一列。
let tileMode = false;
let tileWeights = [];
let tileSet = null;
let tileDragState = null;
let tileTransitioning = false; // 进出平铺时正在异步采集各页滚动位置，期间忽略重复切换
const TILE_DIVIDER_WIDTH = 8;
const TILE_MIN_PANE_WIDTH = 160;
const TILE_KEY_STEP = 24;
// 「去除粗体」是全局开关，对所有标签页（含后台标签、之后新建的标签）生效，
// 不再按标签各自保存状态；与透明模式一样持久化到 localStorage。
let deboldEnabled = false;
// 「黑白模式」同样是全局开关：给宿主侧所有 webview 加灰度滤镜，
// 新建标签自动继承，不需要逐页注入 CSS。
let grayscaleEnabled = false;
// 标签拖拽排序状态：未拖拽时为 null；拖拽中为
// {tab, el, ghost, indicator, refEl, startX, startY, lastX, lastY, grabDX, grabDY, edgeDir, raf}。
let tabDrag = null;
// 拖拽放下后短暂抑制 click：mouseup 落在同一标签上时浏览器仍会补发 click，
// 不抑制会误激活标签，落在 × 上甚至会误关闭。
let suppressTabClick = false;

// 常驻「新建标签页」按钮
const newTabBtn = document.createElement('button');
newTabBtn.className = 'tab new';
newTabBtn.textContent = '+';
newTabBtn.title = '新建标签页';
newTabBtn.addEventListener('click', () => createTab(homeUrl()));
tabBar.appendChild(newTabBtn);

/**
 * 标签栏/收藏夹栏溢出时，竖向滚轮映射为横向滚动（和 Chrome 标签栏一致）。
 * 两处容器都是 overflow-x: auto + no-drag，原生滚动条已可拖动；
 * 这里补滚轮是「不用精确抓滚动条」的快捷方式，触控板的横向手势仍交给原生。
 */
function wireHorizontalWheel(el) {
  if (!el || el.dataset.hWheelHooked) return;
  el.dataset.hWheelHooked = '1';
  el.addEventListener('wheel', (event) => {
    if (el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const before = el.scrollLeft;
    el.scrollLeft += event.deltaY;
    if (el.scrollLeft !== before) event.preventDefault();
  }, { passive: false });
}
wireHorizontalWheel(tabBar);
wireHorizontalWheel(document.getElementById('bookmarks-bar'));

// ---------- 工具函数 ----------
/**
 * 切换按钮里的图标 symbol。工具栏统一用 <svg class="icon"><use href="#i-xxx">，
 * 状态变化只换 href，不改按钮尺寸、线宽和着色规则（currentColor）。
 */
function setButtonIcon(el, symbol) {
  if (!el) return;
  el.innerHTML =
    '<svg class="icon" aria-hidden="true" focusable="false"><use href="#' +
    symbol +
    '"></use></svg>';
}

function isPdfViewerUrl(url) {
  const api = window.electronAPI;
  return !!(api && api.pdfIsViewUrl && api.pdfIsViewUrl(url));
}

/** 地址栏展示：本地 PDF 阅读器 URL 解码回 file:// 路径，其余原样。 */
function displayUrlOf(url) {
  const s = String(url || '');
  if (!isPdfViewerUrl(s)) return s;
  const api = window.electronAPI;
  const fileUrl = api && api.pdfFileUrlOf ? api.pdfFileUrlOf(s) : '';
  return fileUrl || s;
}

function normalizeUrl(input) {
  const url = (input || '').trim();
  if (!url) return '';
  if (/^(mb-view:\/\/|https?:\/\/|about:|file:|data:|mailto:)/i.test(url)) {
    // 地址栏粘贴 file://...pdf 时路由到自带阅读器（可用 MB_PDF_VIEWER=0 关闭）。
    if (/^file:\/\//i.test(url)) {
      const api = window.electronAPI;
      const p = api && api.pdfFilePathOf ? api.pdfFilePathOf(url) : '';
      if (p && api.buildPdfViewUrl) return api.buildPdfViewUrl(p);
    }
    return url;
  }
  if (url.includes('.') || url.includes(':') || url.includes('/')) return 'https://' + url;
  return searchUrl() + encodeURIComponent(url);
}

// 网页发起的非常规协议只能交给白名单内的系统处理器。
// 与 preload.js 的 EXTERNAL_URL_RE 保持一致：脏 URL 不跨进程传递，
// preload 侧再校验一次作为最后防线。
const EXTERNAL_URL_RE = /^(https?:\/\/|mailto:|tel:)/i;
function openExternalUrl(url) {
  if (typeof url !== 'string') return false;
  const target = url.trim();
  if (!EXTERNAL_URL_RE.test(target)) return false;
  if (window.electronAPI && window.electronAPI.openExternal) {
    window.electronAPI.openExternal(target);
  }
  return true;
}

function activeTab() {
  return tabs.find((t) => t.id === activeTabId) || null;
}

function activeWebview() {
  const t = activeTab();
  return t ? t.webview : null;
}

// 当前页面的真实地址：页面内链接在新标签/新窗口打开时，用它补 Referer。
// 优先问 guest（tab.url 在导航事件里更新，可能略滞后）。
function activePageUrl() {
  const wv = activeWebview();
  try {
    const u = wv && typeof wv.getURL === 'function' ? wv.getURL() : '';
    if (u && /^https?:/i.test(u)) return u;
  } catch (_) { /* ignore */ }
  const t = activeTab();
  return t && t.url && /^https?:/i.test(t.url) ? t.url : '';
}

function showFavicon(src) {
  if (!src) return hideFavicon();
  faviconEl.src = src;
  faviconEl.classList.add('show');
}

function hideFavicon() {
  faviconEl.classList.remove('show');
}

function updateLock(url) {
  const secure = /^https:/i.test(url);
  setButtonIcon(lockEl, secure ? 'i-lock' : 'i-unlock');
  lockEl.title = secure ? '安全连接 (HTTPS)' : '未加密连接';
}

// ---------- 加载状态兜底 ----------
// 现象：页面正文已完整渲染，但某个子资源请求被挂起（本机代理会「既不成功也不失败」），
// Chromium 的 did-stop-loading 因此永不触发，标签图标和工具栏一直转圈。
// 对策：主文档就绪后只给短宽限；另设硬超时兜底（防止 did-finish-load 也不来的情况）。
// 只清 UI 加载态，不调用 webview.stop() —— 页面内容已可用，后台请求挂着不影响阅读。
const LOADING_HARD_TIMEOUT_MS = 20000;
const LOADING_FINISH_GRACE_MS = 3000;

function clearLoadingTimer(tab) {
  if (tab._loadingTimer) {
    clearTimeout(tab._loadingTimer);
    tab._loadingTimer = null;
  }
}

function settleLoading(tab) {
  clearLoadingTimer(tab);
  if (!tab.loading) return;
  tab.loading = false;
  if (tab.id === activeTabId) {
    loadingBar.classList.remove('active');
    setButtonIcon(reloadBtn, 'i-reload');
  }
  updateTilePane(tab);
}

function scheduleLoadingSettle(tab, ms) {
  clearLoadingTimer(tab);
  tab._loadingTimer = setTimeout(() => settleLoading(tab), ms);
}

// ---------- 标签页管理 ----------
/**
 * 用指定 Referer 打开链接。
 *
 * 直接给 <webview> 设 src 时，首个请求由宿主页面（file:// 的 index.html）发起，
 * 不会带「用户点击的那个网页」的 Referer。微博转发里的「查看图片」指向
 * wx*.sinaimg.cn 的图片，该 CDN 对「像浏览器但没有 Referer」的请求直接返回
 * 403 Forbidden（nginx）；Edge 原生点击会带 Referer，所以正常。
 * 这里改走 loadURL({ httpReferrer })，把来源页补回去，最终 Referer 由 Chromium
 * 按默认策略（strict-origin-when-cross-origin）裁剪成来源站 origin。
 */
function loadUrlWithReferrer(webview, url, referrer) {
  const go = () => {
    try {
      const ret = webview.loadURL(url, { httpReferrer: referrer });
      if (ret && typeof ret.catch === 'function') ret.catch(() => { /* 失败会在 did-fail-load 体现 */ });
      return true;
    } catch (_) {
      return false;
    }
  };
  // 刚 append 的 webview guest 还没建好（同一 tick 内 loadURL 会抛
  // 「The WebView must be attached to the DOM and the dom-ready event emitted...」），
  // 正常情况下等 about:blank 的 dom-ready 再导航一次即可；
  // 万一 dom-ready 不来，2 秒后退回普通 src 导航，至少不会白屏（只是少了 Referer）。
  if (!go()) {
    let settled = false;
    const retry = () => {
      if (settled) return;
      settled = true;
      if (!go()) webview.src = url;
    };
    try { webview.addEventListener('dom-ready', retry, { once: true }); } catch (_) { retry(); }
    setTimeout(retry, 2000);
  }
}

function createTab(url, setActive = true, options = {}) {
  const id = ++tabSeq;
  const referrer = options && options.referrer ? String(options.referrer) : '';
  const tab = {
    id,
    url: url || homeUrl(),
    title: '新标签页',
    favicon: '',
    loading: false,
    zoomLevel: 0,
    fitWidth: false, // 是否处于「适应宽度」保持态（缩放随窗口宽度自动适配）
    webview: null
  };
  // 恢复「适应宽度」记忆：优先本次会话传入，其次按文档 URL 查设置。
  if (options && options.fitWidth) tab.fitWidth = true;
  else if (url && fitWidthKeyOf(url) && settings.fitWidthDocs && settings.fitWidthDocs[fitWidthKeyOf(url)]) {
    tab.fitWidth = true;
  }
  const webview = document.createElement('webview');
  webview.className = 'webview';
  webview.setAttribute('allowpopups', '');
  // 无痕窗口里的标签走内存分区：不落盘 cookie / localStorage / 缓存，关闭窗口即销毁。
  // 分区名必须与主进程 main.js 的 INCOGNITO_PARTITION 一致。
  if (window.electronAPI && window.electronAPI.isIncognito && window.electronAPI.isIncognito()) {
    webview.setAttribute('partition', 'mb-incognito');
  }
  // PDF 阅读器标签一律走「每标签一个」的内存分区（覆盖上面的无痕分区）。
  // 原因：Electron 的 setZoomLevel 落在分区的 HostZoomMap 里，按 host 记忆、
  // 持久分区还会落盘；所有 PDF 标签的 URL host 都是 'pdf'（mb-view://pdf/…），
  // 共享分区时任一标签的「适应宽度/手动缩放」会同步污染其它所有 PDF 标签
  // ——切标签时被 Chromium 突然改缩放、阅读器再拟合回来，就是用户看到的
  // 「反复变大变小」。独立分区彻底隔离（diag-pdf-zoom-isolation.js 实锤）。
  // 前缀 'mb-pdf-' 是主进程 will-attach-webview 注册 mb-view:// 协议处理器的依据。
  if (isPdfViewerUrl(url || '')) {
    webview.setAttribute('partition', 'mb-pdf-' + id);
  }
  if (window.electronAPI && window.electronAPI.getWebviewPreloadPath) {
    webview.setAttribute('preload', window.electronAPI.getWebviewPreloadPath());
  }
  webview.useragent = WEBVIEW_UA;
  // 要带 Referer 时先挂 about:blank 占位：webview 必须先附到 DOM 才能 loadURL。
  webview.src = referrer ? 'about:blank' : (url || homeUrl());
  container.appendChild(webview);
  tab.webview = webview;
  tabs.push(tab);
  if (referrer) loadUrlWithReferrer(webview, url, referrer);
  wireWebview(tab);
  // 全局去粗体已开启时，新建标签也要立即套用；否则新页面会保持粗体。
  if (deboldEnabled) applyPageDebold(webview, true);
  if (grayscaleEnabled) applyPageGrayscale(webview, true);
  renderTabElement(tab);
  // 并排视图期间新建的标签（含智能体 open_tab / 页面 window.open）也立刻成为一列；
  // 子集并排时同步加入选中集合（用户可在选择浮层里移除）。
  if (tileMode) {
    if (tileSet) tileSet.add(id);
    addTilePaneForTab(tab);
  }
  if (setActive) setActiveTab(id);
  else {
    updateTilePane(tab);
    saveTabs();
  }
  return tab;
}

function renderTabElement(tab) {
  let el = document.getElementById('tab-' + tab.id);
  if (!el) {
    el = document.createElement('button');
    el.id = 'tab-' + tab.id;
    el.className = 'tab';
    el.innerHTML =
      '<img class="tab-favicon" alt="" /><span class="tab-title"></span><span class="tab-close" title="关闭">×</span>';
    el.addEventListener('click', (e) => {
      // 拖拽排序刚放下时的 click 是 mouseup 的附带产物，忽略（见 suppressTabClick）
      if (suppressTabClick) return;
      if (e.target.classList.contains('tab-close')) closeTab(tab.id);
      else setActiveTab(tab.id);
    });
    tabBar.insertBefore(el, newTabBtn);
  }
  el.querySelector('.tab-title').textContent = tab.title || tab.url;
  const fav = el.querySelector('.tab-favicon');
  if (tab.favicon) {
    fav.src = tab.favicon;
    fav.style.display = 'inline-block';
  } else {
    fav.style.display = 'none';
  }
  // 平铺视图里每列有自己的一份标题/图标/地址栏/加载态，随标签状态一起刷新。
  updateTilePane(tab);
}

function setActiveTab(id) {
  // 目标 ID 不存在时回退到最后一个标签。绝不让 activeTabId 指向不存在的 ID：
  // 那样所有 webview 都不带 .active，内容区全白，且缩放/查找/关闭等快捷键全失效。
  if (!tabs.some((x) => x.id === id) && tabs.length) {
    id = tabs[tabs.length - 1].id;
  }
  activeTabId = id;
  tabs.forEach((t) => {
    const isActive = t.id === id;
    if (t.webview) t.webview.classList.toggle('active', isActive);
    const te = document.getElementById('tab-' + t.id);
    if (te) te.classList.toggle('active', isActive);
  });
  if (tileMode) updateTilePanesActiveState();
  // 切到另一篇文档/网页时，智能体侧栏的夜间跟随态要跟着当前阅读窗口走。
  syncSidebarDocDark();
  // 标签多到显示不全时，切到视野外的标签要自动滚动到可见位置（block:'nearest'
  // 避免连带滚动页面），否则用户看不到当前标签是哪一个。
  const activeEl = document.getElementById('tab-' + id);
  if (activeEl) activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  // 切换标签后角标要跟着换成新标签的嗅探数量
  if (typeof scheduleVideoBadgeRefresh === 'function') scheduleVideoBadgeRefresh();
  const t = activeTab();
  if (!t) return;
  urlInput.value = displayUrlOf(t.url);
  updateLock(t.url);
  document.title = (t.title && t.title !== '新标签页' ? t.title + ' - ' : '') + 'MiniBrowser';
  if (t.favicon) showFavicon(t.favicon);
  else hideFavicon();
  refreshBookmarkStar();
  updateZoomIndicator();
  updateDeboldButton();
  updateGrayscaleButton();
  updateNightModeButton();
  // 切标签后缩放菜单里的档位就不再对应当前标签了，直接收起。
  hideZoomMenu();
  // did-start/stop-loading 只更新活动标签的加载条，后台标签的状态变化不会反映到工具栏。
  // 切标签时必须按新标签的 loading 状态补齐，否则会显示上一个标签的转圈/✕。
  loadingBar.classList.toggle('active', !!t.loading);
  setButtonIcon(reloadBtn, t.loading ? 'i-stop' : 'i-reload');
  // 查找条开着时切标签：清空旧页计数并对新页重新查找，
  // 否则数字还是上一页的，而新页面没有任何高亮。
  if (findBar.classList.contains('hidden')) stopFindOn(t.webview);
  else runFind(true);
  // 擦除模式下切标签：把橡皮擦应用到新标签的页面，否则切过去就没反应
  if (eraserActive) applyEraser(t.webview, true);
  // 新增能力（整页翻译的场景限制）需要在切换标签时刷新按钮可用态。
  try {
    if (typeof window.__mbOnTabActivated === 'function') window.__mbOnTabActivated(t);
  } catch (_) { /* 新增能力的通知失败不影响标签切换 */ }
  saveTabs();
}

function closeTab(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const wasActive = id === activeTabId;
  const t = tabs[idx];
  clearLoadingTimer(t);
  if (t.url && t.url !== homeUrl()) {
    closedTabs.push({ url: t.url, title: t.title || t.url });
    if (closedTabs.length > 20) closedTabs.shift();
  }
  try {
    if (t._fitResizeObserver) t._fitResizeObserver.disconnect();
    clearTimeout(t._fitResizeTimer);
  } catch (_) { /* ignore */ }
  try {
    if (t.webview) t.webview.remove();
  } catch (_) {
    /* ignore */
  }
  if (tileMode) removeTilePaneForTab(id);
  tabs.splice(idx, 1);
  const te = document.getElementById('tab-' + id);
  if (te) te.remove();
  saveTabs();
  if (tabs.length === 0) {
    createTab(homeUrl());
    return;
  }
  if (wasActive) {
    const next = tabs[Math.min(idx, tabs.length - 1)];
    setActiveTab(next.id);
  }
}

function saveTabs() {
  if (!tabs.length) return;
  try {
    const payload = {
      tabs: tabs.map((t) => ({ url: t.url, title: t.title, favicon: t.favicon, fitWidth: !!t.fitWidth })),
      activeTabId,
      // ID 是自增的，关掉中间标签后会留空洞；恢复时重新编号无法对齐。
      // 存数组下标才可靠。activeTabId 仍保留，兼容旧数据与外部读取。
      activeIndex: tabs.findIndex((t) => t.id === activeTabId)
    };
    localStorage.setItem('mb_tabs', JSON.stringify(payload));
  } catch (_) {
    /* ignore */
  }
}

function restoreTabs() {
  try {
    const raw = localStorage.getItem('mb_tabs');
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (!data || !data.tabs || !data.tabs.length) return false;
    const rebuilt = data.tabs.map((t) => createTab(t.url, false, { fitWidth: !!t.fitWidth }));
    // 优先用下标定位；旧数据没有 activeIndex 时退回按 ID 找。
    let idx = typeof data.activeIndex === 'number' ? data.activeIndex : -1;
    if (idx < 0 || idx >= rebuilt.length) {
      idx = rebuilt.findIndex((t) => t.id === data.activeTabId);
    }
    const target = rebuilt[idx >= 0 ? idx : rebuilt.length - 1];
    if (target) setActiveTab(target.id);
    return true;
  } catch (_) {
    return false;
  }
}

// ---------- 标签拖拽排序 ----------
// 按住标签左键拖过阈值即可重排：原标签半透明留在原位，幽灵克隆跟随光标，
// 标签栏内用竖直指示线标出落点；松开后重排 tabs[] 数组并移动按钮 DOM 位置，
// 再 saveTabs() 持久化（webview 是 absolute 堆叠靠 .active 显隐，重排不需要动）。
// 用 mouse 事件而非 pointer/HTML5 DnD：Electron 的 webContents.sendInputEvent
// 只发鼠标事件（与侧边栏调宽同一约定）。
// 拖拽期间显示 #tab-drag-shield 全屏透明遮罩覆盖 webview，否则指针移入网页
// 区域后宿主页面收不到 mousemove/mouseup，拖拽会卡住（同 #sidebar-drag-shield 的理由）。
(function initTabDragReorder() {
  const TAB_DRAG_THRESHOLD = 5; // px：位移超过该值才算「开始拖拽」，否则视为普通点击
  const EDGE_ZONE = 20;         // px：光标距标签栏左右边缘多近时触发自动横向滚动
  const EDGE_STEP = 12;         // px：自动滚动每帧滚动量

  let pending = null;   // mousedown 已记录、尚未过阈值的状态：{el, tab, startX, startY}
  let moveHandler = null;
  let upHandler = null;
  let keyHandler = null;

  const shieldEl = document.getElementById('tab-drag-shield');

  // 栏内所有真实标签按钮（排除常驻「+」），按 DOM 顺序
  function tabEls() {
    return Array.from(tabBar.querySelectorAll('.tab')).filter((el) => !el.classList.contains('new'));
  }

  // 按光标 X 求「应插到哪个元素之前」：与其余标签（排除被拖拽者）的中点比较，
  // 越过最后一个则参照「+」按钮（即排到末尾）。返回的是 DOM 参照元素。
  function findRefEl(clientX) {
    const rect = tabBar.getBoundingClientRect();
    const x = clientX - rect.left + tabBar.scrollLeft;
    for (const el of tabEls()) {
      if (tabDrag && el === tabDrag.el) continue;
      if (x < el.offsetLeft + el.offsetWidth / 2) return el;
    }
    return newTabBtn;
  }

  function updateIndicator() {
    if (!tabDrag) return;
    const refEl = findRefEl(tabDrag.lastX);
    tabDrag.refEl = refEl;
    // 指示线是 .tab-bar（position:relative）的 absolute 子元素，
    // left 用参照元素的 offsetLeft（滚动内容坐标），横向滚动时自然跟随。
    tabDrag.indicator.style.left = (refEl.offsetLeft - 1) + 'px';
  }

  function updateGhost() {
    if (!tabDrag || !tabDrag.ghost) return;
    tabDrag.ghost.style.left = (tabDrag.lastX - tabDrag.grabDX) + 'px';
    tabDrag.ghost.style.top = (tabDrag.lastY - tabDrag.grabDY) + 'px';
  }

  function updateEdgeDir() {
    if (!tabDrag) return;
    const rect = tabBar.getBoundingClientRect();
    if (tabDrag.lastX < rect.left + EDGE_ZONE) tabDrag.edgeDir = -1;
    else if (tabDrag.lastX > rect.right - EDGE_ZONE) tabDrag.edgeDir = 1;
    else tabDrag.edgeDir = 0;
  }

  // 拖拽期间常驻的 rAF 循环：光标停在标签栏左右边缘不动时也能持续滚动，
  // 滚动后用最后的光标位置重算落点指示线。
  function autoScrollLoop() {
    if (!tabDrag) return;
    if (tabDrag.edgeDir) {
      tabBar.scrollLeft += tabDrag.edgeDir * EDGE_STEP;
      updateIndicator();
    }
    tabDrag.raf = requestAnimationFrame(autoScrollLoop);
  }

  function beginDrag() {
    const el = pending.el;
    const rect = el.getBoundingClientRect();
    tabDrag = {
      tab: pending.tab,
      el,
      startX: pending.startX,
      startY: pending.startY,
      lastX: pending.startX,
      lastY: pending.startY,
      grabDX: pending.startX - rect.left,
      grabDY: pending.startY - rect.top,
      edgeDir: 0,
      raf: 0,
      ghost: null,
      indicator: null,
      refEl: null
    };
    // 幽灵克隆：跟随光标，宽度固定为原标签宽度，避免拖拽途中文字/图标回流
    const ghost = el.cloneNode(true);
    ghost.removeAttribute('id'); // cloneNode 会连 id 一起复制，留着会造成重复 id
    ghost.classList.add('tab-drag-ghost');
    ghost.classList.remove('active');
    ghost.style.width = rect.width + 'px';
    document.body.appendChild(ghost);
    tabDrag.ghost = ghost;
    const indicator = document.createElement('div');
    indicator.className = 'tab-drop-indicator';
    tabBar.appendChild(indicator);
    tabDrag.indicator = indicator;
    el.classList.add('tab-dragging');
    document.body.classList.add('tab-dragging');
    updateGhost();
    updateEdgeDir();
    updateIndicator();
    tabDrag.raf = requestAnimationFrame(autoScrollLoop);
  }

  function cleanup() {
    if (!tabDrag) return;
    if (tabDrag.raf) cancelAnimationFrame(tabDrag.raf);
    if (tabDrag.ghost) tabDrag.ghost.remove();
    if (tabDrag.indicator) tabDrag.indicator.remove();
    tabDrag.el.classList.remove('tab-dragging');
    document.body.classList.remove('tab-dragging');
    tabDrag = null;
  }

  function detachListeners() {
    if (moveHandler) window.removeEventListener('mousemove', moveHandler);
    if (upHandler) window.removeEventListener('mouseup', upHandler);
    if (keyHandler) window.removeEventListener('keydown', keyHandler);
    moveHandler = null;
    upHandler = null;
    keyHandler = null;
  }

  // commit 为 true 且确实进入过拖拽才重排；阈值内的普通点击与取消什么都不做。
  function finish(commit) {
    if (tabDrag && commit) {
      // 只要真的进入过拖拽，放下后就抑制紧随的 click：即使落回原位（空操作），
      // 这也是一次拖拽手势而非点击，不应触发激活/关闭。
      suppressTabClick = true;
      setTimeout(() => { suppressTabClick = false; }, 0);
      const moved = tabDrag.tab;
      let refEl = tabDrag.refEl;
      if (!refEl || !refEl.isConnected) refEl = newTabBtn;
      // 参照元素在 tabs[] 中的下标即「新位置」；参照「+」按钮表示排到末尾。
      let tabIndex = refEl === newTabBtn
        ? tabs.length
        : tabs.findIndex((t) => 'tab-' + t.id === refEl.id);
      if (tabIndex < 0) tabIndex = tabs.length;
      const idxFrom = tabs.findIndex((t) => t.id === moved.id);
      // 落回原位（参照元素紧邻被拖标签之后）时是空操作，跳过重排与保存
      if (idxFrom >= 0 && tabIndex !== idxFrom && tabIndex !== idxFrom + 1) {
        // 参照元素原本排在被拖标签之后：移除被拖标签后其下标前移一位
        if (tabIndex > idxFrom) tabIndex -= 1;
        tabs.splice(idxFrom, 1);
        tabs.splice(tabIndex, 0, moved);
        // DOM 同步：插到参照元素之前（insertBefore 自动把按钮从原位置摘出）
        tabBar.insertBefore(tabDrag.el, refEl);
        saveTabs();
      }
    }
    cleanup();
    detachListeners();
    pending = null;
  }

  tabBar.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.altKey || tileMode || tabDrag || pending) return;
    // Alt+左键让路给已有的「拖动窗口」逻辑；平铺模式下标签栏本就隐藏，双保险
    const el = e.target.closest('.tab');
    if (!el || el.classList.contains('new') || !tabBar.contains(el)) return;
    const tab = tabs.find((t) => 'tab-' + t.id === el.id);
    if (!tab) return;
    // 阻止 favicon <img> 的原生拖图与文本选择；此后 click 是否激活/关闭仍由原生流程决定
    e.preventDefault();
    pending = { el, tab, startX: e.clientX, startY: e.clientY };
    moveHandler = (ev) => {
      if (pending && !tabDrag) {
        if (Math.abs(ev.clientX - pending.startX) < TAB_DRAG_THRESHOLD &&
            Math.abs(ev.clientY - pending.startY) < TAB_DRAG_THRESHOLD) return;
        beginDrag();
      }
      if (!tabDrag) return;
      ev.preventDefault();
      tabDrag.lastX = ev.clientX;
      tabDrag.lastY = ev.clientY;
      updateGhost();
      updateEdgeDir();
      updateIndicator();
    };
    upHandler = (ev) => {
      if (ev.button !== 0) return;
      finish(!!tabDrag);
    };
    keyHandler = (ev) => {
      if (ev.key === 'Escape') finish(false); // Esc 取消拖拽，不改顺序
    };
    window.addEventListener('mousemove', moveHandler);
    window.addEventListener('mouseup', upHandler);
    window.addEventListener('keydown', keyHandler);
  });

  // 兜底：拖拽中 mouseup 可能因指针离开窗口/窗口失焦而丢失，一旦漏掉，
  // 全屏透明遮罩会一直盖住页面导致点不动。丢失时取消拖拽（不提交重排，避免误排）。
  const abort = () => {
    if (tabDrag || pending) finish(false);
  };
  window.addEventListener('mouseleave', abort);
  window.addEventListener('blur', abort);
  if (shieldEl) shieldEl.addEventListener('mouseup', (e) => {
    if (e.button === 0) finish(!!tabDrag);
  });
})();

// ---------- 并排显示所有标签页（内容区平铺视图） ----------
// 设计要点：
// 1) 进入后 #tile-view 占据工具栏/收藏夹栏下方的浏览器内容区（不改变窗口大小，不最大化；
//    工具栏、收藏夹栏、侧边栏保持原样，只隐藏普通标签栏与网页容器），
//    每个当前标签页占一列，列内自带「标题栏 + 导航地址栏 + 原 webview」，整列高度 = 内容区高度；
// 2) webview 只是在宿主 DOM 里换父节点（普通容器 ↔ 列内 body），不会重建 guest，页面状态保留；
// 3) 列宽用 SplitViewCore 的权重计算，分隔线拖动只改相邻两列，窗口尺寸变化时按比例伸缩。

function updateTileButtonState() {
  if (!tileBtn) return;
  tileBtn.setAttribute('aria-pressed', tileMode ? 'true' : 'false');
  tileBtn.setAttribute('aria-label', tileMode ? '退出并排显示' : '并排显示所有标签页');
  tileBtn.title = tileMode
    ? '退出并排显示（右下角箭头：管理并排列）'
    : '并排显示所有标签页（拖动分隔线调整宽度；右下角箭头：选择要并排的标签页）';
  // 并排中只切换图标（三栏图标 ↔ 退出并排图标），不给按钮加高亮选中底色。
  // 右下角箭头里的 svg 不带 class 且排在主图标之后，这里的 querySelector 命中的永远是主图标。
  const use = tileBtn.querySelector('use');
  if (use) use.setAttribute('href', tileMode ? '#i-tile-exit' : '#i-tiles');
}

function tileAvailableWidth() {
  if (!tileView) return 0;
  const count = tileView.querySelectorAll('.tile-pane').length;
  return SplitViewCore.availableWidthFor(tileView.clientWidth, count, TILE_DIVIDER_WIDTH);
}

/** 把权重写到各列的 flex-grow 上；分隔线是固定宽度，因此列宽自动精确等于 可用宽度 × 权重。 */
function applyTileWeights() {
  if (!tileView) return;
  const panes = Array.from(tileView.querySelectorAll('.tile-pane'));
  if (!panes.length) {
    tileWeights = [];
    return;
  }
  if (tileWeights.length !== panes.length) tileWeights = SplitViewCore.equalWeights(panes.length);
  else tileWeights = SplitViewCore.normalizeWeights(tileWeights);
  panes.forEach((pane, i) => {
    pane.style.flexGrow = String(tileWeights[i]);
    pane.style.flexShrink = '1';
    pane.style.flexBasis = '0px';
  });
}

function updateTilePanesActiveState() {
  if (!tileView) return;
  tileView.querySelectorAll('.tile-pane').forEach((pane) => {
    pane.classList.toggle('active', Number(pane.dataset.tabId) === activeTabId);
  });
}

/** 刷新某一列自己的标题、图标、地址栏、安全锁与刷新/停止图标。 */
function updateTilePane(tab) {
  if (!tileMode || !tileView || !tab) return;
  const pane = tileView.querySelector('.tile-pane[data-tab-id="' + tab.id + '"]');
  if (!pane) return;

  const titleEl = pane.querySelector('.tile-pane-title');
  if (titleEl) {
    titleEl.textContent = tab.title || tab.url || '';
    titleEl.title = tab.title || tab.url || '';
  }

  const fav = pane.querySelector('.tile-pane-favicon');
  if (fav) {
    if (tab.favicon) {
      fav.src = tab.favicon;
      fav.style.display = 'inline-block';
    } else {
      fav.style.display = 'none';
      fav.removeAttribute('src');
    }
  }

  const urlBox = pane.querySelector('.tile-pane-url');
  if (urlBox && document.activeElement !== urlBox) {
    urlBox.value = displayUrlOf(tab.url || '');
  }

  const secure = /^https:/i.test(tab.url || '');
  const lock = pane.querySelector('.tile-pane-lock');
  if (lock) lock.title = secure ? '安全连接 (HTTPS)' : '未加密连接';
  const lockUse = pane.querySelector('.tile-pane-lock use');
  if (lockUse) lockUse.setAttribute('href', secure ? '#i-lock' : '#i-unlock');

  const reloadUse = pane.querySelector('.tile-reload use');
  if (reloadUse) reloadUse.setAttribute('href', tab.loading ? '#i-stop' : '#i-reload');

  pane.classList.toggle('active', tab.id === activeTabId);
}

/** 创建一条列间分隔线；leftIndex 表示其左侧列的序号（0 起）。 */
function createTileDivider(leftIndex) {
  const divider = document.createElement('div');
  divider.className = 'tile-divider';
  divider.setAttribute('role', 'separator');
  divider.setAttribute('aria-orientation', 'vertical');
  divider.setAttribute('aria-label', '调整两侧标签页宽度');
  divider.tabIndex = 0;
  divider.dataset.index = String(leftIndex);
  divider.title = '拖动调整两侧标签页宽度（双击平均分配，方向键微调）';

  divider.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    beginTileDrag(divider, e);
  });
  divider.addEventListener('dblclick', () => {
    if (!tileMode) return;
    tileWeights = SplitViewCore.equalWeights(tileWeights.length);
    applyTileWeights();
  });
  divider.addEventListener('keydown', (e) => {
    if (!tileMode) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const idx = parseInt(divider.dataset.index, 10);
    if (!Number.isFinite(idx)) return;
    const delta = e.key === 'ArrowRight' ? TILE_KEY_STEP : -TILE_KEY_STEP;
    tileWeights = SplitViewCore.resizePair(
      tileWeights,
      idx,
      delta,
      tileAvailableWidth(),
      TILE_MIN_PANE_WIDTH
    );
    applyTileWeights();
  });
  return divider;
}

function beginTileDrag(divider, e) {
  if (!tileMode || tileDragState) return;
  const idx = parseInt(divider.dataset.index, 10);
  if (!Number.isFinite(idx)) return;
  e.preventDefault();
  e.stopPropagation();
  tileDragState = {
    divider,
    idx,
    startX: e.clientX,
    startWeights: tileWeights.slice()
  };
  document.body.classList.add('tile-resizing');
  divider.classList.add('dragging');
}

function endTileDrag() {
  if (!tileDragState) return;
  const divider = tileDragState.divider;
  tileDragState = null;
  if (divider) divider.classList.remove('dragging');
  document.body.classList.remove('tile-resizing');
}

/** 创建一个整高列：顶部两行浏览器外壳 + 下方网页容器。 */
function createTilePane(tab) {
  const pane = document.createElement('section');
  pane.className = 'tile-pane';
  pane.dataset.tabId = String(tab.id);
  pane.innerHTML = [
    '<div class="tile-pane-chrome">',
    '  <div class="tile-pane-tabs">',
    '    <div class="tile-pane-tab">',
    '      <img class="tile-pane-favicon" alt="" />',
    '      <span class="tile-pane-title"></span>',
    '      <button type="button" class="tile-icon-btn tile-tab-close" title="关闭标签页 (Ctrl+W)" aria-label="关闭标签页"><svg class="icon" aria-hidden="true" focusable="false"><use href="#i-close"></use></svg></button>',
    '    </div>',
    '  </div>',
    '  <div class="tile-pane-toolbar">',
    '    <button type="button" class="tile-icon-btn tile-back" title="后退" aria-label="后退"><svg class="icon" aria-hidden="true" focusable="false"><use href="#i-back"></use></svg></button>',
    '    <button type="button" class="tile-icon-btn tile-forward" title="前进" aria-label="前进"><svg class="icon" aria-hidden="true" focusable="false"><use href="#i-forward"></use></svg></button>',
    '    <button type="button" class="tile-icon-btn tile-reload" title="刷新 / 停止" aria-label="刷新"><svg class="icon" aria-hidden="true" focusable="false"><use href="#i-reload"></use></svg></button>',
    '    <div class="tile-pane-urlbar">',
    '      <span class="tile-pane-lock" title=""><svg class="icon" aria-hidden="true" focusable="false"><use href="#i-lock"></use></svg></span>',
    '      <input class="tile-pane-url" type="text" placeholder="输入网址" spellcheck="false" autocomplete="off" />',
    '    </div>',
    '  </div>',
    '</div>',
    '<div class="tile-pane-body"></div>'
  ].join('');

  // 捕获阶段先把该列设为活动标签（快捷键 Ctrl+W / Ctrl+F 等随点击的列切换）。
  pane.addEventListener('mousedown', () => {
    if (tileMode && tab.id !== activeTabId) setActiveTab(tab.id);
  }, true);

  const backButton = pane.querySelector('.tile-back');
  const forwardButton = pane.querySelector('.tile-forward');
  const reloadButton = pane.querySelector('.tile-reload');
  const urlBox = pane.querySelector('.tile-pane-url');

  backButton.addEventListener('click', () => {
    try { if (tab.webview) tab.webview.goBack(); } catch (_) { /* ignore */ }
  });
  forwardButton.addEventListener('click', () => {
    try { if (tab.webview) tab.webview.goForward(); } catch (_) { /* ignore */ }
  });
  reloadButton.addEventListener('click', () => {
    if (!tab.webview) return;
    if (tab.loading) tab.webview.stop();
    else tab.webview.reload();
  });
  urlBox.addEventListener('focus', () => {
    try { urlBox.select(); } catch (_) { /* ignore */ }
  });
  urlBox.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const url = normalizeUrl(urlBox.value);
      if (!url) {
        urlBox.value = displayUrlOf(tab.url || '');
        return;
      }
      if (tab.webview) tab.webview.src = url;
      urlBox.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      urlBox.value = displayUrlOf(tab.url || '');
      urlBox.blur();
    }
  });

  pane.querySelector('.tile-tab-close').addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(tab.id);
  });
  return pane;
}

/** 新增一列（并排模式中新建标签时调用）：接在末尾，原有列按比例让出宽度。 */
function addTilePaneForTab(tab) {
  if (!tileMode || !tileView || !tab) return null;
  if (tileView.querySelector('.tile-pane[data-tab-id="' + tab.id + '"]')) return null;
  const existing = tileView.querySelectorAll('.tile-pane').length;
  if (tileWeights.length !== existing) tileWeights = SplitViewCore.equalWeights(existing);
  tileWeights = SplitViewCore.addPaneWeight(tileWeights);
  if (existing > 0) tileView.appendChild(createTileDivider(existing - 1));
  const pane = createTilePane(tab);
  tileView.appendChild(pane);
  if (tab.webview) pane.querySelector('.tile-pane-body').appendChild(tab.webview);
  applyTileWeights();
  updateTilePane(tab);
  return pane;
}

function reindexTileDividers() {
  if (!tileView) return;
  const panes = Array.from(tileView.querySelectorAll('.tile-pane'));
  panes.forEach((pane, i) => {
    if (i === 0) return;
    const divider = pane.previousElementSibling;
    if (divider && divider.classList && divider.classList.contains('tile-divider')) {
      divider.dataset.index = String(i - 1);
    }
  });
}

/** 移除某标签对应的列与相邻分隔线，剩余列重新归一化宽度。 */
function removeTilePaneForTab(tabId) {
  if (!tileMode || !tileView) return;
  if (tileDragState) endTileDrag();
  const panes = Array.from(tileView.querySelectorAll('.tile-pane'));
  const paneIndex = panes.findIndex((p) => Number(p.dataset.tabId) === Number(tabId));
  if (paneIndex < 0) return;
  if (tileWeights.length !== panes.length) tileWeights = SplitViewCore.equalWeights(panes.length);
  const pane = panes[paneIndex];
  if (panes.length > 1) {
    const divider = paneIndex > 0 ? pane.previousElementSibling : pane.nextElementSibling;
    if (divider && divider.classList && divider.classList.contains('tile-divider')) divider.remove();
  }
  pane.remove();
  tileWeights = SplitViewCore.removePaneWeight(tileWeights, paneIndex);
  reindexTileDividers();
  applyTileWeights();
  // 子集并排：同步选中集合；一列都不剩（平铺的标签都被关完）时自动退出并排。
  // exitTileMode 内部有 isConnected 防护，不会把刚移除的 webview 塞回普通容器。
  if (tileSet) tileSet.delete(Number(tabId));
  if (!tileView.querySelector('.tile-pane')) exitTileMode();
}

/**
 * 在搬移 webview 之前异步采集所有标签页的滚动位置。
 * webview 换父节点时 Chromium 会重置 guest 的滚动位置（页面 DOM 不丢、不重载，
 * 但元素上临时打的 data 标记会丢），所以采集时记录「结构路径 + id」而不是标记：
 * 很多站点的滚动发生在内部容器（overflow 容器）而不是 window 上，window.scrollY 恒为 0，
 * 只记 window 会漏掉这类页面——内部容器也一并记录，恢复时按路径重新查找元素写回。
 */
const TILE_SCROLL_CAPTURE_JS = '(function(){' +
  'function cssPath(el){' +
  'var parts=[];var node=el;' +
  'while(node&&node.nodeType===1&&node!==document.documentElement){' +
  'var sel=String(node.nodeName).toLowerCase();' +
  'var parent=node.parentNode;' +
  'if(parent&&parent.children){' +
  'var idx=Array.prototype.indexOf.call(parent.children,node)+1;' +
  'sel+=":nth-child("+idx+")";' +
  '}' +
  'parts.unshift(sel);node=parent;' +
  '}' +
  'return parts.join(">");' +
  '}' +
  'try{' +
  'var win={x:Math.round(window.scrollX||0),y:Math.round(window.scrollY||0)};' +
  'var els=[];' +
  'var all=document.querySelectorAll("*");' +
  'for(var i=0;i<all.length&&els.length<32;i++){' +
  'var el=all[i];' +
  'if(!el||el===document.documentElement||el===document.body)continue;' +
  'var sx=el.scrollLeft||0,sy=el.scrollTop||0;' +
  'if(sx<=0&&sy<=0)continue;' +
  'if(el.scrollHeight<=el.clientHeight+1&&el.scrollWidth<=el.clientWidth+1)continue;' +
  'els.push({id:el.id?String(el.id).slice(0,120):"",path:cssPath(el),x:Math.round(sx),y:Math.round(sy)});' +
  '}' +
  'return{win:win,els:els};' +
  '}catch(_){return{win:{x:0,y:0},els:[]};}' +
  '})()';

async function captureTileScrolls() {
  const saved = new Map();
  await Promise.all(tabs.map(async (tab) => {
    if (!tab.webview) return;
    let timer = null;
    try {
      // 单个页面卡顿/正在导航时 executeJavaScript 可能长时间不返回，
      // 最多等 300ms 就放弃该页，不能让进出平铺被某一个 guest 卡死。
      const pos = await Promise.race([
        tab.webview.executeJavaScript(TILE_SCROLL_CAPTURE_JS),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 300); })
      ]);
      const hasWin = pos && pos.win && (pos.win.x || pos.win.y);
      const hasEls = pos && Array.isArray(pos.els) && pos.els.length > 0;
      if (hasWin || hasEls) {
        saved.set(tab.id, {
          win: pos.win || { x: 0, y: 0 },
          els: hasEls ? pos.els : []
        });
      }
    } catch (_) {
      /* 页面尚未就绪或正在导航：没有可恢复的滚动位置 */
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
  return saved;
}

/**
 * 等新布局（列宽 / 最大化 / 普通容器）生效后，把搬移前记下的滚动位置写回各页。
 * Chromium 重置 guest 滚动的时机并不固定（重建合成器视图、延迟布局都可能推迟它），
 * 双 rAF 只写回两次会被「来得更晚的重置」覆盖——所以除前两次 rAF 外，
 * 再按 150/400/800/1300ms 节奏补写几轮（幂等的 scrollTo，重置多少次就盖回来多少次）。
 * 内部容器按「id 优先、结构路径兜底」重新查找（换父后元素上的临时标记会丢，不能靠标记）。
 */
function restoreTileScrolls(saved, expectedTileMode) {
  if (!saved || !saved.size) return;
  const buildJs = (pos) => {
    let js = '(function(){try{';
    js += 'window.scrollTo(' + Math.round(pos.win.x) + ',' + Math.round(pos.win.y) + ');';
    if (pos.els && pos.els.length) {
      js += 'var ents=' + JSON.stringify(pos.els) + ';';
      js += 'for(var k=0;k<ents.length;k++){';
      js += 'var el=ents[k].id?document.getElementById(ents[k].id):null;';
      js += 'if(!el){try{el=document.querySelector(ents[k].path);}catch(_){el=null;}}';
      js += 'if(el){try{el.scrollLeft=ents[k].x;el.scrollTop=ents[k].y;}catch(_){}}';
      js += '}';
    }
    js += '}catch(_){}})()';
    return js;
  };
  const runAt = (delay, viaRaf) => {
    const fire = () => {
      if (tileMode !== expectedTileMode) return;
      saved.forEach((pos, id) => {
        const tab = tabs.find((t) => t.id === id);
        if (!tab || !tab.webview) return;
        try {
          const p = tab.webview.executeJavaScript(buildJs(pos));
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (_) {
          /* ignore */
        }
      });
    };
    if (viaRaf) requestAnimationFrame(fire);
    else setTimeout(fire, delay);
  };
  runAt(0, true);
  runAt(0, true);
  runAt(150, false);
  runAt(400, false);
  runAt(800, false);
  runAt(1300, false);
}

/**
 * 平铺视图要显示的标签列表：有选中集合（≥2 个有效标签）时取集合，否则全部标签。
 * 集合里已关闭/失效的 id 会被过滤；过滤后不足 2 个时回落为全部，避免出现单列「并排」。
 */
function tileTabList() {
  if (tileSet && tileSet.size >= 2) {
    const list = tabs.filter((t) => tileSet.has(t.id));
    if (list.length >= 2) return list;
  }
  return tabs.slice();
}

async function enterTileMode(selection) {
  if (tileMode || tileTransitioning || !tileView) return;
  if (!tabs.length) createTab(homeUrl());
  endTileDrag();
  if (typeof hideContextMenu === 'function') hideContextMenu();
  if (typeof hideZoomMenu === 'function') hideZoomMenu();
  if (typeof closeBookmarksPopover === 'function') closeBookmarksPopover();
  if (typeof closePanelsOnOutsideClick === 'function') closePanelsOnOutsideClick();
  if (findBar && !findBar.classList.contains('hidden') && typeof closeFindBar === 'function') closeFindBar();

  // 记录本次平铺的标签集合：外部传入选择（Set/Array，≥2 个有效 id）时只平铺这些，否则全部。
  if (selection) {
    const ids = Array.from(selection).filter((id) => tabs.some((t) => t.id === id));
    tileSet = ids.length >= 2 ? new Set(ids) : null;
  } else {
    tileSet = null;
  }
  const list = tileTabList();

  tileTransitioning = true;
  let savedScrolls = new Map();
  try {
    savedScrolls = await captureTileScrolls();
  } finally {
    tileTransitioning = false;
  }
  if (tileMode) return;

  tileMode = true;
  // 先显示平铺覆盖层并搬移 webview，最后才隐藏普通浏览区：
  // 避免 webview 经历额外的 display:none；滚动位置由 restoreTileScrolls 写回。
  tileView.classList.add('tile-visible');
  tileView.innerHTML = '';
  tileWeights = SplitViewCore.equalWeights(list.length);
  list.forEach((tab, i) => {
    if (i > 0) tileView.appendChild(createTileDivider(i - 1));
    const pane = createTilePane(tab);
    tileView.appendChild(pane);
    if (tab.webview) pane.querySelector('.tile-pane-body').appendChild(tab.webview);
  });
  applyTileWeights();
  document.body.classList.add('tile-mode');
  updateTileButtonState();
  list.forEach(updateTilePane);
  updateTilePanesActiveState();
  restoreTileScrolls(savedScrolls, true);
}

async function exitTileMode() {
  if (!tileMode || tileTransitioning) return;
  endTileDrag();

  tileTransitioning = true;
  let savedScrolls = new Map();
  try {
    savedScrolls = await captureTileScrolls();
  } finally {
    tileTransitioning = false;
  }
  if (!tileMode) return;

  tileMode = false;
  tileSet = null;
  const active = tabs.find((t) => t.id === activeTabId) || tabs[tabs.length - 1] || null;
  // 退出顺序与进入相反：先恢复普通浏览区（此时平铺覆盖层仍显示着，避免列内 webview 被隐藏），
  // 标记活动标签后优先把活动 webview 放回可见的普通容器，最后撤掉覆盖层并清空列。
  // isConnected 防护：子集并排中关掉最后一列时会从这里自动退出，此时被关标签的
  // webview 已从 DOM 移除（parentNode 为 null），不能再被 appendChild 塞回普通容器。
  document.body.classList.remove('tile-mode', 'tile-resizing');
  if (active) setActiveTab(active.id);
  if (active && active.webview && active.webview.isConnected && active.webview.parentNode !== container) {
    try { container.appendChild(active.webview); } catch (_) { /* ignore */ }
  }
  tabs.forEach((tab) => {
    if (tab.webview && tab.webview.isConnected && tab.webview.parentNode !== container) {
      try { container.appendChild(tab.webview); } catch (_) { /* ignore */ }
    }
  });
  if (tileView) {
    tileView.classList.remove('tile-visible');
    tileView.innerHTML = '';
  }
  tileWeights = [];
  updateTileButtonState();
  restoreTileScrolls(savedScrolls, false);
}

function toggleTileMode() {
  if (tileMode) exitTileMode();
  else enterTileMode();
}

// ---------- 并排按钮右下角的「选择标签页」箭头 ----------
// 按钮主体左键 = 并排全部；右下角箭头 = 只弹「选择并排标签页」浮层，绝不进并排。
// 纯 JS 注入 + 内联样式（不碰 index.html/styles.css），chevron 复用现有 #i-chevron-down 图标。
// 箭头在 tileBtn 内，而 tileBtn 已注册为浮层 trigger：浮层开启时点箭头不算「外部点击」，
// mbFloatPanels 不会替我们收起，所以这里自己 toggle 开/关。
// 注意：本段必须位于下方 if (tileBtn) 绑定块之前——TILE_ARROW_ID 是 const，
// 绑定块里的 ensureTilePickerArrow() 调用若先于声明执行会撞 TDZ。
const TILE_ARROW_ID = 'mb-tile-picker-arrow';
function ensureTilePickerArrow() {
  if (!tileBtn) return null;
  let arrow = document.getElementById(TILE_ARROW_ID);
  if (arrow && arrow.parentNode === tileBtn) return arrow;
  if (arrow && arrow.parentNode) arrow.parentNode.removeChild(arrow);
  // 按钮本身是静态定位，箭头要绝对定位在右下角；内联设置避免动 styles.css。
  tileBtn.style.position = 'relative';
  arrow = document.createElement('span');
  arrow.id = TILE_ARROW_ID;
  arrow.setAttribute('role', 'button');
  arrow.setAttribute('aria-label', '选择并排标签页');
  arrow.title = '选择并排标签页（勾选 ≥2 个可只并排所选）';
  arrow.style.cssText =
    'position:absolute;right:1px;bottom:1px;width:13px;height:13px;' +
    'display:flex;align-items:center;justify-content:center;border-radius:4px;' +
    'cursor:pointer;color:var(--toolbar-fg,#5f6b7a);opacity:.75;';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.style.cssText = 'width:10px;height:10px;pointer-events:none;display:block;';
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-chevron-down');
  svg.appendChild(use);
  arrow.appendChild(svg);
  arrow.addEventListener('mouseenter', () => {
    arrow.style.opacity = '1';
    arrow.style.background = 'var(--toolbar-hover,rgba(0,0,0,.08))';
  });
  arrow.addEventListener('mouseleave', () => {
    arrow.style.opacity = '.75';
    arrow.style.background = 'transparent';
  });
  arrow.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation(); // 别让事件冒到按钮主体触发「并排全部」
    if (tilePickerEl && tilePickerEl.style.display !== 'none') closeTilePicker();
    else openTilePicker();
  });
  tileBtn.appendChild(arrow);
  return arrow;
}

if (tileBtn) {
  ensureTilePickerArrow();
  updateTileButtonState(); // 启动时同步一次 title/aria：提示右下角箭头的存在（默认只在切换并排时才会刷新）
  tileBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleTileMode();
  });
  // 右键：弹出「选择并排标签页」浮层（普通模式选标签进入并排；并排中实时增删列）。
  // 保留为兼容路径：右下角箭头是主要入口，右键行为不变。
  tileBtn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openTilePicker();
  });
}

// ---------- 「选择并排标签页」浮层 ----------
// 按钮左键 = 并排全部（原行为不变）；右键 = 本浮层，可只并排勾选的标签（≥2 个）。
// 并排中再开浮层可实时增删列（走现成的 addTilePaneForTab / removeTilePaneForTab）。
// 纯 JS 动态创建 + 内联样式（引用外壳主题变量，自动跟随深浅色），不依赖 index.html/styles.css。
const TILE_PICKER_ID = 'mb-tile-picker';
let tilePickerEl = null;
let tilePickerChecked = new Set();

function tilePickerEnsure() {
  if (tilePickerEl) return tilePickerEl;
  const el = document.createElement('div');
  el.id = TILE_PICKER_ID;
  el.style.cssText =
    'position:fixed;display:none;flex-direction:column;gap:8px;' +
    'background:var(--surface-bg,#fff);color:var(--fg-app,#1f2933);' +
    'border:1px solid var(--surface-border,#d2dce6);border-radius:10px;' +
    'box-shadow:0 8px 24px var(--surface-shadow,rgba(0,0,0,.2));' +
    'padding:10px;z-index:120000;width:300px;max-width:calc(100vw - 24px);' +
    'font-size:13px;line-height:1.4;';
  document.body.appendChild(el);
  tilePickerEl = el;
  if (window.mbFloatPanels) {
    window.mbFloatPanels.register(TILE_PICKER_ID, {
      close: closeTilePicker,
      getPanel: () => tilePickerEl,
      getTriggers: () => (tileBtn ? [tileBtn, tilePickerEl] : [tilePickerEl]),
      isOpen: () => !!tilePickerEl && tilePickerEl.style.display !== 'none'
    });
  }
  return el;
}

function closeTilePicker() {
  if (tilePickerEl) tilePickerEl.style.display = 'none';
}

function tilePickerRender() {
  const el = tilePickerEl;
  if (!el) return;
  el.textContent = '';

  const title = document.createElement('div');
  title.textContent = tileMode ? '并排列管理（勾选实时增删列）' : '选择要并排显示的标签页';
  title.style.cssText = 'font-weight:600;flex:none;';
  el.appendChild(title);

  // 操作行：全选 / 清空 /（仅普通模式）直接并排全部。
  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:6px;flex:none;';
  const mkAction = (label, handler) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText =
      'flex:1;padding:4px 0;border:1px solid var(--surface-border,#d2dce6);' +
      'background:transparent;color:var(--fg-app,#1f2933);border-radius:6px;' +
      'cursor:pointer;font-size:12px;';
    b.addEventListener('click', handler);
    actions.appendChild(b);
  };
  mkAction('全选', () => { tilePickerChecked = new Set(tabs.map((t) => t.id)); tilePickerRender(); });
  mkAction('清空', () => { tilePickerChecked = new Set(); tilePickerRender(); });
  if (!tileMode) mkAction('并排全部', () => { closeTilePicker(); enterTileMode(); });
  el.appendChild(actions);

  // 标签列表（可滚动；活动标签高亮加粗）。
  const list = document.createElement('div');
  list.style.cssText =
    'overflow-y:auto;min-height:40px;max-height:280px;' +
    'border:1px solid var(--surface-border,#d2dce6);border-radius:8px;flex:none;';
  if (!tabs.length) {
    const empty = document.createElement('div');
    empty.textContent = '没有可选择的标签页';
    empty.style.cssText = 'padding:10px;color:var(--fg-muted,#9aa5b1);text-align:center;';
    list.appendChild(empty);
  }
  tabs.forEach((tab) => {
    const checked = tilePickerChecked.has(tab.id);
    const isActive = tab.id === activeTabId;
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;cursor:pointer;';
    const hoverBg = 'var(--toolbar-hover, rgba(15,23,42,.08))';
    const baseBg = isActive ? 'var(--toolbar-active, rgba(15,23,42,.16))' : 'transparent';
    row.style.background = baseBg;
    row.addEventListener('mouseenter', () => { row.style.background = hoverBg; });
    row.addEventListener('mouseleave', () => { row.style.background = baseBg; });

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.style.cssText = 'flex:none;accent-color:var(--accent,#2f80ed);';
    cb.addEventListener('change', () => {
      if (cb.checked) tilePickerChecked.add(tab.id);
      else tilePickerChecked.delete(tab.id);
      renderFooter();
    });

    const fav = document.createElement('img');
    fav.style.cssText = 'width:16px;height:16px;flex:none;object-fit:contain;';
    if (tab.favicon) fav.src = tab.favicon;
    fav.addEventListener('error', () => { fav.style.visibility = 'hidden'; });

    const name = document.createElement('span');
    name.textContent = tab.title || tab.url || '新标签页';
    name.title = tab.url || '';
    name.style.cssText =
      'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' +
      (isActive ? 'font-weight:600;' : '');

    row.appendChild(cb);
    row.appendChild(fav);
    row.appendChild(name);
    row.addEventListener('click', () => {
      cb.checked = !cb.checked;
      cb.dispatchEvent(new Event('change'));
    });
    list.appendChild(row);
  });
  el.appendChild(list);

  // 底部：提示 + 主操作按钮（<2 个时禁用）。
  const footer = document.createElement('div');
  footer.style.cssText = 'display:flex;gap:6px;flex:none;align-items:center;';
  const hint = document.createElement('span');
  hint.style.cssText = 'flex:1;color:var(--fg-muted,#9aa5b1);font-size:12px;';
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.style.cssText =
    'padding:6px 14px;border:none;border-radius:6px;' +
    'background:var(--accent,#2f80ed);color:#fff;font-size:13px;font-weight:600;';
  apply.addEventListener('click', tilePickerApply);
  footer.appendChild(hint);
  footer.appendChild(apply);
  el.appendChild(footer);

  function renderFooter() {
    const n = tilePickerChecked.size;
    const valid = n >= 2;
    hint.textContent = valid ? '已选 ' + n + ' 个标签页' : '至少选择 2 个标签页';
    apply.textContent = tileMode ? '应用（平铺 ' + n + ' 列）' : '并排显示选中的 ' + n + ' 个标签页';
    apply.disabled = !valid;
    apply.style.opacity = valid ? '1' : '0.5';
    apply.style.cursor = valid ? 'pointer' : 'not-allowed';
  }
  renderFooter();
}

function openTilePicker() {
  if (!tileBtn) return;
  const el = tilePickerEnsure();
  // 初始勾选：普通模式默认只勾当前活动标签；并排中回显当前平铺集合。
  tilePickerChecked = new Set(
    tileMode ? (tileSet ? Array.from(tileSet) : tabs.map((t) => t.id)) : [activeTabId]
  );
  tilePickerRender();
  el.style.display = 'flex';
  // 贴按钮下方定位；工具栏会换行，用按钮实际几何而不是固定 top，放不下时翻到按钮上方。
  const r = tileBtn.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  el.style.left = Math.round(Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8)) + 'px';
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
  el.style.top = Math.round(top) + 'px';
  if (window.mbFloatPanels) window.mbFloatPanels.open(TILE_PICKER_ID);
}

function tilePickerApply() {
  if (tilePickerChecked.size < 2) return;
  const target = new Set(tilePickerChecked);
  if (!tileMode) {
    closeTilePicker();
    enterTileMode(target);
    return;
  }
  // 并排中应用：先加列后删列（删空会触发自动退出，先加可保证删完仍有 ≥2 列）。
  const tiled = new Set(
    Array.from(tileView.querySelectorAll('.tile-pane')).map((p) => Number(p.dataset.tabId))
  );
  target.forEach((id) => {
    if (!tiled.has(id)) {
      const tab = tabs.find((t) => t.id === id);
      if (tab) addTilePaneForTab(tab);
    }
  });
  tiled.forEach((id) => {
    if (!target.has(id)) {
      removeTilePaneForTab(id);
      // 摘列会把 webview 从 DOM 一并带走；标签还在，得放回普通容器（隐藏），否则 webview 脱离文档。
      const tab = tabs.find((t) => t.id === id);
      if (tab && tab.webview && !tab.webview.isConnected) {
        try { container.appendChild(tab.webview); } catch (_) { /* ignore */ }
      }
    }
  });
  tileSet = target.size >= tabs.length ? null : target;
  updateTilePanesActiveState();
  closeTilePicker();
}

// 拖拽分隔线：mousemove/mouseup 挂在 window 上，配合全窗遮罩，指针移进 webview 也不会中断拖动。
window.addEventListener('mousemove', (e) => {
  if (!tileDragState) return;
  e.preventDefault();
  const delta = e.clientX - tileDragState.startX;
  tileWeights = SplitViewCore.resizePair(
    tileDragState.startWeights,
    tileDragState.idx,
    delta,
    tileAvailableWidth(),
    TILE_MIN_PANE_WIDTH
  );
  applyTileWeights();
});
window.addEventListener('mouseup', endTileDrag);
window.addEventListener('blur', endTileDrag);
// 指针移出窗口松开时 mouseup 可能丢失：拖拽遮罩（.tile-drag-shield）会残留盖住整窗，
// 连智能体输入框都点不进。与侧边栏调宽一致，mouseleave/页面隐藏也收尾。
window.addEventListener('mouseleave', endTileDrag);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) endTileDrag();
});
if (tileDragShield) tileDragShield.addEventListener('mouseup', endTileDrag);

// 窗口缩放（或侧边栏宽度变化改变内容区）时重新钳制最小列宽，防止之前拖窄的列被压扁。
window.addEventListener('resize', () => {
  if (!tileMode) return;
  const avail = tileAvailableWidth();
  if (!(avail > 0)) return;
  tileWeights = SplitViewCore.clampWeights(tileWeights, avail, TILE_MIN_PANE_WIDTH);
  applyTileWeights();
});

// 异步视频菜单的代次：showVideoContextMenu 里 await 嗅探结果期间，
// 用户可能点了页面（hideContextMenu）或又右键了别处，旧结果必须作废，
// 否则会出现「点了页面菜单又冒出来」/后一次右键被前一次结果覆盖。
let videoMenuSeq = 0;

function hideContextMenu() {
  videoMenuSeq++;
  contextMenu.classList.add('hidden');
}

/**
 * 把浮层菜单定位到锚点附近，并**保证完整可见**。
 *
 * 【为什么要实测尺寸，而不是用写死的估算值】
 * 旧实现是「窗口高 - 写死的估算高度」来夹取 top：
 *   const maxY = Math.max(0, window.innerHeight - 240);
 * 菜单项会随功能增减，实际高度经常超过这个估算值，
 * 底部就被窗口边缘截断 —— 表现为「右键位置靠近下方时菜单显示不全」。
 * （截图里的通用菜单有 11 项 + 3 个分隔线，实测约 310px，远超 240 的估算。）
 *
 * 【现在的行为与 Chrome 一致】
 *   1. 先显示再测量实际尺寸（隐藏时 getBoundingClientRect 全是 0）；
 *   2. 下方放不下就**向上弹**（底边对齐锚点）；
 *   3. 上方也放不下（菜单比视口还高）就贴顶，并限制最大高度 + 允许滚动；
 *   4. 水平方向同理：右侧放不下就翻到左侧。
 *
 * @param {HTMLElement} el 菜单元素
 * @param {number} x 锚点横坐标（宿主视口坐标）
 * @param {number} y 锚点纵坐标
 * @param {object} [opts]
 * @param {'point'|'below'} [opts.mode]
 *   'point'（默认）：以锚点为菜单左上角，Chrome 风格的右键菜单；
 *   'below'：显示在锚点**下方**（用于锚定到某个按钮的菜单），
 *            下方放不下时翻到锚点上方。
 * @param {number} [opts.anchorTop] 'below' 模式下锚点矩形的上沿（用于向上翻转）
 */
/**
 * 顶部外壳（工具栏 / 书签栏 / 标签栏）中仍可见部分的下沿。
 * 这些区域是 -webkit-app-region: drag，浮层压在上面时物理点击可能拖窗口。
 * 无框模式下它们被隐藏，返回 0。
 */
function getVisibleShellBottom() {
  let bottom = 0;
  ['.toolbar', '#bookmarks-bar', '#tab-bar'].forEach((sel) => {
    const el = document.querySelector(sel);
    if (!el) return;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return;
    bottom = Math.max(bottom, el.getBoundingClientRect().bottom);
  });
  return bottom;
}

/**
 * guest（webview）坐标 → 宿主窗口坐标。
 *
 * guest 上报的是**页面 CSS 像素**；宿主用 webview.setZoomLevel() 放大页面后，
 * guest 的 1 CSS px 在宿主上占 zoom 倍的像素 —— 直接相加会让浮层整体偏到
 * 左上角（PDF 阅读器 215% 时，右键菜单位置差出几百像素）。
 * 换算细节见 guest-coords.js：宿主 px = guest px × (guestDpr ÷ hostDpr)。
 *
 * guest-coords.js 由 preload 注入；诊断窗口等没有它时退化成旧行为（按 1:1）。
 */
function guestPointToHost(wv, x, y, guestDpr) {
  const gc = window.MbGuestCoords;
  if (gc && typeof gc.toHost === 'function') return gc.toHost(wv, x, y, guestDpr);
  let rect = { left: 0, top: 0 };
  try {
    if (wv && typeof wv.getBoundingClientRect === 'function') rect = wv.getBoundingClientRect() || rect;
  } catch (_) { /* ignore */ }
  return { x: (rect.left || 0) + (Number(x) || 0), y: (rect.top || 0) + (Number(y) || 0) };
}

function positionContextMenu(el, x, y, opts) {
  const o = opts || {};
  const margin = 6;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // 先显示才量得到实际尺寸；量之前清掉上一次的 max-height/overflow，
  // 否则「上次被限高」的菜单这次会按限高后的尺寸定位。
  el.style.maxHeight = '';
  el.style.overflowY = '';
  el.classList.remove('hidden');
  el.style.left = '0px';
  el.style.top = '0px';

  const rect = el.getBoundingClientRect();
  const w = rect.width;
  const h = rect.height;

  // ---- 水平 ----
  let left = x;
  if (left + w + margin > vw) left = x - w; // 右侧放不下 → 翻到左侧
  if (left < margin) left = margin; // 翻到左侧还越界 → 贴左
  if (left + w + margin > vw) left = Math.max(margin, vw - w - margin); // 兜底贴右

  // ---- 垂直 ----
  let top;
  if (o.mode === 'below') {
    top = y; // y 是锚点矩形的下沿
    if (top + h + margin > vh) {
      // 下方放不下 → 翻到锚点上方
      top = (typeof o.anchorTop === 'number' ? o.anchorTop : y) - h;
    }
  } else {
    top = y; // y 是点击点
    if (top + h + margin > vh) top = y - h; // 下方放不下 → 向上弹
  }
  if (top < margin) top = margin; // 上方也放不下 → 贴顶

  // 避开顶部拖拽区：右键点靠近窗口上沿时，菜单会盖在工具栏/标签栏上。
  // 截图实测：只有落在那一块上的菜单项点不动，其它项正常 —— 是位置问题，
  // 不是菜单项的事件绑定问题。整体推到外壳下方即可彻底避开。
  const shellBottom = getVisibleShellBottom();
  if (top < shellBottom + margin) top = shellBottom + margin;

  // ---- 兜底：菜单仍会超出底边 ----
  // 两种情况：
  //   a) 锚点本身在视口外（点击点 y > 视口高，向上翻后底边仍越界）；
  //   b) 菜单比视口还高。
  if (top + h + margin > vh) {
    if (h + margin * 2 > vh) {
      // 菜单比视口还高 → 限高 + 允许滚动
      el.style.maxHeight = Math.max(120, vh - margin * 2) + 'px';
      el.style.overflowY = 'auto';
      top = margin;
    } else {
      top = Math.max(margin, vh - h - margin); // 夹进视口
    }
  }

  el.style.left = Math.round(left) + 'px';
  el.style.top = Math.round(top) + 'px';
}

function showContextMenu(x, y, linkUrl) {
  if (!linkUrl) return;
  contextMenuList.innerHTML = '';

  function item(label, action) {
    const li = document.createElement('li');
    li.textContent = label;
    li.addEventListener('click', () => {
      try {
        action();
      } catch (_) {
        /* ignore */
      }
      hideContextMenu();
    });
    contextMenuList.appendChild(li);
  }

  function divider() {
    const li = document.createElement('li');
    li.className = 'divider';
    contextMenuList.appendChild(li);
  }

  item('在新标签页中打开', () => createTab(linkUrl, true, { referrer: activePageUrl() }));
  item('在新窗口中打开', () => {
    if (window.electronAPI && window.electronAPI.createWindow) {
      window.electronAPI.createWindow(linkUrl, activePageUrl());
    }
  });
  divider();
  item('复制链接地址', () => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(linkUrl);
    }
  });

  positionContextMenu(contextMenu, x, y);
}

// ---------- 无框模式（隐藏工具栏/收藏夹/标签栏，仅留网页内容）----------
// 通过右键菜单「外壳 → 无框」切换；状态持久化，重启后保持。
// 无框后窗口没有系统标题栏，用户缺少「窗口在哪、页面到哪」的边界参照，
// 因此无框模式始终在窗口四角显示「∟」形直角（容器 #frameless2-corners，
// 沿用旧 id 名以免牵动样式与诊断；显示由 body.frameless 控制）。
// 旧版本把「带直角」单独做成「无框模式2」，现已并入无框模式：
// 旧键 mb_frameless2=1 在启动时迁移为 mb_frameless=1，并清掉旧键。
function applyFrameless(on) {
  document.body.classList.toggle('frameless', !!on);
  try {
    localStorage.setItem('mb_frameless', on ? '1' : '0');
  } catch (_) {
    /* 隐私模式等 localStorage 不可用时忽略 */
  }
}

function toggleFrameless() {
  applyFrameless(!document.body.classList.contains('frameless'));
}

// ---------- 透明模式（窗口与页面背景透明，透出桌面）----------
// 依赖主进程将 BrowserWindow 设为 transparent:true。普通模式下各部件自带不透明背景，外观不变；
// 仅当 body 带上 .transparent 类时，外壳与网页背景变为透明。
// 网页背景透明通过向每个 <webview> 注入 CSS 实现（html,body 背景透明）。
const TRANSPARENT_PAGE_CSS =
  'html, body { background-color: transparent !important; background-image: none !important; }';

// ---------- 完全透明模式（透明模式的加强版）----------
// 透明模式只把 html/body 的背景清掉，页面内部元素（div/section/表格/卡片等）
// 自带的背景色、背景图仍在，视觉上仍有大块色块。
// 完全透明模式在此基础上更进一步：**只保留文字**，所有图形内容一律不显示，
// 整个网页变成「悬浮在桌面上的纯文字」。
//
// 实现要点：
// - 用 * 通配 + !important，压过页面自身样式（页面规则通常也带 !important，
//   此时靠「后注入」取胜：insertCSS 注入的样式在页面样式表之后，优先级更高）；
// - 同时清 background-image（渐变/纹理背景也是「不透明」的一大来源）；
// - 图形元素用 **visibility: hidden** 而非 display: none：
//   display:none 会让元素脱离文档流、图片占位消失、整页文字重排，
//   视觉上会「塌掉」；visibility:hidden 保留占位与文字位置，只是不显示图形，
//   符合「透明」的语义（东西还在那儿，只是不画出来）。
//   附带好处：visibility:hidden 的元素不接收鼠标事件，不会出现「看不见但能点」。
// - 文字本身不受影响：只针对媒体/图形类元素，不动 color 与 text-* 属性。
// - box-shadow 不清：它是装饰性阴影而非背景，清掉会让页面结构难以辨认。
const FULL_TRANSPARENT_PAGE_CSS = `
html, body, body * {
  background-color: transparent !important;
  background-image: none !important;
}
/* 伪元素的背景图（很多站点用它做装饰性小图标）同样清掉 */
html::before, html::after, body::before, body::after, body *::before, body *::after {
  background-image: none !important;
}
/* 隐藏一切图形内容，只留文字 */
img, picture, svg, canvas, video, audio, iframe, embed, object,
input[type="image"], input[type="file"], area, map, track {
  visibility: hidden !important;
}
/* 边框图/遮罩图（clip-path 之外常见的图形来源） */
body * {
  border-image: none !important;
  -webkit-mask-image: none !important;
  mask-image: none !important;
}
/* 文字可读性保障：完全透明后网页文字直接浮在桌面上，
   桌面壁纸明暗不可控 —— 深色壁纸配深色文字会完全看不见。
   这里不改 color（避免与站点自身配色打架），而是给文字加一圈
   极淡的对比描边：亮暗两种底色下都能读出轮廓。
   实测 0.3px 描边对元素宽度的影响为 0px（不会引起重排）。
   说明：描边施加在元素上，未含直接文字的容器同样会得到描边属性，
   但因容器本身无字形故无视觉影响；这比逐个判断「是否含直接文本节点」代价低得多。 */
html, body, body * {
  -webkit-text-stroke: 0.3px rgba(128, 128, 128, 0.55);
}`;

// ---------- 去粗体 ----------
// 把页面里的粗体字全部降为常规字重（开关是全局的，作用到所有标签页）。
//
// 用 * 通配 + !important，而不是只挑 b/strong/h1 这类语义标签：
//   语义标签会漏掉大量用 class 加粗的元素（.fw-bold、.text-bold、
//   .font-semibold 等，各站点命名五花八门），以及内联 style 写的
//   font-weight:600/700 —— 而这些恰恰是页面上「粗体」的主要来源。
//
// 已知副作用：原本用 font-weight:300/200 的**细体**字会被一并提为常规字重。
// CSS 无法只对「计算值 ≥ 600」的元素生效（没有这样的选择器），
// 只能在「全量降为 normal」与「逐个猜语义标签」之间取舍。
// 细体字在网页里远比粗体字少见，这个副作用总体可接受。
const DEBOLD_PAGE_CSS = `
*, *::before, *::after {
  font-weight: normal !important;
}`;

/**
 * 每个 webview 记录各类注入 CSS 的 key。
 * webview -> Map<名称, insertCSS 返回的真正 key>
 */
const _injectedCssKeys = new WeakMap();

/**
 * 给 webview 注入 / 移除一段 CSS，并记录 key 以便撤销。
 *
 * 【三个要点，全部实测踩过】
 *
 * 1) webview.insertCSS(code) 返回的是 **Promise<string>**（那把唯一 key），
 *    不是字符串本身。
 *    早先的实现把返回值直接存进 Map —— 存进去的其实是那个 Promise 对象，
 *    后续 removeInsertedCSS(Promise) 会静默失败 → 样式永远撤不掉，
 *    表现为「透明模式开了就关不掉」。
 *    必须用 .then() 拿到真正的 key 再存。
 *
 * 2) insertCSS 注入的样式**在页面导航后会被清除**。
 *    页面还没加载时注入的样式会落在 about:blank 上，等真页面加载完就没了 ——
 *    所以导航完成后必须 force 重新注入，否则开关只在「首次打开时」有效。
 *
 * 3) force 重注入时旧的 key 已随导航失效，要直接丢弃重来，
 *    不能因为「Map 里已经有」就跳过。
 *
 * @param {object} webview 目标 webview
 * @param {string} name 用途标识（同一 webview 下互不干扰）
 * @param {string} css 要注入的 CSS
 * @param {boolean} on 是否开启
 * @param {boolean} force 是否强制重新注入（导航后用）
 */
function setInjectedCss(webview, name, css, on, force) {
  if (!webview || typeof webview.insertCSS !== 'function') return;
  let store = _injectedCssKeys.get(webview);
  if (!store) {
    store = new Map();
    _injectedCssKeys.set(webview, store);
  }
  const key = store.get(name);
  // 每次操作递增代号：insertCSS 是异步的，快速关闭再开启时，
  // 迟到的 Promise 不能用旧 key 覆盖新状态（否则样式关不掉）。
  const genKey = name + ':gen';
  const gen = (store.get(genKey) || 0) + 1;
  store.set(genKey, gen);

  if (!on) {
    // 无论 key 是否已到达都要标记关闭；晚到的 key 会在 then 里被移除。
    store.delete(name);
    if (key != null) {
      try {
        const p = webview.removeInsertedCSS(key);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {
        /* ignore */
      }
    }
    return;
  }
  if (key != null && !force) return;
  // 强制重注入时，旧 key 多数会随导航失效；但 did-navigate 与 dom-ready
  // 可能各自注入一次，两次样式都落在同一个新文档上。此时旧 key 仍然有效，
  // 只把它从 Map 里丢掉会残留一份样式 —— 关闭开关后页面依旧是粗体/透明。
  // 所以移除旧 key 要 best-effort 做一次，失败（已失效）才忽略。
  if (force && key != null) {
    try {
      const r = webview.removeInsertedCSS(key);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (_) {
      /* ignore */
    }
  }
  store.delete(name); // 强制重注入：旧 key 已失效
  try {
    const p = webview.insertCSS(css);
    if (p && typeof p.then === 'function') {
      p.then((k) => {
        if (store.get(genKey) !== gen) {
          // 期间已被关闭或又发起了一次注入：这个 key 已过期，立即移除，避免样式残留。
          if (k) {
            try {
              const r = webview.removeInsertedCSS(k);
              if (r && typeof r.catch === 'function') r.catch(() => {});
            } catch (_) {
              /* ignore */
            }
          }
          return;
        }
        if (k) store.set(name, k);
      }).catch(() => {
        /* 某些页面 CSP 下 insertCSS 可能失败，忽略 */
      });
    }
  } catch (_) {
    /* ignore */
  }
}

function isTransparent() {
  return document.body.classList.contains('transparent');
}

/** 是否处于完全透明模式。 */
function isFullTransparent() {
  return document.body.classList.contains('full-transparent');
}

/**
 * 当前所处的透明档位。
 *   0 = 普通视图
 *   1 = 普通透明模式（窗口/页面背景透明，页面元素仍保留自己的底色）
 *   2 = 完全透明模式（在普通透明基础上清掉所有元素底色，只留文字）
 *
 * 【为什么要单独算一个档位，而不是直接看 transparent 类】
 * 完全透明在**实现上**依附普通透明 —— 外壳 body 的底色是靠 .transparent
 * 清掉的（见 styles.css 里 body.transparent{background:transparent}），
 * 所以进入完全透明时 transparent 类会顺带被打开。
 * 但对外而言它们是同一根轴上的两个**互斥档位**：此刻生效的是完全透明，
 * 普通透明并没有被单独开启。若菜单文案直接取 isTransparent()，
 * 点一次「进入完全透明模式」，旁边那项就会自己翻成「退出透明模式」——
 * 用户从没开过它，却被告知它已开启，点它还会把完全透明一起拽下来。
 * 因此菜单文案一律按档位给（与菜单里「外壳 / 透明」两组单选的处理方式一致）。
 */
function transparentLevel() {
  if (isFullTransparent()) return 2;
  if (isTransparent()) return 1;
  return 0;
}

// 对单个 webview 注入/移除透明 CSS。
function applyPageTransparent(webview, on, force) {
  setInjectedCss(webview, 'transparent', TRANSPARENT_PAGE_CSS, on, force);
}

/**
 * 对单个 webview 注入/移除「完全透明」CSS。
 * 与透明模式分开管理各自的 key：两者可叠加（完全透明必然包含透明），
 * 但退出时要能各自独立撤销，不能互相影响。
 */
function applyPageFullTransparent(webview, on, force) {
  setInjectedCss(webview, 'full-transparent', FULL_TRANSPARENT_PAGE_CSS, on, force);
}

/**
 * 对单个 webview 注入/移除「去粗体」CSS。
 *
 * 【两个必须注意的点（都是实测踩出来的）】
 *
 * 1) webview.insertCSS(code) 返回的是 **Promise<string>**（那个唯一 key），
 *    不是字符串本身。早期实现把返回值直接存进 Map，存的其实是那个 Promise 对象，
 *    后续 removeInsertedCSS(Promise) 会静默失败 → 样式永远撤不掉。
 *    必须用 .then() 拿到真正的 key 再存。
 *
 * 2) insertCSS 注入的样式**在页面导航后会被清除**，
 *    所以导航完成后必须强制重新注入，否则开关只在首次打开时有效。
 *    （force=true 时旧的 key 已随导航失效，直接丢弃重注入。）
 */
function applyPageDebold(webview, on, force) {
  // 主文档：insertCSS（浏览器侧 API，不依赖 preload 是否加载成功）
  setInjectedCss(webview, 'debold', DEBOLD_PAGE_CSS, on, force);
  // 同源 iframe：insertCSS 管不到（iframe 是独立文档），
  // 由 preload 遍历 accessibleDocuments 补注入。
  try {
    if (webview && typeof webview.send === 'function') {
      webview.send('mb-debold-frames', { on: !!on });
    }
  } catch (_) {
    /* preload 尚未就绪时会失败，dom-ready 时会补发 */
  }
}

// ---------- 黑白模式（页面内颜色改写） ----------
//
// 不用 filter: grayscale() 盖在整个 webview 上：那样会把文字也放进被滤镜
// 处理的合成层，Chromium 会切换抗锯齿路径，黑色文字看起来变灰、变淡。
// 这里改为只改写**颜色值**：把有彩色的 CSS 颜色转成等亮度灰色，
// 中性色（黑、白、灰）原样保留 —— 黑色文字的像素和渲染路径都不变。
// 图片/视频/canvas 这类没有文字的元素才用 grayscale 滤镜。
const GRAYSCALE_SCRIPT = `(function(on) {
  var FLAG = '__mbGrayOn';
  var ORIG = '__mbGrayOrig';
  // 必须是 kebab-case：CSSStyleDeclaration.setProperty/getPropertyValue
  // 不接受 camelCase（'backgroundColor' 会静默失败，颜色根本改不上）
  var PROPS = [
    'color', 'background-color',
    'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'outline-color', 'text-decoration-color', 'column-rule-color', 'caret-color',
    'fill', 'stroke',
    // 值为「字符串里含颜色」的属性，走 grayColors 逐个替换
    'background-image', 'box-shadow', 'text-shadow'
  ];
  var MEDIA = /^(IMG|VIDEO|CANVAS|PICTURE)$/;
  var timer = null;

  function gray(c) {
    var m = /^rgba?\\(([^)]+)\\)$/.exec(c || '');
    if (!m) return null;
    var p = m[1].split(',').map(function(s) { return parseFloat(s); });
    if (p.length < 3 || isNaN(p[0]) || isNaN(p[1]) || isNaN(p[2])) return null;
    var r = p[0], g = p[1], b = p[2], a = p.length > 3 ? p[3] : 1;
    // 中性色（含纯黑）不动，保证黑色文字完全不变
    if (r === g && g === b) return null;
    var l = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    return a === 1
      ? 'rgb(' + l + ',' + l + ',' + l + ')'
      : 'rgba(' + l + ',' + l + ',' + l + ',' + a + ')';
  }

  /** 背景渐变 / 阴影里的颜色逐个转灰；中性色原样保留。 */
  function grayColors(v) {
    if (!v || v === 'none') return null;
    var out = v.replace(/rgba?\\([^)]+\\)/g, function(m) {
      var g = gray(m);
      return g || m;
    });
    return out === v ? null : out;
  }

  function applyTo(doc) {
    if (!doc || !doc.defaultView) return;
    var win = doc.defaultView;
    var all = doc.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!el.style) continue;
      var orig = el[ORIG];
      if (on && !orig) {
        orig = {};
        for (var k = 0; k < PROPS.length; k++) {
          var prop = PROPS[k];
          var v = el.style.getPropertyValue(prop);
          // 即使原本没有内联值也要记下来：关闭时要 removeProperty，
          // 否则我们加上的 !important 灰色会一直留着，页面恢复不了彩色。
          orig[prop] = { value: v || null, priority: el.style.getPropertyPriority(prop) };
        }
        if (MEDIA.test(el.tagName)) {
          var f = el.style.getPropertyValue('filter');
          orig.filter = { value: f || null, priority: el.style.getPropertyPriority('filter') };
        }
        el[ORIG] = orig;
      }
      if (on) {
        var cs = win.getComputedStyle(el);
        for (var j = 0; j < PROPS.length; j++) {
          var p2 = PROPS[j];
          var raw = cs.getPropertyValue(p2);
          var stringProp = (p2 === 'background-image' || p2 === 'box-shadow' || p2 === 'text-shadow');
          var nv = stringProp ? grayColors(raw) : gray(raw);
          // 已经是灰色就别再写，避免 MutationObserver 自激
          if (nv && el.style.getPropertyValue(p2) !== nv) {
            try { el.style.setProperty(p2, nv, 'important'); } catch (e) {}
          }
        }
        if (MEDIA.test(el.tagName) && el.style.getPropertyValue('filter') !== 'grayscale(1)') {
          try { el.style.setProperty('filter', 'grayscale(1)', 'important'); } catch (e) {}
        }
      } else if (orig) {
        Object.keys(orig).forEach(function(prop) {
          var o = orig[prop];
          if (o.value) el.style.setProperty(prop, o.value, o.priority);
          else el.style.removeProperty(prop);
        });
        delete el[ORIG];
      }
    }
    // 同源 iframe：主文档脚本进不去，递归处理可访问的 iframe 文档
    var frames = doc.querySelectorAll('iframe, frame');
    for (var n = 0; n < frames.length; n++) {
      try { applyTo(frames[n].contentDocument); } catch (e) {}
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function() { timer = null; if (winOn()) applyTo(document); }, 120);
  }
  function winOn() { return !!window[FLAG]; }

  window[FLAG] = !!on;
  if (on) {
    applyTo(document);
    if (!window[FLAG + 'Observer']) {
      window[FLAG + 'Observer'] = new MutationObserver(schedule);
      window[FLAG + 'Observer'].observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class']
      });
    }
  } else {
    if (window[FLAG + 'Observer']) {
      window[FLAG + 'Observer'].disconnect();
      window[FLAG + 'Observer'] = null;
    }
    applyTo(document); // 还原原有内联样式
  }
  return { on: !!on, flag: window[FLAG] };
})(ON_FLAG)`;

/** 对单个 webview 开启/关闭黑白模式（页面内颜色改写，不动文字层滤镜）。 */
function applyPageGrayscale(webview, on) {
  if (!webview || typeof webview.executeJavaScript !== 'function') return;
  try {
    const p = webview.executeJavaScript(
      GRAYSCALE_SCRIPT.replace('ON_FLAG', on ? 'true' : 'false')
    );
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (_) {
    /* ignore */
  }
}

// ---------- 夜间阅读（文档黑底白字） ----------
//
// 三类本地文档渲染路径不同，反色手段按路径分派：
//  1. 自带 PDF 阅读器（mb-view://pdf/）：guest <html> 挂 mb-pdf-dark 类，
//     canvas 由 pdf-viewer.css 的 filter 反色。跟随全局夜间模式开关
//     （阅读器内不再单独放按钮，也没有按文档记忆的局部例外）。
//  2. 内容转换文档（mb-view:// 非 pdf，md/epub/docx 等）：guest <html> 挂
//     data-mb-dark，content-convert.js DOC_STYLE 的显式深色覆盖生效
//     （与 prefers-color-scheme:dark 同配色，但不依赖系统主题）。跟随全局开关。
//  3. file:// 纯文本/代码页：Chromium 内建文本渲染有实测缺陷——系统深色时
//     文字变白但底色仍白（白字白底近不可读）。因此无论夜间阅读开关与否都注入
//     一层 CSS：开启时强制黑底白字；关闭时仅在 prefers-color-scheme:dark 下
//     补底色（修白字白底，浅色模式不受影响）。
// 普通网页（http/https、file:// HTML）与图片/音视频一律不受影响。

const DOC_DARK_INJECT_NAME = 'doc-dark';
const DOC_DARK_TEXT_CSS_ON =
  'html{background:#0d1117!important;color:#e6edf3!important}' +
  'pre{color:#e6edf3!important}';
// 关闭态：只修「系统深色 + Chromium 文本渲染白字白底」的缺陷，不动浅色。
const DOC_DARK_TEXT_CSS_OS =
  '@media(prefers-color-scheme:dark){html{background:#0d1117!important}' +
  'pre{color:#e6edf3!important}}';

/** file:// 文本类扩展名（对齐 local-file.js「网页与文本」分组，剔除网页/图片/音视频）。 */
const FILE_TEXT_EXT_RE = /\.(txt|text|md|markdown|json|jsonl|ndjson|xml|log|yaml|yml|toml|ini|conf|cfg|env|properties|sql|rst|tex|srt|vtt|css|js|mjs|cjs|jsx|tsx|ts|py|sh|c|cpp|h|hpp|java|go|rs|kt|php|rb|lua|tsv|csv|rtf)$/i;

function isPdfViewerDocUrl(url) {
  return /^mb-view:\/\/pdf\//i.test(String(url || ''));
}

/** mb-view 内容转换文档（非 PDF）。 */
function isConvertedDocUrl(url) {
  const s = String(url || '');
  return /^mb-view:\/\//i.test(s) && !isPdfViewerDocUrl(s);
}

function isFileTextDocUrl(url) {
  const s = String(url || '');
  if (!/^file:\/\//i.test(s)) return false;
  let p = s;
  try { p = new URL(s).pathname; } catch (_) { /* 保留原串继续判断 */ }
  try { p = decodeURIComponent(p); } catch (_) { /* 非法编码时不解码 */ }
  return FILE_TEXT_EXT_RE.test(p.split(/[?#]/)[0]);
}

/** 是否适用夜间阅读（PDF / 转换文档 / file:// 纯文本）。 */
function isDocDarkTargetUrl(url) {
  return isPdfViewerDocUrl(url) || isConvertedDocUrl(url) || isFileTextDocUrl(url);
}

/**
 * 是否适用「网页夜间化」：普通网页（http/https）与 file:// HTML / 离线存档。
 * 本地文档三类（PDF / 转换文档 / 纯文本）各有自己的深色路径，先被 isDocDarkTargetUrl 拦截。
 */
function isWebNightTargetUrl(url) {
  const s = String(url || '');
  if (!/^(https?:|file:)/i.test(s)) return false;
  return !isDocDarkTargetUrl(s);
}

/** 某 URL 当前应生效的夜间阅读态：网页与所有本地文档（含 PDF）统一由全局开关决定。 */
function effectiveDocDark(url) {
  return !!(settings && settings.docDark);
}

/** 把夜间阅读态推给 PDF 阅读器（经 webview-preload 中继；非 PDF 页面无效果）。 */
function pushDocDarkToPdfToolbar(wv, url) {
  if (!wv) return;
  try {
    wv.send('mb-pdf-dark-push', { on: effectiveDocDark(url) });
  } catch (_) { /* 页面未就绪；toolbar_ready 时会再推 */ }
}

/**
 * PDF 朗读的扫描件兜底（vendor 阅读器 speak_ocr 命令 → 宿主 OCR → 回注）。
 *
 * 链路：guest 无文本层的页（扫描件）发 speak_ocr{page} → webview-preload
 * 中继 → 本函数：从标签 URL 还原本地 PDF 路径（preload.pdfFilePathOf）→
 * 主进程 mb-pdf-ocr-page-text（渲染 PNG + Windows OCR，见 pdf-speak-main.js）
 * → 结果用 executeJavaScript 回注 __mbPdfViewer.speakOcrResult(page, text, err)。
 * 必须把结果**总是**回注（含失败）：guest 在 speakOcrRequest 里等着，只有
 * 回注或 30 秒超时才能解阻塞——失败也回注，朗读才能跳过该页继续。
 */
async function handlePdfSpeakOcr(tab, wv, page) {
  const pageNo = Math.max(1, Math.floor(Number(page) || 0));
  const reply = (text, error) => {
    try {
      wv.executeJavaScript(
        'try{window.__mbPdfViewer&&window.__mbPdfViewer.speakOcrResult(' + pageNo + ',' +
        JSON.stringify(String(text || '')) + ',' + JSON.stringify(String(error || '')) +
        ')}catch(e){};true', false
      ).catch(() => { /* 页面可能已关闭 */ });
    } catch (_) { /* ignore */ }
  };
  try {
    const api = window.electronAPI;
    if (!api || typeof api.pdfOcrPageText !== 'function') { reply('', '宿主不支持 OCR 兜底'); return; }
    const filePath = typeof api.pdfFilePathOf === 'function' ? api.pdfFilePathOf(tab && tab.url) : '';
    if (!filePath) { reply('', '无法还原本地 PDF 路径'); return; }
    const r = await api.pdfOcrPageText({ filePath: filePath, page: pageNo });
    if (r && r.ok && r.text) reply(String(r.text), '');
    else reply('', (r && r.error) || 'OCR 未得到文本');
  } catch (e) {
    reply('', 'OCR 兜底失败：' + String((e && e.message) || e));
  }
}

// ---------- 网页夜间化（CDP 自动深色 + CSS 反色兜底） ----------
//
// 主路径：主进程 web-dark.js 对 guest 的 webContents 挂 CDP 会话并下发
// Emulation.setAutoDarkModeOverride（Chromium 原生自动深色：白底变深、图片保持原色）。
// 兜底：主进程 attach/下发失败（例如 diag 环境未注册 IPC、页面无响应）时，
// 用 insertCSS 给整个页面做 invert(1) hue-rotate(180deg)，媒体元素再二次反色。
// 导航后 insertCSS 会被清除，因此 did-navigate / dom-ready 会重放本函数。
const WEB_DARK_INJECT_NAME = 'web-dark';
const WEB_DARK_FALLBACK_CSS =
  'html{background:#0d1117!important;filter:invert(1) hue-rotate(180deg) !important}' +
  'html img,html video,html canvas,html svg,html picture,html iframe,html embed,html object' +
  '{filter:invert(1) hue-rotate(180deg) !important}';

/**
 * 对单个网页标签应用/撤销夜间化。
 * 用 tab._webDarkGen 作代号：异步结果回来时若已被更新一轮开关覆盖，则丢弃旧结果，
 * 避免「快速关掉后迟到的失败回调又把兜底样式注回去」。
 */
function applyWebNightToTab(tab, on, force) {
  const wv = tab && tab.webview;
  if (!wv) return;
  // 关闭且原本就没开过：无需通知主进程（避免 about:blank 等非目标页反复发 IPC）。
  if (!on && !tab._webDarkOn) return;
  const gen = (tab._webDarkGen || 0) + 1;
  tab._webDarkGen = gen;
  tab._webDarkOn = !!on;
  const api = window.electronAPI && window.electronAPI.webDark;
  let id = 0;
  try { id = guestIdOf(wv); } catch (_) { id = 0; }
  if (!on) {
    // 先摘掉兜底反色样式，再让主进程解除 CDP 覆盖并 detach。
    setInjectedCss(wv, WEB_DARK_INJECT_NAME, '', false, false);
    if (api && id) {
      try {
        const p = api(id, false);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) { /* ignore */ }
    }
    return;
  }
  const useFallback = () => {
    if (tab._webDarkGen !== gen) return;
    setInjectedCss(wv, WEB_DARK_INJECT_NAME, WEB_DARK_FALLBACK_CSS, true, force);
  };
  if (!api || !id) {
    useFallback();
    return;
  }
  let p;
  try {
    p = api(id, true);
  } catch (_) {
    p = null;
  }
  // 夜间化失效排查：渲染层决策与结果实时落盘（主进程桥接 [night] 前缀消息）。
  console.log('[night] call id=' + id + ' on=' + !!on +
    ' url=' + String(tab.url || '').slice(0, 80) +
    ' docDark=' + !!(settings && settings.docDark));
  if (p && typeof p.then === 'function') {
    p.then((res) => {
      if (tab._webDarkGen !== gen) return;
      console.log('[night] result id=' + id + ' ok=' + !!(res && res.ok) +
        ' via=' + (res && res.via) + ' err=' + (res && res.error || ''));
      if (res && res.ok) {
        // CDP 生效：确认没有残留的兜底反色样式（例如上一轮走的是兜底）。
        setInjectedCss(wv, WEB_DARK_INJECT_NAME, '', false, false);
      } else {
        useFallback();
      }
    }).catch(() => useFallback());
  } else {
    useFallback();
  }
}

/**
 * 对单个标签应用夜间阅读。force=true 供导航后补放
 * （insertCSS 导航即被清除；DOM 属性随旧文档消失）。
 */
function applyDocDarkToTab(tab, force) {
  if (!tab || !tab.webview) return;
  const wv = tab.webview;
  const url = String(tab.url || '');
  // 阅读窗口的深浅色状态无论哪条路径变化（工具栏月亮按钮 / 右键菜单 / 全局开关 /
  // 导航 / 切标签）最终都会经过这里，顺手把智能体侧栏的跟随态刷新一次。
  syncSidebarDocDark();
  // 同一 webview 从网页导航到本地文档（或反向）时，先撤掉不属于当前目标类型的夜间化：
  // CDP 覆盖跟着 webContents 走，不撤的话 PDF 阅读器也会被 Chromium 自动深色再处理一遍。
  if (!isWebNightTargetUrl(url) && tab._webDarkOn) applyWebNightToTab(tab, false, force);
  if (isPdfViewerDocUrl(url)) {
    const on = effectiveDocDark(url);
    // 双通道保底：executeJavaScript 直调用阅读器 API（dom-ready 起即可用）；
    // wv.send 走 preload 中继（preload 就绪前发出会丢，toolbar_ready 再推一次）。
    try {
      const p = wv.executeJavaScript(
        'window.__mbPdfViewer && window.__mbPdfViewer.setDark ? window.__mbPdfViewer.setDark(' +
        (on ? 'true' : 'false') + ') : null'
      );
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) { /* 页面导航中，toolbar_ready 会补推 */ }
    pushDocDarkToPdfToolbar(wv, url);
    return;
  }
  if (isConvertedDocUrl(url)) {
    const on = effectiveDocDark(url);
    try {
      const p = wv.executeJavaScript(
        '(function(){var r=document.documentElement;if(!r)return false;' +
        (on ? "r.setAttribute('data-mb-dark','1');" : "r.removeAttribute('data-mb-dark');") +
        'return true;})()'
      );
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) { /* 页面未加载完，dom-ready 会补放 */ }
    return;
  }
  if (isFileTextDocUrl(url)) {
    // 恒注入：开启=强制黑底白字；关闭=系统深色下补底色（修白字白底）。
    setInjectedCss(wv, DOC_DARK_INJECT_NAME,
      effectiveDocDark(url) ? DOC_DARK_TEXT_CSS_ON : DOC_DARK_TEXT_CSS_OS, true, force);
    return;
  }
  // 普通网页（http/https、file:// HTML、离线存档）：文档专用注入清掉，改走网页夜间化。
  // applyWebNightToTab 内部用 tab._webDarkOn 记住是否曾开启，避免对无关页面反复发 IPC。
  setInjectedCss(wv, DOC_DARK_INJECT_NAME, '', false, false);
  applyWebNightToTab(tab, isWebNightTargetUrl(url) && effectiveDocDark(url), force);
}

/** 对所有标签重新应用（全局开关切换后）。 */
function applyDocDarkToAllTabs(force) {
  for (const t of tabs) applyDocDarkToTab(t, force);
}

/** 系统当前是否偏好深色（与主题模块的 matchMedia 同口径，单独取避免初始化顺序耦合）。 */
function osPrefersDark() {
  try {
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch (_) {
    return false;
  }
}

/**
 * 当前阅读窗口是否处于深色。
 * - 普通网页 / PDF / 转换文档：看全局夜间模式开关（settings.docDark）；
 * - 纯文本在关闭夜间阅读时仍会于系统深色下补黑底（见 DOC_DARK_TEXT_CSS_OS），
 *   这种「实际显示为深色」的情况同样算作深色，避免阅读区与侧栏黑白割裂。
 * 其他页面 / 无标签返回 false，侧栏回到外壳主题。
 */
function activeDocIsDark() {
  const tab = activeTab();
  if (!tab) return false;
  const url = String(tab.url || '');
  if (isWebNightTargetUrl(url)) return !!(settings && settings.docDark);
  if (!isDocDarkTargetUrl(url)) return false;
  if (effectiveDocDark(url)) return true;
  return isFileTextDocUrl(url) && osPrefersDark();
}

/**
 * 把「智能体侧栏跟随阅读窗口夜间模式」同步到 body 上的类，并让浏览器外壳
 * （标签栏 / 工具栏 / 地址栏）一起跟随深色。
 * 样式表里 body.sidebar-doc-dark 下的 #sidebar / 智能体弹层复用深色变量表；
 * 外壳则由 applyTheme 切换 html[data-theme]：系统浅色/深色 + 夜间模式共同决定，
 * 夜间模式关闭后回到「跟随系统」的深浅色。
 */
function syncSidebarDocDark() {
  const dark = activeDocIsDark();
  document.body.classList.toggle('sidebar-doc-dark', dark);
  // 外壳（标签栏 / 工具栏 / 地址栏）也跟随夜间模式（applyTheme 内部再取一次
  // activeDocIsDark，口径相同；关掉夜间后自然回落到「跟随系统」）。
  applyTheme();
}

/** 右键菜单「夜间阅读」：网页 / PDF / 转换文档 / 纯文本统一切全局总开关。 */
function toggleDocDarkFromMenu() {
  const tab = activeTab();
  if (!tab || !tab.webview) return;
  const url = String(tab.url || '');
  if (!isDocDarkTargetUrl(url) && !isWebNightTargetUrl(url)) {
    toast('夜间阅读仅适用于网页与本地文档');
    return;
  }
  setGlobalNightMode(!settings.docDark, true);
}

/**
 * 应用某一透明档位的全部副作用：body class + 持久化 + 页面 CSS 注入。
 *
 * @param {number} level 0=普通视图 1=普通透明 2=完全透明
 */
function applyTransparentLevel(level) {
  const lv = level === 2 ? 2 : (level === 1 ? 1 : 0);
  const plain = lv >= 1;
  const full = lv === 2;

  document.body.classList.toggle('transparent', plain);
  document.body.classList.toggle('full-transparent', full);

  try {
    localStorage.setItem('mb_transparent', plain ? '1' : '0');
    localStorage.setItem('mb_full_transparent', full ? '1' : '0');
  } catch (_) {
    /* 隐私模式等 localStorage 不可用时忽略 */
  }

  tabs.forEach((t) => {
    if (!t.webview) return;
    // 两套 CSS 各自独立管理 key：完全透明档位下两套都要注入
    //（普通透明那套清 html/body 底色，完全透明那套清所有元素底色）。
    applyPageTransparent(t.webview, plain);
    applyPageFullTransparent(t.webview, full);
  });
}

/**
 * 切换透明档位。
 *
 * 【档位模型，取代原来「两个独立开关」的做法】
 * 普通透明与完全透明是**同一根轴上的两档**，不是两个独立开关：
 * 完全透明 = 普通透明 + 清掉所有元素底色（只留文字）。
 * 所以进入完全透明必然连带把普通透明也打开 —— 外壳 body 的底色是靠
 * .transparent 清掉的（styles.css 里 body.transparent{background:transparent}），
 * 页面背景同理。
 *
 * 但对外只应呈现「当前生效的是哪一档」。早先把菜单文案直接取
 * isTransparent()，于是点一次「进入完全透明模式」，旁边那项就自己
 * 翻成「退出透明模式」—— 用户从没单独开过普通透明，却被告知它已开启，
 * 点它还会把完全透明一起拽下来。现在菜单一律按 transparentLevel() 给文案。
 *
 * @param {number} level 0=普通视图 1=普通透明 2=完全透明
 * @param {object} [opts] keepAuto=true 时沿用已持久化的「普通透明是否自动开启」
 *   标记（启动恢复用，否则会因透明类已先恢复而误判）
 */
function setTransparentLevel(level, opts) {
  const lv = level === 2 ? 2 : (level === 1 ? 1 : 0);
  const wasTransparent = isTransparent();
  const wasFull = isFullTransparent();

  if (lv === 2) {
    // 进入完全透明：记下普通透明是不是用户自己开的。
    // 不是（原本没开）→ 退出完全透明时直接回普通视图；
    // 是（原本就开着）→ 退出后回到普通透明，保持用户原本的选择。
    let autoOn = false;
    try {
      autoOn = localStorage.getItem('mb_full_auto_transparent') === '1';
    } catch (_) {
      /* 隐私模式下 localStorage 不可用时按「非自动」处理 */
    }
    if (!(opts && opts.keepAuto)) autoOn = !wasTransparent;
    applyTransparentLevel(2);
    try {
      localStorage.setItem('mb_full_auto_transparent', autoOn ? '1' : '0');
    } catch (_) {
      /* ignore */
    }
    return;
  }

  applyTransparentLevel(lv);
  // 离开完全透明时清掉自动标记；普通透明档位之间的切换不动它
  //（启动恢复时要靠它还原「退出完全透明后回哪一档」）。
  if (wasFull && lv < 2) {
    try {
      localStorage.setItem('mb_full_auto_transparent', '0');
    } catch (_) {
      /* ignore */
    }
  }
}

/**
 * 兼容入口：开关「普通透明」这一档。
 * on=true 至少保证普通透明开着（在完全透明档位下则保持完全透明不变）。
 * on=false 退出普通透明 —— 完全透明依赖它，所以一并退回普通视图。
 */
function applyTransparent(on) {
  if (on) {
    if (transparentLevel() >= 1) return;
    setTransparentLevel(1);
  } else {
    setTransparentLevel(0);
  }
}

/**
 * 兼容入口：开关「完全透明」这一档。
 * 退出时回到用户原本显式选择的那一档：
 * 原本只开了完全透明 → 回普通视图；原本也开着普通透明 → 回普通透明。
 */
function applyFullTransparent(on, opts) {
  if (on) {
    setTransparentLevel(2, opts);
    return;
  }
  if (!isFullTransparent()) return; // 本来就没开完全透明，无事可做
  let autoOn = false;
  try {
    autoOn = localStorage.getItem('mb_full_auto_transparent') === '1';
  } catch (_) {
    /* ignore */
  }
  setTransparentLevel(autoOn ? 0 : 1);
}

// 通用右键菜单：页面空白/选中文字、或外壳工具栏右键时弹出，
// 提供外观档位与常用导航项（刷新/后退/前进）。开发者工具只留「当前网页」这一项，
// 且不在工具栏放常驻按钮；应用自身（宿主）的开发者工具走 Ctrl+Shift+J，见 handleAppShortcut。
function showPageContextMenu(x, y) {
  contextMenuList.innerHTML = '';

  // selected 传 true/false 时，这一项是「状态开关 / 档位」：菜单里用 ✓ + 加粗标出当前生效项。
  // 不传则是普通动作项（刷新、后退等），不参与选中态。
  // radio 为 true 表示与同组其它项互斥（单选档位，用 menuitemradio 表达语义）。
  function item(label, action, selected, radio) {
    const li = document.createElement('li');
    li.textContent = label;
    if (selected !== undefined) {
      li.setAttribute('role', radio ? 'menuitemradio' : 'menuitemcheckbox');
      li.setAttribute('aria-checked', selected ? 'true' : 'false');
      if (selected) li.classList.add('selected');
    }
    li.addEventListener('click', () => {
      try {
        action();
      } catch (_) {
        /* ignore */
      }
      hideContextMenu();
    });
    contextMenuList.appendChild(li);
  }

  // 分组标题：不可点击的纯文本标签，用来区分「外壳 / 透明」两个维度。
  function groupLabel(text) {
    const li = document.createElement('li');
    li.className = 'menu-label';
    li.textContent = text;
    li.setAttribute('role', 'presentation');
    contextMenuList.appendChild(li);
  }

  function divider() {
    const li = document.createElement('li');
    li.className = 'divider';
    contextMenuList.appendChild(li);
  }

  // 外观分两个互相独立的维度，每组单选、点哪项就是哪档：
  //   外壳：正常外壳 / 无框（四角直角标识始终显示）
  //   透明：不透明 / 透明背景 / 只留文字
  // 不再用「进入/退出」开关文案——旧版四项两两并列，用户分不清无框1/2，
  // 也容易把「透明」与「完全透明」当成两个可叠加的开关。
  groupLabel('外壳');
  const framelessOn = document.body.classList.contains('frameless');
  item('正常外壳', () => applyFrameless(false), !framelessOn, true);
  item('无框（四角标识）', () => applyFrameless(true), framelessOn, true);

  groupLabel('透明');
  const lvT = transparentLevel();
  item('不透明', () => setTransparentLevel(0), lvT === 0, true);
  item('透明背景', () => setTransparentLevel(1), lvT === 1, true);
  item('只留文字', () => setTransparentLevel(2), lvT === 2, true);
  // 夜间模式（全局开关）：网页 / PDF / 转换文档 / 纯文本统一由 settings.docDark 决定。
  const darkTab = activeTab();
  const darkUrl = darkTab ? String(darkTab.url || '') : '';
  if (isDocDarkTargetUrl(darkUrl) || isWebNightTargetUrl(darkUrl)) {
    const darkOn = !!(settings && settings.docDark);
    item(darkOn ? '退出夜间阅读' : '进入夜间阅读', toggleDocDarkFromMenu, darkOn);
  }
  divider();
  item('刷新', () => {
    const t = activeTab();
    if (t) {
      if (t.loading) t.webview.stop();
      else t.webview.reload();
    }
  });
  item('后退', () => {
    const wv = activeWebview();
    if (wv) wv.goBack();
  });
  item('前进', () => {
    const wv = activeWebview();
    if (wv) wv.goForward();
  });
  item('关闭当前标签页', () => {
    // 与 Ctrl+W 走同一条路径：会记录到「最近关闭」、恢复相邻标签，
    // 且关掉最后一个标签时自动补一个首页标签，不会留下空窗口。
    if (activeTabId) closeTab(activeTabId);
  });
  // 无框模式下工具栏隐藏，右键菜单是打开本地文件的备用入口。
  item('打开本地文件…', () => { openLocalFile(); });
  // 文档库：把当前本地 PDF / 单文件转换文档复制进 MiniBrowser，原文件删掉也能读。
  const libTab = activeTab();
  const libUrl = libTab && libTab.url && String(libTab.url).indexOf('mb-view://') === 0 ? libTab.url : '';
  if (libUrl) item('保存当前文档到文档库（复制副本）', () => { saveCurrentDocToLibrary(); });
  divider();
  item('开发者工具（当前网页）', () => { openPageDevTools(); });
  divider();
  // 「钉在桌面」也放在右键菜单里 —— 无框模式下工具栏是隐藏的，
  // 那里没有图钉按钮可点。
  item(isWindowPinned() ? '取消钉在桌面' : '钉在桌面（窗口置顶）', () => {
    setPinned();
  });
  divider();
  item('最小化窗口', () => {
    if (window.electronAPI && window.electronAPI.windowControl) window.electronAPI.windowControl('min');
  });
  item('关闭窗口', () => {
    if (window.electronAPI && window.electronAPI.windowControl) window.electronAPI.windowControl('close');
  });
  item('隐藏窗口', () => {
    // 隐藏后进程与下载继续运行；主进程会弹恢复提示通知，
    // 也可再次启动 MiniBrowser 或运行 node show.js 恢复
    if (window.electronAPI && window.electronAPI.hideWindow) window.electronAPI.hideWindow();
  });

  positionContextMenu(contextMenu, x, y);
}

/**
 * 选中文字时专用的右键菜单（与「未选中」时的通用菜单区分）。
 * 首项是「收藏选中文字」：把原文以 JSON 文件保存到程序同级 TextClips/ 目录。
 *
 * @param {number} x 外壳坐标
 * @param {number} y 外壳坐标
 * @param {{selection:string, pageUrl?:string, pageTitle?:string}} payload
 */
function showSelectionContextMenu(x, y, payload) {
  const text = String((payload && payload.selection) || '');
  const url = String((payload && payload.pageUrl) || '');
  const title = String((payload && payload.pageTitle) || '');
  // 选中文字所在链接（如信息流里的文章标题），与「当前网页 URL」分开标注。
  // 双保险：优先用「选区所在链接」；若提取不到（很多 SPA 卡片的选区不在 <a> 下），
  // 退回「右键落点所在链接」——用户是选中文字后就近右键，落点通常仍在标题卡片内。
  const linkUrl = String((payload && payload.link && payload.link.url) || '');
  const selectionUrl = String((payload && payload.selectionUrl) || linkUrl || '');
  console.log('[mb] 来源链接提取', {
    selectionUrl: (payload && payload.selectionUrl) || '',
    linkUrl,
    used: selectionUrl
  });
  contextMenuList.innerHTML = '';

  function item(label, action, opts) {
    const li = document.createElement('li');
    li.textContent = label;
    if (opts && opts.primary) li.classList.add('primary');
    li.addEventListener('click', () => {
      try {
        action();
      } catch (_) {
        /* ignore */
      }
      hideContextMenu();
    });
    contextMenuList.appendChild(li);
  }
  function divider() {
    const li = document.createElement('li');
    li.className = 'divider';
    contextMenuList.appendChild(li);
  }

  const preview = text.replace(/\s+/g, ' ').trim().slice(0, 18);
  item('收藏「' + (preview || '选中文字') + (text.replace(/\s+/g, ' ').trim().length > 18 ? '…' : '') + '」', async () => {
    if (!window.electronAPI || !window.electronAPI.saveTextClip) {
      toast('当前环境不支持文字收藏');
      return;
    }
    try {
      const r = await window.electronAPI.saveTextClip({ text, url, title });
      if (r && r.ok) {
        toast('已收藏到 TextClips 文件夹');
      } else {
        toast('收藏失败：' + ((r && r.error) || '未知错误'));
      }
    } catch (e) {
      toast('收藏失败：' + ((e && e.message) || String(e)));
    }
  }, { primary: true });

  item('存为笔记「' + (preview || '选中文字') + (text.replace(/\s+/g, ' ').trim().length > 18 ? '…' : '') + '」', async () => {
    const ui = window.__mbNotesUI;
    if (!ui || typeof ui.createFrom !== 'function') {
      toast('笔记面板未就绪');
      return;
    }
    const quote = String(text || '').trim();
    ui.createFrom({
      title: String(title || '').slice(0, 200),
      content: '> ' + quote.split(/\r?\n/).join('\n> ') + '\n',
      source: { url: String(url || ''), title: String(title || ''), quote: quote.slice(0, 20000) }
    });
  });

  item('复制选中文字', () => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text);
    }
  });
  // 选中内容直接送进左侧智能体：面板会把问题预填好并带上选区，用户确认后再发送。
  // 同时带上「当前网页 URL」与「选中文字所在链接 URL」，让模型知道这段文字的出处。
  if (text.trim()) {
    const meta = { url, title, selectionUrl };
    // 本地文档：带上选区锚点，问答落盘后可在侧栏「定位原文」跳回该位置。
    // 普通网页的文本偏移离开页面就失效，不带（也不会出现定位按钮）。
    const rawAnchor = payload && payload.anchor && typeof payload.anchor === 'object' ? payload.anchor : null;
    if (rawAnchor && url) {
      let isLocal = false;
      try {
        isLocal = !!(window.MbLocalDocUI && window.MbLocalDocUI.isLocalDocumentUrl &&
          window.MbLocalDocUI.isLocalDocumentUrl(url));
      } catch (_) { isLocal = false; }
      if (isLocal) {
        let docKey = '';
        try { docKey = window.MbLocalDocUI.docKeyOf(url) || ''; } catch (_) { docKey = ''; }
        meta.anchor = Object.assign({}, rawAnchor, {
          docKey,
          docTitle: title || '',
          text: String(rawAnchor.text || text)
        });
      }
    }
    const hasSource = !!(url || selectionUrl);
    item('在智能体中解释选中内容' + (hasSource ? '（附带来源链接）' : ''), () => {
      if (window.mbAgentAsk) window.mbAgentAsk(text, meta);
      else toast('智能体面板尚未就绪');
    });
  }
  const searchText = text.replace(/\s+/g, ' ').trim().slice(0, 100);
  if (searchText) {
    item('搜索「' + searchText.slice(0, 12) + (searchText.length > 12 ? '…' : '') + '」', () => {
      createTab('https://www.bing.com/search?q=' + encodeURIComponent(searchText));
    });
  }
  divider();
  item('刷新', () => {
    const t = activeTab();
    if (t) {
      if (t.loading) t.webview.stop();
      else t.webview.reload();
    }
  });

  positionContextMenu(contextMenu, x, y);
}

// 点菜单之外 → 关闭菜单。用mousedown 而非 click：
// 菜单是浮在页面之上的高层 UI，等到 click（mouseup 之后）才消失的话，
// 视觉上会「按下去菜单还在、松手才消失」，手感发木。
//网页内容区的点击不在这里覆盖（guest 进程不冒泡），由 webview-preload 转发
// mb-page-pointer-down 走 ipc-message 分支处理，两侧时机保持一致。
document.addEventListener('mousedown', (e) => {
  if (!contextMenu.classList.contains('hidden') && !contextMenu.contains(e.target)) {
    hideContextMenu();
  }
  // 缩放菜单：点它自己或缩放按钮以外的地方都收起。
  // 缩放按钮的 click 里也做了 stopPropagation，这里再挡一次，
  // 避免「点按钮关菜单」与「点按钮开菜单」互相打架。
  if (zoomMenu && !zoomMenu.classList.contains('hidden') &&
      !zoomMenu.contains(e.target) && e.target !== zoomBtn) {
    hideZoomMenu();
  }
});

// 右侧浏览器区域（工具栏 / 收藏夹 / 标签栏 / 网页）右键弹出无框模式菜单；
// 输入框、可编辑区域、右键菜单自身则保留系统默认行为。
// 左侧智能体面板是应用自己的 UI，不弹浏览器菜单 —— 这个菜单里的
// 刷新 / 前进后退 / 关闭标签页 / 开发者工具都是浏览器动作，
// 盖在面板上既对不上上下文，也会挡住面板内容。
document.addEventListener('contextmenu', (e) => {
  const t = e.target;
  if (!t) return;
  if (contextMenu.contains(t)) {
    e.preventDefault(); // 菜单本身上右键：抑制系统菜单，保留我们的菜单
    return;
  }
  if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable) return;
  // 左侧面板：既不弹浏览器菜单，也不要弹出 Chromium 默认菜单（仍然 preventDefault）
  if (t.closest && t.closest('#sidebar')) {
    e.preventDefault();
    hideContextMenu();
    return;
  }
  e.preventDefault();
  showPageContextMenu(e.clientX, e.clientY);
});

function wireWebview(tab) {
  const wv = tab.webview;

  // 宿主侧监听 webview 尺寸变化：处于「适应宽度」保持态的 PDF 标签，
  // 拖动窗口/侧边栏/并排分隔线后直接让阅读器重算缩放（不依赖 guest 的 resize 事件）。
  try {
    if (typeof ResizeObserver === 'function') {
      const fitRo = new ResizeObserver(() => {
        if (!tab.fitWidth || !isAppPdfViewerTab(tab) || !tab.webview) return;
        clearTimeout(tab._fitResizeTimer);
        tab._fitResizeTimer = setTimeout(() => {
          if (!tab.fitWidth || !tab.webview) return;
          try {
            const p = tab.webview.executeJavaScript(
              'window.__mbPdfViewer && window.__mbPdfViewer.refitWidth ? window.__mbPdfViewer.refitWidth() : false'
            );
            if (p && p.catch) p.catch(() => { /* 页面未就绪 */ });
          } catch (_) { /* 页面未就绪 */ }
        }, 60);
      });
      fitRo.observe(wv);
      tab._fitResizeObserver = fitRo;
    }
  } catch (_) { /* ResizeObserver 不可用时退回 guest 侧监听 */ }

  wv.addEventListener('did-start-loading', () => {
    tab.loading = true;
    if (tab.id === activeTabId) {
      loadingBar.classList.add('active');
      setButtonIcon(reloadBtn, 'i-stop');
    }
    // 硬超时：无论 did-stop-loading 来不来，最多转 20 秒就收起加载态。
    scheduleLoadingSettle(tab, LOADING_HARD_TIMEOUT_MS);
    updateTilePane(tab);
  });
  wv.addEventListener('did-finish-load', () => {
    // 主文档就绪 = 用户已经能看到页面内容。若此时还在 loading，
    // 说明是子资源挂起，给 3 秒宽限后收起，避免一直转圈。
    if (tab.loading) scheduleLoadingSettle(tab, LOADING_FINISH_GRACE_MS);
  });
  wv.addEventListener('did-stop-loading', () => {
    settleLoading(tab);
  });
  wv.addEventListener('did-navigate', (e) => {
    // 带 Referer 打开的标签用 about:blank 占位建 guest，这次导航不写地址栏/历史。
    if (/^about:blank$/i.test(e.url)) return;
    const prevFitKey = fitWidthKeyOf(tab.url);
    tab.url = e.url;
    // 同一标签切到另一篇文档：适应宽度必须按新文档重新判断，不能把上一篇
    // 的状态带过去。同文档的初始加载（占位 about:blank 后的真正导航）键相同，
    // 不会覆盖从会话快照恢复的标签状态。
    const nextFitKey = fitWidthKeyOf(e.url);
    if (prevFitKey !== nextFitKey) {
      const nextFit = !!(nextFitKey && settings.fitWidthDocs && settings.fitWidthDocs[nextFitKey]);
      if (tab.fitWidth !== nextFit) {
        tab.fitWidth = nextFit;
        saveTabs();
      }
    }
    restoreZoomFor(tab); // 套用该站点记忆的缩放
    // insertCSS 注入的样式在导航后会被清除，
    // 所有开着的注入类开关都要强制重新注入一次（force=true，
    // 因为旧 key 已随导航失效，不能因为「已注入过」就跳过）。
    if (deboldEnabled) applyPageDebold(tab.webview, true, true);
    if (grayscaleEnabled) applyPageGrayscale(tab.webview, true);
    if (isTransparent()) applyPageTransparent(tab.webview, true, true);
    if (isFullTransparent()) applyPageFullTransparent(tab.webview, true, true);
    // 夜间阅读：insertCSS 导航即被清除、DOM 属性随旧文档消失，按 URL 类型重新应用。
    applyDocDarkToTab(tab, true);
    if (tab.id === activeTabId) {
      urlInput.value = displayUrlOf(e.url);
      updateLock(e.url);
      refreshBookmarkStar();
    }
    renderTabElement(tab);
    addHistory(e.url, tab.title);
  });
  wv.addEventListener('did-navigate-in-page', (e) => {
    tab.url = e.url;
    if (tab.id === activeTabId) {
      urlInput.value = displayUrlOf(e.url);
      refreshBookmarkStar();
    }
    updateTilePane(tab);
  });
  wv.addEventListener('page-title-updated', (e) => {
    tab.title = e.title;
    if (tab.id === activeTabId) {
      document.title = (e.title ? e.title + ' - ' : '') + 'MiniBrowser';
    }
    updateHistoryTitle(tab.url, e.title);
    renderTabElement(tab);
    saveTabs();
  });
  wv.addEventListener('page-favicon-updated', (e) => {
    if (e.favicons && e.favicons.length) {
      tab.favicon = e.favicons[0];
      renderTabElement(tab);
      if (tab.id === activeTabId) showFavicon(tab.favicon);
      saveTabs();
    }
  });
  // 页面内查找的匹配结果回传
  wv.addEventListener('found-in-page', (e) => {
    const r = e.result || {};
    if (typeof r.matches !== 'number') return;
    // 切标签后旧标签可能还在上报查找结果，不能让它覆盖当前页的计数。
    if (tab.id !== activeTabId) return;
    updateFindCount(r.matches, r.activeMatchOrdinal);
  });
  wv.addEventListener('new-window', (e) => {
    e.preventDefault();
    // e.referrer 是 Electron 的 Referrer 对象（部分版本没有该字段），有就带给新标签。
    const referrer = (e.referrer && e.referrer.url) || '';
    if (/^(https?:|about:|file:|mb-view:)/i.test(e.url)) openUrlFromPage(e.url, referrer);
    else openExternalUrl(e.url);
  });
  // 接收 webview-preload.js 通过 sendToHost 转发的新窗口请求 / 右键菜单
  wv.addEventListener('ipc-message', (e) => {
    // 新增能力（鼠标手势 / 字幕探测 / 登录表单）统一转给 features-ui.js 按通道名分发。
    // 只是「旁路通知」，下面既有的分支照常处理，互不影响；未知通道直接忽略。
    try {
      if (typeof window.__mbOnGuestMessage === 'function') {
        window.__mbOnGuestMessage(tab, e.channel, (e.args && e.args[0]) || {});
      }
    } catch (_) { /* 新增能力出错不能影响既有功能 */ }
    if (e.channel === 'mb-new-window') {
      const payload = e.args && e.args[0] ? e.args[0] : {};
      const url = payload.url;
      if (!url) return;
      if (/^(https?:|about:|file:|mb-view:)/i.test(url)) openUrlFromPage(url, payload.referrer || '');
      else openExternalUrl(url);
      return;
    }
    if (e.channel === 'mb-find') {
      // 页面内按 Ctrl/Cmd+F 或 Esc，由 webview-preload 转发过来
      const payload = e.args && e.args[0] ? e.args[0] : {};
      if (payload.action === 'close') closeFindBar();
      else openFindBar();
      return;
    }
    if (e.channel === 'mb-pdf-toolbar-cmd') {
      // 自带 PDF 阅读器顶部工具栏的按钮（缩放/查找/打开文件），
      // 走与智能体 control_document 同一个调度器；翻页类按钮阅读器内部自理。
      const payload = (e.args && e.args[0]) || {};
      const tbArgs = payload.args || {};
      if (tbArgs.action === 'toolbar_ready') {
        // 工具栏刚就绪：把当前缩放百分比推过去，标签不再停留在默认 100%。
        // 必须传本标签的 tab：无参会取「活动标签」的缩放——会话恢复时多个
        // 后台 PDF 陆续上报就绪，会拿到活动页的百分比，首次放大跳度过大。
        pushZoomToPdfToolbar(wv, Math.pow(1.2, tab.zoomLevel || 0) * 100);
        // 恢复「适应宽度」状态：由阅读器按当前宽度重新计算缩放。
        try { wv.send('mb-pdf-fit-push', { fit: !!tab.fitWidth }); } catch (_) { /* 页面未就绪 */ }
        // 恢复夜间阅读状态：阅读器按推送值挂类名（黑底白字 + 按钮高亮）。
        pushDocDarkToPdfToolbar(wv, tab.url);
        return;
      }
      if (tbArgs.action === 'fit_state') {
        setTabFitWidth(tab, !!tbArgs.fit);
        return;
      }
      if (tbArgs.action === 'speak_ocr') {
        // PDF 朗读的扫描件兜底：guest 等着回注，必须总是应答（失败也回注）。
        handlePdfSpeakOcr(tab, wv, tbArgs.page);
        return;
      }
      // 传入按钮所属标签：并排视图里 PDF 工具栏可能来自非活动标签，
      // 缩放要落到那个标签，而不是当前活动标签。
      mbDocCommand(tbArgs, tab).catch(() => { /* 调度器内部已兜底 */ });
      return;
    }
    if (e.channel === 'mb-shortcut') {
      // 网页聚焦时宿主收不到 keydown，guest 转发到这里走同一套快捷键逻辑。
      const payload = e.args && e.args[0] ? e.args[0] : {};
      handleAppShortcut(!!payload.ctrl, !!payload.shift, payload.key);
      return;
    }
    if (e.channel === 'mb-page-handler-error') {
      // guest 里的页内处理器抛了异常。
      // 这类错误在页面上**完全不可见**（用户只会觉得「右键没反应」），
      // 必须在这里记下来，否则排查时毫无线索。
      const payload = (e.args && e.args[0]) || {};
      console.error('[page-handler] ' + (payload.handler || '?') + ' 抛异常: ' +
        (payload.message || '') + (payload.stack ? '\n' + payload.stack : ''));
      return;
    }
    if (e.channel === 'mb-window-drag') {
      // 网页内容区（guest 进程）里的 Alt+左键，由 webview-preload 检测后转发。
      // 复用宿主的同一套开始/结束逻辑，主进程侧无需区分事件来自哪个进程。
      const payload = (e.args && e.args[0]) || {};
      const hook = window.__mbAltDrag;
      if (!hook) return;
      if (payload.action === 'start') hook.begin(payload.x || 0, payload.y || 0);
      else hook.end();
      return;
    }
    if (e.channel === 'mb-page-pointer-down') {
      // 网页内容区左键点击 → 关闭浮层。
      // 必须在 mousedown 阶段就关掉：浮层是高层 UI，若等 click（mouseup 之后）
      // 才消失，视觉上会「点下去浮层还在、松手才消失」。
      // 并排视图里点哪一列就激活哪个标签，Ctrl+W / Ctrl+F 等快捷键随之作用于该列。
      if (tileMode && tab.id !== activeTabId) setActiveTab(tab.id);
      hideContextMenu();
      // 收藏夹弹层同理：它原本只在**外壳 document** 上监听 click，
      // 而 <webview> 是独立 guest 进程，网页内的点击不会冒泡到外壳 document，
      // 表现为「点网页内容区，收藏弹层不消失」。
      // 与右键菜单共用这个通道，两者都是「点外部关闭」的浮层。
      closeBookmarksPopover();
      // 设置/历史/下载面板原本只在外壳 document 上监听点击，
      // 点网页内容区时同样关不掉，这里一并收起（与外壳点击的行为保持一致）。
      closePanelsOnOutsideClick();
      return;
    }
    if (e.channel === 'mb-eraser-esc') {
      // 页面侧橡皮擦被 Esc 退出（element-eraser.js 的捕获处理器已同步停掉页面拾取器）：
      // 同步宿主状态与按钮。否则 eraserActive 残留，既「按钮亮着但功能已关」，
      // 又会在下次导航/刷新时被 dom-ready 按残留状态静默重新注入（橡皮擦复活）。
      if (eraserActive) {
        eraserActive = false;
        setEraserButtonState(false);
      }
      return;
    }
    if (e.channel === 'mb-context-menu') {
      const payload = e.args && e.args[0] ? e.args[0] : {};
      const link = payload.link;
      // 并排视图里右键某一列时，菜单动作（刷新/后退/选中文字处理等）应作用于被右键的那一列。
      if (tileMode && tab.id !== activeTabId) setActiveTab(tab.id);
      const pt = guestPointToHost(wv, payload.x, payload.y, payload.dpr);
      const x = pt.x;
      const y = pt.y;
      // 选中文字优先：即使用户在链接上拖选，意图多半也是收藏/复制这段文字。
      // 无选中且命中链接 → 链接菜单；都没有 → 通用菜单（含无框模式开关）。
      if (payload.selection && String(payload.selection).trim()) {
        showSelectionContextMenu(x, y, payload);
      } else if (link && link.url) {
        showContextMenu(x, y, link.url);
      } else {
        showPageContextMenu(x, y);
      }
      return;
    }
    if (e.channel === 'mb-page-title') {
      // 页面级标题（og:title 优先）：跨域 iframe 里的视频没有 DOM 标题可用，
      // 没有它这类下载就只能存成网站名。
      lastPageSmartTitle = String((e.args && e.args[0]) || '').trim();
      lastPageSmartTitleWv = wv;
      return;
    }
    if (e.channel === 'mb-videos-updated') {
      lastPageVideos = (e.args && e.args[0]) || [];
      lastPageVideosWv = wv; // 登记来源：requestDomVideos 据此判断列表是否属于当前标签
      // 唤醒正在等这次上报的调用方（工具栏「下载视频」按钮）
      const waiters = videoReportWaiters;
      videoReportWaiters = [];
      waiters.forEach((f) => {
        try {
          f();
        } catch (_) {
          /* ignore */
        }
      });
      return;
    }
    if (e.channel === 'mb-video-context-menu') {
      const payload = e.args && e.args[0] ? e.args[0] : {};
      // async：内部 await 嗅探结果；异常要接住，避免 unhandled rejection
      showVideoContextMenu(payload, wv).catch(() => {});
      return;
    }
  });
  wv.addEventListener('will-navigate', (e) => {
    const u = e.url;
    if (!/^(https?:|about:|file:|mb-view:)/i.test(u)) {
      e.preventDefault();
      openExternalUrl(u);
    }
  });
  // 透明模式：webview 就绪后按当前透明状态注入/保持页面背景透明 CSS
  // 页面自身的缩放变化（Ctrl+滚轮等 Chromium 原生缩放）也要同步到按钮上。
  //
  // 原生缩放不经过应用，tab.zoomLevel 不会变，按钮会一直显示 100%，
  // 而页面其实已经被放大 —— 用户看到「按钮显示 100%、页面却不是 100%」，
  // 点按钮也只会重置应用自己的档位，状态始终对不上。
  // 这里把 webview 报告的实际 level 同步回来，两者就一致了。
  wv.addEventListener('zoom-changed', (e) => {
    if (typeof e.zoomLevel !== 'number') return;
    // 原生 Ctrl+滚轮/键盘缩放属于用户主动缩放，退出适应宽度保持态。
    leaveFitModeForManualZoom(tab);
    tab.zoomLevel = e.zoomLevel;
    // PDF 阅读器工具栏缩放标签同步
    pushZoomToPdfToolbar(wv, Math.pow(1.2, e.zoomLevel) * 100);
    if (tab.id === activeTabId) updateZoomIndicator();
  });

  wv.addEventListener('dom-ready', () => {
    // 新增能力（用户脚本注入 / 阅读模式状态复位）需要在页面就绪时得到通知。
    try {
      if (typeof window.__mbOnGuestReady === 'function') window.__mbOnGuestReady(tab);
    } catch (_) { /* 新增能力出错不能影响既有功能 */ }
    // PDF 阅读器脚本已在 dom-ready 前执行并注册好监听；此时就先同步一次当前
    // 应用缩放，让工具栏在骨架建好、真正露面之前拿到反向缩放倍率。否则恢复
    // 了高倍率的 PDF 会在启动阶段先显示巨大按钮/页码，等 toolbar_ready 才恢复。
    pushZoomToPdfToolbar(wv, Math.pow(1.2, tab.zoomLevel || 0) * 100);
    // 导航后主进程会清空该 webContents 的嗅探候选并推一次汇总；这里再补一次
    // 本地刷新，避免「清空推送」早于 webview 就绪导致角标残留旧数量。
    if (typeof scheduleVideoBadgeRefresh === 'function') scheduleVideoBadgeRefresh();
    if (isTransparent()) applyPageTransparent(wv, true);
    // 去粗体：preload 此刻才刚就绪，之前发的 mb-debold-frames 消息它听不到
    // （webview.send 在 preload 加载完成前发出会丢失），这里补发一次。
    // 用 force=true 让主文档的 insertCSS 也重新注入一遍 —— 导航会清掉旧样式。
    if (deboldEnabled) applyPageDebold(wv, true, true);
    if (grayscaleEnabled) applyPageGrayscale(wv, true);
    // 夜间阅读：PDF 阅读器 API / 转换文档深色属性 / 文本页注入，导航后一并补放。
    applyDocDarkToTab(tab, true);
    // 完全透明模式同理：页面导航后需重新注入「清掉所有元素背景」的 CSS，
    // 否则表现为「刷新后退回普通透明模式」。
    if (isFullTransparent()) applyPageFullTransparent(wv, true);
    // 页面导航后主世界上下文会被清空，之前注入的橡皮擦脚本随之消失。
    // 若用户正处于擦除模式，必须重新注入，否则表现为「刷新后橡皮擦失灵」。
    // WeakSet 记的是「这个 webview 曾经注入过」，导航后要主动失效重来。
    // 不限定活动标签：后台标签导航完，切回来时也应立即可用。
    if (eraserActive) {
      eraserInjected.delete(wv);
      applyEraser(wv, true);
    }
  });
}

// ---------- 侧边栏（左侧，可收起/展开） ----------
// 展开后暂时是空白页；状态记住在 localStorage，下次启动保持上次的展开/收起。
const sidebarToggleBtn = document.getElementById('sidebar-toggle');
const sidebarResizer = document.getElementById('sidebar-resizer');
const SIDEBAR_KEY = 'mb_sidebar_collapsed';
const SIDEBAR_WIDTH_KEY = 'mb_sidebar_width';
const SIDEBAR_MIN_W = 160;
const SIDEBAR_DEFAULT_W = 260;

/** 侧边栏最大宽度 = 应用窗口宽度的四分之三（极窄窗口下不低于最小宽度）。 */
function maxSidebarWidth() {
  return Math.max(SIDEBAR_MIN_W, Math.round(window.innerWidth * 0.75));
}
let currentSidebarWidth = SIDEBAR_DEFAULT_W;

// 侧边栏切换期间锁定浏览器主体（.app-main）宽度，直到窗口 resize 在渲染层生效。
// 否则切换瞬间到主进程 setBounds 生效之间，webview 会先变窄/变宽再恢复，
// 即使最终尺寸相同，中间帧也会触发页面重排/重绘（视觉上就是刷新闪烁）。
const appMainEl = document.querySelector('.app-main');
let sidebarAdjustPending = 0;

function releaseSidebarHoldWhenSettled() {
  if (sidebarAdjustPending > 0) return;
  document.body.classList.remove('sidebar-adjusting');
  document.body.style.removeProperty('--sidebar-hold-w');
  document.body.classList.remove('sidebar-no-animation');
}

/** 等待渲染层拿到新的窗口宽度（窗口 resize 已生效），再释放宽度锁定。
 *  同时监听 resize 事件与定时轮询，避免窗口被遮挡/后台节流时 rAF 不触发。 */
function waitForWindowWidth(targetWidth) {
  return new Promise((resolve) => {
    if (!(targetWidth > 0) || Math.abs(window.innerWidth - targetWidth) <= 1) {
      return resolve();
    }
    let done = false;
    let timer = 0;
    const finish = () => {
      if (done) return;
      done = true;
      window.removeEventListener('resize', onResize);
      clearTimeout(timer);
      clearInterval(poll);
      resolve();
    };
    const onResize = () => {
      if (Math.abs(window.innerWidth - targetWidth) <= 1) finish();
    };
    window.addEventListener('resize', onResize);
    const poll = setInterval(onResize, 16);
    // 兜底：即使 resize 通知异常也不无限期锁定
    timer = setTimeout(finish, 300);
  });
}

/** 等待浏览器完成 n 帧绘制（带超时兜底，避免后台节流时卡住）。 */
function waitForPaintedFrames(n) {
  return new Promise((resolve) => {
    let left = Math.max(1, n | 0);
    let done = false;
    let timer = 0;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const step = () => {
      if (--left <= 0) return finish();
      requestAnimationFrame(step);
    };
    timer = setTimeout(finish, 150);
    requestAnimationFrame(step);
  });
}

/** 侧边栏当前/目标可见宽度 */
function sidebarVisibleWidth(collapsed) {
  return collapsed ? 0 : currentSidebarWidth;
}

/** 切换侧边栏的 DOM 外观与持久化状态（不含窗口尺寸调整） */
function updateSidebarUiState(on) {
  document.body.classList.toggle('sidebar-collapsed', on);
  if (sidebarToggleBtn) {
    sidebarToggleBtn.setAttribute('aria-pressed', on ? 'false' : 'true');
    sidebarToggleBtn.title = on ? '展开侧边栏' : '收起侧边栏';
    sidebarToggleBtn.setAttribute('aria-label', on ? '展开侧边栏' : '收起侧边栏');
    const use = sidebarToggleBtn.querySelector('use');
    if (use) use.setAttribute('href', on ? '#i-sidebar-expand' : '#i-sidebar-collapse');
  }
  try {
    localStorage.setItem(SIDEBAR_KEY, on ? '1' : '0');
  } catch (_) {
    /* 隐私模式下 localStorage 可能不可用，忽略即可 */
  }
}

/** 锁定浏览器主体宽度并关闭侧边栏过渡，直到窗口调整完成 */
function lockSidebarLayoutUntilAdjusted() {
  if (sidebarAdjustPending === 0 && appMainEl) {
    const w = Math.round(appMainEl.getBoundingClientRect().width * 100) / 100;
    document.body.style.setProperty('--sidebar-hold-w', w + 'px');
    document.body.classList.add('sidebar-adjusting');
  }
  document.body.classList.add('sidebar-no-animation');
  void document.body.offsetWidth;
}

/** 当前窗口是否满足「带遮罩切换侧边栏」的条件（桌面正式窗口）。
 *  透明 / 完全透明模式同样走遮罩：遮罩窗口本身是透明窗口、按截图的 alpha
 *  通道显示，切换期间主窗口由主进程临时隐藏（opacity=0），遮罩透明处直接
 *  透出桌面（见 sidebar-cover.js），避免透明模式下 resize 中间帧裸露。 */
function sidebarCoverEligible() {
  const api = window.electronAPI;
  const hasSyncApi = !!(api &&
    typeof api.canAdjustWindowForSidebarSync === 'function' &&
    typeof api.adjustWindowForSidebarSync === 'function');
  const canSyncAdjust = hasSyncApi && !!api.canAdjustWindowForSidebarSync();
  return !!(canSyncAdjust && appMainEl && api &&
    typeof api.sidebarCoverPrepare === 'function' &&
    typeof api.sidebarCoverHide === 'function');
}

// 侧边栏展开/收起统一入口（锁定布局 → 更新外观 → 调整窗口 → 等宽度生效 → 释放锁定）：
//  - 默认无遮罩（启动初始化、遮罩准备失败回退）；
//  - opts.cover 为 true 且满足条件时，先盖置顶遮罩再调整窗口，待主窗口绘制完新帧后撤掉，
//    避免 Windows 上窗口移动/缩放瞬间露出旧画面造成「闪一下」。
async function setSidebarCollapsed(collapsed, opts) {
  const o = opts || {};
  const on = !!collapsed;
  const wasCollapsed = document.body.classList.contains('sidebar-collapsed');
  const allowAdjust = o.adjustWindow !== false;
  const delta = wasCollapsed !== on
    ? sidebarVisibleWidth(on) - sidebarVisibleWidth(wasCollapsed)
    : 0;
  const api = window.electronAPI;
  const hasSyncApi = !!(api &&
    typeof api.canAdjustWindowForSidebarSync === 'function' &&
    typeof api.adjustWindowForSidebarSync === 'function');
  // 正式窗口先问主进程能否调整（最大化/全屏/最小化时不能）。
  // 不能调整时保持原有的侧边栏过渡动画，不做宽度锁定。
  const canSyncAdjust = hasSyncApi && api.canAdjustWindowForSidebarSync();
  const wantAdjust = !!(allowAdjust && delta && api &&
    (hasSyncApi ? canSyncAdjust : typeof api.adjustWindowForSidebar === 'function'));
  const wantCover = !!(o.cover && wantAdjust && canSyncAdjust && appMainEl && api &&
    typeof api.sidebarCoverPrepare === 'function' &&
    typeof api.sidebarCoverHide === 'function');

  if (!wantCover) {
    if (wantAdjust) {
      lockSidebarLayoutUntilAdjusted();
    }
    updateSidebarUiState(on);
    if (!wantAdjust) return;
    sidebarAdjustPending++;
    const innerWBefore = window.innerWidth;
    const finish = (res) => {
      const next = res && res.bounds;
      if (!next || !next.width) return Promise.resolve();
      const widthDelta = next.width - res.prevWidth;
      return waitForWindowWidth(innerWBefore + widthDelta);
    };
    if (canSyncAdjust) {
      let res = null;
      try {
        res = api.adjustWindowForSidebarSync(delta);
      } catch (_) {
        res = null;
      }
      await finish(res).catch(() => {});
    } else {
      await Promise.resolve()
        .then(() => api.adjustWindowForSidebar(delta))
        .catch(() => null)
        .then(finish)
        .catch(() => {});
    }
    sidebarAdjustPending--;
    releaseSidebarHoldWhenSettled();
    return;
  }

  // ---- 带遮罩路径 ----
  let coverOpen = false;
  let locked = false;
  let pendingAdded = false;
  try {
    const ar = appMainEl.getBoundingClientRect();
    const bgColor = getComputedStyle(document.body).backgroundColor || '#f5f7fa';
    const prep = await api.sidebarCoverPrepare({
      mode: on ? 'collapse' : 'expand',
      delta,
      rect: { x: ar.x, y: ar.y, width: ar.width, height: ar.height },
      bgColor,
      // 透明模式：遮罩按截图 alpha 显示、主窗口切换期间临时隐藏（见 sidebar-cover.js）
      transparent: isTransparent() || isFullTransparent()
    });
    if (!prep || !prep.ok) {
      // 遮罩准备失败：退回无遮罩路径
      return setSidebarCollapsed(on, Object.assign({}, o, { cover: false }));
    }
    coverOpen = true;
    lockSidebarLayoutUntilAdjusted();
    locked = true;
    updateSidebarUiState(on);
    if (!on && typeof api.sidebarCoverShowSidebar === 'function') {
      // 先让主窗口把展开后的侧边栏画出来（此时被页面遮罩盖住），再截图
      await waitForPaintedFrames(2);
      const sb = document.getElementById('sidebar');
      const sr = sb ? sb.getBoundingClientRect() : null;
      if (sr && sr.width > 0 && sr.height > 0) {
        await api.sidebarCoverShowSidebar({
          rect: { x: sr.x, y: sr.y, width: sr.width, height: sr.height }
        });
      }
    }
    sidebarAdjustPending++;
    pendingAdded = true;
    const innerWBefore = window.innerWidth;
    let res = null;
    try {
      res = api.adjustWindowForSidebarSync(delta);
    } catch (_) {
      res = null;
    }
    if (res && res.bounds) {
      await waitForWindowWidth(innerWBefore + (res.bounds.width - res.prevWidth));
    }
    // 等主窗口把新布局真正画出来后再撤遮罩
    await waitForPaintedFrames(2);
    await api.sidebarCoverHide();
    coverOpen = false;
    sidebarAdjustPending--;
    pendingAdded = false;
    releaseSidebarHoldWhenSettled();
  } catch (_) {
    if (coverOpen) {
      try { await api.sidebarCoverHide(); } catch (_2) { /* ignore */ }
    }
    if (pendingAdded) sidebarAdjustPending = Math.max(0, sidebarAdjustPending - 1);
    if (locked) releaseSidebarHoldWhenSettled();
  }
}

// 点击按钮切换侧边栏：与 setSidebarCollapsed 共用同一套实现，桌面窗口（含透明模式）启用遮罩路径，
// 最大化/全屏等不能调整窗口的场景退回无遮罩路径。
let sidebarToggleBusy = false;

async function toggleSidebarByClick() {
  if (sidebarToggleBusy) return;
  const wasCollapsed = document.body.classList.contains('sidebar-collapsed');
  const on = !wasCollapsed;
  if (!sidebarCoverEligible()) {
    setSidebarCollapsed(on);
    return;
  }
  sidebarToggleBusy = true;
  try {
    await setSidebarCollapsed(on, { cover: true });
  } finally {
    sidebarToggleBusy = false;
  }
}

/** 应用侧边栏宽度（同时驱动 sidebar 宽度与拖拽手柄位置），并按需持久化。 */
function setSidebarWidth(width, persist = true) {
  const w = Math.max(SIDEBAR_MIN_W, Math.min(maxSidebarWidth(), Math.round(width)));
  currentSidebarWidth = w;
  document.documentElement.style.setProperty('--sidebar-width', w + 'px');
  if (persist) {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(w));
    } catch (_) {
      /* 隐私模式下忽略 */
    }
  }
  return w;
}

// 供独立注入的面板（执行产物详情栏）临时调整侧边栏：改宽度不写 localStorage，
// 面板关闭后可恢复原宽度。
window.mbSidebar = {
  width: () => currentSidebarWidth,
  max: () => maxSidebarWidth(),
  setWidth: (w) => setSidebarWidth(w, false),
  // 与点击切换同一路径（满足条件时同样使用遮罩），避免外部调用与点击行为不一致
  setCollapsed: (on) => setSidebarCollapsed(!!on, { cover: sidebarCoverEligible() })
};

(function initSidebar() {
  let collapsed = false;
  let savedWidth = SIDEBAR_DEFAULT_W;
  try {
    collapsed = localStorage.getItem(SIDEBAR_KEY) === '1';
    const raw = parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY), 10);
    if (Number.isFinite(raw)) savedWidth = raw;
  } catch (_) {
    /* 同上 */
  }
  setSidebarWidth(savedWidth, false);
  setSidebarCollapsed(collapsed, { adjustWindow: false });
  // 窗口缩小时上限跟着变小，已保存的宽度若超限则收敛（变化时才写 localStorage）
  window.addEventListener('resize', () => {
    const max = maxSidebarWidth();
    if (currentSidebarWidth > max) setSidebarWidth(max);
  });
  if (sidebarToggleBtn) {
    sidebarToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSidebarByClick();
    });
  }
})();

// 拖拽手柄调宽。
// 用 mouse 事件而非 pointer：Electron 的 webContents.sendInputEvent 只发鼠标事件。
// move/up 挂在 window 上；拖拽期间显示 #sidebar-drag-shield 透明遮罩覆盖 webview，
// 否则指针进入网页区域后宿主页面收不到 mousemove，向右拖会卡住。
(function initSidebarResizer() {
  if (!sidebarResizer) return;
  let dragging = false;
  let startX = 0;
  let startW = SIDEBAR_DEFAULT_W;

  sidebarResizer.addEventListener('mousedown', (e) => {
    // 仅在侧边栏展开时允许拖动；收起时手柄已被 pointer-events:none 屏蔽
    if (document.body.classList.contains('sidebar-collapsed')) return;
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    startX = e.clientX;
    startW = Math.round(sidebarResizer.getBoundingClientRect().left + 4) || SIDEBAR_DEFAULT_W;
    document.body.classList.add('sidebar-resizing');
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    e.preventDefault();
    // 指针在右边 → 变宽；在左边 → 变窄
    setSidebarWidth(startW + (e.clientX - startX), true);
  });

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('sidebar-resizing');
  };
  window.addEventListener('mouseup', endDrag);
  // 兜底：拖拽中鼠标松开事件可能因指针已离开窗口 / 窗口失焦而丢失，
  // 一旦漏掉，全屏透明遮罩会一直盖住页面（含侧边栏输入框），导致点不进、输不了。
  window.addEventListener('mouseleave', endDrag);
  window.addEventListener('blur', endDrag);
  const shieldEl = document.getElementById('sidebar-drag-shield');
  if (shieldEl) shieldEl.addEventListener('mouseup', endDrag);
})();

// ---------- 工具栏事件（作用于当前活动标签） ----------
urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') navigate(urlInput.value);
});
goBtn.addEventListener('click', () => navigate(urlInput.value));
homeBtn.addEventListener('click', () => {
  const wv = activeWebview();
  if (!wv) return;
  wv.src = homeUrl();
  urlInput.value = homeUrl();
});
if (openFileBtn) openFileBtn.addEventListener('click', openLocalFile);
reloadBtn.addEventListener('click', () => {
  const t = activeTab();
  if (!t) return;
  if (t.loading) t.webview.stop();
  else t.webview.reload();
});
backBtn.addEventListener('click', () => {
  const wv = activeWebview();
  if (wv) wv.goBack();
});
forwardBtn.addEventListener('click', () => {
  const wv = activeWebview();
  if (wv) wv.goForward();
});
bookmarkBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleBookmark();
});
videoDlBtn.addEventListener('click', () => {
  requestAndDownloadVideo();
});

savePageBtn.addEventListener('click', (e) => {
  // 阻止冒泡：否则同一个 click 会触发 document 的「点菜单外关闭」逻辑，导致菜单刚弹出就被关掉（表现为「点击没反应」）
  e.stopPropagation();
  showSavePageMenu(savePageBtn);
});

// ---------- 橡皮擦（删除页面元素）----------
// 交互：点按钮进入「擦除模式」→ 鼠标悬停高亮目标元素 → 点击删除该元素及其全部子元素。
// 再点一次按钮（或在页面里按 Esc）退出擦除模式。
//
// 实现说明（为什么不用 DevTools 的 Ctrl+Shift+C 拾取器）：
// <webview> 的 openDevTools() 只有 docked/undocked/detach 三种模式，
// 没有「不显示窗口」的选项；即使 detach 后立刻 closeDevTools()，拾取器也随DevTools 前端销毁。
// 更关键的是 DevTools 拾取器本身**没有删除 DOM 节点的能力**，只能改样式/复制外链。
// 因此这里在页面主世界自绘拾取器，视觉与交互对齐 DevTools 元素检查器，但点击直接删除。
//
// 橡皮擦（删除页面元素）状态。提前到全局变量区声明：setActiveTab() 等
// 靠前的函数也会读它，避免声明顺序靠后引起的 TDZ 困扰。
let eraserActive = false;
/** 已注入过橡皮擦脚本的 webview，避免重复注入（重复注入会导致监听器叠加、一次点击删多次）。 */
const eraserInjected = new WeakSet();

// 注入方式：把本地 element-eraser.js 读成文本，用 executeJavaScript 注入到页面**主世界**。
// 必须注入主世界而非隔离世界（preload），因为要操作页面真实的 DOM。

/** 读取本地橡皮擦脚本源码（浏览器端无 fs，走同步 XHR）。 */
function loadEraserSource() {
  if (loadEraserSource._cached) return loadEraserSource._cached;
  try {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'element-eraser.js', false); // 同步：注入必须一次完成
    xhr.send(null);
    loadEraserSource._cached = xhr.responseText;
  } catch (_) {
    loadEraserSource._cached = null;
  }
  return loadEraserSource._cached;
}

/**
 * 向指定 webview 注入橡皮擦脚本并设置启用状态。
 * @param {boolean} on 是否启用（false 时只停用，不重复注入）
 */
function applyEraser(wv, on) {
  if (!wv || typeof wv.executeJavaScript !== 'function') return;
  // 停用时无需注入脚本，直接调用已挂载的全局函数即可
  if (!on) {
    if (!eraserInjected.has(wv)) return;
    wv.executeJavaScript('try{ window.__mbEraserToggle && window.__mbEraserToggle(false); }catch(e){}')
      .catch(() => {});
    return;
  }

  if (eraserInjected.has(wv)) {
    wv.executeJavaScript('try{ window.__mbEraserToggle && window.__mbEraserToggle(true); }catch(e){}')
      .catch(() => {});
    return;
  }

  const src = loadEraserSource();
  if (!src) {
    toast('橡皮擦脚本加载失败');
    return;
  }
  // 注入脚本：element-eraser.js 执行时会把 start/stop 挂到 window 上，
  // 这里只补一个统一切换入口 __mbEraserToggle，启停都走它。
  // 注：页面内按 Esc 停用页面侧拾取器后，webview-preload 会在捕获阶段经
  // data-mb-eraser 属性察觉（它先于橡皮擦的 Esc 处理器触发）并经 mb-eraser-esc
  // 通道同步宿主状态——按钮与功能不会再「亮着但已关」，导航也不会静默复活。
  const code =
    'try{' +
    src +
    '\n;window.__mbEraserToggle=function(on){try{on?window.__mbEraserStart():window.__mbEraserStop();}catch(e){}};' +
    'window.__mbEraserToggle(true);' +
    '}catch(e){console.error("[mb] eraser inject failed", e);}';
  wv.executeJavaScript(code)
    .then(() => {
      eraserInjected.add(wv);
    })
    .catch((err) => {
      console.error('[mb] eraser inject failed', err);
      toast('橡皮擦无法作用于该页面');
    });
}

/** 更新按钮的选中态（aria-pressed + title 提示）。 */
function setEraserButtonState(on) {
  eraserActive = !!on;
  if (!eraserBtn) return;
  eraserBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  eraserBtn.title = on
    ? '橡皮擦已开启：点击页面元素即可删除（再次点击按钮退出）'
    : '橡皮擦：选中后点击页面元素即可删除该元素及其全部子元素';
}

/** 对当前活动标签页的 webview 应用橡皮擦状态。 */
function applyEraserToActiveTab(on) {
  const wv = activeWebview();
  if (wv) applyEraser(wv, on);
}

eraserBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const next = !eraserActive;
  setEraserButtonState(next);
  applyEraserToActiveTab(next);
  if (next) toast('橡皮擦已开启：点击页面元素即可删除');
});

// 无边框窗口控制：最小化 / 最大化切换 / 关闭（系统标题栏已隐藏，由工具栏按钮承接）
if (window.electronAPI && window.electronAPI.windowControl) {
  const winMin = document.getElementById('win-min');
  const winMax = document.getElementById('win-max');
  const winClose = document.getElementById('win-close');
  if (winMin) winMin.addEventListener('click', () => window.electronAPI.windowControl('min'));
  if (winMax) winMax.addEventListener('click', () => window.electronAPI.windowControl('max'));
  if (winClose) winClose.addEventListener('click', () => window.electronAPI.windowControl('close'));
}

function navigate(input) {
  const wv = activeWebview();
  if (!wv) return;
  const url = normalizeUrl(input);
  if (!url) return;
  wv.src = url;
  urlInput.blur();
}

/**
 * 打开本地文件：主进程弹框，只允许内嵌可渲染类型（PDF/网页/文本/图片/音视频）。
 * 非内嵌类型在主进程就被拒绝（文件框也不显示这些类型），这里只负责开标签。
 */
async function openLocalFile() {
  if (!window.electronAPI || !window.electronAPI.openLocalFile) {
    toast('当前环境不支持打开本地文件');
    return;
  }
  try {
    const r = await window.electronAPI.openLocalFile();
    if (!r || !r.ok) {
      if (r && r.canceled) return;
      toast((r && r.error) || '打开本地文件失败');
      return;
    }
    createTab(r.url);
  } catch (e) {
    toast('打开本地文件失败：' + ((e && e.message) || e));
  }
}

// ---------- 收藏夹（支持文件夹，树形结构） ----------
// 内存中持有唯一 live 根节点：所有读写都作用在同一棵树上，避免重复解析造成引用不一致。
let _bmRoot = null;

function getBookmarks() {
  if (!_bmRoot) {
    try {
      const data = loadUserStoreMigrated('bookmarks', 'mb_bookmarks');
      if (data) _bmRoot = window.BookmarksIO.normalizeRoot(data);
    } catch (_) {
      /* ignore */
    }
    if (!_bmRoot) {
      _bmRoot = {
        type: 'folder',
        title: '',
        children: DEFAULT_BOOKMARKS.map((b) => ({ type: 'bookmark', title: b.title, url: b.url }))
      };
    }
  }
  return _bmRoot;
}

function saveBookmarks(root) {
  _bmRoot = root;
  persistUserStore('bookmarks', 'mb_bookmarks', root);
}

function resetBookmarks() {
  _bmRoot = null;
  deleteUserStore('bookmarks', 'mb_bookmarks');
}

// 在树中查找包含 target 节点的父文件夹（target 为根时返回 null）。
function findParentFolder(root, target) {
  for (const c of root.children || []) {
    if (c === target) return root;
    if (c.type === 'folder') {
      const f = findParentFolder(c, target);
      if (f) return f;
    }
  }
  return null;
}

// 把源树合并进目标树：同名文件夹递归合并，书签按 url 全局去重。
function mergeBookmarks(target, src) {
  let added = 0;
  const seen = new Set(window.BookmarksIO.flattenBookmarks(target).map((b) => b.url));
  (function walk(t, s) {
    (s.children || []).forEach((sc) => {
      if (sc.type === 'bookmark') {
        if (!seen.has(sc.url)) {
          t.children.push({ type: 'bookmark', title: sc.title, url: sc.url });
          seen.add(sc.url);
          added++;
        }
      } else {
        let f = t.children.find((c) => c.type === 'folder' && c.title === sc.title);
        if (!f) {
          f = { type: 'folder', title: sc.title, children: [] };
          t.children.push(f);
          added++;
        }
        walk(f, sc);
      }
    });
  })(target, src);
  return added;
}

function renderBookmarks() {
  const root = getBookmarks();
  bookmarksBar.innerHTML = '';
  root.children.forEach((node) => {
    if (node.type === 'folder') {
      const item = document.createElement('button');
      item.className = 'bookmark folder';
      item.title = '打开文件夹：' + node.title;
      item.textContent = '📁 ' + node.title;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        openBookmarksPopover(node);
      });
      bookmarksBar.appendChild(item);
      return;
    }
    const item = document.createElement('button');
    item.className = 'bookmark';
    // 名称为空时只显示图标，tooltip 仍保留地址以便识别是哪一个站点
    item.title = node.url;

    const title = String(node.title || '');
    if (!title) item.classList.add('bm-icon-only');

    // 收藏夹栏也显示站点图标（书签节点里的 icon 字段，
    // 老书签没有就按站点约定猜 /favicon.ico）。
    // 与收藏夹面板的区别：栏里空间紧凑，有名称时加载失败就直接隐藏图标；
    // 名称为空时改用通用站点标记，否则按钮里什么都不剩。
    const iconSrc = node.icon || guessFaviconUrl(node.url);
    const onIconFail = (icon) => {
      if (!icon || !icon.isConnected) return;
      icon.remove();
      if (!title) {
        const ph = document.createElement('span');
        ph.className = 'bm-icon-ph';
        ph.textContent = '🌐';
        item.appendChild(ph);
      }
    };
    if (iconSrc) {
      const icon = document.createElement('img');
      icon.className = 'bm-bar-favicon';
      icon.alt = '';
      icon.loading = 'lazy';
      icon.addEventListener('error', () => onIconFail(icon));
      icon.src = iconSrc;
      item.appendChild(icon);
      // 超时兜底：请求被挂起时（代理拦截等）既不 error 也不 load，
      // 图标会一直空着 —— 超时未完成就当失败处理。
      setTimeout(() => {
        if (icon.isConnected && !icon.complete) onIconFail(icon);
      }, 4000);
    } else if (!title) {
      const ph = document.createElement('span');
      ph.className = 'bm-icon-ph';
      ph.textContent = '🌐';
      item.appendChild(ph);
    }

    if (title) {
      const label = document.createElement('span');
      label.className = 'bm-label';
      label.textContent = title;
      item.appendChild(label);
    }
    // 整个按钮都能打开书签：名称为空时只剩图标，图标必须可点击。
    // 删除按钮的 click 里有 stopPropagation，不会误触发导航。
    item.addEventListener('click', () => {
      const wv = activeWebview();
      const target = normalizeUrl(node.url);
      if (wv) wv.src = target;
      urlInput.value = displayUrlOf(target);
    });

    const del = document.createElement('span');
    del.className = 'bm-del';
    del.textContent = '×';
    del.title = '删除收藏';
    del.addEventListener('click', (ev) => {
      ev.stopPropagation();
      window.BookmarksIO.removeBookmarkByUrl(getBookmarks(), node.url);
      saveBookmarks(getBookmarks());
      renderBookmarks();
      refreshBookmarkStar();
    });
    item.appendChild(del);

    bookmarksBar.appendChild(item);
  });
  // 管理全部收藏夹
  const manage = document.createElement('button');
  manage.className = 'bookmark manage';
  manage.textContent = '📂';
  manage.title = '管理收藏夹';
  manage.addEventListener('click', (e) => {
    e.stopPropagation();
    openBookmarksPopover(getBookmarks());
  });
  bookmarksBar.appendChild(manage);
}

// ---------- 收藏夹弹出层（浏览 / 新建文件夹 / 收藏到此处 / 删除 / 重命名 / 编辑书签） ----------
let _bmCurrent = null; // 当前查看的文件夹节点（树中真实引用）
let _bmEditing = null; // 正在编辑的书签节点（树中真实引用）；null 表示不在编辑态
// 顶部「当前页」区域的就地编辑态。当前页对应的书签可能不在当前打开的文件夹里，
// 所以不能在列表里编辑，得直接在 header 里就地改。
let _bmHeaderEditing = null;
// 这次 header 编辑是否由「首次收藏」触发（区别于已收藏后点「修改」）。
// 首次收藏走完编辑后要恢复「收藏完即关闭弹层」的既有体验；
// 单纯修改则保持弹层打开。
let _bmHeaderEditingIsNew = false;
let _bmLastAddTargetTitle = '';
// 文件夹新建/重命名的行内编辑态：{ node, parent, isNew }。
// Electron 不支持 window.prompt（直接抛错），必须用行内输入框代替。
let _bmFolderEdit = null;

function openBookmarksPopover(folder) {
  _bmCurrent = folder || getBookmarks();
  _bmEditing = null;
  _bmHeaderEditing = null;
  _bmFolderEdit = null;
  renderBookmarksPopover();
  bmPopover.classList.remove('hidden');
}

function closeBookmarksPopover() {
  bmPopover.classList.add('hidden');
  _bmCurrent = null;
  _bmEditing = null;
  _bmHeaderEditing = null;
  _bmHeaderEditingIsNew = false;
  _bmFolderEdit = null;
}

/**
 * 猜一个站点的 favicon 地址。
 *
 * 用于**收藏之前**就存在的老书签（那时还没记录 icon），
 * 以及页面还没上报 favicon 就被收藏的情况 ——
 * 大多数站点都在根目录放 /favicon.ico，猜对了就有图标，
 * 猜错了 <img> 加载失败会自动回退到 🔗（见渲染处），不会显示破图。
 *
 * @param {string} url 页面地址
 * @returns {string} 猜测的图标地址，无从猜测时返回空串
 */
function guessFaviconUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin + '/favicon.ico';
  } catch (_) {
    return '';
  }
}

function renderBookmarksPopover() {
  // 面包屑：根 -> ... -> 当前文件夹
  bmCrumbs.innerHTML = '';
  const root = getBookmarks();
  const path = [];
  (function findPath(node, trail) {
    if (node === _bmCurrent) {
      // 命中时把沿途文件夹写回 path，否则子目录层级永远显示不出来，
      // 用户也无法点面包屑回到上级。root 时 trail 为空，只显示根屑，符合预期。
      path.push(...trail);
      return true;
    }
    for (const c of node.children || []) {
      if (c.type === 'folder' && findPath(c, trail.concat(c))) return true;
    }
    return false;
  })(root, []);
  const rootCrumb = document.createElement('span');
  rootCrumb.className = 'bm-crumb';
  rootCrumb.textContent = '全部书签';
  rootCrumb.addEventListener('click', () => openBookmarksPopover(root));
  bmCrumbs.appendChild(rootCrumb);
  path.forEach((f) => {
    const sep = document.createElement('span');
    sep.className = 'bm-crumb-sep';
    sep.textContent = '›';
    bmCrumbs.appendChild(sep);
    const c = document.createElement('span');
    c.className = 'bm-crumb';
    c.textContent = f.title || '未命名文件夹';
    c.addEventListener('click', () => openBookmarksPopover(f));
    bmCrumbs.appendChild(c);
  });

  bmList.innerHTML = '';
  // 新建文件夹时还没有树节点，编辑行放在列表开头。
  if (_bmFolderEdit && _bmFolderEdit.isNew) {
    bmList.appendChild(renderFolderEditRow());
  }
  // 兜底：_bmCurrent 可能为 null —— 例如刚收藏完时 closeBookmarksPopover()
  // 已经把它清空，而后续又有代码来刷新面板（此前会直接抛
  // "Cannot read properties of null (reading 'children')"，整个刷新中断）。
  if (!_bmCurrent) _bmCurrent = getBookmarks();
  if (!_bmCurrent.children.length) {
    const empty = document.createElement('div');
    empty.className = 'bm-empty';
    empty.textContent = '此文件夹为空';
    bmList.appendChild(empty);
  }
  _bmCurrent.children.forEach((node) => {
    // 正在重命名这个文件夹 → 渲染行内输入框取代普通行
    if (_bmFolderEdit && !_bmFolderEdit.isNew && _bmFolderEdit.node === node) {
      bmList.appendChild(renderFolderEditRow());
      return;
    }
    // 正在编辑这一条 → 渲染编辑表单，取代普通行
    if (_bmEditing === node) {
      bmList.appendChild(renderBookmarkEditRow(node));
      return;
    }
    const row = document.createElement('div');
    row.className = 'bm-row ' + (node.type === 'folder' ? 'bm-row-folder' : 'bm-row-bm');

    const main = document.createElement('button');
    main.className = 'bm-row-main';
    // 书签带站点图标（收藏时从 tab.favicon 记下），没有图标时退回 🔗 文字标记。
    if (node.type === 'folder') {
      main.textContent = '📁 ' + node.title;
    } else {
      // 名称为空 → 只显示站点图标，不渲染任何文字；图标加载失败则用 🌐 占位。
      // 名称非空 → 图标 + 标题，加载失败回退成 🔗 + 标题（原行为）。
      const title = String(node.title || '');
      const iconSrc = node.icon || guessFaviconUrl(node.url);
      let icon = null;
      const fallbackIcon = () => {
        if (!icon || !icon.isConnected) return;
        icon.remove();
        if (title) {
          main.textContent = '🔗 ' + title;
        } else {
          const ph = document.createElement('span');
          ph.className = 'bm-icon-ph';
          ph.textContent = '🌐';
          main.appendChild(ph);
        }
      };
      if (iconSrc) {
        icon = document.createElement('img');
        icon.className = 'bm-favicon';
        icon.alt = '';
        icon.loading = 'lazy';
        icon.addEventListener('error', fallbackIcon);
        icon.src = iconSrc;
        main.appendChild(icon);
        if (title) {
          const label = document.createElement('span');
          label.className = 'bm-row-label';
          label.textContent = title;
          main.appendChild(label);
        } else {
          main.classList.add('bm-icon-only');
        }
        // 超时兜底：有些环境下请求会被**挂起**（代理拦截、网络不通），
        // 此时既不触发 error 也不触发 load，complete 一直为 false ——
        // 图标就会一直空着（浏览器画个破图或什么都不画）。
        // 所以额外加一个超时：还没加载完就按失败处理。
        setTimeout(() => {
          if (icon.isConnected && !icon.complete) fallbackIcon();
        }, 4000);
      } else if (title) {
        main.textContent = '🔗 ' + title;
      } else {
        const ph = document.createElement('span');
        ph.className = 'bm-icon-ph';
        ph.textContent = '🌐';
        main.appendChild(ph);
        main.classList.add('bm-icon-only');
      }
    }
    main.title = node.type === 'folder' ? '打开文件夹：' + node.title : node.url;
    if (node.type === 'folder') {
      main.addEventListener('click', (e) => {
        e.stopPropagation();
        openBookmarksPopover(node);
      });
    } else {
      main.addEventListener('click', (e) => {
        e.stopPropagation();
        bmOpenBookmark(node);
      });
    }
    row.appendChild(main);

    if (node.type === 'folder') {
      const rename = document.createElement('button');
      rename.className = 'bm-row-act';
      rename.textContent = '✎';
      rename.title = '重命名文件夹';
      rename.addEventListener('click', (e) => {
        e.stopPropagation();
        bmRenameFolder(node);
      });
      row.appendChild(rename);
    } else {
      // 书签：编辑标题与地址
      const edit = document.createElement('button');
      edit.className = 'bm-row-act';
      edit.textContent = '✎';
      edit.title = '编辑书签';
      edit.addEventListener('click', (e) => {
        e.stopPropagation();
        bmStartEditBookmark(node);
      });
      row.appendChild(edit);
    }
    const del = document.createElement('button');
    del.className = 'bm-row-act bm-row-del';
    del.textContent = node.type === 'folder' ? '🗑' : '×';
    del.title = node.type === 'folder' ? '删除文件夹' : '删除收藏';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (node.type === 'folder') bmDeleteFolder(node);
      else {
        window.BookmarksIO.removeBookmarkByUrl(getBookmarks(), node.url);
        saveBookmarks(getBookmarks());
        renderBookmarks();
        renderBookmarksPopover();
        refreshBookmarkStar();
      }
    });
    row.appendChild(del);

    bmList.appendChild(row);
  });

  renderBmHeader();
}

/**
 * 渲染书签的编辑表单行（标题 + 地址 + 保存 / 取消）。
 *
 * 做成**行内编辑**而非弹窗：被编辑的就是列表里的这一行，
 * 原地替换最自然，也不会像 prompt 那样只能改一个字段。
 *
 * @param {object} node 被编辑的书签节点（树中真实引用）
 * @returns {HTMLElement} 表单行元素
 */
function renderBookmarkEditRow(node) {
  const row = document.createElement('div');
  row.className = 'bm-row bm-edit-row';

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'bm-edit-title';
  titleInput.value = node.title || '';
  titleInput.placeholder = '名称';

  const urlInputEl = document.createElement('input');
  urlInputEl.type = 'text';
  urlInputEl.className = 'bm-edit-url';
  urlInputEl.value = node.url || '';
  urlInputEl.placeholder = 'https://…';

  const save = document.createElement('button');
  save.className = 'bm-edit-btn bm-edit-save';
  save.textContent = '保存';
  save.title = '保存修改';

  const cancel = document.createElement('button');
  cancel.className = 'bm-edit-btn';
  cancel.textContent = '取消';
  cancel.title = '取消修改';

  function commit() {
    const t = titleInput.value.trim();
    const u = urlInputEl.value.trim();
    if (!u) {
      toast('地址不能为空');
      urlInputEl.focus();
      return;
    }
    // 名称允许为空：留空时收藏夹栏 / 弹层只显示站点图标，鼠标悬停仍显示地址。
    // 地址全局唯一：改成别的书签已有的地址会让收藏夹出现重复项，
    // 且 findBookmarkByUrl / removeBookmarkByUrl 只会命中第一个，行为混乱。
    //
    // 注意：**不能**用「findBookmarkByUrl(root,u) !== node」来判断重复 ——
    // 那是对象引用比较。收藏夹里若已存在**同一个 URL 的多个条目**
    // （历史数据或导入产生），findBookmarkByUrl 返回的是第一个命中项，
    // 它可能不是当前正在编辑的 node，于是会把「编辑自己」误判成
    // 「地址被别的收藏占用」，导致保存被拒。
    // 正确做法：找出所有占用该地址的节点，看是否**存在不是 node 的那一个**。
    const root = getBookmarks();
    const others = [];
    (function collect(n) {
      for (const c of (n && n.children) || []) {
        if (c.type === 'bookmark') {
          if (c.url === u && c !== node) others.push(c);
        } else {
          collect(c);
        }
      }
    })(root);
    if (others.length) {
      toast('该地址已被其它收藏占用');
      urlInputEl.focus();
      return;
    }
    node.title = t;
    node.url = u;
    saveBookmarks(root);
    const wasNew = _bmHeaderEditingIsNew;
    const targetTitle = _bmLastAddTargetTitle;
    _bmEditing = null;
    _bmHeaderEditing = null;
    _bmHeaderEditingIsNew = false;
    renderBookmarks();
    renderBookmarksPopover();
    refreshBookmarkStar();
    // 首次收藏：确认后恢复「收藏完即关闭弹层」的既有体验
    if (wasNew) {
      closeBookmarksPopover();
      toast('已收藏到「' + targetTitle + '」');
    } else {
      toast('已保存');
    }
  }

  save.addEventListener('click', (e) => {
    e.stopPropagation();
    commit();
  });
  function abortEdit() {
    const wasNew = _bmHeaderEditingIsNew;
    const targetTitle = _bmLastAddTargetTitle;
    _bmEditing = null;
    _bmHeaderEditing = null;
    _bmHeaderEditingIsNew = false;
    renderBookmarksPopover();
    // 首次收藏即使取消改名，收藏本身已生效，照样关闭弹层
    if (wasNew) {
      closeBookmarksPopover();
      toast('已收藏到「' + targetTitle + '」');
    }
  }
  cancel.addEventListener('click', (e) => {
    e.stopPropagation();
    abortEdit();
  });

  // 回车保存，Esc 取消
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); abortEdit(); }
  });
  urlInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); abortEdit(); }
  });

  row.appendChild(titleInput);
  row.appendChild(urlInputEl);
  row.appendChild(save);
  row.appendChild(cancel);

  // 渲染后聚焦标题并全选，便于直接改写
  setTimeout(() => {
    titleInput.focus();
    titleInput.select();
  }, 0);

  return row;
}

/** 进入书签编辑态（列表里的 ✎）。与 header 就地编辑互斥，避免同时出现两个编辑框。 */
function bmStartEditBookmark(node) {
  _bmHeaderEditing = null;
  _bmHeaderEditingIsNew = false;
  _bmEditing = node;
  renderBookmarksPopover();
}

/**
 * 按「当前页」用两种 URL 形态查找书签。
 * 背景：PDF 标签的 tab.url 是阅读器 URL（mb-view://pdf/...），bmAddCurrent 存的是它；
 * 而地址栏显示值是 displayUrlOf 解码回的 file:///...pdf。星标/弹层/header 历史上
 * 只按显示值查，永远命中不了 mb-view:// 形态的书签——星标不亮、点星标又提示
 * 「该地址已在收藏夹中」死循环。这里先查显示值、再查标签真实 URL。
 * @returns {{node: object, url: string}|null} url 是实际命中的形态（删除必须用它）。
 */
function findCurrentBookmark(root) {
  const shown = String(urlInput.value || '');
  if (shown) {
    const node = window.BookmarksIO.findBookmarkByUrl(root, shown);
    if (node) return { node: node, url: shown };
  }
  const tab = activeTab();
  const real = tab && tab.url ? String(tab.url) : '';
  if (real && real !== shown) {
    const node = window.BookmarksIO.findBookmarkByUrl(root, real);
    if (node) return { node: node, url: real };
  }
  return null;
}

function renderBmHeader() {
  const url = urlInput.value;
  bmHeader.innerHTML = '';
  if (!url) {
    _bmHeaderEditing = null;
    const info = document.createElement('div');
    info.className = 'bm-header-info';
    info.textContent = '当前没有可收藏的页面';
    bmHeader.appendChild(info);
    return;
  }
  const markedHit = findCurrentBookmark(getBookmarks());
  const marked = markedHit ? markedHit.node : null;
  // 取消收藏必须按实际命中的形态删：PDF 书签存的是 mb-view://，按显示值删不掉。
  const markedUrl = markedHit ? markedHit.url : url;

  // 当前页对应的书签正在就地编辑：用编辑行取代信息 + 操作按钮。
  // 这条书签可能位于任意文件夹（不一定是 _bmCurrent 的直接子节点），
  // 所以不能指望列表里出现编辑行，必须就地放在 header 里。
  if (_bmHeaderEditing) {
    const stillThere = window.BookmarksIO.findBookmarkByUrl(
      getBookmarks(), _bmHeaderEditing.url);
    if (stillThere === _bmHeaderEditing) {
      const wrap = document.createElement('div');
      wrap.className = 'bm-header-edit';
      wrap.appendChild(renderBookmarkEditRow(_bmHeaderEditing));
      bmHeader.appendChild(wrap);
      return;
    }
    _bmHeaderEditing = null; // 已被删除或 URL 变化，退出编辑态
  }

  const info = document.createElement('div');
  info.className = 'bm-header-info';
  const t = activeTab();
  const titleEl = document.createElement('div');
  titleEl.className = 'bm-header-title';
  titleEl.textContent = (t && t.title) || url;
  const urlEl = document.createElement('div');
  urlEl.className = 'bm-header-url';
  urlEl.textContent = url;
  info.appendChild(titleEl);
  info.appendChild(urlEl);
  bmHeader.appendChild(info);

  if (marked) {
    // 「修改」：就地改这条书签的名称 / 地址，与列表里的 ✎ 行为一致
    const editBtn = document.createElement('button');
    editBtn.className = 'bm-header-btn';
    editBtn.textContent = '✎ 修改';
    editBtn.title = '修改这条收藏的名称或地址';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      _bmEditing = null;
      _bmHeaderEditing = marked;
      _bmHeaderEditingIsNew = false; // 已收藏后的修改，不要关闭弹层
      renderBookmarksPopover(); // 末尾会重绘 header → 进入编辑态
    });
    bmHeader.appendChild(editBtn);

    const btn = document.createElement('button');
    btn.className = 'bm-header-btn';
    btn.textContent = '★ 取消收藏';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      window.BookmarksIO.removeBookmarkByUrl(getBookmarks(), markedUrl);
      saveBookmarks(getBookmarks());
      _bmHeaderEditing = null;
      renderBookmarks();
      renderBookmarksPopover();
      refreshBookmarkStar();
    });
    bmHeader.appendChild(btn);
  } else {
    const btn = document.createElement('button');
    btn.className = 'bm-header-btn accent';
    btn.textContent = '⭐ 收藏到此文件夹';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      bmAddCurrent();
    });
    bmHeader.appendChild(btn);
  }
}

/**
 * 文件夹新建/重命名的行内编辑行。
 * 不能再用 window.prompt：Electron 里它直接抛 "prompt() is and will not be supported"，
 * 输入框根本不会出现，用户完全无法新建或重命名文件夹。
 * 样式复用书签编辑行的 bm-edit-row / bm-edit-title / bm-edit-btn。
 */
function renderFolderEditRow() {
  const row = document.createElement('div');
  row.className = 'bm-row bm-edit-row';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'bm-edit-title';
  input.maxLength = 80;
  input.placeholder = '文件夹名称';
  input.value = _bmFolderEdit.isNew ? '新建文件夹' : (_bmFolderEdit.node.title || '');

  const save = document.createElement('button');
  save.className = 'bm-edit-btn bm-edit-save';
  save.textContent = '保存';
  const cancel = document.createElement('button');
  cancel.className = 'bm-edit-btn';
  cancel.textContent = '取消';

  const commit = () => {
    if (!_bmFolderEdit) return;
    const name = input.value.trim() || '新建文件夹';
    if (_bmFolderEdit.isNew) {
      _bmFolderEdit.parent.children.push({ type: 'folder', title: name, children: [] });
    } else {
      _bmFolderEdit.node.title = name;
    }
    _bmFolderEdit = null;
    saveBookmarks(getBookmarks());
    renderBookmarks();
    renderBookmarksPopover();
    toast('已保存');
  };
  const abort = () => {
    _bmFolderEdit = null;
    renderBookmarksPopover();
  };

  save.addEventListener('click', (e) => { e.stopPropagation(); commit(); });
  cancel.addEventListener('click', (e) => { e.stopPropagation(); abort(); });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); abort(); }
  });

  row.appendChild(input);
  row.appendChild(save);
  row.appendChild(cancel);
  setTimeout(() => { input.focus(); input.select(); }, 0);
  return row;
}

function bmAddFolder() {
  _bmFolderEdit = { node: null, parent: _bmCurrent, isNew: true };
  renderBookmarksPopover();
}

function bmRenameFolder(folder) {
  _bmFolderEdit = { node: folder, parent: _bmCurrent, isNew: false };
  renderBookmarksPopover();
}

function bmDeleteFolder(folder) {
  if (!window.confirm('删除文件夹「' + folder.title + '」及其全部内容？')) return;
  const parent = findParentFolder(getBookmarks(), folder);
  if (!parent) return; // 不允许删除根
  const idx = parent.children.indexOf(folder);
  if (idx >= 0) parent.children.splice(idx, 1);
  if (_bmCurrent === folder) _bmCurrent = parent;
  saveBookmarks(getBookmarks());
  renderBookmarks();
  renderBookmarksPopover();
}

function bmAddCurrent() {
  const cur = activeTab();
  // 地址栏展示的是 PDF 的 file:// 路径，收藏要存标签真实 URL（阅读器 URL），
  // 这样再次打开仍走自带阅读器。
  const url = (cur && cur.url) || urlInput.value;
  if (!url) {
    toast('当前没有可收藏的页面');
    closeBookmarksPopover();
    return;
  }
  const root = getBookmarks();
  // 双形态查重：本次按标签真实 URL（PDF 为 mb-view://）存，但旧书签可能存的是
  // 地址栏显示形态（file://，6fc08cb 之前收藏的 PDF）——任一命中都算已收藏，
  // 避免同一文档出现两条书签。
  const shownUrl = String(urlInput.value || '');
  if (window.BookmarksIO.findBookmarkByUrl(root, url) ||
      (shownUrl && shownUrl !== url && window.BookmarksIO.findBookmarkByUrl(root, shownUrl))) {
    toast('该地址已在收藏夹中');
    closeBookmarksPopover();
    return;
  }
  const t = activeTab();
  // 目标文件夹：正常路径下 _bmCurrent 由 openBookmarksPopover() 赋值，
  // 但理论上可能为 null（弹层未打开时误调用），兜底退回根节点。
  const target = _bmCurrent || getBookmarks();
  const node = {
    type: 'bookmark',
    // 页面没标题（或标题为空）时留空串，界面只显示站点图标；不再回填 URL
    title: (t && t.title) || '',
    url,
    // 站点图标：tab.favicon 由 page-favicon-updated 事件实时更新；
    // 页面还没来得及上报时按站点约定猜一个（/favicon.ico）。
    icon: (t && t.favicon) || guessFaviconUrl(url),
  };
  target.children.push(node);
  saveBookmarks(root);
  renderBookmarks();
  refreshBookmarkStar();

  // 首次收藏就直接进入编辑态：名称可以在这一刻改掉，不必先收藏再点一次「修改」。
  // 节点已经入树，所以编辑行的保存/取消逻辑与「已收藏后修改」完全共用；
  // 取消时保留默认名称，收藏本身依然有效（不是撤销收藏）。
  _bmEditing = null;
  _bmHeaderEditing = node;
  _bmHeaderEditingIsNew = true;
  _bmLastAddTargetTitle = target.title || '全部书签';
  renderBookmarksPopover(); // 末尾会重绘 header → 进入编辑行
  toast('已收藏，可直接修改名称和地址');
}

function bmOpenBookmark(node) {
  const wv = activeWebview();
  const target = normalizeUrl(node.url);
  if (wv) wv.src = target;
  urlInput.value = displayUrlOf(target);
  closeBookmarksPopover();
}

function toggleBookmark() {
  const root = getBookmarks();
  // 双形态查找（见 findCurrentBookmark）：PDF 书签存的是标签真实 URL（mb-view://），
  // 只按地址栏显示值（file://）查会永不命中——星标死循环的根因。
  const hit = findCurrentBookmark(root);
  if (hit) {
    // 已收藏 -> 一键取消（按实际命中的形态删）
    window.BookmarksIO.removeBookmarkByUrl(root, hit.url);
    saveBookmarks(root);
    renderBookmarks();
    refreshBookmarkStar();
    toast('已取消收藏');
  } else {
    // 未收藏 -> 打开弹出层，选文件夹后收藏
    openBookmarksPopover(root);
  }
}

function refreshBookmarkStar() {
  // 双形态查找：与 toggleBookmark/renderBmHeader 用同一套命中口径，
  // 否则星标记不得书签、点了星标又提示已收藏。
  const marked = !!findCurrentBookmark(getBookmarks());
  // 两种状态：实心星（已收藏）/ 中空星（未收藏），并同步提示文字与可访问性标签
  setButtonIcon(bookmarkBtn, marked ? 'i-star-filled' : 'i-star');
  bookmarkBtn.title = marked ? '取消收藏' : '收藏当前页';
  bookmarkBtn.setAttribute('aria-label', marked ? '取消收藏' : '收藏当前页');
}

// 弹出层动作按钮（仅绑定一次）
if (bmNewFolderBtn) {
  bmNewFolderBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    bmAddFolder();
  });
}
if (bmAddCurrentBtn) {
  bmAddCurrentBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    bmAddCurrent();
  });
}
if (bmCloseBtn) {
  bmCloseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeBookmarksPopover();
  });
}
// 点击弹出层外部关闭。
// 用 mousedown 而非 click：弹出层是浮在页面之上的高层 UI，
// 等到 click（mouseup 之后）才消失的话，视觉上会「按下去浮层还在、松手才消失」。
//
// 注意：这里只覆盖**外壳区域**（工具栏/收藏夹栏/标签栏/面板）的点击。
// 网页内容区在独立的 guest 进程里，其点击不冒泡到外壳 document，
// 由 webview-preload 检测后经 mb-page-pointer-down 通道转发处理。
document.addEventListener('mousedown', (e) => {
  if (!bmPopover.classList.contains('hidden') && !bmPopover.contains(e.target)) {
    closeBookmarksPopover();
  }
});
// Esc 关闭弹出层
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !bmPopover.classList.contains('hidden')) {
    closeBookmarksPopover();
  }
});


// ---------- 历史记录 ----------
// 内存缓存 + 300ms 合并写盘：导航频繁触发 did-navigate/title，逐次同步写文件会卡；
// beforeunload 时兜底把未落盘的改动同步写入。
let _historyCache = null;
let _historySaveTimer = 0;

function getHistory() {
  if (_historyCache) return _historyCache;
  let data = null;
  try {
    data = loadUserStoreMigrated('history', 'mb_history');
  } catch (_) {
    data = null;
  }
  _historyCache = Array.isArray(data)
    ? data.filter((x) => x && typeof x.url === 'string')
    : [];
  return _historyCache;
}

function flushHistorySave() {
  if (_historySaveTimer) {
    clearTimeout(_historySaveTimer);
    _historySaveTimer = 0;
  }
  if (_historyCache) persistUserStore('history', 'mb_history', _historyCache);
}

function saveHistorySoon(h) {
  _historyCache = h;
  if (_historySaveTimer) return;
  _historySaveTimer = setTimeout(() => {
    _historySaveTimer = 0;
    persistUserStore('history', 'mb_history', _historyCache || []);
  }, 300);
}

function clearHistory() {
  if (_historySaveTimer) {
    clearTimeout(_historySaveTimer);
    _historySaveTimer = 0;
  }
  _historyCache = [];
  deleteUserStore('history', 'mb_history');
}

function addHistory(url, title) {
  if (!/^https?:/i.test(url)) return;
  let h = getHistory().filter((x) => x.url !== url);
  h.unshift({ url, title: title || url, time: Date.now() });
  if (h.length > 200) h = h.slice(0, 200);
  saveHistorySoon(h);
}

// did-navigate 早于 page-title-updated，写入时只能拿到上一个页面的标题。
// 标题到达后回填对应 URL 的历史条目，否则历史面板里全是「新标签页」或旧站名。
function updateHistoryTitle(url, title) {
  if (!title || !/^https?:/i.test(url)) return;
  try {
    const h = getHistory();
    const hit = h.find((x) => x.url === url);
    if (!hit || hit.title === title) return;
    hit.title = title;
    saveHistorySoon(h);
  } catch (_) {
    /* ignore */
  }
}

window.addEventListener('beforeunload', () => {
  if (_historySaveTimer) flushHistorySave();
});

function renderHistory() {
  const h = getHistory();
  historyListEl.innerHTML = '';
  if (!h.length) {
    historyListEl.innerHTML = '<li class="history-empty">暂无记录</li>';
    return;
  }
  h.forEach((it) => {
    const li = document.createElement('li');
    const t = document.createElement('span');
    t.className = 'h-title';
    t.textContent = it.title;
    const u = document.createElement('span');
    u.className = 'h-url';
    u.textContent = it.url;
    li.appendChild(t);
    li.appendChild(u);
    li.addEventListener('click', () => {
      const wv = activeWebview();
      if (wv) wv.src = it.url;
      urlInput.value = it.url;
      historyPanel.classList.add('hidden');
    });
    historyListEl.appendChild(li);
  });
}

historyBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  renderHistory();
  showPanel(historyPanel);
});
historyClearBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  clearHistory();
  renderHistory();
});
// 外部点击 / Esc 收起由 float-panels.js 统一处理（history-panel 已注册到 mbFloatPanels）

// ---------- 演示用：自动点击页面第一个导航链接 ----------
// 仅由主进程 --auto-demo 模式调用，用于验证「新标签打开链接」功能。
window.mbAutoDemoClick = function () {
  const wv = document.querySelector('webview.active') || document.querySelector('webview');
  if (!wv) return Promise.resolve('no-webview');
  const code =
    '(function(){' +
    "  var sels = ['#s-top-left a', '.s-top-left a', 'a[href*=\"news.baidu.com\"]', '#u > a', '.mnav'];" +
    '  for (var i=0;i<sels.length;i++){' +
    '    var a = document.querySelector(sels[i]);' +
    '    if (a && a.href){ a.click(); return "clicked:" + (a.textContent||a.href); }' +
    '  }' +
    "  var any = document.querySelector('a[href]');" +
    '  if (any){ any.click(); return "clicked:first-link"; }' +
    "  return 'wait';" +
    '})()';
  return wv.executeJavaScript(code);
};

// ---------- 页面内查找 (Ctrl/Cmd+F) ----------
// 依赖 webview 的 findInPage / stopFindInPage，匹配结果通过 found-in-page 事件回传。
let findText = '';

function stopFindOn(wv) {
  if (!wv) return;
  try {
    wv.stopFindInPage('clearSelection');
  } catch (_) {
    /* 页面未就绪等场景忽略 */
  }
}

function updateFindCount(matches, ordinal) {
  if (!findCountEl) return;
  if (!matches) {
    findCountEl.textContent = '无匹配';
    findCountEl.classList.add('empty');
  } else {
    findCountEl.textContent = ordinal + ' / ' + matches;
    findCountEl.classList.remove('empty');
  }
}

/** 「适应宽度」记忆键：本地 PDF 归一化到 file:// docKey，其它文档去掉 hash/query。 */
function fitWidthKeyOf(url) {
  const s = String(url || '');
  if (!s) return '';
  try {
    if (window.electronAPI && window.electronAPI.pdfDocKeyOf && isPdfViewerUrl(s)) {
      const k = window.electronAPI.pdfDocKeyOf(s);
      if (k) return k;
    }
  } catch (_) { /* 退回字符串归一化 */ }
  return s.split('#')[0].split('?')[0];
}

/** 更新并持久化某标签的「适应宽度」状态。 */
function setTabFitWidth(tab, on) {
  if (!tab) return;
  const fit = !!on;
  tab.fitWidth = fit;
  const key = fitWidthKeyOf(tab.url);
  if (key) {
    if (!settings.fitWidthDocs) settings.fitWidthDocs = {};
    if (fit) settings.fitWidthDocs[key] = true;
    else delete settings.fitWidthDocs[key];
    saveSettings();
  }
  saveTabs();
}

/** 自带 pdf.js 阅读器的标签页（mb-view://pdf/…）。 */
function isAppPdfViewerTab(tab) {
  if (!tab) return false;
  if (tab.pdfViewer === true) return true;
  return /^mb-view:\/\/pdf\//i.test(String(tab.url || ''));
}

/** 清掉 PDF 阅读器里的查找高亮。 */
function clearPdfViewerFind(wv) {
  if (!wv) return;
  try {
    wv.executeJavaScript(
      'window.__mbPdfViewer && window.__mbPdfViewer.clearFind ? window.__mbPdfViewer.clearFind() : false'
    );
  } catch (_) { /* 页面未就绪 */ }
}

/** PDF 查找的计数显示：命中所在页 + 已知命中处数。 */
function updatePdfFindCount(info, pendingText) {
  if (!findCountEl) return;
  if (pendingText) {
    findCountEl.textContent = pendingText;
    findCountEl.classList.remove('empty');
    return;
  }
  if (!info || !info.found) {
    findCountEl.textContent = '无匹配';
    findCountEl.classList.add('empty');
    return;
  }
  const n = Number(info.total) || 0;
  findCountEl.textContent = '第 ' + info.page + ' 页' + (n > 1 ? ' · 共 ' + n + ' 处' : '');
  findCountEl.classList.remove('empty');
}

// PDF 查找要扫文档（可能耗时），按输入节流，避免每敲一个字就全量扫一遍。
let pdfFindTimer = 0;
let pdfFindSeq = 0;

/**
 * PDF 阅读器里的查找。
 *
 * 不用 Chromium 的 findInPage：阅读器的文本层是**懒加载**的（未建文本层的
 * 页面里没有文字），findInPage 搜不到——书级 PDF 上就表现为「搜索无结果、
 * 也不会跳到结果位置」。改成让阅读器自己扫文档定位命中页并跳转+高亮。
 */
function runPdfViewerFind(wv, text, forward, opts) {
  const tab = activeTab();
  const seq = ++pdfFindSeq;
  const restart = !!(opts && opts.restart);
  clearTimeout(pdfFindTimer);
  updatePdfFindCount(null, '查找中…');
  pdfFindTimer = setTimeout(async () => {
    try {
      const r = await wv.executeJavaScript(
        'window.__mbPdfViewer && window.__mbPdfViewer.find(' + JSON.stringify(text) +
        ', {forward:' + (forward ? 'true' : 'false') +
        ', restart:' + (restart ? 'true' : 'false') + '})'
      );
      if (seq !== pdfFindSeq) return;         // 已有更新的搜索
      if (activeTab() !== tab) return;        // 已切走标签，别覆盖当前计数
      updatePdfFindCount(r);
    } catch (_) {
      if (seq === pdfFindSeq) updatePdfFindCount(null);
    }
  }, 220);
}

function openFindBar(opts) {
  findBar.classList.remove('hidden');
  findInput.focus();
  findInput.select();
  // 输入框里已有内容时，打开即重新高亮；skipRun 用于「已自己查过」的场景。
  if (findInput.value && !(opts && opts.skipRun)) runFind(true);
}

function closeFindBar() {
  findBar.classList.add('hidden');
  const wv = activeWebview();
  stopFindOn(wv);
  if (isAppPdfViewerTab(activeTab())) clearPdfViewerFind(wv);
  findText = '';
  if (findCountEl) {
    findCountEl.textContent = '';
    findCountEl.classList.remove('empty');
  }
}

/**
 * 执行一次查找。
 * @param {boolean} forward true=查找下一处，false=上一处
 */
function runFind(forward, opts) {
  const wv = activeWebview();
  if (!wv) return;
  const text = findInput.value;
  if (!text) {
    stopFindOn(wv);
    if (isAppPdfViewerTab(activeTab())) clearPdfViewerFind(wv);
    findText = '';
    findCountEl.textContent = '';
    findCountEl.classList.remove('empty');
    return;
  }
  findText = text;
  // 自带 PDF 阅读器：文本层懒加载，Chromium 的 findInPage 搜不到未建页面，
  // 交给阅读器自己扫文档定位并跳转（否则表现为搜不到、也不跳转）。
  if (isAppPdfViewerTab(activeTab())) {
    runPdfViewerFind(wv, text, forward, opts);
    return;
  }
  try {
    // 注意（Electron 31.7.7 实测）：传 findNext:false 时**不会**触发 found-in-page 事件，
    // 会导致「首次搜索」和「无匹配」两种情况拿不到计数（计数停留在空值或上一次结果）。
    // 因此这里始终传 findNext:true —— 关键字变化时 Chromium 仍会开启新的查找会话
    // 并从首个匹配开始定位，行为符合预期。
    wv.findInPage(text, { forward: !!forward, findNext: true });
  } catch (_) {
    updateFindCount(0, 0);
  }
}

// 输入关键词 = 一次新搜索：从文档第一处结果开始（restart）。
// 回车 / 下一处 / 上一处走的是「同一个词继续找」，不 restart。
findInput.addEventListener('input', () => runFind(true, { restart: true }));
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    runFind(!e.shiftKey); // Shift+Enter 上一处
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeFindBar();
  }
});
findNextBtn.addEventListener('click', () => runFind(true));
findPrevBtn.addEventListener('click', () => runFind(false));
findCloseBtn.addEventListener('click', closeFindBar);
findBtn.addEventListener('click', () => {
  if (findBar.classList.contains('hidden')) openFindBar();
  else closeFindBar();
});

// ---------- 页面视频下载 ----------
// 视频源有两个来源，下载前会合并去重：
//   ① DOM：webview-preload 扫 <video> 元素，通过 mb-videos-updated 上报
//   ② 网络嗅探：主进程 webRequest 抓到的媒体请求（含 m3u8/MPD 解析出的清晰度变体）
// ① 抓不到跨域 iframe、DASH、无扩展名媒体与分离音轨，② 正好补齐这些死角。
let lastPageVideos = []; // 最近一次上报的页面视频列表
// 上面的列表是哪个 webview 上报的：requestDomVideos 超时兜底时只认本标签的
// 上报，防止切标签后拿到上一个标签的视频列表（上报事件不分来源，全局变量
// 会被任何标签覆写）。
let lastPageVideosWv = null;
// 页面级标题（og:title 优先，剥掉站点后缀）：跨域 iframe 里的视频 DOM 探测不到，
// 只能靠它给下载文件命名，否则这类视频一律存成网站名。
let lastPageSmartTitle = '';
let lastPageSmartTitleWv = null;
let videoReportWaiters = []; // 等待「guest 上报视频列表」的回调

// 取某个 webview 上报的页面级标题（不是本标签的上报则返回空串）
function pageSmartTitleFor(wv) {
  if (!wv) return '';
  return lastPageSmartTitleWv === wv ? lastPageSmartTitle : '';
}

// 从一组源里挑「最适合下载」的那个：Vimeo config 最优先，其次 HLS，再次 mp4，最后兜底
function pickVideoSource(sources) {
  if (!sources || !sources.length) return null;
  // Vimeo config 优先：主进程会把它的 JSON 换出官方签名的完整直链。
  // 播放器那个带 range 的分片 mp4 URL 反而下不了整段（pathsig 绑定了 range 值）。
  const cfg = sources.find((s) => s.kind === 'vimeo-config');
  if (cfg) return cfg;
  const hls = sources.find((s) => s.kind === 'hls');
  if (hls) return hls;
  const mp4 = sources.find((s) => s.kind === 'mp4');
  if (mp4) return mp4;
  return sources[0];
}

function toast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  toastEl.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    toastEl.classList.remove('show');
    toastEl.classList.add('hidden');
  }, 2600);
}

// 发起一次视频下载请求（source 至少含 url / kind；可选 referer / ua / quality / headers）
function invokeDownloadVideo(source, title) {
  if (!source || !source.url) return;
  if (!window.electronAPI || !window.electronAPI.downloadVideo) return;
  // 必须用 activePageUrl()（优先问 guest 拿真实当前地址 getURL()，退回 tab.url）：
  // wv.src 是属性反射值——「带 Referer 新标签」流程里它停在 about:blank，页内导航后
  // 也停留在首次加载地址。拿它当 Referer 兜底会被防盗链 CDN 403
  // （与 07e42f7 给 window.open 修掉的正是同一类问题）。
  const pageUrl = activePageUrl();
  window.electronAPI
    .downloadVideo({
      url: source.url,
      kind: source.kind === 'hls' ? 'hls' :
            source.kind === 'dash' ? 'dash' :
            source.kind === 'vimeo-config' ? 'vimeo-config' : 'direct',
      title: title || 'video',
      // 优先用嗅探到的原请求头：那是浏览器真实发出的，最能通过防盗链校验
      referer: source.referer || pageUrl,
      pageUrl: pageUrl,
      ua: source.ua || WEBVIEW_UA,
      quality: source.quality || '',
      extraHeaders: source.extraHeaders || null,
      // DASH 分轨：主进程据此按 Representation ID 选流，分别下视频轨/音频轨再合成
      dash: source.dash || null,
      dashEncrypted: !!source.dashEncrypted
    })
    .then((r) => {
      // 主进程会拒绝一些请求（如加密的 DRM 流），之前这里只 catch 异常、失败被静默吞掉
      if (r && r.ok === false && r.error) toast(r.error);
    })
    .catch(() => {});

  // 静默启动兜底捕获：播放器若正在播放，其分片会被旁路记录。
  // 常规下载成功时由 done 事件取消并丢弃；失败时才用这些分片拼接。
  startFallbackCapture(title || 'video', pageUrl);
  downloadsPanel.classList.remove('hidden'); // 展示下载进度
}

// 让 guest 重新上报一次页面视频列表；超时（默认 400ms）则用最近一次缓存。
// 做成 Promise 是为了和「主进程嗅探列表」的异步查询串起来。
function requestDomVideos(timeoutMs) {
  const wv = activeWebview();
  const wait = timeoutMs || 400;
  return new Promise((resolve) => {
    if (!wv) {
      resolve(lastPageVideos);
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      videoReportWaiters = videoReportWaiters.filter((f) => f !== finish);
      // 只认本 webview 上报的列表；超时兜底给空列表（提示「未检测到视频」）——
      // 拿上一个标签的视频去下载，下到的要么是错的要么 403。
      resolve(lastPageVideosWv === wv ? lastPageVideos : []);
    };
    videoReportWaiters.push(finish);
    setTimeout(finish, wait);
    try {
      wv.send('mb-request-videos');
    } catch (_) {
      finish();
    }
  });
}

// 把「DOM 源」与「嗅探候选」统一成一份可下载条目列表（按 URL 去重）。
// 条目字段：{ url, kind, label, quality, note, sizeText, durationText, referer, ua, extraHeaders }
function buildVideoEntries(domVideos, sniffed, pageTitle) {
  const entries = [];
  const seen = new Set();
  const push = (e) => {
    if (!e || !e.url) return;
    // DASH 的每个 Representation 都指向同一个 .mpd，单纯按 url 去重会把各清晰度全吃掉，
    // 所以允许条目自带 dedupeKey（见下方 DASH 分支）。
    const key = e.dedupeKey || e.url;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(e);
  };

  // ---- ① DOM 来源 ----
  (domVideos || []).forEach((v) => {
    (v.sources || []).forEach((s) => {
      push({
        url: s.url,
        kind: s.kind,
        label: kindLabel(s.kind),
        quality: '',
        note: '页面视频元素',
        referer: v.pageUrl || '',
        ua: '',
        title: v.title || pageTitle
      });
    });
  });

  // ---- ② 网络嗅探来源 ----
  (sniffed || []).forEach((c) => {
    const base = {
      referer: c.referer || '',
      ua: c.ua || '',
      // 嗅探到的原请求头（sec-fetch-* / accept / 完整 Referer / Cookie 等）：
      // 防盗链站点（实测 missav.ws 的 c.surrit.com）没有它就是 403
      extraHeaders: c.extraHeaders || null,
      sizeText: c.sizeText || '',
      durationText: c.durationText || '',
      title: pageTitle
    };
    if (c.kind === 'hls' && Array.isArray(c.variants) && c.variants.length) {
      // master playlist：把每个清晰度展开成独立条目，用户才能真正选档位
      c.variants.forEach((v) => {
        push(
          Object.assign({}, base, {
            url: v.url,
            kind: 'hls',
            label: kindLabel('hls') + (v.label ? ' · ' + v.label : ''),
            quality: v.label || '',
            note: 'HLS 变体' + (c.manifest && c.manifest.encrypted ? ' · 加密(AES)' : '')
          })
        );
      });
      // master 本身也留一条：交给 ffmpeg 由它自己挑（通常是最高档）
      push(
        Object.assign({}, base, {
          url: c.url,
          kind: 'hls',
          label: kindLabel('hls') + ' · 自动选流',
          quality: '',
          note: '由 ffmpeg 自动选择清晰度'
        })
      );
      return;
    }
    if (c.kind === 'dash') {
      const reps = Array.isArray(c.representations) ? c.representations : [];
      const videos = reps.filter((r) => r && r.kind === 'video');
      const audios = reps.filter((r) => r && r.kind === 'audio');
      // 音频轨取码率最高的一条（一般就是最高音质）
      const bestAudio =
        audios.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0] || null;
      const encrypted = !!(c.manifest && c.manifest.encrypted);
      const note =
        (audios.length ? '音视频分轨下载后合并' : 'DASH 自适应流') +
        (encrypted ? ' · 加密(DRM)，无法下载' : '');

      // 每个视频 Representation 展开成独立条目：主进程会按 Representation ID 精确选流，
      // 分别下载视频轨与音频轨再合成（对齐 Video DownloadHelper 的分轨合并）。
      videos.forEach((v, i) => {
        push(
          Object.assign({}, base, {
            url: c.url,
            kind: 'dash',
            dedupeKey: c.url + '#dash:' + (v.id || v.label || i),
            label: kindLabel('dash') + (v.label ? ' · ' + v.label : ''),
            quality: v.label || '',
            note,
            dash: {
              videoRepId: v.id || '',
              videoHeight: v.height || 0,
              videoBandwidth: v.bandwidth || 0,
              audioRepId: bestAudio ? bestAudio.id || '' : ''
            },
            dashEncrypted: encrypted
          })
        );
      });
      // 清单解析不出 Representation（或用户不想选）时留一条「自动选流」：主进程取最高档
      push(
        Object.assign({}, base, {
          url: c.url,
          kind: 'dash',
          dedupeKey: c.url + '#dash:auto',
          label: kindLabel('dash') + ' · 自动选流',
          quality: '',
          note: videos.length ? '自动选择最高清晰度' + (encrypted ? ' · 加密(DRM)，无法下载' : '') : note,
          dash: {},
          dashEncrypted: encrypted
        })
      );
      return;
    }
    push(
      Object.assign({}, base, {
        url: c.url,
        kind: c.kind,
        label: kindLabel(c.kind),
        quality: '',
        note: c.manifestError ? '清单解析失败：' + c.manifestError : ''
      })
    );
  });

  return entries;
}

function kindLabel(kind) {
  if (kind === 'hls') return 'HLS 流';
  if (kind === 'dash') return 'DASH 流';
  if (kind === 'vimeo-config') return 'Vimeo 配置';
  if (kind === 'mp4') return 'MP4';
  if (kind === 'webm') return 'WebM';
  if (kind === 'flv') return 'FLV';
  if (kind === 'mkv') return 'MKV';
  if (kind === 'audio') return '音频';
  return '视频';
}

// 工具栏「下载页面视频」：合并 DOM 与嗅探两路候选；单条直接下，多条弹面板让用户选清晰度
async function requestAndDownloadVideo() {
  const domVideos = await requestDomVideos(400);
  let sniffed = [];
  try {
    if (window.electronAPI && window.electronAPI.listSniffedVideos) {
      const r = await window.electronAPI.listSniffedVideos(activeGuestId());
      sniffed = (r && r.candidates) || [];
    }
  } catch (_) {
    /* 嗅探不可用时退化为仅 DOM 来源 */
  }
  const tab = activeTab();
  // 标题优先级：DOM 视频周边文字 > 页面级标题（og:title）> 标签标题
  const pageTitle =
    (domVideos[0] && domVideos[0].title) ||
    pageSmartTitleFor(activeWebview()) ||
    (tab && tab.title) ||
    'video';
  const entries = buildVideoEntries(domVideos, sniffed, pageTitle);
  if (!entries.length) {
    toast('当前页面未检测到可下载的视频（可先播放几秒再试）');
    return;
  }
  if (entries.length === 1) {
    invokeDownloadVideo(entries[0], pageTitle);
    return;
  }
  showVideoPicker(entries, pageTitle);
}

// 多视频时弹出选择面板，让用户挑选「下载哪一个视频 / 哪一个源」
let videoPickerEl = null;
let videoPickerList = null;

function ensureVideoPickerDom() {
  if (videoPickerEl) return;
  const overlay = document.createElement('div');
  overlay.className = 'video-picker-overlay hidden';
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeVideoPicker();
  });

  const modal = document.createElement('div');
  modal.className = 'video-picker';

  const head = document.createElement('div');
  head.className = 'vp-head';
  const title = document.createElement('div');
  title.className = 'vp-title';
  title.textContent = '选择要下载的视频';
  const close = document.createElement('button');
  close.className = 'vp-close';
  close.textContent = '✕';
  close.setAttribute('aria-label', '关闭');
  close.addEventListener('click', closeVideoPicker);
  head.appendChild(title);
  head.appendChild(close);

  const sub = document.createElement('div');
  sub.className = 'vp-sub';
  sub.id = 'vp-sub';

  const list = document.createElement('ul');
  list.className = 'vp-list';

  const foot = document.createElement('div');
  foot.className = 'vp-foot';
  const cancel = document.createElement('button');
  cancel.className = 'vp-cancel';
  cancel.textContent = '取消';
  cancel.addEventListener('click', closeVideoPicker);
  foot.appendChild(cancel);

  modal.appendChild(head);
  modal.appendChild(sub);
  modal.appendChild(list);
  modal.appendChild(foot);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && videoPickerEl && !videoPickerEl.classList.contains('hidden')) {
      closeVideoPicker();
    }
  });

  videoPickerEl = overlay;
  videoPickerList = list;
}

function closeVideoPicker() {
  if (videoPickerEl) videoPickerEl.classList.add('hidden');
}

function showVideoPicker(entries, pageTitle) {
  ensureVideoPickerDom();
  videoPickerList.innerHTML = '';
  const sub = document.getElementById('vp-sub');
  if (sub) sub.textContent = '检测到 ' + entries.length + ' 个可下载源，点击选择清晰度';

  entries.forEach((e) => {
    const li = document.createElement('li');
    li.className = 'vp-item';

    const label = document.createElement('span');
    label.className = 'vp-kind';
    label.textContent = e.label || kindLabel(e.kind);
    li.appendChild(label);

    // 附加信息（时长 / 大小 / 说明）单独一行，便于分辨同分辨率的不同源
    const metaParts = [];
    if (e.durationText) metaParts.push(e.durationText);
    if (e.sizeText) metaParts.push(e.sizeText);
    if (e.note) metaParts.push(e.note);
    if (metaParts.length) {
      const meta = document.createElement('span');
      meta.className = 'vp-meta';
      meta.textContent = metaParts.join(' · ');
      li.appendChild(meta);
    }

    const host = document.createElement('span');
    host.className = 'vp-host';
    host.textContent = hostOf(e.url);
    li.appendChild(host);

    li.addEventListener('click', () => {
      invokeDownloadVideo(e, e.title || pageTitle);
      closeVideoPicker();
    });
    videoPickerList.appendChild(li);
  });

  videoPickerEl.classList.remove('hidden');
}

// 右键视频弹出的菜单。
// 【为什么要合并两路源】原先这里只读 payload.sources（DOM 扫描结果），
// 而 Vimeo 这类用 MSE/DASH 播放的站点 DOM 上只有 blob:，DOM 路径恒定为空，
// 于是永远显示「无可下载的视频源」。工具栏的「下载视频」按钮走的是
// requestAndDownloadVideo()，它会把网络嗅探候选一起合并进来。这里改成复用
// 同一套 buildVideoEntries，让右键菜单与工具栏拿到完全一致的候选列表。
async function showVideoContextMenu(payload, wv) {
  const p = payload || {};
  // 自己占一个代次：连续右键时后一次会让前一次的异步结果作废。
  // hideContextMenu（点页面 / 点菜单项）也会递增，同样能作废尚未渲染的菜单。
  const seq = ++videoMenuSeq;

  // DOM 源直接用右键当刻 guest 实时算出的 p.sources（webview-preload 已穿透
  // 覆盖层与同源 iframe）。不再走 requestDomVideos：那是全局最近一次上报，
  // 既多等 300~400ms，又可能串进页面上其它视频的源。
  const domVideos = [{ sources: p.sources || [], title: p.title, pageUrl: p.pageUrl }];

  let sniffed = [];
  try {
    if (window.electronAPI && window.electronAPI.listSniffedVideos) {
      const r = await window.electronAPI.listSniffedVideos(guestIdOf(wv));
      sniffed = (r && r.candidates) || [];
    }
  } catch (_) {
    /* 嗅探不可用时退化为仅 DOM 来源 */
  }

  // await 期间用户可能点了页面或再次右键 → 本次结果作废，避免菜单闪回/串味
  if (seq !== videoMenuSeq) return;

  const entries = buildVideoEntries(domVideos, sniffed, p.title || pageSmartTitleFor(wv) || 'video');
  contextMenuList.innerHTML = '';
  if (!entries.length) {
    const li = document.createElement('li');
    li.className = 'disabled';
    li.textContent = '无可下载的视频源';
    contextMenuList.appendChild(li);
  } else {
    const chosen = pickVideoSource(entries);
    const main = document.createElement('li');
    // 文案统一以「下载」开头，并显式说明产物始终是 MP4（HLS/DASH 流会转封装为 MP4）。
    // 带上清晰度（chosen.quality 来自清单变体），否则 1080p/720p 只能去完整面板看。
    const chosenQuality = chosen.quality ? ' · ' + chosen.quality : '';
    const kindText = chosen.kind === 'hls' ? 'HLS 流' + chosenQuality + ' → MP4'
      : chosen.kind === 'dash' ? 'DASH 流' + chosenQuality + ' → MP4'
      : chosen.kind === 'vimeo-config' ? 'Vimeo 官方直链 → MP4'
      : '保存为 MP4';
    main.textContent = '下载（' + kindText + '）' + (p.playing ? ' · 正在播放' : '');
    main.addEventListener('click', () => {
      invokeDownloadVideo(chosen, chosen.title || p.title);
      hideContextMenu();
    });
    contextMenuList.appendChild(main);
    // 多个源时逐个列出，便于选择清晰度/线路
    entries.forEach((e) => {
      if (e === chosen) return;
      const li = document.createElement('li');
      // e.label 已含 kindLabel（如「HLS 流 · 720p · 800 Kbps」），不要再重复拼一次
      li.textContent = '下载：' + (e.label || kindLabel(e.kind)) + ' · ' + hostOf(e.url);
      li.addEventListener('click', () => {
        invokeDownloadVideo(e, e.title || p.title);
        hideContextMenu();
      });
      contextMenuList.appendChild(li);
    });
    // 菜单里始终保留完整面板入口：那里有大小/时长/清晰度标注，信息更全
    const more = document.createElement('li');
    more.textContent = '查看全部清晰度 / 其它源…';
    more.addEventListener('click', () => {
      hideContextMenu();
      requestAndDownloadVideo();
    });
    contextMenuList.appendChild(more);
  }
  const pt = guestPointToHost(wv, p.x, p.y, p.dpr);
  positionContextMenu(contextMenu, pt.x, pt.y);
}

// 保存页面（离线查看）：把当前活动 webview 的页面存为本地文件，断网可双击打开
function guestIdOf(wv) {
  if (!wv) return 0;
  try {
    if (typeof wv.getWebContentsId === 'function') return wv.getWebContentsId();
    const wc = wv.getWebContents && wv.getWebContents();
    if (wc && wc.id) return wc.id;
  } catch (_) {
    /* ignore */
  }
  return 0;
}

function activeGuestId() {
  return guestIdOf(activeWebview());
}

function fileNameOf(p) {
  if (!p) return '';
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function showSavePageMenu(anchorEl) {
  if (!anchorEl) return;
  const rect = anchorEl.getBoundingClientRect();
  contextMenuList.innerHTML = '';

  function item(label, action) {
    const li = document.createElement('li');
    li.textContent = label;
    li.addEventListener('click', () => {
      try {
        action();
      } catch (_) {
        /* ignore */
      }
      hideContextMenu();
    });
    contextMenuList.appendChild(li);
  }

  item('完整网页（HTML + 资源，兼容性最佳）', () => doSavePage('HTMLComplete'));
  item('网页存档（.mhtml 单文件）', () => doSavePage('MHTML'));

  positionContextMenu(contextMenu, rect.left, rect.bottom + 4, {
    mode: 'below',
    anchorTop: rect.top,
  });
}

async function doSavePage(type) {
  const id = activeGuestId();
  if (!id) {
    toast('未能获取当前页面，无法保存');
    return;
  }
  if (savePageBtn) savePageBtn.disabled = true;
  try {
    if (!window.electronAPI || !window.electronAPI.savePage) {
      toast('保存功能不可用');
      return;
    }
    const res = await window.electronAPI.savePage(id, type);
    if (res && res.ok) {
      toast('已保存页面：' + fileNameOf(res.path) + '（断网可打开）');
    } else {
      toast('保存失败：' + ((res && res.error) || '未知错误'));
    }
  } catch (e) {
    toast('保存失败：' + (e && e.message ? e.message : e));
  } finally {
    if (savePageBtn) savePageBtn.disabled = false;
  }
}

// ---------- 已保存页面（离线存档） ----------
// 存档由主进程 doSavePage 落到程序同级的 SavedPages/ 目录，这里只读列出 + 用 file:// 在新标签打开。
// 注意：MHTML 走 Chromium 独立 MimeHandler，executeJavaScript 注不进页面上下文，
// 判定能否打开要看 did-finish-load / 截图，不能靠 JS 注入结果（见 diag-saved-pages.js）。

/** 本地路径 → file:// URL（Windows 反斜杠转正斜杠；UNC 路径保留双斜杠） */
function fileUrlOf(p) {
  const s = String(p || '').replace(/\\/g, '/');
  if (!s) return '';
  return s.startsWith('//') ? 'file:' + s : 'file:///' + s.replace(/^\/+/, '');
}

function savedPageTypeLabel(type) {
  if (type === 'mhtml') return 'MHTML 单文件';
  if (type === 'html-complete') return '完整网页';
  return 'HTML';
}

function savedPagePlaceholder(text) {
  const li = document.createElement('li');
  li.className = 'saved-page-empty';
  li.textContent = text;
  savedPagesList.appendChild(li);
}

async function renderSavedPages() {
  if (!savedPagesList) return;
  savedPagesList.innerHTML = '';
  savedPagePlaceholder('扫描中…');

  if (!window.electronAPI || !window.electronAPI.listSavedPages) {
    savedPagesList.innerHTML = '';
    savedPagePlaceholder('当前环境不支持查看已保存页面');
    return;
  }

  let res;
  try {
    res = await window.electronAPI.listSavedPages();
  } catch (e) {
    savedPagesList.innerHTML = '';
    savedPagePlaceholder('扫描失败：' + ((e && e.message) || e));
    return;
  }

  savedPagesDirPath.textContent = res && res.dir ? res.dir : '';
  savedPagesDirPath.title = res && res.dir ? res.dir : '';
  savedPagesList.innerHTML = '';

  if (!res || !res.ok) {
    savedPagePlaceholder('扫描失败：' + ((res && res.error) || '未知错误'));
    return;
  }
  if (!res.files || !res.files.length) {
    savedPagePlaceholder('还没有已保存的页面。用工具栏的「保存页面」按钮存档后，会出现在这里。');
    return;
  }

  res.files.forEach((rec) => {
    const li = document.createElement('li');
    li.className = 'saved-page-item';
    li.title = rec.path || '';

    const name = document.createElement('div');
    name.className = 'sp-name';
    name.textContent = rec.name;
    li.appendChild(name);

    const meta = document.createElement('div');
    meta.className = 'sp-meta';
    meta.textContent = [savedPageTypeLabel(rec.type), rec.sizeText, rec.timeText]
      .filter(Boolean)
      .join(' · ');
    li.appendChild(meta);

    if (rec.sourceUrl) {
      const src = document.createElement('div');
      src.className = 'sp-source';
      src.textContent = rec.sourceUrl;
      src.title = rec.sourceUrl;
      li.appendChild(src);
    }

    const actions = document.createElement('div');
    actions.className = 'sp-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.textContent = '打开';
    openBtn.title = '在新标签中打开此存档';
    openBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const url = fileUrlOf(rec.path);
      if (url) createTab(url);
    });
    const locateBtn = document.createElement('button');
    locateBtn.type = 'button';
    locateBtn.textContent = '定位';
    locateBtn.title = '在文件管理器中定位（不改动文件）';
    locateBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!window.electronAPI || !window.electronAPI.revealSavedPage) return;
      try {
        const r = await window.electronAPI.revealSavedPage(rec.path);
        if (r && r.ok === false) toast('定位失败：' + (r.error || '未知错误'));
      } catch (err) {
        toast('定位失败：' + ((err && err.message) || err));
      }
    });
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'sp-delete';
    deleteBtn.textContent = '删除';
    deleteBtn.title = '移入回收站（可恢复）；完整网页的资源目录会一并处理';
    deleteBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!window.electronAPI || !window.electronAPI.deleteSavedPage) return;
      if (!window.confirm('删除存档「' + rec.name + '」？\n文件会移入回收站，可恢复。')) return;
      deleteBtn.disabled = true;
      try {
        const r = await window.electronAPI.deleteSavedPage(rec.path);
        if (r && r.ok) {
          toast('已移入回收站：' + rec.name + (r.error ? '（' + r.error + '）' : ''));
          renderSavedPages();
        } else {
          toast('删除失败：' + ((r && r.error) || '未知错误'));
          deleteBtn.disabled = false;
        }
      } catch (err) {
        toast('删除失败：' + ((err && err.message) || err));
        deleteBtn.disabled = false;
      }
    });
    actions.appendChild(openBtn);
    actions.appendChild(locateBtn);
    actions.appendChild(deleteBtn);
    li.appendChild(actions);

    // 点击整行也能打开，符合「列表项可直接点」的预期
    li.addEventListener('click', () => {
      const url = fileUrlOf(rec.path);
      if (url) createTab(url);
    });
    savedPagesList.appendChild(li);
  });
}

savedPagesBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  renderSavedPages();
  showPanel(savedPagesPanel);
});

savedPagesRefreshBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  renderSavedPages();
});

savedPagesDirBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  const dir = savedPagesDirPath.textContent;
  if (!dir || !window.electronAPI || !window.electronAPI.revealSavedPage) return;
  try {
    const r = await window.electronAPI.revealSavedPage(dir);
    if (r && r.ok === false) toast('打开目录失败：' + (r.error || '未知错误'));
  } catch (err) {
    toast('打开目录失败：' + ((err && err.message) || err));
  }
});

// ---------- 文档库（本地 PDF / 单文件文档副本） ----------
function fmtDocBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
  return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function fmtDocTime(iso) {
  const s = String(iso || '');
  if (!s) return '';
  try {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s.slice(0, 16).replace('T', ' ');
    const p = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  } catch (_) { return s; }
}

function docLibraryKindLabel(kind, ext) {
  if (kind === 'pdf') return 'PDF';
  return String(ext || kind || '').toUpperCase() || '文档';
}

function activeDocLibraryUrl() {
  const t = activeTab();
  const url = t ? String(t.url || '') : '';
  return url.indexOf('mb-view://') === 0 ? url : '';
}

async function saveCurrentDocToLibrary() {
  const url = activeDocLibraryUrl();
  if (!url) {
    toast('当前不是本地 PDF 或单文件转换文档，无法保存到文档库');
    return false;
  }
  if (!window.electronAPI || !window.electronAPI.saveDocToLibrary) {
    toast('文档库功能不可用');
    return false;
  }
  if (docLibrarySaveCurrentBtn) docLibrarySaveCurrentBtn.disabled = true;
  try {
    const r = await window.electronAPI.saveDocToLibrary(url);
    if (!r || !r.ok) {
      toast('保存失败：' + ((r && r.error) || '未知错误'));
      return false;
    }
    const name = r.entry && r.entry.name ? r.entry.name : '文档';
    toast((r.already ? '文档库中已有该文档：' : '已保存副本到文档库：') + name);
    if (!docLibraryPanel.classList.contains('hidden')) renderDocLibrary();
    return true;
  } catch (e) {
    toast('保存失败：' + ((e && e.message) || e));
    return false;
  } finally {
    if (docLibrarySaveCurrentBtn) docLibrarySaveCurrentBtn.disabled = false;
  }
}

function docLibraryPlaceholder(text) {
  const li = document.createElement('li');
  li.className = 'saved-page-empty';
  li.textContent = text;
  docLibraryList.appendChild(li);
}

async function renderDocLibrary() {
  if (!docLibraryList) return;
  docLibraryList.innerHTML = '';
  docLibraryPlaceholder('读取中…');
  if (!window.electronAPI || !window.electronAPI.listDocLibrary) {
    docLibraryList.innerHTML = '';
    docLibraryPlaceholder('当前环境不支持文档库');
    return;
  }
  let res;
  try {
    res = await window.electronAPI.listDocLibrary();
  } catch (e) {
    docLibraryList.innerHTML = '';
    docLibraryPlaceholder('读取失败：' + ((e && e.message) || e));
    return;
  }
  docLibraryDirPath.textContent = res && res.dir ? res.dir : '';
  docLibraryDirPath.title = res && res.dir ? res.dir : '';
  docLibraryList.innerHTML = '';
  if (!res || !res.ok) {
    docLibraryPlaceholder('读取失败：' + ((res && res.error) || '未知错误'));
    return;
  }
  const docs = Array.isArray(res.docs) ? res.docs : [];
  if (!docs.length) {
    docLibraryPlaceholder('还没有文档。打开本地 PDF / Markdown / EPUB / Word 等文档后，点击上方「保存当前文档」或右键菜单即可保存副本。');
    return;
  }
  docs.forEach((rec) => {
    const li = document.createElement('li');
    li.className = 'saved-page-item';
    li.title = rec.originalPath || rec.name || '';

    const name = document.createElement('div');
    name.className = 'sp-name';
    name.textContent = rec.name || '文档';
    li.appendChild(name);

    const meta = document.createElement('div');
    meta.className = 'sp-meta';
    meta.textContent = [
      docLibraryKindLabel(rec.kind, rec.ext),
      fmtDocBytes(rec.size),
      fmtDocTime(rec.createdAt),
      rec.exists === false ? '副本丢失' : ''
    ].filter(Boolean).join(' · ');
    li.appendChild(meta);

    if (rec.originalPath) {
      const src = document.createElement('div');
      src.className = 'sp-source';
      src.textContent = '原路径：' + rec.originalPath;
      src.title = rec.originalPath;
      li.appendChild(src);
    }

    const actions = document.createElement('div');
    actions.className = 'sp-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.textContent = '打开';
    openBtn.title = '从文档库副本在新标签中打开（原文件删除也能阅读）';
    openBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openDocLibraryEntry(rec);
    });
    const locateBtn = document.createElement('button');
    locateBtn.type = 'button';
    locateBtn.textContent = '定位';
    locateBtn.title = '在文件管理器中定位文档库副本';
    locateBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!window.electronAPI || !window.electronAPI.revealDocLibrary) return;
      try {
        const r = await window.electronAPI.revealDocLibrary(rec.id);
        if (r && r.ok === false) toast('定位失败：' + (r.error || '未知错误'));
      } catch (err) {
        toast('定位失败：' + ((err && err.message) || err));
      }
    });
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'sp-delete';
    deleteBtn.textContent = '删除';
    deleteBtn.title = '删除文档库副本（移入回收站，可恢复；不影响原文件）';
    deleteBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!window.electronAPI || !window.electronAPI.deleteDocLibrary) return;
      if (!window.confirm('从文档库删除「' + (rec.name || '文档') + '」？\n只会把 MiniBrowser 里的副本移入回收站，不影响原文件。')) return;
      deleteBtn.disabled = true;
      try {
        const r = await window.electronAPI.deleteDocLibrary(rec.id);
        if (r && r.ok) {
          toast('已从文档库删除：' + (rec.name || '文档'));
          renderDocLibrary();
        } else {
          toast('删除失败：' + ((r && r.error) || '未知错误'));
          deleteBtn.disabled = false;
        }
      } catch (err) {
        toast('删除失败：' + ((err && err.message) || err));
        deleteBtn.disabled = false;
      }
    });
    actions.appendChild(openBtn);
    actions.appendChild(locateBtn);
    actions.appendChild(deleteBtn);
    li.appendChild(actions);

    li.addEventListener('click', () => { openDocLibraryEntry(rec); });
    docLibraryList.appendChild(li);
  });
}

async function openDocLibraryEntry(rec) {
  if (!rec) return;
  if (!window.electronAPI || !window.electronAPI.openDocLibrary) return;
  try {
    const r = await window.electronAPI.openDocLibrary(rec.id);
    if (!r || !r.ok) {
      toast('打开失败：' + ((r && r.error) || '未知错误'));
      return;
    }
    createTab(r.url);
    docLibraryPanel.classList.add('hidden');
  } catch (e) {
    toast('打开失败：' + ((e && e.message) || e));
  }
}

if (docLibraryBtn) {
  docLibraryBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    renderDocLibrary();
    showPanel(docLibraryPanel);
  });
}
if (docLibrarySaveCurrentBtn) {
  docLibrarySaveCurrentBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    saveCurrentDocToLibrary();
  });
}
if (docLibraryRefreshBtn) {
  docLibraryRefreshBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    renderDocLibrary();
  });
}
if (docLibraryDirBtn) {
  docLibraryDirBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!window.electronAPI || !window.electronAPI.openDocLibraryDir) return;
    try {
      const r = await window.electronAPI.openDocLibraryDir();
      if (r && r.ok === false) toast('打开目录失败：' + (r.error || '未知错误'));
    } catch (err) {
      toast('打开目录失败：' + ((err && err.message) || err));
    }
  });
}

// ---------- 文字收藏（选中文字的 JSON 存档） ----------
// 列表只拿预览，正文由 readTextClip 按需读取；点击条目在面板内显示纯文本正文。
let currentTextClip = null;

function showTextClipsList() {
  currentTextClip = null;
  if (textClipsDetail) textClipsDetail.classList.add('hidden');
  if (textClipsList) textClipsList.classList.remove('hidden');
}

function textClipPlaceholder(text) {
  if (!textClipsList) return;
  const li = document.createElement('li');
  li.className = 'saved-page-empty';
  li.textContent = text;
  textClipsList.appendChild(li);
}

async function renderTextClips() {
  if (!textClipsList) return;
  showTextClipsList();
  textClipsList.innerHTML = '';
  textClipPlaceholder('扫描中…');

  if (!window.electronAPI || !window.electronAPI.listTextClips) {
    textClipsList.innerHTML = '';
    textClipPlaceholder('当前环境不支持查看文字收藏');
    return;
  }

  let res;
  try {
    res = await window.electronAPI.listTextClips();
  } catch (e) {
    textClipsList.innerHTML = '';
    textClipPlaceholder('扫描失败：' + ((e && e.message) || e));
    return;
  }

  textClipsDirPath.textContent = res && res.dir ? res.dir : '';
  textClipsDirPath.title = res && res.dir ? res.dir : '';
  textClipsList.innerHTML = '';

  if (!res || !res.ok) {
    textClipPlaceholder('扫描失败：' + ((res && res.error) || '未知错误'));
    return;
  }
  if (!res.files || !res.files.length) {
    textClipPlaceholder('还没有文字收藏。在网页里选中文字，右键选「收藏…」即可存到这里。');
    return;
  }

  res.files.forEach((rec) => {
    const li = document.createElement('li');
    li.className = 'saved-page-item';
    li.title = rec.path || '';

    const name = document.createElement('div');
    name.className = 'sp-name';
    name.textContent = rec.title || rec.name;
    li.appendChild(name);

    const meta = document.createElement('div');
    meta.className = 'sp-meta';
    meta.textContent = [rec.timeText, '文字收藏'].filter(Boolean).join(' · ');
    li.appendChild(meta);

    const preview = document.createElement('div');
    preview.className = 'sp-source';
    preview.textContent = rec.preview || '';
    li.appendChild(preview);

    li.addEventListener('click', () => openTextClip(rec));
    textClipsList.appendChild(li);
  });
}

async function openTextClip(rec) {
  if (!window.electronAPI || !window.electronAPI.readTextClip) {
    toast('当前环境不支持读取文字收藏');
    return;
  }
  let r;
  try {
    r = await window.electronAPI.readTextClip(rec.path);
  } catch (e) {
    toast('读取失败：' + ((e && e.message) || e));
    return;
  }
  if (!r || !r.ok) {
    toast('读取失败：' + ((r && r.error) || '未知错误'));
    return;
  }

  currentTextClip = {
    path: rec.path,
    name: rec.name,
    timeText: rec.timeText || '',
    url: r.url || '',
    title: r.title || '',
    text: r.text || ''
  };
  if (textClipsList) textClipsList.classList.add('hidden');
  if (textClipsDetail) textClipsDetail.classList.remove('hidden');
  textClipsDetailTitle.textContent = currentTextClip.title || currentTextClip.name;
  textClipsDetailTitle.title = textClipsDetailTitle.textContent;
  textClipsDetailMeta.textContent = [currentTextClip.timeText, currentTextClip.name]
    .filter(Boolean)
    .join(' · ');
  textClipsDetailBody.textContent = currentTextClip.text;
  textClipsOpenSourceBtn.disabled = !currentTextClip.url;
  textClipsOpenSourceBtn.title = currentTextClip.url || '这条收藏没有来源网址';
}

textClipsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  renderTextClips();
  showPanel(textClipsPanel);
});

textClipsRefreshBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  renderTextClips();
});

textClipsDirBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  const dir = textClipsDirPath.textContent;
  if (!dir || !window.electronAPI || !window.electronAPI.revealTextClip) return;
  try {
    const r = await window.electronAPI.revealTextClip(dir);
    if (r && r.ok === false) toast('打开目录失败：' + (r.error || '未知错误'));
  } catch (err) {
    toast('打开目录失败：' + ((err && err.message) || err));
  }
});

textClipsBackBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  showTextClipsList();
});

textClipsOpenSourceBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (currentTextClip && currentTextClip.url) createTab(currentTextClip.url);
});

textClipsCopyBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!currentTextClip || !currentTextClip.text) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(currentTextClip.text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = currentTextClip.text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('已复制正文');
  } catch (err) {
    toast('复制失败：' + ((err && err.message) || err));
  }
});

textClipsLocateBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!currentTextClip || !window.electronAPI || !window.electronAPI.revealTextClip) return;
  try {
    const r = await window.electronAPI.revealTextClip(currentTextClip.path);
    if (r && r.ok === false) toast('定位失败：' + (r.error || '未知错误'));
  } catch (err) {
    toast('定位失败：' + ((err && err.message) || err));
  }
});

textClipsDeleteBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!currentTextClip || !window.electronAPI || !window.electronAPI.deleteTextClip) return;
  if (!window.confirm('删除文字收藏「' + (currentTextClip.title || currentTextClip.name) + '」？\n文件会移入回收站，可恢复。')) return;
  textClipsDeleteBtn.disabled = true;
  try {
    const r = await window.electronAPI.deleteTextClip(currentTextClip.path);
    if (r && r.ok) {
      toast('已移入回收站：' + (currentTextClip.title || currentTextClip.name));
      renderTextClips();
    } else {
      toast('删除失败：' + ((r && r.error) || '未知错误'));
    }
  } catch (err) {
    toast('删除失败：' + ((err && err.message) || err));
  } finally {
    textClipsDeleteBtn.disabled = false;
  }
});

// ---------- 下载管理 ----------
const downloadsMap = new Map(); // id -> 下载记录

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return (i === 0 ? String(v) : v.toFixed(1)) + ' ' + units[i];
}

function downloadStatusText(rec) {
  if (rec.kind === 'video') {
    if (rec.state === 'completed') return '已完成 · MP4';
    if (rec.state === 'cancelled') return '已取消';
    if (rec.state === 'interrupted') return rec.error ? '失败 · ' + rec.error : '已中断 · 可重试';
    if (rec.state === 'paused') return '已暂停 · ' + (rec.pct || 0) + '% · 可继续';
    if (rec.pct) return '下载中 ' + rec.pct + '%';
    if (rec.note) return rec.note + '…';
    return '准备中…';
  }
  if (rec.state === 'completed') return '已完成 · ' + formatBytes(rec.totalBytes || rec.receivedBytes);
  if (rec.state === 'cancelled') return '已取消';
  if (rec.state === 'interrupted') return '已中断 · 可重试';
  if (rec.paused) return '已暂停 · ' + rec.pct + '%';
  if (!rec.totalBytes) return formatBytes(rec.receivedBytes);
  return formatBytes(rec.receivedBytes) + ' / ' + formatBytes(rec.totalBytes) + ' · ' + rec.pct + '%';
}

function updateDlBadge() {
  if (!dlBadge) return;
  let active = 0;
  downloadsMap.forEach((r) => {
    if (!r.done) active += 1;
  });
  if (active > 0) {
    dlBadge.textContent = String(active);
    dlBadge.classList.remove('hidden');
  } else {
    dlBadge.classList.add('hidden');
  }
}

function addDlAction(container, rec, label, action) {
  const b = document.createElement('button');
  b.textContent = label;
  b.addEventListener('click', () => {
    // 视频下载走独立通道（取消/打开/打开文件夹由主进程视频模块处理）
    const api =
      rec.kind === 'video' && window.electronAPI && window.electronAPI.videoDownloadAction
        ? window.electronAPI.videoDownloadAction
        : window.electronAPI && window.electronAPI.downloadAction;
    if (api) api(rec.id, action);
  });
  container.appendChild(b);
}

function renderDownloads() {
  if (!downloadsList) return;
  const list = Array.from(downloadsMap.values()).sort((a, b) => b.startedAt - a.startedAt);
  downloadsList.innerHTML = '';
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'dl-empty';
    li.textContent = '暂无下载';
    downloadsList.appendChild(li);
    updateDlBadge();
    return;
  }
  list.forEach((rec) => {
    const li = document.createElement('li');
    li.className =
      // video 类对应 styles.css 的 🎬 前缀（.dl-item.video .dl-name::before）；
      // 旧实现从不加这个类，视频下载条目永远显示不出标记（死 CSS 规则）。
      'dl-item' + (rec.done ? ' done' : '') + (rec.state === 'interrupted' ? ' interrupted' : '') +
      (rec.kind === 'video' ? ' video' : '');

    const name = document.createElement('div');
    name.className = 'dl-name';
    name.textContent = rec.filename; // 用 textContent，避免文件名被当作 HTML 解析
    name.title = rec.savePath || rec.url || '';
    li.appendChild(name);

    const meta = document.createElement('div');
    meta.className = 'dl-meta';
    meta.textContent = downloadStatusText(rec);
    li.appendChild(meta);

    const bar = document.createElement('div');
    bar.className = 'dl-bar';
    const fill = document.createElement('i');
    fill.style.width = (rec.pct || 0) + '%';
    bar.appendChild(fill);
    li.appendChild(bar);

    const actions = document.createElement('div');
    actions.className = 'dl-actions';
    if (!rec.done) {
      // 视频下载由 ffmpeg 子进程执行：暂停 = 杀分段进程 + 记断点，恢复时用 -ss 续下
      // 并在末尾 concat 拼接（详见主进程 video-download.js），因此视频条目同样有
      // 暂停/继续；失败态的「重试」= 从最后一个分段断点继续，已下载部分不必重下。
      const isPaused = rec.state === 'paused' || rec.paused;
      addDlAction(actions, rec, isPaused ? '继续' : '暂停', isPaused ? 'resume' : 'pause');
      addDlAction(actions, rec, '取消', 'cancel');
    } else if (rec.state === 'completed') {
      addDlAction(actions, rec, '打开', 'open');
      addDlAction(actions, rec, '打开文件夹', 'folder');
    } else if (rec.state === 'interrupted') {
      // 视频重试 = 从最后一个分段的断点继续，已下载部分不必重下
      addDlAction(actions, rec, '重试', 'retry');
      addDlAction(actions, rec, '打开文件夹', 'folder');
    }
    li.appendChild(actions);

    downloadsList.appendChild(li);
  });
  updateDlBadge();
}

function applyDownloadEvent(payload) {
  if (!payload || !payload.id) return;
  if (payload.type === 'added') {
    downloadsMap.set(payload.id, {
      id: payload.id,
      filename: payload.filename,
      savePath: payload.savePath,
      url: payload.url,
      totalBytes: payload.totalBytes || 0,
      receivedBytes: 0,
      state: 'progressing',
      paused: false,
      done: false,
      pct: 0,
      kind: payload.kind || 'file',
      error: payload.error || '',
      note: '',
      startedAt: Date.now()
    });
  } else {
    const rec = downloadsMap.get(payload.id);
    if (!rec) return;
    if (payload.type === 'updated') {
      rec.state = payload.state || rec.state;
      rec.paused = !!payload.paused;
      // 失败/取消后主进程会先发 done（rec.done=true），用户点「重试」又发回
      // state:'progressing'。这里必须把 done 复位，否则按钮会一直停在「重试」上，
      // 看起来像卡住了。
      if (payload.state === 'progressing' || payload.state === 'paused') {
        rec.done = false;
        rec.error = '';
      }
      // 视频下载由主进程直接给百分比（HLS 无法预知总字节），优先用其上报值
      if (typeof payload.pct === 'number') {
        rec.pct = Math.max(0, Math.min(100, payload.pct));
        // note：主进程的阶段性说明（如「直接转封装失败，正在转码重试」），出现进度即清除
        rec.note = payload.note || '';
      } else {
        rec.receivedBytes = payload.receivedBytes || 0;
        if (payload.totalBytes) rec.totalBytes = payload.totalBytes;
        rec.pct = rec.totalBytes
          ? Math.min(100, Math.round((rec.receivedBytes / rec.totalBytes) * 100))
          : 0;
      }
    } else if (payload.type === 'done') {
      rec.state = payload.state;
      rec.done = true;
      rec.error = payload.error || rec.error || '';
      if (payload.state === 'completed') rec.pct = 100;
      // 视频下载失败 → 自动探查兜底条件（已捕获分片 / DRM），更新 UI
      if (rec.kind === 'video' && payload.state === 'interrupted') {
        refreshFallbackFor(rec);
      }
    }
  }
  renderDownloads();
}

if (window.electronAPI && window.electronAPI.onDownloadEvent) {
  window.electronAPI.onDownloadEvent((payload) => {
    const isNew = payload && payload.type === 'added';
    applyDownloadEvent(payload);
    // 新下载开始时自动展开面板，让用户能看到进度
    if (isNew) downloadsPanel.classList.remove('hidden');
  });
}

downloadsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  showPanel(downloadsPanel);
});
downloadsClearBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  downloadsMap.forEach((rec, id) => {
    if (rec.done) downloadsMap.delete(id);
  });
  renderDownloads();
});
renderDownloads();

// ---------- 设置 ----------
// 保存在 userData/ui-settings.json（旧版为 localStorage('mb_settings')，启动时自动迁移），读取时与默认值合并。
// 外观主题已移除（外壳深浅只跟随系统 prefers-color-scheme，夜间模式临时覆盖深色）。
const DEFAULT_SETTINGS = {
  homeUrl: 'https://www.bing.com',
  searchEngine: 'bing',
  restoreSession: true,
  openLinksInNewTab: true,
  zoomLevels: {}, // 站点域名（PDF 为文档 docKey）-> 缩放档位，实现「按站点/文档记忆缩放」
  fitWidthDocs: {}, // 文档 URL（归一化后）-> true，记住「适应宽度」状态
  docDark: false // 夜间模式全局总开关：网页 + 全部本地文档（PDF / 转换文档 / 纯文本）统一跟随
};

const SEARCH_ENGINES = {
  bing: 'https://www.bing.com/search?q=',
  google: 'https://www.google.com/search?q=',
  baidu: 'https://www.baidu.com/s?wd='
};

function getSettings() {
  try {
    const data = loadUserStoreMigrated('uiSettings', 'mb_settings');
    if (data) {
      const merged = Object.assign({}, DEFAULT_SETTINGS, data);
      // 旧版本默认主页是占位域名 example.com；老配置里若仍是它，视为未自定义，跟随新默认主页。
      if (/^https?:\/\/(www\.)?example\.com\/?$/i.test(String(merged.homeUrl || ''))) {
        merged.homeUrl = DEFAULT_SETTINGS.homeUrl;
      }
      // 旧版本遗留字段：PDF 按文档夜间记忆已移除（统一跟随全局开关），读取时丢弃，
      // 下次保存即从 ui-settings.json 清掉。
      delete merged.docDarkDocs;
      // 旧版本遗留字段：外观主题（theme）已移除，外壳深浅固定跟随系统；
      // 读取时丢弃，下次保存即从 ui-settings.json 清掉。
      delete merged.theme;
      return merged;
    }
  } catch (_) {
    /* 数据损坏时回落默认值 */
  }
  return Object.assign({}, DEFAULT_SETTINGS);
}

function saveSettings() {
  try {
    persistUserStore('uiSettings', 'mb_settings', settings);
  } catch (_) {
    /* 忽略写入失败 */
  }
}

/** 磁盘上的界面设置更新后（云端同步 / 其它窗口修改）刷新内存副本与界面。 */
function reloadUiSettingsFromDisk() {
  settings = getSettings();
  applyTheme();
  if (settingsPanel && !settingsPanel.classList.contains('hidden')) {
    setHomeInput.value = settings.homeUrl;
    setEngineSel.value = SEARCH_ENGINES[settings.searchEngine] ? settings.searchEngine : 'bing';
    setRestoreChk.checked = !!settings.restoreSession;
    setNewTabChk.checked = !!settings.openLinksInNewTab;
  }
}

let settings = getSettings();

function homeUrl() {
  return settings.homeUrl || DEFAULT_SETTINGS.homeUrl;
}

function searchUrl() {
  return SEARCH_ENGINES[settings.searchEngine] || SEARCH_ENGINES.bing;
}

// 主页地址补全协议，容错用户只输入域名
function normalizeHomeUrl(value) {
  const t = (value || '').trim();
  if (!t) return '';
  if (/^(https?:\/\/|about:|file:)/i.test(t)) return t;
  return 'https://' + t;
}

// ---------- 主题 ----------
// 深浅色由 <html data-theme> 驱动，具体配色全部在 styles.css 的变量表里。
// 「跟随系统」用 matchMedia 读取系统偏好，这样改动立即生效、无需经过主进程。
const systemDarkQuery =
  typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

/**
 * 夜间模式是否要连带把浏览器外壳（标签栏 / 工具栏 / 地址栏）切到深色。
 * 口径与智能体侧栏一致（都取 activeDocIsDark）：当前阅读窗口是夜间深色时，
 * 外壳跟着切深；关闭夜间模式、或切回浅色页面即回落到「跟随系统」深浅色。
 */
function shellFollowsNight() {
  try {
    return activeDocIsDark();
  } catch (_) {
    return false;
  }
}

function applyTheme() {
  // 外壳深浅只有两个来源：系统 prefers-color-scheme（跟随系统）+ 夜间模式（临时强制深色）。
  const systemDark = !!(systemDarkQuery && systemDarkQuery.matches);
  const nightDark = shellFollowsNight();
  document.documentElement.dataset.theme = (systemDark || nightDark) ? 'dark' : 'light';
}

// 系统主题变化时刷新外壳；纯文本在系统深色下即使没开夜间阅读也显示黑底，侧栏跟着走
// （syncSidebarDocDark 内部会调 applyTheme）。
if (systemDarkQuery) {
  const onSystemThemeChange = () => {
    syncSidebarDocDark();
  };
  if (systemDarkQuery.addEventListener) {
    systemDarkQuery.addEventListener('change', onSystemThemeChange);
  } else if (systemDarkQuery.addListener) {
    systemDarkQuery.addListener(onSystemThemeChange); // 旧版 Chromium 回退
  }
}

// 页面内链接的落地行为：按设置决定「新标签打开」还是「当前标签打开」。
// 注意：拦截始终由 webview-preload 完成，这里只负责决定落到哪里，
// 因此该开关不需要通知预加载脚本，改动即时生效。
// referrer：来源页地址。链接点击不是浏览器原生导航，不显式带上就会丢 Referer
// （微博图片 CDN 这类防盗链站会直接 403，见 loadUrlWithReferrer 注释）。
function openUrlFromPage(url, referrer = '') {
  const ref = referrer ? String(referrer) : '';
  if (settings.openLinksInNewTab) {
    createTab(url, true, { referrer: ref });
    return;
  }
  const wv = activeWebview();
  if (wv) {
    if (ref) loadUrlWithReferrer(wv, url, ref);
    else wv.src = url;
    urlInput.value = url;
  }
}

// 浮层面板统一清单：showPanel 互斥与外部点击关闭共用同一份，避免两处名单漂移。
// 调度由 float-panels.js（window.mbFloatPanels）统一负责：宿主静态面板在下面注册，
// preload 注入的面板（知识库 / 笔记 / 单词本 / 功能面板）各自注册到同一份注册表，
// 互斥、外部点击、Esc 都走同一套逻辑。无调度器时保留旧的逐个加 hidden 兜底。
const FLOATING_PANELS = [historyPanel, downloadsPanel, settingsPanel, savedPagesPanel, docLibraryPanel, textClipsPanel];
const FLOATING_PANEL_TRIGGERS = new Map([
  [historyPanel, historyBtn],
  [downloadsPanel, downloadsBtn],
  [settingsPanel, settingsBtn],
  [savedPagesPanel, savedPagesBtn],
  [docLibraryPanel, docLibraryBtn],
  [textClipsPanel, textClipsBtn]
]);
if (window.mbFloatPanels) {
  FLOATING_PANELS.forEach((p) => {
    if (!p) return;
    window.mbFloatPanels.register(p.id, {
      close: () => p.classList.add('hidden'),
      getPanel: () => p,
      getTriggers: () => {
        const btn = FLOATING_PANEL_TRIGGERS.get(p);
        return btn ? [btn] : [];
      }
    });
  });
}

// 浮层面板互斥：打开一个时收起其它（含注入面板）；再次点击同一触发按钮则收起
function showPanel(panel) {
  if (window.mbFloatPanels && panel && panel.id) {
    window.mbFloatPanels.open(panel.id);
  } else {
    FLOATING_PANELS.forEach((p) => {
      if (p && p !== panel) p.classList.add('hidden');
    });
  }
  panel.classList.toggle('hidden');
}

// 网页内容区（guest 进程）左键点击时收起所有浮层面板。
// 外壳区域的点击由 float-panels.js 的 document 捕获监听统一处理；
// <webview> 内的点击不冒泡到外壳，只能由 webview-preload 经
// mb-page-pointer-down 转发到这里。
function closePanelsOnOutsideClick() {
  if (window.mbFloatPanels) {
    window.mbFloatPanels.closeAll();
    return;
  }
  FLOATING_PANELS.forEach((p) => {
    if (p) p.classList.add('hidden');
  });
}

// 主进程设置的本地缓存：再次打开面板时先套用上次已知值，避免闪现错误的默认值
let mainSettingsCache = null;

function applyMainSettings(s) {
  if (!s) return;
  const dir = s.downloadDir || '';
  setDlDirLabel.textContent = dir || '默认（下载）';
  setDlDirLabel.title = dir || '系统默认「下载」目录';
  setAskSaveChk.checked = !!s.askWhereToSave;
  if (setFfmpegInput) setFfmpegInput.value = s.ffmpegPath || '';
}

// ffmpeg 定位来源 -> 界面文案
const FFMPEG_SOURCE_LABEL = {
  settings: '设置指定',
  env: '环境变量 MB_FFMPEG',
  bundled: '随应用附带',
  auto: '常见安装目录',
  path: '系统 PATH'
};

// 展示当前生效的 ffmpeg：用户指定路径 / 留空自动查找后，都能立刻看到是否识别到。
let ffmpegStatusSeq = 0;
async function refreshFfmpegStatus() {
  if (!setFfmpegStatusLabel || !window.electronAPI || !window.electronAPI.ffmpegStatus) return;
  const seq = ++ffmpegStatusSeq;
  try {
    const s = await window.electronAPI.ffmpegStatus();
    if (seq !== ffmpegStatusSeq) return;
    if (s && s.ok) {
      setFfmpegStatusLabel.textContent = '已找到（' + (FFMPEG_SOURCE_LABEL[s.source] || '自动') + '）：' + s.path;
      setFfmpegStatusLabel.title = s.path;
    } else {
      setFfmpegStatusLabel.textContent = '未找到，视频下载/录屏不可用';
      setFfmpegStatusLabel.title = '请在上方指定 ffmpeg.exe，或将其加入系统 PATH';
    }
  } catch (_) {
    if (seq !== ffmpegStatusSeq) return;
    setFfmpegStatusLabel.textContent = '检测失败';
    setFfmpegStatusLabel.title = '';
  }
}

// 下载目录 / 是否询问保存位置由主进程持久化，需异步拉取。
// 用递增序号丢弃迟到的旧响应：否则「打开面板 → 立刻改目录」时，
// 旧请求返回会把刚改好的标签覆盖成旧路径。
let mainSettingsSeq = 0;
async function loadMainSettings() {
  if (!window.electronAPI || !window.electronAPI.getMainSettings) return;
  if (mainSettingsCache) applyMainSettings(mainSettingsCache);
  else setDlDirLabel.textContent = '读取中…'; // 首次打开时不要显示可能错误的默认值
  const seq = ++mainSettingsSeq;
  try {
    const s = await window.electronAPI.getMainSettings();
    if (seq !== mainSettingsSeq) return;
    mainSettingsCache = s;
    applyMainSettings(s);
  } catch (_) {
    /* 读取失败时保留界面上的占位文案 */
  }
}

setDlChooseBtn.addEventListener('click', async () => {
  if (!window.electronAPI || !window.electronAPI.chooseDownloadDir) return;
  try {
    const dir = await window.electronAPI.chooseDownloadDir();
    if (dir) {
      // 只改 DOM 会让下次 openSettingsPanel 用旧缓存闪回旧路径。
      mainSettingsCache = { ...(mainSettingsCache || {}), downloadDir: dir };
      setDlDirLabel.textContent = dir || '默认（下载）';
      setDlDirLabel.title = dir || '系统默认「下载」目录';
    }
  } catch (_) {
    /* 用户取消或对话框不可用 */
  }
});

setAskSaveChk.addEventListener('change', () => {
  if (window.electronAPI && window.electronAPI.setMainSetting) {
    const value = setAskSaveChk.checked;
    const previous = mainSettingsCache ? mainSettingsCache.askWhereToSave : false;
    mainSettingsCache = { ...(mainSettingsCache || {}), askWhereToSave: value };
    Promise.resolve(window.electronAPI.setMainSetting('askWhereToSave', value))
      .catch(() => {
        // 写盘失败：复选框和缓存一起回滚，避免界面显示与实际设置不一致。
        setAskSaveChk.checked = !!previous;
        if (mainSettingsCache) mainSettingsCache.askWhereToSave = !!previous;
        toast('保存设置失败');
      });
  }
});

// ---------- ffmpeg 路径（主进程 settings.json / settings-store.js） ----------
if (setFfmpegChooseBtn) {
  setFfmpegChooseBtn.addEventListener('click', async () => {
    if (!window.electronAPI || !window.electronAPI.chooseFfmpegPath) return;
    try {
      const picked = await window.electronAPI.chooseFfmpegPath();
      if (!picked) return; // 用户取消
      mainSettingsCache = { ...(mainSettingsCache || {}), ffmpegPath: picked };
      if (setFfmpegInput) setFfmpegInput.value = picked;
      refreshFfmpegStatus();
    } catch (_) {
      /* 对话框不可用时保持原值 */
    }
  });
}
if (setFfmpegInput) {
  setFfmpegInput.addEventListener('change', () => {
    const value = setFfmpegInput.value.trim();
    setFfmpegInput.value = value;
    if (!window.electronAPI || !window.electronAPI.setMainSetting) return;
    const previous = mainSettingsCache ? mainSettingsCache.ffmpegPath : '';
    mainSettingsCache = { ...(mainSettingsCache || {}), ffmpegPath: value };
    Promise.resolve(window.electronAPI.setMainSetting('ffmpegPath', value))
      .then(() => refreshFfmpegStatus())
      .catch(() => {
        // 写盘失败：输入框与缓存回滚，避免界面显示与实际设置不一致。
        setFfmpegInput.value = previous || '';
        if (mainSettingsCache) mainSettingsCache.ffmpegPath = previous || '';
        toast('保存设置失败');
      });
  });
}

// ---------- 自动备份（主进程 auto-backup.js，配置存于 settings.json） ----------
let backupStatusCache = null;
let backupStatusSeq = 0;

function formatBackupTime(ms) {
  const d = new Date(Number(ms) || 0);
  if (!ms || Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes());
}

function applyBackupStatus(s) {
  if (!s || !s.ok) return;
  backupStatusCache = s;
  if (setBackupEnabledChk) setBackupEnabledChk.checked = !!s.enabled;
  if (setBackupIntervalSel) setBackupIntervalSel.value = String(s.intervalDays || 7);
  if (setBackupDirLabel) {
    setBackupDirLabel.textContent = s.dir || '未设置';
    setBackupDirLabel.title = s.dir || '尚未设置备份目录';
  }
  if (setBackupLastLabel) {
    const t = s.lastAt || s.effectiveLastAt ? formatBackupTime(s.lastAt || s.effectiveLastAt) : '';
    setBackupLastLabel.textContent = t || '尚未备份';
    setBackupLastLabel.title = s.lastFile || '';
  }
}

async function loadBackupStatus() {
  if (!window.electronAPI || !window.electronAPI.backupStatus) return;
  if (backupStatusCache) applyBackupStatus(backupStatusCache);
  const seq = ++backupStatusSeq;
  try {
    const s = await window.electronAPI.backupStatus();
    if (seq !== backupStatusSeq) return;
    applyBackupStatus(s);
  } catch (_) {
    /* 保留当前显示值 */
  }
}

async function saveBackupConfig(patch) {
  if (!window.electronAPI || !window.electronAPI.backupSet) {
    toast('当前环境不支持自动备份');
    return null;
  }
  try {
    const r = await window.electronAPI.backupSet(patch);
    if (r && r.ok) {
      applyBackupStatus(r);
      return r;
    }
    toast('保存备份设置失败：' + ((r && r.error) || '未知错误'));
    return r || null;
  } catch (e) {
    toast('保存备份设置失败：' + ((e && e.message) || e));
    return null;
  }
}

if (setBackupEnabledChk) {
  setBackupEnabledChk.addEventListener('change', async () => {
    const want = setBackupEnabledChk.checked;
    const r = await saveBackupConfig({ enabled: want });
    if (!r || !r.ok) {
      // 失败回滚复选框，避免界面显示与配置不一致
      setBackupEnabledChk.checked = !want;
      if (setBackupIntervalSel && backupStatusCache) {
        setBackupIntervalSel.value = String(backupStatusCache.intervalDays || 7);
      }
    }
  });
}
if (setBackupIntervalSel) {
  setBackupIntervalSel.addEventListener('change', () => {
    saveBackupConfig({ intervalDays: Number(setBackupIntervalSel.value) });
  });
}
if (setBackupDirChooseBtn) {
  setBackupDirChooseBtn.addEventListener('click', async () => {
    if (!window.electronAPI || !window.electronAPI.backupChooseDir) return;
    try {
      const r = await window.electronAPI.backupChooseDir();
      if (r && r.ok && r.dir) await loadBackupStatus();
    } catch (e) {
      toast('选择备份目录失败：' + ((e && e.message) || e));
    }
  });
}
if (setBackupNowBtn) {
  setBackupNowBtn.addEventListener('click', async () => {
    if (!window.electronAPI || !window.electronAPI.backupRun) return;
    setBackupNowBtn.disabled = true;
    try {
      const r = await window.electronAPI.backupRun();
      if (r && r.ok) {
        toast('已备份 ' + (r.files || 0) + ' 个文件到：' + r.path);
      } else {
        toast('备份失败：' + ((r && r.error) || '未知错误'));
      }
      await loadBackupStatus();
    } catch (e) {
      toast('备份失败：' + ((e && e.message) || e));
    } finally {
      setBackupNowBtn.disabled = false;
    }
  });
}
if (setBackupRestoreBtn) {
  setBackupRestoreBtn.addEventListener('click', async () => {
    if (!window.electronAPI || !window.electronAPI.backupRestore) {
      toast('当前环境不支持从备份恢复');
      return;
    }
    setBackupRestoreBtn.disabled = true;
    try {
      const r = await window.electronAPI.backupRestore();
      if (!r || (r.ok && r.canceled)) return;
      if (r.ok) {
        toast('已从备份恢复 ' + (r.files || 0) + ' 个文件，应用即将重启…');
        return;
      }
      toast('恢复失败：' + ((r && r.error) || '未知错误'));
    } catch (e) {
      toast('恢复失败：' + ((e && e.message) || e));
    } finally {
      setBackupRestoreBtn.disabled = false;
    }
  });
}

// ---------- 云端同步（WebDAV，主进程 webdav-sync.js） ----------
let syncStatusCache = null;

function applySyncStatus(s) {
  if (!s || !s.ok) return;
  syncStatusCache = s;
  if (setSyncUrlInput && document.activeElement !== setSyncUrlInput) setSyncUrlInput.value = s.url || '';
  if (setSyncUserInput && document.activeElement !== setSyncUserInput) setSyncUserInput.value = s.username || '';
  if (setSyncPassInput && document.activeElement !== setSyncPassInput) {
    setSyncPassInput.placeholder = s.hasPassword ? '已保存（留空不改）' : '服务商的应用密码';
  }
  if (setSyncEnabledChk) setSyncEnabledChk.checked = !!s.enabled;
  if (setSyncLastLabel) {
    let text = '尚未同步';
    if (s.lastAt) {
      text = formatBackupTime(s.lastAt) + ' · ' + (s.lastMessage || (s.lastOk ? '成功' : '失败'));
    }
    setSyncLastLabel.textContent = text;
    setSyncLastLabel.title = s.lastMessage || '';
  }
}

async function loadSyncStatus() {
  if (!window.electronAPI || !window.electronAPI.syncStatus) return;
  if (syncStatusCache) applySyncStatus(syncStatusCache);
  try {
    const s = await window.electronAPI.syncStatus();
    applySyncStatus(s);
  } catch (_) {
    /* 保留当前显示值 */
  }
}

async function saveSyncConfig(opts) {
  if (!window.electronAPI || !window.electronAPI.syncSet) {
    toast('当前环境不支持云端同步');
    return null;
  }
  const o = opts || {};
  const patch = {};
  if (setSyncUrlInput) patch.url = setSyncUrlInput.value.trim();
  if (setSyncUserInput) patch.username = setSyncUserInput.value.trim();
  if (setSyncPassInput && setSyncPassInput.value) patch.password = setSyncPassInput.value;
  if (typeof o.enabled === 'boolean') patch.enabled = o.enabled;
  try {
    const r = await window.electronAPI.syncSet(patch);
    if (r && r.ok) {
      if (setSyncPassInput) setSyncPassInput.value = '';
      applySyncStatus(r);
      return r;
    }
    toast('保存同步设置失败：' + ((r && r.error) || '未知错误'));
    return r || null;
  } catch (e) {
    toast('保存同步设置失败：' + ((e && e.message) || e));
    return null;
  }
}

if (setSyncSaveBtn) {
  setSyncSaveBtn.addEventListener('click', async () => {
    setSyncSaveBtn.disabled = true;
    try {
      const r = await saveSyncConfig({ enabled: setSyncEnabledChk ? setSyncEnabledChk.checked : undefined });
      if (r && r.ok) toast('同步设置已保存');
    } finally {
      setSyncSaveBtn.disabled = false;
    }
  });
}

if (setSyncEnabledChk) {
  setSyncEnabledChk.addEventListener('change', async () => {
    const want = setSyncEnabledChk.checked;
    const r = await saveSyncConfig({ enabled: want });
    if (!r || !r.ok) {
      setSyncEnabledChk.checked = !want;
      return;
    }
    toast(want ? '已开启多设备同步' : '已关闭多设备同步');
  });
}

if (setSyncNowBtn) {
  setSyncNowBtn.addEventListener('click', async () => {
    if (!window.electronAPI || !window.electronAPI.syncRun) return;
    setSyncNowBtn.disabled = true;
    try {
      // 先保存当前输入，避免填完地址直接点同步却用了旧配置
      const saved = await saveSyncConfig({});
      if (!saved || !saved.ok) return;
      const r = await window.electronAPI.syncRun();
      if (r && r.ok) {
        toast('同步完成：' + (r.summary || '已是最新'));
      } else {
        toast('同步失败：' + ((r && r.error) || '未知错误'));
      }
      await loadSyncStatus();
    } catch (e) {
      toast('同步失败：' + ((e && e.message) || e));
    } finally {
      setSyncNowBtn.disabled = false;
    }
  });
}

// 云端把本地数据更新后：刷新渲染层持有的书签/历史/界面设置缓存（主进程已写好文件）
if (window.electronAPI && window.electronAPI.onSyncApplied) {
  window.electronAPI.onSyncApplied((info) => {
    const changed = (info && info.changed) || [];
    if (changed.indexOf('bookmarks') >= 0) {
      _bmRoot = null;
      renderBookmarks();
      refreshBookmarkStar();
      if (bmPopover && !bmPopover.classList.contains('hidden')) renderBookmarksPopover();
    }
    if (changed.indexOf('history') >= 0) {
      _historyCache = null;
      if (!historyPanel.classList.contains('hidden')) renderHistory();
    }
    if (changed.indexOf('ui-settings') >= 0) reloadUiSettingsFromDisk();
    if (changed.length) toast('已从云端同步更新 ' + changed.length + ' 项数据');
    loadSyncStatus();
  });
}

// 其它窗口修改界面设置后主进程广播：刷新本窗口的内存 settings 与界面，
// 避免本窗口之后保存时把旧配置写回覆盖新值。
if (window.electronAPI && window.electronAPI.onUserStoreChanged) {
  window.electronAPI.onUserStoreChanged((info) => {
    if (!info) return;
    if (info.name === 'uiSettings') {
      reloadUiSettingsFromDisk();
      return;
    }
    // 智能体改了书签（新增/移动/删除）后主进程广播：必须丢掉本窗口的内存缓存，
    // 否则下一次保存会把旧树写回去，把智能体的改动悄悄覆盖掉。
    if (info.name === 'bookmarks') {
      _bmRoot = null;
      renderBookmarks();
      refreshBookmarkStar();
      if (bmPopover && !bmPopover.classList.contains('hidden')) renderBookmarksPopover();
    }
  });
}

function openSettingsPanel() {
  applyTheme(); // 同步主题下拉框的显示值
  setHomeInput.value = settings.homeUrl;
  setEngineSel.value = SEARCH_ENGINES[settings.searchEngine] ? settings.searchEngine : 'bing';
  setRestoreChk.checked = !!settings.restoreSession;
  setNewTabChk.checked = !!settings.openLinksInNewTab;
  loadMainSettings(); // 下载目录等主进程设置
  refreshFfmpegStatus(); // 当前生效的 ffmpeg（视频下载/录屏）
  loadBackupStatus(); // 自动备份状态
  loadSyncStatus(); // 云端同步状态
  showPanel(settingsPanel);
}

setHomeInput.addEventListener('change', () => {
  settings.homeUrl = normalizeHomeUrl(setHomeInput.value) || DEFAULT_SETTINGS.homeUrl;
  setHomeInput.value = settings.homeUrl;
  saveSettings();
});
setEngineSel.addEventListener('change', () => {
  settings.searchEngine = SEARCH_ENGINES[setEngineSel.value] ? setEngineSel.value : 'bing';
  saveSettings();
});
setRestoreChk.addEventListener('change', () => {
  settings.restoreSession = setRestoreChk.checked;
  saveSettings();
});
setNewTabChk.addEventListener('change', () => {
  settings.openLinksInNewTab = setNewTabChk.checked;
  saveSettings();
});
setClearHistoryBtn.addEventListener('click', () => {
  clearHistory();
  if (!historyPanel.classList.contains('hidden')) renderHistory();
});
setClearBookmarksBtn.addEventListener('click', () => {
  resetBookmarks();
  renderBookmarks();
  refreshBookmarkStar();
});
setClearAllBtn.addEventListener('click', () => {
  clearHistory();
  resetBookmarks();
  localStorage.removeItem('mb_tabs');
  renderBookmarks();
  refreshBookmarkStar();
  if (!historyPanel.classList.contains('hidden')) renderHistory();
});
// 导入收藏夹：选 Netscape 书签 HTML，按文件夹结构合并去重后追加
setImportBookmarksBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (impFileInput) impFileInput.click();
});
if (impFileInput) {
  impFileInput.addEventListener('change', () => {
    const file = impFileInput.files && impFileInput.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      // 解析异常必须落到用户可见的提示：以前裸调用一旦抛错（如畸形实体码点），
      // 整个导入静默失败——没有 toast、没有任何痕迹。
      let parsedRoot;
      try {
        parsedRoot = window.BookmarksIO.parseNetscapeBookmarks(String(reader.result || ''));
      } catch (e) {
        toast('书签解析失败：' + ((e && e.message) || e));
        return;
      }
      const flat = window.BookmarksIO.flattenBookmarks(parsedRoot);
      if (!flat.length) {
        toast('未从文件中解析到书签链接');
      } else {
        const added = mergeBookmarks(getBookmarks(), parsedRoot);
        saveBookmarks(getBookmarks());
        renderBookmarks();
        refreshBookmarkStar();
        const folders = window.BookmarksIO.countFolders(parsedRoot);
        toast(
          `已导入 ${added} 项（含 ${folders} 个文件夹，当前共 ` +
            window.BookmarksIO.flattenBookmarks(getBookmarks()).length +
            ' 个书签）'
        );
      }
      impFileInput.value = '';
    };
    reader.onerror = () => { toast('读取文件失败'); impFileInput.value = ''; };
    reader.readAsText(file, 'utf-8');
  });
}
// 导出收藏夹：交给主进程弹保存框并写出 Netscape 书签 HTML
setExportBookmarksBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  window.electronAPI.exportBookmarks(getBookmarks())
    .then((res) => {
      if (res && res.ok) toast('已导出收藏夹：' + res.path);
      else if (res && res.canceled) toast('已取消导出');
      else toast('导出失败：' + ((res && res.error) || '未知错误'));
    })
    .catch((err) => toast('导出失败：' + ((err && err.message) || err)));
});
settingsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  openSettingsPanel();
});

// ---------- 缩放 ----------
// Electron 的 setZoomLevel 以「档位」为单位，档位 n 约等于 1.2^n 倍。
const ZOOM_MIN = Math.log(0.3) / Math.log(1.2);
const ZOOM_MAX = Math.log(5) / Math.log(1.2);
const ZOOM_STEP = 1;

function zoomPercent(level) {
  return Math.round(Math.pow(1.2, level || 0) * 100);
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch (_) {
    return '';
  }
}

function updateZoomIndicator() {
  if (!zoomBtn) return;
  const t = activeTab();
  zoomBtn.textContent = zoomPercent(t ? t.zoomLevel || 0 : 0) + '%';
}

function applyZoomToTab(tab) {
  if (!tab || !tab.webview) return;
  try {
    tab.webview.setZoomLevel(tab.zoomLevel || 0);
  } catch (_) {
    /* 页面尚未就绪时忽略 */
  }
  // PDF 阅读器工具栏上的缩放标签同步（非 PDF 页面是空操作）。
  // 传未取整的百分比：工具栏反向缩放需要精确倍率，「适应宽度」可带小数。
  pushZoomToPdfToolbar(tab.webview, Math.pow(1.2, tab.zoomLevel || 0) * 100);
  if (tab.id === activeTabId) updateZoomIndicator();
}

/** 用户主动缩放（菜单、快捷键、原生缩放、智能体）时退出适应宽度并通知阅读器。 */
function leaveFitModeForManualZoom(tab) {
  if (!tab || !tab.fitWidth) return;
  setTabFitWidth(tab, false);
  try {
    if (tab.webview) tab.webview.send('mb-pdf-fit-push', { fit: false });
  } catch (_) { /* 页面尚未就绪时忽略 */ }
}

/**
 * 缩放记忆键：普通网页按站点域名；PDF 阅读器标签按文档（file:// docKey）。
 * 所有 PDF 标签共享 mb-view://pdf 这一个 origin，hostname 一律是 'pdf'；
 * 按 hostname 记忆会让每篇文档「适应宽度」算出的缩放互相串台（切到另一篇
 * 文档/重载时被套上别人的缩放），所以必须落到文档粒度。
 */
function zoomMemoryKeyOf(tab) {
  if (tab && isAppPdfViewerTab(tab)) return fitWidthKeyOf(tab.url);
  return hostOf(tab ? tab.url : '');
}

// 把当前标签的缩放档位记到该站点（PDF 则是文档）名下
function rememberZoom(tab) {
  const key = zoomMemoryKeyOf(tab);
  if (!key) return;
  if (!settings.zoomLevels) settings.zoomLevels = {};
  if (tab.zoomLevel) settings.zoomLevels[key] = tab.zoomLevel;
  else delete settings.zoomLevels[key];
  saveSettings();
}

// 导航到新页面时，套用该站点（PDF 则是文档）记忆的缩放档位
function restoreZoomFor(tab) {
  const key = zoomMemoryKeyOf(tab);
  const saved = key && settings.zoomLevels ? settings.zoomLevels[key] : undefined;
  tab.zoomLevel = typeof saved === 'number' ? saved : 0;
  applyZoomToTab(tab);
}

function changeZoom(delta) {
  const t = activeTab();
  if (!t) return;
  leaveFitModeForManualZoom(t);
  const cur = t.zoomLevel || 0;
  const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, cur + delta));
  if (next === cur) return;
  t.zoomLevel = next;
  applyZoomToTab(t);
  rememberZoom(t);
}

function resetZoom() {
  const t = activeTab();
  if (!t) return;
  leaveFitModeForManualZoom(t);
  t.zoomLevel = 0;
  applyZoomToTab(t);
  rememberZoom(t);
}

/**
 * 缩放档位与百分比的换算。
 *
 * Electron 的 setZoomLevel(level) 里 level=0 表示 100%，实际倍数是 1.2^level。
 * 现有实现一直用**整数**档位（Ctrl/Cmd + 加减号按 ±1 档走），
 * 但整数档位只能落在 58% / 69% / 83% / 100% / 120% / 144% / 173% … 上，
 * 这些数字不直观，做不出 Chrome 那样「50% / 75% / 125% / 150%」的菜单。
 *
 * 因此这里允许 level 取**浮点**：菜单给百分比，用 log 反算 level 即可精确命中。
 * 数据模型没变（存的仍是 level），所以历史设置里已保存的 0 / 1 / 2 等旧值
 * 依然表示 100% / 120% / 144%，**无需任何兼容处理**。
 */
const ZOOM_PERCENT_PRESETS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200];

/** 百分比 → Electron 的 zoom level */
function levelForPercent(pct) {
  return Math.log(pct / 100) / Math.log(1.2);
}

/** 当前的缩放百分比（取整显示用） */
function currentZoomPercent(tab) {
  const t = tab || activeTab();
  return zoomPercent(t ? t.zoomLevel || 0 : 0);
}

/** 按百分比设置缩放（作用于当前活动标签）。 */
function setZoomPercent(pct) {
  setZoomPercentFor(activeTab(), pct);
}

/**
 * 按百分比设置某个标签的缩放。
 *
 * PDF 工具栏渲染在 guest 里，点击不会冒泡到宿主，捕获阶段「点哪列哪列变活动」
 * 不生效——并排视图里点非活动标签的缩放按钮时，缩放必须落到**按钮所属那个
 * 标签**，否则会变成「点了 A 的按钮，B 的页面变了」。
 */
function setZoomPercentFor(t, pct, opts) {
  if (!t) return;
  if (!(opts && opts.fromFit)) leaveFitModeForManualZoom(t);
  t.zoomLevel = levelForPercent(pct);
  applyZoomToTab(t);
  rememberZoom(t);
}

/** 隐藏缩放菜单。 */
function hideZoomMenu() {
  if (zoomMenu) zoomMenu.classList.add('hidden');
}

/**
 * 显示缩放菜单（点缩放按钮）。
 *
 * 【为什么要菜单而不是「点击直接重置」】
 * 原实现是点一下就重置到 100%。但按钮上显示的是百分比，
 * 用户的直觉是「点这里选缩放比例」（Chrome / Edge 都是这样），
 * 结果点下去毫无变化 —— 页面本来就是 100% 时尤其明显，
 * 表现为「这个按钮无效」。
 */
function showZoomMenu() {
  if (!zoomMenu || !zoomMenuList) return;
  const t = activeTab();
  if (!t) return;
  zoomMenuList.innerHTML = '';

  const cur = currentZoomPercent(t);

  function item(label, pct, action) {
    const li = document.createElement('li');
    li.textContent = label;
    // 当前档位高亮（容差 1%，吸收取整误差）
    if (pct != null && Math.abs(pct - cur) <= 1) li.classList.add('active');
    li.addEventListener('click', (e) => {
      e.stopPropagation();
      try {
        action();
      } catch (_) {
        /* ignore */
      }
      hideZoomMenu();
    });
    zoomMenuList.appendChild(li);
  }

  function divider() {
    const li = document.createElement('li');
    li.className = 'divider';
    zoomMenuList.appendChild(li);
  }

  ZOOM_PERCENT_PRESETS.forEach((pct) => {
    item(pct + '%', pct, () => setZoomPercent(pct));
  });
  divider();
  item('恢复默认', 100, resetZoom);

  // 定位到按钮下方；靠近屏幕底部时改为向上弹
  zoomMenu.classList.remove('hidden');
  const r = zoomBtn.getBoundingClientRect();
  const mh = zoomMenu.offsetHeight;
  const below = r.bottom + mh + 6 <= window.innerHeight;
  zoomMenu.style.left = Math.round(r.left) + 'px';
  zoomMenu.style.top = below
    ? Math.round(r.bottom + 4) + 'px'
    : Math.round(r.top - mh - 4) + 'px';
}

/** 缩放按钮：点击开菜单；再次点击（菜单已开）则收起。 */
zoomBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (zoomMenu && !zoomMenu.classList.contains('hidden')) {
    hideZoomMenu();
    return;
  }
  showZoomMenu();
});

// ---------- 钉在桌面（窗口置顶） ----------
// 当前是否已置顶。渲染层自己记一份，右键菜单文案要用；
// 真实状态以主进程为准（setPinned 的返回值 / always-on-top-changed 通知）。
let _windowPinned = false;

/** 窗口当前是否处于置顶状态。 */
function isWindowPinned() {
  return _windowPinned;
}

/**
 * 更新图钉按钮的激活态。
 * @param {boolean} on 是否已置顶
 */
function updatePinButton(on) {
  _windowPinned = !!on;
  if (!pinBtn) return;
  pinBtn.setAttribute('aria-pressed', _windowPinned ? 'true' : 'false');
  pinBtn.title = _windowPinned
    ? '取消钉住：窗口不再始终位于最前方'
    : '钉在桌面：窗口始终保持在最前方（再次点击取消）';
}

/**
 * 设置/切换窗口置顶。
 *
 * 语义与 QQ 截图的「钉在桌面」一致：**置顶但不抢焦点** ——
 * 点下之后窗口保持在最前，用户仍然可以操作下面的窗口。
 * （Electron 的 setAlwaysOnTop 文档：regardless of whether it's focused or not。）
 *
 * @param {boolean} [on] 指定状态；省略表示切换
 */
async function setPinned(on) {
  if (!window.electronAPI || !window.electronAPI.setPinned) return;
  let next;
  try {
    next = await window.electronAPI.setPinned(on);
  } catch (_) {
    return;
  }
  const pinned = !!next;
  updatePinButton(pinned);
  // 持久化：下次启动仍保持钉住（与透明模式一样存 localStorage）
  try {
    localStorage.setItem('mb_pinned', pinned ? '1' : '0');
  } catch (_) {
    /* 隐私模式等 localStorage 不可用时忽略 */
  }
}

if (pinBtn) {
  pinBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setPinned();
  });
}

// 主进程通知置顶状态变化（用户可能从系统窗口菜单改过）
if (window.electronAPI && window.electronAPI.onPinnedChanged) {
  window.electronAPI.onPinnedChanged((on) => {
    updatePinButton(on);
    try {
      localStorage.setItem('mb_pinned', on ? '1' : '0');
    } catch (_) {
      /* ignore */
    }
  });
}

// 恢复上次的钉住状态
try {
  if (localStorage.getItem('mb_pinned') === '1') setPinned(true);
} catch (_) {
  /* ignore */
}

// ---------- 去粗体 ----------
/**
 * 更新去粗体按钮的激活态。
 * 全局开关对所有标签一致，切标签时按钮态不再随标签变化。
 */
function updateDeboldButton() {
  if (!deboldBtn) return;
  deboldBtn.setAttribute('aria-pressed', deboldEnabled ? 'true' : 'false');
}

/**
 * 设置全局「去粗体」开关，并作用到所有已打开的 webview。
 *
 * 后台标签也要一并处理：否则切过去才注入，用户会看到「按钮已开、页面还是粗体」。
 * 状态与透明模式一样写入 localStorage，重启后保持；之后新建的标签由
 * createTab() 按 deboldEnabled 套用，导航后由 did-navigate/dom-ready 强制重注入。
 */
function applyDebold(on) {
  deboldEnabled = !!on;
  try {
    localStorage.setItem('mb_debold', deboldEnabled ? '1' : '0');
  } catch (_) {
    /* ignore */
  }
  tabs.forEach((t) => {
    if (t.webview) applyPageDebold(t.webview, deboldEnabled);
  });
  updateDeboldButton();
}

/** 切换全局「去粗体」：所有页面一起生效 / 一起恢复。 */
function toggleDebold() {
  applyDebold(!deboldEnabled);
  toast(deboldEnabled ? '已去除粗体（所有页面）' : '已恢复粗体（所有页面）');
}

if (deboldBtn) {
  deboldBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleDebold();
  });
}

// ---------- 黑白模式 ----------
/**
 * 更新黑白模式按钮的激活态（全局状态，切标签不变）。
 */
function updateGrayscaleButton() {
  if (!grayscaleBtn) return;
  grayscaleBtn.setAttribute('aria-pressed', grayscaleEnabled ? 'true' : 'false');
}

/**
 * 设置全局黑白模式。
 *
 * 通过页面内颜色改写实现（见 GRAYSCALE_SCRIPT）：只把有彩色的颜色值转成
 * 灰色，中性色（黑/白/灰）原样保留；不给文字加任何滤镜，因此对黑色文字的
 * 渲染和像素零影响。所有已打开的标签、后台标签一起处理；新建标签与导航后
 * 由 createTab / did-navigate / dom-ready 补做。
 */
function applyGrayscale(on) {
  grayscaleEnabled = !!on;
  document.body.classList.toggle('grayscale', grayscaleEnabled);
  try {
    localStorage.setItem('mb_grayscale', grayscaleEnabled ? '1' : '0');
  } catch (_) {
    /* ignore */
  }
  tabs.forEach((t) => {
    if (t.webview) applyPageGrayscale(t.webview, grayscaleEnabled);
  });
  updateGrayscaleButton();
}

/** 切换全局黑白模式：所有页面一起变黑白 / 一起恢复彩色。 */
function toggleGrayscale() {
  applyGrayscale(!grayscaleEnabled);
  toast(grayscaleEnabled ? '已切换为黑白模式（所有页面）' : '已恢复彩色（所有页面）');
}

if (grayscaleBtn) {
  grayscaleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleGrayscale();
  });
}

// ---------- 夜间模式（全局总开关：网页 + 本地文档） ----------
/**
 * 更新主工具栏月亮按钮的激活态（全局状态：settings.docDark）。
 * 它是夜间模式唯一的开关：网页、PDF、转换文档、纯文本全部跟随，没有局部例外。
 */
function updateNightModeButton() {
  if (!nightModeBtn) return;
  nightModeBtn.setAttribute('aria-pressed', settings && settings.docDark ? 'true' : 'false');
}

/**
 * 设置全局夜间模式（主工具栏按钮 / 所有标签的右键菜单都走这里）。
 * 单一状态源：网页与全部本地文档（PDF / 转换文档 / 纯文本）一起变深或恢复。
 */
function setGlobalNightMode(on, notice) {
  settings.docDark = !!on;
  saveSettings();
  applyDocDarkToAllTabs(true);
  updateNightModeButton();
  syncSidebarDocDark();
  if (notice) {
    toast(settings.docDark ? '已开启夜间模式（网页与本地文档）' : '已关闭夜间模式');
  }
}

/** 切换全局夜间模式：所有网页与本地文档一起变深 / 一起恢复。 */
function toggleNightMode() {
  setGlobalNightMode(!settings.docDark, true);
}

if (nightModeBtn) {
  nightModeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleNightMode();
  });
}

// ---------- 初始化 ----------
applyTheme(); // index.html 的引导脚本已抢先套用一次，这里补齐下拉框等 UI 状态
updateNightModeButton(); // 全局夜间模式按钮的初始激活态（settings.docDark）
renderBookmarks();

// 恢复上次的无框模式状态（隐藏工具栏/收藏夹/标签栏，仅留网页内容）。
// 旧版本的「无框模式2」（带四角直角）已并入无框模式：旧键 mb_frameless2=1
// 迁移成 mb_frameless=1，并清掉旧键，避免老配置升级后丢状态。
try {
  if (localStorage.getItem('mb_frameless2') === '1') {
    localStorage.setItem('mb_frameless', '1');
  }
  localStorage.removeItem('mb_frameless2');
  if (localStorage.getItem('mb_frameless') === '1') applyFrameless(true);
} catch (_) {
  /* 隐私模式下 localStorage 不可用时忽略 */
}

// 恢复上次的透明档位（普通透明 / 完全透明）。
// 必须一次性恢复，不能分两步「先恢复普通透明、再恢复完全透明」：
// 分两步的话，前一步会把 mb_full_transparent 覆写成 '0'，
// 后一步就读不到「上次停在完全透明」这个信息了。
try {
  if (localStorage.getItem('mb_full_transparent') === '1') {
    // keepAuto=true：沿用持久化的「普通透明是否为进入完全透明而自动打开」标记。
    // 若在这里重新判定，透明类已经先恢复，标记会被误判成 0，重启后退出就要点两次。
    setTransparentLevel(2, { keepAuto: true });
  } else if (localStorage.getItem('mb_transparent') === '1') {
    setTransparentLevel(1);
  }
} catch (_) {
  /* ignore */
}

// 恢复上次的「去除粗体」全局开关。此时标签尚未创建，
// 后续 createTab() 会按 deboldEnabled 给每个新 webview 套用。
try {
  if (localStorage.getItem('mb_debold') === '1') applyDebold(true);
} catch (_) {
  /* ignore */
}

// 恢复上次的「黑白模式」全局开关（宿主 CSS 类，标签创建前后都可生效）。
try {
  if (localStorage.getItem('mb_grayscale') === '1') applyGrayscale(true);
} catch (_) {
  /* ignore */
}

// 主进程拦截到的弹窗（页面 window.open() / target="_blank"）→ 在新标签打开
// 补齐 webview-preload 在 contextIsolation 下无法拦截 window.open 的缺口
// 载荷兼容两种形态：字符串（旧）与 { url, referrer }（带来源页，避免丢 Referer）。
if (window.electronAPI && window.electronAPI.onOpenInTab) {
  window.electronAPI.onOpenInTab((payload) => {
    const url = typeof payload === 'string' ? payload : (payload && payload.url) || '';
    const referrer = typeof payload === 'string' ? '' : (payload && payload.referrer) || '';
    if (url && /^https?:/i.test(url)) createTab(url, true, { referrer });
  });
}

const launchArgUrl =
  window.electronAPI && window.electronAPI.getLaunchUrl && /^https?:/i.test(window.electronAPI.getLaunchUrl())
    ? window.electronAPI.getLaunchUrl()
    : '';
const launchUrl = launchArgUrl || homeUrl();

// 上次退出时正在阅读的本地文档（由阅读进度模块写入）。
// 启动后直接回到这篇文档；阅读位置由阅读进度模块在页面加载完成后自动续读。
const LAST_READING_KEY = 'mb_last_reading_doc';
function savedLastReadingDoc() {
  try {
    const o = JSON.parse(localStorage.getItem(LAST_READING_KEY) || 'null');
    const url = o && typeof o.url === 'string' ? o.url : '';
    if (!url || !/^(mb-view:|file:)/i.test(url)) return null;
    return { url, title: String(o.title || '') };
  } catch (_) {
    return null;
  }
}
function sameLocalDocUrl(a, b) {
  const norm = (u) => {
    const s = String(u || '');
    try {
      if (window.electronAPI && window.electronAPI.pdfDocKeyOf) {
        const k = window.electronAPI.pdfDocKeyOf(s);
        if (k) return k;
      }
    } catch (_) { /* 退回字符串归一化 */ }
    return s.split('#')[0].split('?')[0];
  };
  return norm(a) === norm(b);
}

// 设置里关闭「启动时恢复上次会话」时，不读取上次的标签
const restored = settings.restoreSession ? restoreTabs() : false;
// 显式带启动网址（electron . <url>）时优先打开该网址，不抢回本地文档。
const lastRead = launchArgUrl ? null : savedLastReadingDoc();
let startupLastReadTabId = null;
if (lastRead) {
  const exist = tabs.find((t) => sameLocalDocUrl(t.url, lastRead.url));
  if (exist) setActiveTab(exist.id);
  else startupLastReadTabId = createTab(lastRead.url).id;
} else if (!restored) {
  createTab(launchUrl);
}
// 启动时活动标签可能已是开启夜间阅读的本地文档（如上次阅读的 PDF）：
// 不等 guest 就绪，先按 URL 与记忆把侧栏深色态对齐一次。
syncSidebarDocDark();

// 退出前把当前标签页写回 localStorage，避免导航后还没等到保存事件就被关闭。
window.addEventListener('beforeunload', () => {
  try { saveTabs(); } catch (_) { /* ignore */ }
});

// 独立新窗口（右键「在新窗口中打开」）：主进程把目标地址挂在待取队列里，
// 这里主动拉一次。did-finish-load 晚于本脚本执行，所以不能靠主进程提前写全局变量。
// 拿到目标就把默认首页标签导航过去（带来源页 Referer），避免多开一个空白标签。
(async function applyPendingWindowLaunch() {
  try {
    if (!window.electronAPI || !window.electronAPI.takeWindowLaunch) return;
    const info = await window.electronAPI.takeWindowLaunch();
    const url = info && info.url;
    if (!url || !/^https?:/i.test(url)) return;
    const t = activeTab();
    if (t && tabs.length === 1 &&
        (t.url === homeUrl() || t.id === startupLastReadTabId)) {
      loadUrlWithReferrer(t.webview, url, info.referrer || '');
      t.url = url;
      urlInput.value = url;
      return;
    }
    createTab(url, true, { referrer: info.referrer || '' });
  } catch (_) { /* 拉取失败不影响正常启动 */ }
})();

// 打开当前网页的开发者工具（F12 / Ctrl+Shift+I / 网页右键菜单）。
function openPageDevTools() {
  const wv = activeWebview();
  if (wv) wv.openDevTools();
}

// 打开应用（宿主窗口）的开发者工具：侧边栏 / 智能体的日志（来源链接提取、
// 链接正文轮询等，前缀 [mb]）都输出在宿主渲染进程，看这些日志要用它。
// 只在快捷键 Ctrl+Shift+J 上保留，不再占工具栏按钮和右键菜单项（面向开发者，不打扰普通用户）。
function openAppDevTools() {
  if (window.electronAPI && window.electronAPI.openHostDevTools) {
    window.electronAPI.openHostDevTools();
    toast('已打开应用开发者工具（Console 可看 [mb] 智能体日志）');
  } else {
    toast('开发者工具桥接未就绪，请重启应用');
  }
}

// 快捷键：Ctrl/Cmd+Shift+T 重新打开最近关闭的标签
// Ctrl/Cmd+T 新建标签；Ctrl/Cmd+W 关闭当前标签；Ctrl/Cmd+F 页面内查找；Ctrl/Cmd+O 打开本地文件
// Ctrl/Cmd + 「+」/「-」/「0」：放大 / 缩小 / 重置缩放
// F12 / Ctrl/Cmd+Shift+I：当前网页的开发者工具；Ctrl/Cmd+Shift+J：应用（宿主）开发者工具
//
// <webview> 是独立 guest 进程，网页聚焦时宿主 document 收不到 keydown；
// webview-preload 把上述组合键经 mb-shortcut 转发过来，统一调用本函数。
// 宿主与 guest 共用一份逻辑，避免两边行为漂移。
function handleAppShortcut(ctrl, shift, rawKey) {
  const key = String(rawKey || '').toLowerCase();
  if (key === 'f12') {
    openPageDevTools();
    return true;
  }
  if (!ctrl) return false;
  if (shift && key === 'i') {
    openPageDevTools();
    return true;
  }
  if (shift && key === 'j') {
    openAppDevTools();
    return true;
  }
  if (shift && key === 't') {
    if (closedTabs.length) {
      const last = closedTabs.pop();
      createTab(last.url);
    }
  } else if (!shift && key === 't') {
    createTab(homeUrl());
  } else if (!shift && key === 'w') {
    if (activeTabId) closeTab(activeTabId);
  } else if (!shift && key === 'f') {
    if (findBar.classList.contains('hidden')) openFindBar();
    else closeFindBar();
  } else if (!shift && key === 'o') {
    openLocalFile();
  } else if (key === '=' || key === '+') {
    changeZoom(ZOOM_STEP); // Ctrl/Cmd + 加号：放大
  } else if (key === '-' || key === '_') {
    changeZoom(-ZOOM_STEP); // Ctrl/Cmd + 减号：缩小
  } else if (!shift && key === '0') {
    resetZoom(); // Ctrl/Cmd + 0：重置
  } else {
    return false;
  }
  return true;
}

document.addEventListener('keydown', (e) => {
  if (handleAppShortcut(e.ctrlKey || e.metaKey, e.shiftKey, e.key)) e.preventDefault();
});

// Esc：仅在无框模式下退出（普通浏览的 Esc 仍用于关闭查找条等，不受影响）
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // 缩放菜单开着时，Esc 先关菜单 —— 菜单是当前最上层的浮层，
  // 不该被无框模式的退出抢走。
  if (zoomMenu && !zoomMenu.classList.contains('hidden')) {
    e.preventDefault();
    hideZoomMenu();
    return;
  }
  // 其余浮层同理：查找条/收藏弹层/视频选择器/区域框选各自的 Esc 监听只
  // preventDefault 不 stopPropagation——不在此拦截的话，无框模式下按 Esc 会
  // 「关掉浮层的同时退出无框模式」（工具栏/标签栏突然全部弹出）。
  const otherOverlayOpen =
    (findBar && !findBar.classList.contains('hidden')) ||
    (bmPopover && !bmPopover.classList.contains('hidden')) ||
    (videoPickerEl && !videoPickerEl.classList.contains('hidden')) ||
    (regionPicker && !regionPicker.classList.contains('hidden'));
  if (otherOverlayOpen) return;
  // 并排视图：焦点在宿主界面（如列标题栏/分隔线）时按 Esc 退出平铺，回到普通浏览界面。
  if (tileMode) {
    exitTileMode();
    return;
  }
  if (document.body.classList.contains('frameless')) applyFrameless(false);
});

// ---------- Alt + 左键拖动移动窗口 ----------
// 无边框窗口（frame:false）没有系统标题栏，正常情况下只能靠 CSS 的
// -webkit-app-region: drag 区域来拖动。但那只覆盖工具栏/标签栏等固定区域，
// 无法做到「在窗口任意位置按住 Alt 再左键拖动」。这里补上这个能力：
// 按下时通知主进程开始跟随鼠标，松开时结束，中间由主进程自行轮询屏幕坐标。
//
// 说明：网页内容区（<webview>）是独立 guest 渲染进程，鼠标事件不冒泡到本 document，
// 那一侧的 Alt 检测由 webview-preload.js 注入并经 mb-window-drag 通道转发过来
// （见下方 ipc-message 分支）。
(function setupAltDragToMove() {
  if (!window.electronAPI || !window.electronAPI.windowDragStart) return;

  // 与 guest 侧一致：移动超过阈值才认定为拖动。
  // 否则「Alt+左键点按钮」这种正常操作会被误判成拖动，把按钮点击吃掉。
  const DRAG_THRESHOLD = 4; // px

  let pending = null; // { x, y } 已按下 Alt+左键但尚未越过阈值
  let dragging = false; // 已认定拖动并已通知主进程

  function notifyStart(x, y) {
    dragging = true;
    window.electronAPI.windowDragStart(x, y);
  }

  function end() {
    pending = null;
    if (!dragging) return;
    dragging = false;
    window.electronAPI.windowDragEnd();
  }

  // 用捕获阶段监听：页面里任何停止冒泡的处理器都不影响窗口拖动。
  window.addEventListener(
    'mousedown',
    (e) => {
      // 只认「Alt + 左键」
      if (e.button !== 0 || !e.altKey) return;
      if (dragging) return;
      // 文本输入控件内不触发：Alt+左键在输入框/文本域里可能被用于选择单词等原生操作，
      // 抢走会破坏正常编辑体验。
      const t = e.target;
      if (t) {
        const tag = (t.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || t.isContentEditable) return;
      }
      pending = { x: e.clientX, y: e.clientY };
    },
    true
  );

  window.addEventListener(
    'mousemove',
    (e) => {
      if (!pending || dragging) return;
      const dx = e.clientX - pending.x;
      const dy = e.clientY - pending.y;
      if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return;
      // 越过阈值 → 认定为拖动窗口，拦下本次点击的默认行为
      const start = pending;
      pending = null;
      notifyStart(start.x, start.y);
      if (e.preventDefault) e.preventDefault();
    },
    true
  );

  // 松开左键结束。注意用 window 而不是 document：
  // 拖动过程中鼠标可能已移出文档范围，绑在 document 上有时收不到 mouseup。
  window.addEventListener('mouseup', end, true);
  window.addEventListener('blur', end);

  // Alt 被提前松开（用户只松开 Alt 却还按着左键）时也要结束，
  // 否则窗口会一直黏着鼠标跑。
  window.addEventListener(
    'keyup',
    (e) => {
      if (e.key === 'Alt') end();
    },
    true
  );

  // 供 webview-preload 转发的 Alt 拖动请求复用同一套开始/结束逻辑
  window.__mbAltDrag = {
    begin(x, y) {
      if (dragging) return;
      pending = null;
      notifyStart(x, y);
    },
    end
  };
})();

// ============================================================
// 视频下载兜底：无 DRM 用捕获到的原始分片拼接；有 DRM 用区域录屏
// ============================================================
// 触发时机：视频下载发起时静默开始捕获；常规下载失败后显示兜底入口。
// 捕获脚本注入在 webview 主世界（见 video-capture-inject.js），
// 拿到的是播放器实际喂给解码器的字节，带鉴权、与播放内容完全一致。

let fallbackState = { active: false, sessionId: '', title: '', pageUrl: '', count: 0, drm: null };
let lastFailedVideoRec = null;

function fbApi(name) {
  return window.electronAPI && typeof window.electronAPI[name] === 'function'
    ? window.electronAPI[name]
    : null;
}

function startFallbackCapture(title, pageUrl) {
  const fn = fbApi('fallbackCaptureStart');
  if (!fn) return;
  const wv = activeWebview();
  const rect = wv ? wv.getBoundingClientRect() : { left: 0, top: 0 };
  fn({ guestId: activeGuestId(), title: title || 'video', pageUrl: pageUrl || '' })
    .then((res) => {
      if (res && res.ok) {
        fallbackState = {
          active: true,
          sessionId: res.sessionId,
          title: title || 'video',
          pageUrl: pageUrl || '',
          count: 0,
          drm: null
        };
      }
    })
    .catch(() => {});
}

function cancelFallbackCapture() {
  const fn = fbApi('fallbackCaptureCancel');
  if (fn) fn().catch(() => {});
  fallbackState = { active: false, sessionId: '', title: '', pageUrl: '', count: 0, drm: null };
}

/** 下载失败后查询兜底条件，把结果挂到失败记录上并重绘。 */
async function refreshFallbackFor(rec) {
  lastFailedVideoRec = rec;
  const fn = fbApi('fallbackCaptureStatus');
  if (!fn) return;
  try {
    const st = await fn();
    if (st && st.ok) {
      fallbackState.count = st.count || 0;
      fallbackState.drm = st.drm || null;
      rec.fallback = {
        count: st.count || 0,
        drm: st.drm || { drm: false },
        available: true
      };
    } else {
      rec.fallback = { count: 0, drm: { drm: false }, available: false };
    }
  } catch (_) {
    rec.fallback = { count: 0, drm: { drm: false }, available: false };
  }
  renderDownloads();
}

/** 从已捕获分片恢复：拼成 MP4。 */
function finishFallbackFromFragments() {
  const fn = fbApi('fallbackCaptureFinish');
  if (!fn) return;
  toast('正在拼接已捕获的分片…');
  fn({ sessionId: fallbackState.sessionId || undefined })
    .then((res) => {
      fallbackState.active = false;
      if (res && res.ok) {
        toast('兜底成功：已从 ' + res.count + ' 个分片恢复视频');
        // 在下载面板插入一条完成记录，用户可直接打开
        const id = 'fallback-' + Date.now().toString(36);
        downloadsMap.set(id, {
          id,
          filename: pathBase(res.savePath),
          savePath: res.savePath,
          url: fallbackState.pageUrl,
          totalBytes: 0, receivedBytes: 0, state: 'completed',
          paused: false, done: true, pct: 100, kind: 'video',
          error: '', note: '兜底恢复 · ' + (res.note || res.format), startedAt: Date.now()
        });
        renderDownloads();
      } else {
        toast('兜底失败：' + ((res && res.error) || '未知错误'));
      }
    })
    .catch(() => toast('兜底失败'));
}

function pathBase(p) {
  return String(p || '').split(/[\\/]/).pop();
}

// ---------- 区域选择覆盖层 ----------
let regionPicker = null;
let regionPickerResolve = null;

function ensureRegionPicker() {
  if (regionPicker && document.body.contains(regionPicker)) return regionPicker;
  const overlay = document.createElement('div');
  overlay.className = 'region-picker';
  overlay.innerHTML =
    '<div class="region-picker-hint">在视频画面上按住鼠标拖拽框选录制区域，按 Esc 取消</div>' +
    '<div class="region-picker-box"></div>' +
    '<div class="region-picker-bar"><button class="rp-cancel">取消</button>' +
    '<button class="rp-ok" disabled>开始录制</button></div>';
  document.body.appendChild(overlay);
  regionPicker = overlay;

  let start = null;
  let sel = null;
  const box = overlay.querySelector('.region-picker-box');
  const okBtn = overlay.querySelector('.rp-ok');

  function pt(e) {
    const r = overlay.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  function draw() {
    if (!start || !sel) return;
    const x = Math.min(start.x, sel.x);
    const y = Math.min(start.y, sel.y);
    const w = Math.abs(sel.x - start.x);
    const h = Math.abs(sel.y - start.y);
    box.style.left = x + 'px';
    box.style.top = y + 'px';
    box.style.width = w + 'px';
    box.style.height = h + 'px';
    okBtn.disabled = !(w >= 32 && h >= 32);
    regionPicker._region = { x, y, width: w, height: h };
  }
  overlay.addEventListener('mousedown', (e) => {
    if (e.target.closest('.region-picker-bar')) return;
    start = pt(e);
    sel = start;
    draw();
  });
  overlay.addEventListener('mousemove', (e) => {
    if (!start) return;
    sel = pt(e);
    draw();
  });
  overlay.addEventListener('mouseup', () => { sel = sel || start; });
  overlay.querySelector('.rp-cancel').addEventListener('click', () => closeRegionPicker(false));
  okBtn.addEventListener('click', () => closeRegionPicker(true));
  document.addEventListener('keydown', function esc(e) {
    if (!regionPicker) return;
    if (e.key === 'Escape') closeRegionPicker(false);
  });
  return overlay;
}

function openRegionPicker() {
  const wv = activeWebview();
  if (!wv) return Promise.resolve(null);
  const r = wv.getBoundingClientRect();
  const ov = ensureRegionPicker();
  ov.style.left = r.left + 'px';
  ov.style.top = r.top + 'px';
  ov.style.width = r.width + 'px';
  ov.style.height = r.height + 'px';
  ov.classList.remove('hidden');
  ov._region = null;
  ov.querySelector('.region-picker-box').style.cssText = '';
  ov.querySelector('.rp-ok').disabled = true;
  return new Promise((resolve) => { regionPickerResolve = resolve; });
}

function closeRegionPicker(accept) {
  if (!regionPicker) return;
  regionPicker.classList.add('hidden');
  const result = accept ? regionPicker._region : null;
  const resolve = regionPickerResolve;
  regionPickerResolve = null;
  if (resolve) resolve(result);
}

/** 有 DRM：让用户框选区域，然后录屏（优先带音频，失败降级 CDP 纯画面）。 */
async function fallbackRecordRegion() {
  const wv = activeWebview();
  if (!wv) { toast('请先打开网页'); return; }
  const region = await openRegionPicker();
  if (!region) return;

  const title = fallbackState.title || lastFailedVideoRec?.filename || 'recording';
  const VR = window.VideoAudioRecorder;
  const wvRect = wv.getBoundingClientRect();
  let dpr = 1;
  try { dpr = await wv.executeJavaScript('window.devicePixelRatio || 1'); } catch (_) {}

  // ① 首选：desktopCapturer + getUserMedia(video+audio) + MediaRecorder
  if (VR && VR.isSupported()) {
    try {
      const res = await VR.start({
        region,
        webviewRect: { left: wvRect.left, top: wvRect.top, width: wvRect.width, height: wvRect.height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        dpr,
        title
      });
      if (res && res.ok) {
        fallbackState.recording = true;
        showRecordStopButton(res);
        toast(res.hasAudio
          ? '录屏中（含系统音频）…完成后点「停止并保存」'
          : '录屏中（系统音频不可用，仅画面）…');
        return;
      }
    } catch (e) {
      toast('带音频录制启动失败，尝试无音频方案：' + ((e && e.message) || e));
    }
  }

  // ② 降级：CDP screencast（只有画面，无音频）
  const startFn = fbApi('fallbackRecordStart');
  if (!startFn) { toast('当前版本不支持录屏'); return; }
  toast('录屏中…请在完成后点击「停止录制」');
  const res = await startFn({
    guestId: activeGuestId(),
    region,
    deviceScaleFactor: dpr,
    title
  }).catch(() => null);
  if (!res || !res.ok) { toast('启动录屏失败：' + ((res && res.error) || '')); return; }

  fallbackState.recording = true;
  showCdpRecordStopButton();
}

function showCdpRecordStopButton() {
  // 在下载面板顶部插入一个醒目的录制条
  let bar = document.getElementById('record-stop-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'record-stop-bar';
    bar.className = 'record-stop-bar';
    downloadsPanel.insertBefore(bar, downloadsPanel.firstChild);
  }
  bar.innerHTML = '<span>录屏进行中…</span><button id="rs-stop">停止并保存</button><button id="rs-cancel">取消</button>';
  document.getElementById('rs-stop').addEventListener('click', async () => {
    const fn = fbApi('fallbackRecordStop');
    const res = fn ? await fn().catch(() => null) : null;
    bar.remove();
    fallbackState.recording = false;
    if (res && res.ok) {
      toast('录屏已保存');
      const id = 'record-' + Date.now().toString(36);
      downloadsMap.set(id, {
        id, filename: pathBase(res.savePath), savePath: res.savePath,
        url: '', totalBytes: 0, receivedBytes: 0, state: 'completed',
        paused: false, done: true, pct: 100, kind: 'video',
        error: '', note: '区域录屏 · ' + res.width + 'x' + res.height, startedAt: Date.now()
      });
      renderDownloads();
    } else {
      toast('录屏保存失败：' + ((res && res.error) || ''));
    }
  });
  document.getElementById('rs-cancel').addEventListener('click', async () => {
    const fn = fbApi('fallbackRecordCancel');
    if (fn) fn().catch(() => {});
    bar.remove();
    fallbackState.recording = false;
    toast('已取消录屏');
  });
  downloadsPanel.classList.remove('hidden');
}

/** 带音频录制的录制条：实时时长 + 停止保存 / 取消。 */
function showRecordStopButton(info) {
  let bar = document.getElementById('record-stop-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'record-stop-bar';
    bar.className = 'record-stop-bar';
    downloadsPanel.insertBefore(bar, downloadsPanel.firstChild);
  }
  const audioTag = info && info.hasAudio ? ' · 含音频' : ' · 仅画面';
  bar.innerHTML =
    '<span id="rs-label">录屏中' + audioTag + '（0s）…</span>' +
    '<button id="rs-stop">停止并保存</button><button id="rs-cancel">取消</button>';

  const timer = setInterval(() => {
    const VR = window.VideoAudioRecorder;
    const st = VR && VR.status ? VR.status() : null;
    const label = document.getElementById('rs-label');
    if (label && st && st.active) {
      label.textContent = '录屏中' + audioTag + '（' + st.seconds + 's）…';
    }
  }, 1000);

  document.getElementById('rs-stop').addEventListener('click', async () => {
    clearInterval(timer);
    const VR = window.VideoAudioRecorder;
    const res = VR ? await VR.stop().catch(() => null) : null;
    bar.remove();
    fallbackState.recording = false;
    if (res && res.ok) {
      toast('录屏已保存' + (res.hasAudio ? '（含音频）' : '（无音频）'));
      const id = 'record-' + Date.now().toString(36);
      downloadsMap.set(id, {
        id, filename: pathBase(res.savePath), savePath: res.savePath,
        url: '', totalBytes: 0, receivedBytes: 0, state: 'completed',
        paused: false, done: true, pct: 100, kind: 'video',
        error: '',
        note: '区域录屏' + (res.hasAudio ? '（含音频）' : '') + ' · ' + res.width + 'x' + res.height,
        startedAt: Date.now()
      });
      renderDownloads();
    } else {
      toast('录屏保存失败：' + ((res && res.error) || '未知错误'));
    }
  });
  document.getElementById('rs-cancel').addEventListener('click', () => {
    clearInterval(timer);
    const VR = window.VideoAudioRecorder;
    if (VR) VR.cancel();
    bar.remove();
    fallbackState.recording = false;
    toast('已取消录屏');
  });
  downloadsPanel.classList.remove('hidden');
}

// ---------- 失败条目的兜底按钮 ----------
const _origAddDlAction = addDlAction;
addDlAction = function (container, rec, label, action) {
  _origAddDlAction(container, rec, label, action);
  if (rec.kind === 'video' && rec.state === 'interrupted' && action === 'retry') {
    const f = rec.fallback || {};
    const hasFragments = (f.count || 0) > 0;
    const isDrm = !!(f.drm && f.drm.drm);
    if (hasFragments && !isDrm) {
      const b = document.createElement('button');
      b.textContent = '从分片恢复';
      b.className = 'dl-fallback-btn';
      b.title = '使用播放器已接收的 ' + f.count + ' 个原始分片拼接为 MP4';
      b.addEventListener('click', finishFallbackFromFragments);
      container.appendChild(b);
    }
    const recBtn = document.createElement('button');
    recBtn.textContent = '区域录屏';
    recBtn.className = 'dl-fallback-btn';
    recBtn.title = isDrm
      ? '检测到 DRM 保护，明文无法捕获，请框选视频区域录屏'
      : '框选页面中的视频区域并录屏保存';
    recBtn.addEventListener('click', fallbackRecordRegion);
    container.appendChild(recBtn);
  }
};

// 常规下载成功 → 丢弃已捕获的分片，释放内存
if (window.electronAPI && window.electronAPI.onDownloadEvent) {
  window.electronAPI.onDownloadEvent((payload) => {
    if (payload && payload.kind === 'video' && payload.type === 'done' &&
        payload.state === 'completed' && fallbackState.active) {
      cancelFallbackCapture();
    }
  });
}

// 捕获进度 / 录屏进度事件
if (window.electronAPI && window.electronAPI.onFallbackEvent) {
  window.electronAPI.onFallbackEvent((p) => {
    if (!p) return;
    if (p.type === 'capture-progress') {
      fallbackState.count = p.count || 0;
      fallbackState.drm = p.drm || null;
    }
  });
}

// 工具栏在窄窗口下会换行：把网页内容区的实际顶部坐标同步给 CSS，
// 历史/下载/设置/已保存页面/文字收藏/查找等浮层才能跟着下移，不会压在第二行图标上。
(function syncChromeHeight() {
  const root = document.documentElement;
  const webviewContainer = document.getElementById('webview-container');
  // 前几项是 CSS 选择器字符串，必须先 querySelector 转成 Element；
  // 直接把字符串传给 ResizeObserver.observe() 会抛 TypeError 并中断整个
  // renderer.js（mbAgentHost 等后续初始化全部不执行）。这里统一转成元素，
  // 并过滤掉找不到的节点。
  const anchors = ['.toolbar', '#bookmarks-bar', '#tab-bar', webviewContainer]
    .map((s) => (typeof s === 'string' ? document.querySelector(s) : s))
    .filter(Boolean);
  if (!webviewContainer || !anchors.length) return;

  let raf = 0;
  let settleTimer = 0;
  const apply = () => {
    const top = Math.round(webviewContainer.getBoundingClientRect().top);
    if (top > 0) root.style.setProperty('--chrome-h', top + 'px');
  };
  const update = () => {
    cancelAnimationFrame(raf);
    clearTimeout(settleTimer);
    raf = requestAnimationFrame(() => {
      apply();
      // 侧边栏收起/展开有 0.18s 过渡，窄窗口断点切换时布局会二次变化；
      // 过渡结束后再复查一次，避免浮层定位用到中间态的旧值。
      settleTimer = setTimeout(apply, 220);
    });
  };

  update();
  window.addEventListener('resize', () => {
    update();
    // 窗口缩到 560px 以下时侧边栏会播放 0.18s 的收起过渡：过渡期间内容区临时变窄，
    // 工具栏可能瞬间折成更多行、把 --chrome-h 写成很大的中间值。隐藏/节流环境下
    // rAF 与 ResizeObserver 可能错过过渡结束后的校正，这里在过渡结束后按真实位置补同步，
    // 避免窄窗口下浮层面板仍沿用中间态的大高度。
    setTimeout(apply, 260);
    setTimeout(apply, 420);
  });
  const sidebarEl = document.getElementById('sidebar');
  if (sidebarEl) sidebarEl.addEventListener('transitionend', apply);
  if (typeof ResizeObserver !== 'undefined') {
    try {
      const ro = new ResizeObserver(update);
      anchors.forEach((el) => {
        // 双保险：即便某个 anchor 不是有效 Element 也不能让 observe 抛错，
        // 否则会中断整个 renderer.js 后续初始化（mbAgentHost 就在这里之后）。
        if (el && typeof el.nodeType === 'number') {
          try { ro.observe(el); } catch (_) { /* 忽略单个非法 anchor */ }
        }
      });
    } catch (_) { /* ResizeObserver 不可用时静默降级 */ }
  }
})();

// ---------- 视频嗅探角标 ----------
// 主进程嗅探到媒体请求时推一次汇总，这里给工具栏「下载视频」按钮加数字角标：
// 用户不用点开面板就知道当前页有没有可下的源（对齐 Video DownloadHelper 的图标角标）。
// 注意：这两个变量以及下面的函数会被 setActiveTab / dom-ready 在脚本初始化阶段
// （早于本段代码执行）就调用，所以必须用 var（hoisting 后为 undefined）而不是 let，
// 否则会踩 TDZ 抛 ReferenceError。
var lastSniffSummary = [];
var badgeRetryTimers = [];

function updateVideoBadge() {
  if (!videoDlBtn) return;
  const id = activeGuestId();
  const summary = lastSniffSummary || [];
  const item = summary.find((s) => s && s.webContentsId === id);
  const count = item ? item.count : 0;
  let badge = videoDlBtn.querySelector('.video-badge');
  if (!count) {
    if (badge) badge.remove();
    return;
  }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'video-badge';
    videoDlBtn.appendChild(badge);
  }
  badge.textContent = count > 99 ? '99+' : String(count);
  // 按钮宽度固定 34px，角标放在右上角外沿，避免遮住图标
  badge.title = '检测到 ' + count + ' 个媒体请求';
}

// 推送只在候选集合变化时来一次，而那一刻 webview 可能刚导航、getWebContentsId()
// 还拿不到（返回 0），角标就会一直空着 —— 所以补几次延迟重试，覆盖「推送早于
// webview 就绪」和「刚切标签」两种时序。
function scheduleVideoBadgeRefresh() {
  (badgeRetryTimers || []).forEach((t) => clearTimeout(t));
  badgeRetryTimers = [0, 400, 1200, 2600].map((ms) => setTimeout(updateVideoBadge, ms));
}

if (window.electronAPI && window.electronAPI.onVideoSniffUpdated) {
  window.electronAPI.onVideoSniffUpdated((payload) => {
    lastSniffSummary = (payload && payload.summary) || [];
    scheduleVideoBadgeRefresh();
  });
}

// ---------- 智能体宿主桥 ----------
// agent-panel.js 在 renderer.js 之后加载，只通过这两个方法与浏览器本体交互：
// 网页正文必须从 guest 进程取（宿主 DOM 读不到 webview 内部），开标签则复用既有 createTab。
// 读取正文的内部超时：远小于主进程 CONTEXT_TIMEOUT_MS，确保渲染层一定先回传，
// 不会让主进程干等到总超时。webview 繁忙/跨域/仍在加载时 executeJavaScript 可能
// 长时间不 resolve，竞速到点即放弃正文，但仍把 URL/标题/选区交回去。
const AGENT_PAGE_READ_MS = 6000;
// 读取「选中文字所在链接」是新开一个隐藏 webview 加载整页，比读已加载的当前页慢，
// 给到 12 秒总预算；失败/超时都降级为「无正文」，不影响模型基于选区本身回答。
const AGENT_LINK_READ_MS = 12000;

// 默认正文抽取脚本：注入隐藏 webview 执行，返回 JSON 字符串。
// innerText 为主，textContent 兜底前先移除 script/style（知乎错误页的脚本垃圾
// 远长于可见文本，取更长者会把脚本当正文）。
const PAGE_TEXT_EXTRACT_SCRIPT =
  '(function(){' +
  'var t=(document.title||"");var b=document.body;' +
  'var a=b&&b.innerText?b.innerText:"";' +
  'var c="";' +
  'if(b&&b.textContent){' +
  '  var clone=b.cloneNode(true);' +
  '  var bad=clone.querySelectorAll("script,style,noscript,template");' +
  '  for(var i=0;i<bad.length;i++){try{bad[i].parentNode.removeChild(bad[i]);}catch(e){}}' +
  '  c=clone.textContent||"";' +
  '}' +
  'var x=a.length>=c.length?a:c;' +
  'return JSON.stringify({title:t,text:x.slice(0,20000),url:location.href,' +
  'ready:document.readyState,bodyLen:b?b.innerHTML.length:0,' +
  'aLen:a.length,cLen:c.length});})()';

/**
 * 用临时隐藏 webview 读取指定 URL 的正文（不进标签系统、不挂业务 preload）。
 * 之所以不复用当前 webview：选中文字所在链接往往不是当前页，且知乎等站点需要
 * JS 渲染 + 登录态，用 net.request 拿 HTML 会是空壳；隐藏 webview 共享 session，
 * 能拿到登录后渲染好的正文。
 * @param {string} rawUrl
 * @param {object} [options]
 *   extract     —— 自定义抽取脚本（搜索页用），返回 {title,url,text,results}
 *   needResults —— 以「解析出条目」为完成条件（搜索模式），而不是以正文字数为准
 *   minChars    —— 正文达标字数（默认 200）
 *   timeoutMs   —— 本次读取的总预算（默认 AGENT_LINK_READ_MS）
 * @returns {Promise<{url:string,title:string,text:string,results?:Array,error?:string}>}
 */
function readUrlViaHiddenWebview(rawUrl, options) {
  const opts = options || {};
  const extractScript = opts.extract || '';
  const needResults = !!opts.needResults;
  const minChars = Number(opts.minChars) > 0 ? Number(opts.minChars) : 200;
  const readBudgetMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : AGENT_LINK_READ_MS;
  const url = String(rawUrl || '');
  if (!/^https?:\/\//i.test(url)) {
    console.log('[mb] readUrl 结束', { reason: '非http链接', url, textLen: 0, error: '非 http(s) 链接' });
    return Promise.resolve({ url, title: '', text: '', error: '非 http(s) 链接' });
  }
  return new Promise((resolve) => {
    let wv = null;
    let done = false;
    let timer = null;
    let settleTimer = null;
    let lastRead = null; // 最后一次轮询读到的 {url,title,text}，超时时作为降级结果
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (settleTimer) clearInterval(settleTimer);
      if (wv) {
        try { if (wv.parentNode) wv.parentNode.removeChild(wv); } catch (_) {}
        wv = null;
      }
    };
    const finish = (value, reason) => {
      if (done) return;
      done = true;
      cleanup();
      const final = value || { url, title: '', text: '' };
      // 无条件日志：无论从哪条分支结束，都能看到真实返回值，避免「预读结果为空
      // 但没有任何内部日志」这种无法定位的情况。reason 由调用方标注来源。
      console.log('[mb] readUrl 结束', {
        reason: reason || 'unknown',
        url: final.url,
        textLen: final.text ? final.text.length : 0,
        error: final.error || ''
      });
      resolve(final);
    };
    try {
      wv = document.createElement('webview');
      wv.className = 'webview agent-hidden-webview';
      // 必须用与正常标签页完全相同的 UA：知乎等站点对 Electron 默认 UA（含 Electron/x）
      // 会返回空壳或验证页。登录态本身共享默认 session，问题出在 UA 识别。
      wv.useragent = WEBVIEW_UA;
      // 刻意不设 preload：避免业务 preload 拦截导航/新窗口/视频上报干扰纯读取。
      // 关键：不能用 display:none —— 知乎这类 SPA 在无布局状态下 body.innerText 为空。
      // 改为「移出屏幕但保留尺寸」，guest 页仍有正常布局，innerText 能拿到渲染后的正文。
      wv.style.cssText =
        'position:absolute!important;left:-10000px!important;top:0!important;' +
        'width:1200px!important;height:900px!important;opacity:0!important;' +
        'pointer-events:none!important;z-index:-1!important;';

      // 读一次正文。
      // 关键修正（真实知乎复现得出）：不能用「innerText/textContent 取更长者」——
      // 知乎的反爬/错误页（如「你似乎来到了没有知识存在的荒原」）里 textContent 含
      // 大段 <script> 的 JSON（fetchRoot 等），远长于可见文本，取更长者会把脚本垃圾
      // 当正文返回。改为：以 innerText 为主；textContent 兜底前先移除 script/style 节点。
      // 并识别反爬/登录墙页面，直接判为无效，等真实正文或超时给出明确错误。
      const readOnce = async () => {
        if (done || !wv || typeof wv.executeJavaScript !== 'function') return;
        try {
          const r = await wv.executeJavaScript(extractScript || PAGE_TEXT_EXTRACT_SCRIPT, false);
          const obj = JSON.parse(r || '{}');
          const text = String(obj.text || '');
          const title = String(obj.title || '');
          const one = {
            url: String(obj.url || url),
            title,
            text,
            results: Array.isArray(obj.results) ? obj.results : []
          };
          // 反爬/登录墙/错误页特征：命中即视为无效正文，不提前结束。
          const blockSignals = [
            '你似乎来到了没有知识存在的荒原', '没有知识存在的荒原',
            '自动跳转至回答所在的问题页', '登录知乎，您可以享受以下权益'
          ];
          const blocked = blockSignals.some((s) => title.indexOf(s) >= 0 || text.indexOf(s) >= 0);
          // 用 console.log（Info 级别）：console.debug 属 Verbose，会被 DevTools 默认
          // 的 "Default levels" 过滤掉，用户看不到，等于没有诊断。
          // 节流：状态未变化时不重复打印，避免 12 秒内刷出几十条相同日志。
          const pollKey = [one.url, one.title, text.length, obj.bodyLen, blocked].join('|');
          if (readOnce.lastKey !== pollKey) {
            readOnce.lastKey = pollKey;
            console.log('[mb] 链接正文轮询', {
              url: one.url,
              title: one.title,
              textLen: text.length,
              bodyLen: obj.bodyLen,
              ready: obj.ready,
              aLen: obj.aLen,
              cLen: obj.cLen,
              blocked
            });
          }
          if (blocked) return; // 等真实内容；超时分支会给出明确错误
          if (needResults) {
            // 搜索模式：以「解析出条目」为完成条件。
            // 必须连续两次条数不变才算稳定 —— 必应视频这类页面是 JS 异步渲染的，
            // 第一次读到往往只有一两条，立刻结束会漏掉大部分结果。
            // 另外记下「条目最多」的那次读数：搜索页会中途重渲染，条目数会短暂归零，
            // 只保留最后一次读数会把已经抽到的结果丢掉。
            const n = Array.isArray(obj.results) ? obj.results.length : 0;
            if (n > (readOnce.bestCount || 0)) {
              readOnce.bestCount = n;
              lastRead = one;
            }
            if (n > 0) {
              if (n === readOnce.lastCount) finish(one, '搜索结果就绪');
              readOnce.lastCount = n;
            }
            return;
          }
          // 记录最长的一次结果，超时/未达阈值时用它降级，而不是直接返回空。
          if (!lastRead || text.length > lastRead.text.length) lastRead = one;
          // 拿到像样的正文就提前结束（避免把导航壳当正文）。
          if (text.length >= minChars) finish(one, '正文达标');
        } catch (e) {
          // 打印首次错误，便于区分「页面尚未就绪」与「executeJavaScript 真失败」。
          if (!readOnce.firstErr) {
            readOnce.firstErr = true;
            console.log('[mb] 链接正文轮询首次读取异常', (e && e.message) || String(e));
          }
          /* 页面尚未就绪，下一次轮询再试 */
        }
      };

      wv.addEventListener('did-finish-load', () => {
        console.log('[mb] 隐藏 webview 已加载完成', { url, title: '' });
        // SPA 首屏后正文可能是异步渲染的：先立即读一次，之后每 700ms 轮询，
        // 取到足够正文即结束；否则一直轮询到总超时，用最后一次读到的内容。
        readOnce();
        settleTimer = setInterval(readOnce, 700);
      });
      wv.addEventListener('did-fail-load', (ev) => {
        if (ev && ev.errorCode === -3) return; // ERR_ABORTED，忽略
        console.log('[mb] 隐藏 webview 加载失败', { url, code: ev && ev.errorCode, desc: ev && ev.errorDescription });
        finish({ url, title: '', text: '', error: '链接加载失败（' + ((ev && ev.errorDescription) || '未知') + '）' }, '加载失败');
      });
      // 必须挂 document.body，不能挂 #webview-container：styles.css 有全局规则
      // `.webview-container webview:not(.active){display:none}`，本 webview 没有 .active 类，
      // 挂进容器就会被压成 display:none —— guest 无布局，上面那套「移出屏幕但保留尺寸」
      // 全部失效，SPA 站点（知乎等）body.innerText 为空，读正文必然超时拿不到内容。
      // getWebChatSession 的隐藏 webview 同样挂 body，保持一致。
      document.body.appendChild(wv);
      wv.src = url;
      timer = setTimeout(() => {
        if (needResults && lastRead && lastRead.results && lastRead.results.length) {
          // 超时前已经解析出条目：照样交给模型，只是条数可能不完整。
          finish(lastRead, '超时-有条目');
        } else if (lastRead && lastRead.text) {
          // 轮询期间读到了一些内容（可能不足阈值字数），总比空强，仍交给模型。
          finish(lastRead, '超时-有部分正文');
        } else {
          finish({
            url,
            title: '',
            text: '',
            error: '读取链接正文超时（' + (readBudgetMs / 1000) + ' 秒，页面可能需登录或拦截了自动访问）'
          }, '超时-无正文');
        }
      }, readBudgetMs);
    } catch (e) {
      finish({ url, title: '', text: '', error: '创建读取视图失败：' + ((e && e.message) || String(e)) }, '创建失败');
    }
  });
}

/**
 * 后台联网搜索。
 *
 * 用隐藏 webview 打开搜索页，用 agent-search.js 的抽取脚本解析出
 * 「标题 + 链接 + 摘要」条目。某个引擎解析不到条目就自动换下一个，
 * 直到拿到结果或时间预算用完。
 *
 * 为什么不能只做一个引擎 + 整页正文：必应对中文长查询会退化成单字字面匹配
 * （搜「毛大庆 房子质量」返回的是「毛（汉语汉字）」这类词典条目），
 * 而百度 / 360 对同一查询返回的正是目标内容。
 */
async function searchViaHiddenWebview(query, kind) {
  const S = (typeof window !== 'undefined' && window.MBSearch) ? window.MBSearch : null;
  if (!S) {
    return {
      ok: false, engine: '', engineLabel: '', url: '', title: '', results: [], text: '',
      error: '搜索模块未加载'
    };
  }
  const engines = S.pickEngines(query, kind);
  const attempts = [];
  const deadline = Date.now() + 26000;
  for (const eng of engines) {
    const left = deadline - Date.now();
    if (left <= 2500) break;
    const url = S.buildUrl(eng.id, query);
    // 单个引擎最多 9 秒，且必须给后面的引擎留出余量。
    const budget = Math.min(9000, Math.max(3000, left - 800));
    let r = null;
    try {
      r = await readUrlViaHiddenWebview(url, {
        extract: S.buildExtractScript(eng.id),
        needResults: true,
        timeoutMs: budget
      });
    } catch (e) {
      r = {
        url: url, title: '', text: '', results: [],
        error: '引擎读取失败：' + ((e && e.message) || String(e))
      };
    }
    const results = S.normalizeResults(r.results, eng.id);
    if (results.length) {
      console.log('[mb] 搜索命中', { engine: eng.id, query: String(query || ''), count: results.length });
      return {
        ok: true,
        engine: eng.id,
        engineLabel: eng.label,
        url: r.url || url,
        title: r.title || '',
        results: results,
        text: r.text || ''
      };
    }
    attempts.push({ engine: eng.id, label: eng.label, error: r.error || '未解析出结果条目' });
  }
  console.log('[mb] 搜索所有引擎均无结果', { query: String(query || ''), attempts: attempts });
  return {
    ok: false,
    engine: '',
    engineLabel: '',
    url: '',
    title: '',
    results: [],
    text: '',
    error: '所有搜索引擎都没能解析出结果条目',
    attempts: attempts
  };
}

/** 两个地址是否指向同一个页面（忽略协议大小写、末尾斜杠与 # 片段）。 */
function samePageUrl(a, b) {
  const norm = (s) => {
    const raw = String(s || '').trim();
    if (!raw) return '';
    try {
      const u = new URL(raw);
      u.hash = '';
      return u.origin + u.pathname.replace(/\/+$/, '') + u.search;
    } catch (_) {
      return raw.replace(/#.*$/, '').replace(/\/+$/, '');
    }
  };
  const x = norm(a);
  const y = norm(b);
  return !!x && !!y && x === y;
}

// ---------- 网页端登录（DeepSeek / 千问 / Kimi） ----------
// 网页端登录模式不调用任何模型接口：直接复用浏览器里已登录的网页版会话。
// 每个服务商一个常驻的隐藏 webview（共用默认 session，网页端登录态天然共享），
// 在里面发问题、轮询回答，因此不需要 API key，也不碰官方接口鉴权。
const WEB_CHAT_POLL_MS = 900;
const WEB_CHAT_TIMEOUT_MS = 240000;   // 网页端思考可能很久，给 4 分钟
const WEB_CHAT_STABLE_ROUNDS = 3;       // 连续 3 轮文本不变视为生成结束
const WEB_CHAT_STABLE_LONG_ROUNDS = 9;  // 只有 DOM 通道时的收尾门槛：连续 9 轮（8 秒多）文本不变
const WEB_CHAT_FINISHED_GRACE_MS = 3000; // 流结束后再宽限一会儿：网页端可能还会再发一轮请求
const WEB_CHAT_ACTION_GRACE_MS = 20000;  // 回复像「读取当前网页内容」这种动作标签时等更久
const WEB_ACTION_LABEL_RE = /^(读取|搜索|浏览|联网|查询|打开|访问|正在)[^\n]{0,24}$/;
const WEB_CHAT_READY_MS = 25000;      // 等网页端首屏加载/SPA 水合
const WEB_CHAT_NO_POST_MS = 45000;   // 页面一条请求都没发、也没有新回答：判死，不再干等 4 分钟
// 聊天请求已经发出、但连响应头都拿不到（hook 里 status 一直是 null）时判「接口被挂起」。
// 千问网关对可疑请求不回 4xx，而是把连接晾着 —— 表现和「模型思考很久」很像，
// 区别是后者页面会进入生成态。不早点判死，每轮都要白等满 4 分钟。
const WEB_CHAT_HANG_MS = 45000;
const WEB_CHAT_HANG_PROBE_MS = 3000; // 挂起探测的最小间隔：别每 900ms 都去读一次页面
const WEB_CHAT_VERIFY_WAIT_MS = 180000; // 弹出可见滑块后，等用户完成验证的最长时间
const WEB_CHAT_VERIFY_MAX = 2;          // 同一轮最多让人工验证几次，避免死循环
const webChatSessions = new Map();    // providerId -> { provider, wv, ready, error, aborted }
let lastWebSendMeta = null;            // 最近一次发送实际走的通道，随快照一起落盘（排查用）

function webProviders() {
  return (typeof window !== 'undefined' && window.MBWebProviders) ? window.MBWebProviders : null;
}

function webProviderById(id) {
  const P = webProviders();
  return P ? P.getProvider(id) : null;
}

function webSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function webWaitUntil(cond, timeoutMs, stepMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    let ok = false;
    try { ok = !!cond(); } catch (e) { ok = false; }
    if (ok) return true;
    await webSleep(stepMs || 300);
  }
  return false;
}

/**
 * webview 的 executeJavaScript 可能永远不 resolve（页面还没挂上 / 加载中 / 被拦截）。
 * 统一加超时，避免智能体侧栏卡在「网页端思考中…」出不来。
 */
function webExec(wv, code, timeoutMs) {
  const task = wv.executeJavaScript(code, true);
  const ms = timeoutMs || 8000;
  return Promise.race([
    task,
    new Promise((resolve) => { setTimeout(() => resolve({ __timeout: true }), ms); })
  ]);
}

/** 取（或创建）某服务商的常驻隐藏 webview。 */
function getWebChatSession(providerId) {
  const provider = webProviderById(providerId);
  if (!provider) return null;
  const exist = webChatSessions.get(providerId);
  if (exist) {
    // 服务商地址变了（切换站点）：把已开的会话页导航到新地址，
    // 否则探测到的还是旧页面。
    if (exist.url && exist.url !== provider.url) {
      exist.url = provider.url;
      exist.ready = false;
      exist.error = '';
      try { exist.wv.src = provider.url; } catch (e) { /* 忽略 */ }
    }
    return exist;
  }
  const wv = document.createElement('webview');
  wv.className = 'webview agent-hidden-webview';
  wv.useragent = WEBVIEW_UA;
  // 与读取正文同理：移出屏幕但保留尺寸，opacity:0 的页面在 SPA 下不渲染，
  // 就读不到回答内容了。
  wv.style.cssText =
    'position:absolute!important;left:-10000px!important;top:0!important;' +
    'width:1200px!important;height:900px!important;opacity:0!important;' +
    'pointer-events:none!important;z-index:-1!important;';
  const sess = { provider, wv, url: provider.url, ready: false, error: '', aborted: false };
  webChatSessions.set(providerId, sess);
  const markReady = () => {
    sess.ready = true;
    sess.error = '';
    // 页面重新加载后，之前注入的网络 hook 会被新文档冲掉，必须重新装。
    // 不重置的话 sess.hooked 一直是 true，installWebHook 直接跳过，
    // 回复就只剩 DOM 兜底 —— 而网页端渲染后的代码块已经没有原始围栏了。
    sess.hooked = false;
  };
  wv.addEventListener('dom-ready', markReady);
  wv.addEventListener('did-finish-load', markReady);
  wv.addEventListener('did-fail-load', (e) => {
    sess.error = '网页加载失败（' + ((e && e.errorCode) || '未知') + '）';
  });
  // 渲染进程没了：这个 webview 不能再用，摘掉它，让下次探测重建一个。
  // 不摘的话 executeJavaScript 会一直不返回，探测只剩一句「读取网页状态失败」。
  const dropCrashed = () => {
    sess.crashed = true;
    try { if (wv.parentNode) wv.parentNode.removeChild(wv); } catch (e) { /* 忽略 */ }
    if (webChatSessions.get(providerId) === sess) webChatSessions.delete(providerId);
  };
  wv.addEventListener('render-process-gone', dropCrashed);
  wv.addEventListener('crashed', dropCrashed);
  document.body.appendChild(wv);
  wv.src = provider.url;
  return sess;
}

/** 打开网页登录页（可见标签），用户在那里完成扫码/账号登录。 */
function webChatOpenLogin(providerId) {
  const provider = webProviderById(providerId);
  if (!provider) return { ok: false, error: '未知的服务商' };
  let tab = null;
  try {
    tab = window.mbAgentHost && window.mbAgentHost.openTab ? window.mbAgentHost.openTab(provider.url) : null;
  } catch (e) {
    tab = null;
  }
  if (!tab) return { ok: false, error: '打开网页登录失败' };
  return { ok: true, url: provider.url, tab };
}

/**
 * 重新加载隐藏会话页。
 * 登录是在可见标签页里完成的，隐藏页不会自己刷新；探测又只在服务商地址变化时才重新导航，
 * 所以「登录之前加载好的隐藏页」会一直停在未登录状态。
 */
async function reloadWebChatSession(sess) {
  sess.ready = false;
  sess.error = '';
  try {
    sess.wv.reload();
  } catch (e) {
    try { sess.wv.src = sess.url; } catch (e2) { /* 忽略 */ }
  }
  await webWaitUntil(() => sess.ready || sess.error, WEB_CHAT_READY_MS, 300);
}

/** 探测当前网页端是否处于已登录状态。 */
async function webChatProbe(providerId) {
  const P = webProviders();
  const provider = webProviderById(providerId);
  if (!P || !provider) return { ok: false, error: '网页端登录模块不可用', loggedIn: false };
  let sess = getWebChatSession(providerId);
  if (!sess) return { ok: false, error: '未知的服务商', loggedIn: false };

  const runProbe = async () => {
    const ready = await webWaitUntil(() => sess.ready || sess.error, WEB_CHAT_READY_MS, 300);
    if (sess.error) return { error: sess.error, last: null, why: '', ready };
    // SPA 需要渲染时间：最多重试 4 次，等到输入框出现为止。
    // 超时和异常必须分开记下来：以前两者都变成 last=null，最后只剩一句
    // 「读取网页状态失败」，用户和排查都无从下手。
    let last = null;
    let why = '';
    for (let i = 0; i < 4; i++) {
      if (sess.error) break;
      try {
        const r = await webExec(sess.wv, P.buildProbeScript(providerId), 8000);
        if (r && r.__timeout) { last = null; why = 'timeout'; }
        else { last = r; why = ''; }
      } catch (e) {
        last = null;
        why = 'error:' + ((e && e.message) || String(e));
      }
      if (last && last.hasInput) break;
      await webSleep(1200);
    }
    return { error: '', last, why, ready };
  };

  /** 把「为什么读不回来」说清楚：没加载完 / 脚本无响应 / 脚本抛错 + 实际地址。 */
  const describe = (r) => {
    const parts = [];
    if (!r.ready) parts.push('隐藏会话页 ' + Math.round(WEB_CHAT_READY_MS / 1000) + ' 秒内没有加载完成');
    if (r.why === 'timeout') parts.push('页面脚本 8 秒无响应（连续 4 次）');
    else if (r.why) parts.push('页面脚本异常：' + String(r.why).slice(6));
    // 只用本地记录的目标地址：webview 的 getURL() 在导航挂起时会同步阻塞渲染进程，
    // 整个侧边栏会跟着卡死（实测过），失败路径里绝不能调。
    const url = String(sess.url || provider.url || '');
    if (url) parts.push('地址：' + url.slice(0, 120));
    return parts.join('；') || '未知原因';
  };

  let r = await runProbe();
  if (r.error) return { ok: false, error: r.error, loggedIn: false };
  let last = r.last;
  if (!last) {
    // 一次都没读回来：隐藏页多半卡在加载中、渲染进程没响应，或者已经崩了。
    // 原来只有「判定未登录」才会重新加载，这条路径直接报一句含糊的「读取网页状态失败」。
    // 这里自愈一次：崩了（会话已被摘掉）就重建，否则重新加载再探。
    // 刻意不做「销毁 webview 换一个新的」：实测对卡住的 guest 做元素销毁会阻塞渲染进程，
    // 整个侧边栏会跟着卡死，比报一句错更糟。
    if (sess.crashed || !webChatSessions.has(providerId)) {
      const fresh = getWebChatSession(providerId);
      if (fresh) sess = fresh;
    } else {
      await reloadWebChatSession(sess);
    }
    r = await runProbe();
    if (r.error) return { ok: false, error: r.error, loggedIn: false };
    last = r.last;
    if (!last) return { ok: false, error: '读取网页状态失败（' + describe(r) + '）', loggedIn: false };
  }
  let loggedIn = !!last.hasInput && !last.hasLoginButton;
  if (!loggedIn) {
    // 第一次探测说未登录：隐藏页多半是登录之前加载的旧页面。重新加载一次再探，
    // 否则用户明明已经在可见标签页里登录了，面板却一直报未登录。
    await reloadWebChatSession(sess);
    r = await runProbe();
    if (r.error) return { ok: false, error: r.error, loggedIn: false };
    if (r.last) last = r.last;
    loggedIn = !!last.hasInput && !last.hasLoginButton;
  }
  return {
    ok: true,
    loggedIn: loggedIn,
    hasInput: !!last.hasInput,
    hasLoginButton: !!last.hasLoginButton,
    url: last.url || '',
    title: last.title || ''
  };
}

/** 中断当前网页端对话（对应面板上的「停止」）。 */
function webChatAbort(providerId) {
  const sess = webChatSessions.get(providerId);
  if (sess) sess.aborted = true;
}

/** 关闭安全验证遮罩，并把临时移回屏幕内的隐藏 webview 恢复成离屏状态。 */
function closeWebChatVerifyOverlay(sess) {
  const o = sess && sess.__verifyOverlay;
  if (!o) return;
  sess.__verifyOverlay = null;
  try { window.removeEventListener('resize', o.layout); } catch (e) { /* 忽略 */ }
  try { if (o.mask && o.mask.parentNode) o.mask.parentNode.removeChild(o.mask); } catch (e) { /* 忽略 */ }
  try { if (o.bar && o.bar.parentNode) o.bar.parentNode.removeChild(o.bar); } catch (e) { /* 忽略 */ }
  try { if (sess.wv) sess.wv.style.cssText = o.origStyle || ''; } catch (e) { /* 忽略 */ }
}

/**
 * 把本来就承载着千问验证页的隐藏 webview 临时移到屏幕中央，盖一层说明栏。
 * 必须显示同一个 webview（不能新开标签页）：TMD 滑块验证与当前请求绑定，
 * 新开首页既看不到这个滑块，验证通过后也不会自动重发刚才那条消息。
 */
function showWebChatVerifyOverlay(sess, providerId, risk) {
  if (!sess || !sess.wv || !document.body) return null;
  if (sess.__verifyOverlay) return sess.__verifyOverlay;
  const rawLabel = String((webProviderById(providerId) || {}).label || providerId || '网页端');
  const label = rawLabel.replace(/（[^）]*）/g, '').trim() || '网页端';

  const mask = document.createElement('div');
  mask.id = 'mb-web-verify-overlay';
  mask.style.cssText =
    'position:fixed;inset:0;z-index:2147483000;background:rgba(15,23,42,.72);' +
    '-webkit-app-region:no-drag;';

  const bar = document.createElement('div');
  bar.id = 'mb-web-verify-bar';
  bar.style.cssText =
    'position:fixed;z-index:2147483002;box-sizing:border-box;display:flex;align-items:center;' +
    'gap:12px;padding:8px 12px;background:#fff;color:#111827;border-radius:12px;' +
    'box-shadow:0 12px 40px rgba(0,0,0,.3);font:13px/1.45 "Microsoft YaHei",system-ui,sans-serif;' +
    '-webkit-app-region:no-drag;';

  const info = document.createElement('div');
  info.style.cssText = 'flex:1 1 auto;min-width:0;';
  const title = document.createElement('div');
  title.style.cssText = 'font-weight:600;font-size:14px;';
  title.textContent = label + '需要完成安全验证';
  const hint = document.createElement('div');
  hint.style.cssText =
    'font-size:12px;color:#4b5563;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  hint.textContent = '登录状态正常，但本次请求需要安全验证。请在下方' + label + '页面按住滑块拖到最右边；验证通过后会自动继续刚才的请求。';
  hint.title = hint.textContent + (risk && risk.reason ? '\n服务端原因：' + String(risk.reason) : '');
  info.append(title, hint);

  const waiting = document.createElement('span');
  waiting.style.cssText = 'font-size:12px;color:#b45309;white-space:nowrap;';
  waiting.textContent = '等待验证…';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = '取消验证';
  cancel.style.cssText =
    'flex:0 0 auto;padding:6px 10px;border:1px solid #d1d5db;border-radius:8px;' +
    'background:#fff;color:#374151;font-size:12px;cursor:pointer;-webkit-app-region:no-drag;';
  bar.append(info, waiting, cancel);

  const o = {
    mask, bar, wv: sess.wv,
    origStyle: sess.wv.style.cssText,
    onCancel: null,
    layout: null
  };
  o.layout = function () {
    const vw = Math.max(320, window.innerWidth || 1280);
    const vh = Math.max(240, window.innerHeight || 820);
    const headerH = 56;
    const w = Math.max(300, Math.min(1120, vw - 24));
    const h = Math.max(220, Math.min(720, vh - headerH - 32));
    const left = Math.max(12, Math.round((vw - w) / 2));
    const top = Math.max(headerH + 8, Math.min(Math.round((vh - headerH - h) / 2) + headerH, vh - h - 8));
    bar.style.left = left + 'px';
    bar.style.top = Math.max(8, top - headerH + 4) + 'px';
    bar.style.width = w + 'px';
    bar.style.height = (headerH - 6) + 'px';
    sess.wv.style.cssText =
      'position:fixed!important;display:flex!important;visibility:visible!important;' +
      'left:' + left + 'px!important;top:' + top + 'px!important;' +
      'width:' + w + 'px!important;height:' + h + 'px!important;' +
      'opacity:1!important;pointer-events:auto!important;z-index:2147483001!important;' +
      'background:#fff!important;border:0!important;border-radius:0 0 12px 12px!important;' +
      'box-shadow:0 16px 48px rgba(0,0,0,.35)!important;';
  };
  cancel.addEventListener('click', () => {
    if (typeof o.onCancel === 'function') o.onCancel();
  });

  document.body.appendChild(mask);
  document.body.appendChild(bar);
  sess.__verifyOverlay = o;
  window.addEventListener('resize', o.layout);
  o.layout();
  try { o.wv.focus(); } catch (e) { /* 忽略 */ }
  return o;
}

/**
 * 显示同一个隐藏 webview 里的千问滑块，等验证通过（页面里那个 TMD iframe 消失）。
 * 验证通过后千问安全 SDK 会自动重放原请求，所以这里只需要返回，让原轮询继续读答案。
 */
async function waitForWebChatVerification(sess, providerId, risk) {
  const P = webProviders();
  const o = showWebChatVerifyOverlay(sess, providerId, risk);
  if (!o || !P) {
    closeWebChatVerifyOverlay(sess);
    return { ok: false, error: '无法显示安全验证页面' };
  }
  return new Promise((resolve) => {
    let done = false;
    let sawCaptcha = false;
    const started = Date.now();
    const finish = (res) => {
      if (done) return;
      done = true;
      o.onCancel = null;
      closeWebChatVerifyOverlay(sess);
      resolve(res);
    };
    o.onCancel = () => finish({ ok: false, cancelled: true });
    const tick = async () => {
      if (done) return;
      if (sess.aborted) { finish({ ok: false, aborted: true }); return; }
      if (Date.now() - started > WEB_CHAT_VERIFY_WAIT_MS) { finish({ ok: false, timeout: true }); return; }
      let r = null;
      try { r = await webExec(sess.wv, P.buildReadScript(providerId, ''), 5000); } catch (e) { r = null; }
      if (done) return;
      if (r && !r.__timeout && r.captcha) sawCaptcha = true;
      if (r && !r.__timeout && r.captcha === false && sawCaptcha) {
        finish({ ok: true });
        return;
      }
      setTimeout(tick, 600);
    };
    tick();
  });
}

/** 退出网页端登录：销毁隐藏会话页并清掉该站点的登录态。 */
async function webChatLogout(providerId) {
  const provider = webProviderById(providerId);
  const sess = webChatSessions.get(providerId);
  if (sess) {
    // 先停掉进行中的轮询循环：循环闭包持有这个 sess 的引用，登出后
    // webChatAbort 按 id 已查不到它——不置 aborted 的话孤儿循环会对着
    // 已销毁的 guest 继续发 webExec 空转最长 4 分钟，且「停止」无效。
    sess.aborted = true;
    closeWebChatVerifyOverlay(sess);
    try { if (sess.wv.parentNode) sess.wv.parentNode.removeChild(sess.wv); } catch (e) { /* 忽略 */ }
    webChatSessions.delete(providerId);
  }
  let cleared = false;
  if (provider && provider.domain && window.electronAPI && window.electronAPI.clearSiteData) {
    try {
      const r = await window.electronAPI.clearSiteData(provider.domain);
      cleared = !!(r && r.ok);
    } catch (e) {
      cleared = false;
    }
  }
  return { ok: true, cleared };
}

/**
 * 往网页端输入框填一段文字。
 * 优先「真实粘贴」（系统剪贴板 + Ctrl+V，isTrusted=true）：网页版聊天多是 React 受控组件，
 * 合成 input 事件经常不被采纳；粘贴没生效再退回「原生 setter + input 事件」。
 */
async function webChatFill(sess, providerId, text) {
  const P = webProviders();
  const prep = await webExec(sess.wv, P.buildPrepareScript(providerId), 8000);
  if (!prep || prep.__timeout || !prep.ok) {
    throw new Error((prep && prep.error) || '网页端未找到输入框（页面结构可能已变化）');
  }
  let via = 'fill';
  let pasted = false;
  if (window.electronAPI && window.electronAPI.webviewPaste && typeof sess.wv.getWebContentsId === 'function') {
    try {
      // 主进程那侧可能一直不返回（guest 无响应时 sendInputEvent 会挂住），必须加超时，
      // 否则整个侧边栏会永远停在「正在通过网页端思考…」，连报错都等不到。
      const r = await Promise.race([
        window.electronAPI.webviewPaste(sess.wv.getWebContentsId(), text),
        new Promise((resolve) => { setTimeout(() => resolve(null), 8000); })
      ]);
      pasted = !!(r && r.ok);
    } catch (e) {
      pasted = false;
    }
  }
  if (pasted) {
    await webSleep(350);
    const check = await webExec(sess.wv, P.buildInputValueScript(providerId), 5000);
    const got = String((check && check.value) || '');
    const head = String(text || '').slice(0, 24);
    if (got && head && got.indexOf(head) >= 0) via = 'paste';
  }
  if (via !== 'paste') {
    // 粘贴没落地：兜底填值。contenteditable 富文本编辑器用 execCommand 走编辑器认的
    // beforeinput/input 通道；普通输入框走原生 setter + input 事件。
    const filled = await webExec(sess.wv, P.buildFillScript(providerId, text), 8000);
    if (!filled || filled.__timeout || !filled.ok) {
      throw new Error('网页端输入框写入失败');
    }
  }
  // 「DOM 里有字、编辑器模型却是空的」修复阶梯（千问首页新编辑器的病灶）：
  //  1) execCommand 重填最多两轮 —— 有的框架只是水合慢，第二轮就认下；
  //  2) 仍禁用 → 输入法通道（insertText）。浏览器实测 execCommand 只产生 input
  //     事件、没有 beforeinput，beforeinput 驱动的编辑器（千问首页）把这种输入
  //     整个丢掉；insertText 发的是和真实打字一致的 beforeinput(insertText,
  //     isTrusted)，是这类编辑器唯一认的通道。
  // 通道意图经 guest 标记传给主进程：preload 的 webviewPaste 桥只转发两个参数，
  // 多余的 mode 参数会被丢掉，所以不能在函数签名上传。
  let ready = null;
  try {
    ready = await webExec(sess.wv, P.buildReadyScript(providerId), 5000);
    for (let i = 0; ready && ready.ok && ready.hasText && ready.buttonDisabled && i < 2; i++) {
      await webExec(sess.wv, P.buildFillScript(providerId, text), 8000);
      await webSleep(i === 0 ? 250 : 1200);
      ready = await webExec(sess.wv, P.buildReadyScript(providerId), 5000);
    }
    if (ready && ready.ok && ready.hasText && ready.buttonDisabled &&
        window.electronAPI && window.electronAPI.webviewPaste &&
        typeof sess.wv.getWebContentsId === 'function') {
      try {
        await webExec(sess.wv, "window.__mbPasteMode='type'", 3000);
        const tr = await Promise.race([
          window.electronAPI.webviewPaste(sess.wv.getWebContentsId(), text),
          new Promise((resolve) => { setTimeout(() => resolve(null), 8000); })
        ]);
        if (tr && tr.ok) {
          await webSleep(300);
          ready = await webExec(sess.wv, P.buildReadyScript(providerId), 5000);
        }
      } catch (e) { /* type 通道失败不阻断，按原流程发送 */ }
      try { await webExec(sess.wv, "window.__mbPasteMode=''", 2000); } catch (e) { /* 忽略 */ }
    }
  } catch (e) { /* 就绪检测失败不阻断，按原流程发送 */ }
  return {
    ok: true,
    via,
    buttonDisabled: !!(ready && ready.ok && ready.hasText && ready.buttonDisabled)
  };
}

/**
 * 在隐藏页里采集「真实页面状态」快照（注入 guest，必须自包含）。
 * 排查「消息发不出去 / 抓不到回复」时，只有这些真实数据能定位到底是
 * 输入框找错、按钮没点中、hook 没装上，还是回答选择器不匹配 —— 靠猜是猜不出来的。
 */
function webPageSnapshotFn(cfg) {
  var out = { url: String(location.href || ''), title: String(document.title || '') };
  function vis(n) {
    try {
      var r = n.getBoundingClientRect();
      if (!r || r.width < 24 || r.height < 12) return false;
      var st = window.getComputedStyle(n);
      return !(st && (st.display === 'none' || st.visibility === 'hidden'));
    } catch (e) { return false; }
  }
  function brief(n) {
    if (!n) return null;
    var html = '';
    var ph = '';
    var aria = '';
    try {
      html = String(n.outerHTML || '').slice(0, 220);
      ph = n.getAttribute('placeholder') || n.getAttribute('data-placeholder') || '';
      aria = n.getAttribute('aria-label') || '';
    } catch (e) { /* 忽略 */ }
    // 占位符被渲染成真实文本节点的编辑器（千问）：空编辑器会读出「向千问提问」，
    // 剥掉零宽字符后若正好等于占位符，就按空内容记录，否则快照永远显示「有内容」。
    var btext = String(n.textContent || '').replace(/[\u200b\u200c\u200d\u2060\ufeff]/g, '');
    if (ph && btext.trim() === String(ph).trim()) btext = '';
    return {
      tag: String(n.tagName || ''),
      placeholder: String(ph || ''),
      aria: String(aria || ''),
      cls: String((typeof n.className === 'string' ? n.className : '') || '').slice(0, 120),
      editable: !!n.isContentEditable,
      disabled: !!n.disabled,
      visible: vis(n),
      text: btext.slice(0, 80),
      value: (n.tagName === 'TEXTAREA' || n.tagName === 'INPUT') ? String(n.value || '').slice(0, 80) : '',
      html: html
    };
  }
  function pickAll(sel, limit) {
    var list = [];
    try { list = Array.prototype.slice.call(document.querySelectorAll(sel)); } catch (e) { list = []; }
    return list.slice(0, limit);
  }
  var inSels = (cfg && cfg.inputSelectors) || [];
  var inputs = [];
  var selHits = [];
  for (var i = 0; i < inSels.length; i++) {
    var list = pickAll(inSels[i], 6);
    selHits.push({ sel: String(inSels[i]), hits: list.length });
    for (var j = 0; j < list.length && inputs.length < 8; j++) {
      var b = brief(list[j]);
      if (b) { b.sel = inSels[i]; inputs.push(b); }
    }
  }
  out.inputs = inputs;
  out.inputSelHits = selHits;
  // 页面上真实存在的可输入元素（不依赖 provider 配置）。选择器没命中时只有这个能看出
  // 「页面上明明有输入框、只是我们的选择器过期了」，否则只会得到一句「没找到输入框」，
  // 下次还是只能靠猜。
  var allIn = [];
  var cand = pickAll('textarea,input[type="text"],input:not([type]),[contenteditable="true"],[role="textbox"]', 40);
  for (var m = 0; m < cand.length && allIn.length < 10; m++) {
    var ab = brief(cand[m]);
    if (ab) allIn.push(ab);
  }
  out.allInputs = allIn;
  var btns = pickAll('button,[role="button"],[aria-label]', 400);
  var sends = [];
  for (var k = 0; k < btns.length && sends.length < 8; k++) {
    var el = btns[k];
    var label = '';
    try {
      label = ((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '')
        + ' ' + String(el.textContent || '')
        + ' ' + String((typeof el.className === 'string' ? el.className : '') || '');
    } catch (e) { label = ''; }
    if (/发送|send|submit|arrow|up|icon/i.test(label)) {
      var sb = brief(el);
      if (sb) sends.push(sb);
    }
  }
  out.sendButtons = sends;
  var ansSels = (cfg && cfg.answerSelectors) || [];
  var answers = [];
  for (var a = 0; a < ansSels.length; a++) {
    var nodes = pickAll(ansSels[a], 6);
    for (var c = 0; c < nodes.length && answers.length < 8; c++) {
      answers.push({
        sel: ansSels[a],
        cls: String((typeof nodes[c].className === 'string' ? nodes[c].className : '') || '').slice(0, 100),
        text: String(nodes[c].textContent || '').slice(0, 80)
      });
    }
  }
  out.answers = answers;
  out.hookInstalled = !!(window.__mbWebChat && typeof window.__mbWebChat.reset === 'function');
  out.seen = (window.__mbWebChat && Array.isArray(window.__mbWebChat.seen)) ? window.__mbWebChat.seen.slice(0, 12) : [];
  // 每个 POST 的下落（状态码 / 字节数 / 失败原因）：
  // 区分「消息没发出去」和「发出去了但服务端一直没有回音」的唯一证据。
  out.net = (window.__mbWebChat && Array.isArray(window.__mbWebChat.net))
    ? window.__mbWebChat.net.slice(-12).map(function (r) {
        return {
          // 长一点：千问把签名参数（nonce/timestamp/sign）拼在 query 末尾，
          // 截短了看不出「发出去的请求到底有没有签名」。
          url: String((r && r.url) || '').slice(0, 600),
          status: (r && r.status) || null,
          bytes: (r && r.bytes) || 0,
          ct: String((r && r.ct) || '').slice(0, 60),
          err: String((r && r.err) || ''),
          at: (r && r.at) || 0
        };
      })
    : [];
  var bodyText = '';
  try { bodyText = String((document.body && document.body.innerText) || '').slice(0, 6000); } catch (e) { bodyText = ''; }
  out.bodyLen = bodyText.length;
  out.hasStopButton = /停止生成|停止回答|中止生成/.test(bodyText);
  // 风控证据：网络 hook 看到的结构化响应 + 页面里真实出现的滑块/验证码。
  // 只有「发出去没回复」时这些字段能区分模型慢、接口挂起与安全验证。
  var riskRec = (window.__mbWebChat && window.__mbWebChat.risk) || null;
  out.risk = (riskRec && riskRec.blocked) ? {
    blocked: true,
    code: String(riskRec.code || ''),
    reason: String(riskRec.reason || '').slice(0, 200),
    status: Number(riskRec.status) || 0,
    at: Number(riskRec.at) || 0
  } : null;
  var captchaNow = false;
  try {
    var capFrames = document.querySelectorAll('iframe');
    for (var cf = 0; cf < capFrames.length && !captchaNow; cf++) {
      if (!vis(capFrames[cf])) continue;
      var capSrc = String(capFrames[cf].getAttribute('src') || capFrames[cf].src || '');
      if (/_____tmd_____|action=captcha/.test(capSrc)) captchaNow = true;
    }
    if (!captchaNow) {
      var capBoxes = document.querySelectorAll('[id="nocaptcha"],[class*="baxia-punish"]');
      for (var cb = 0; cb < capBoxes.length && !captchaNow; cb++) {
        if (vis(capBoxes[cb])) captchaNow = true;
      }
    }
  } catch (e) { captchaNow = false; }
  if (!captchaNow) captchaNow = /请按住滑块|向右滑动验证|拖动下方滑块完成验证/.test(bodyText);
  out.captcha = captchaNow;

  // —— 发送环节专项：定位「按钮没点中」还是「回车没送到输入框」——
  var inputEl = null;
  for (var q0 = 0; q0 < inSels.length && !inputEl; q0++) {
    var l0 = pickAll(inSels[q0], 6);
    for (var q1 = 0; q1 < l0.length; q1++) { if (vis(l0[q1])) { inputEl = l0[q1]; break; } }
  }
  if (!inputEl) {
    var all0 = pickAll('textarea,div[contenteditable="true"]', 6);
    for (var q2 = 0; q2 < all0.length; q2++) { if (vis(all0[q2])) { inputEl = all0[q2]; break; } }
  }
  var ae = null;
  try { ae = document.activeElement; } catch (e) { ae = null; }
  try { out.docHasFocus = !!document.hasFocus(); } catch (e) { out.docHasFocus = false; }
  out.inputFocused = !!(ae && inputEl && ae === inputEl);
  out.activeElement = ae ? {
    tag: String(ae.tagName || ''),
    cls: String((typeof ae.className === 'string' ? ae.className : '') || '').slice(0, 120),
    role: String((ae.getAttribute && ae.getAttribute('role')) || ''),
    editable: !!ae.isContentEditable,
    isInput: !!(inputEl && ae === inputEl),
    html: String(ae.outerHTML || '').slice(0, 200)
  } : null;

  // 发送脚本的搜索范围（form 或向上 5 层）里所有可点元素，不过滤标签：
  // 真实发送按钮可能既不是 <button>、类名也没有 send，只有这份原始清单能看出它长什么样。
  var scope = null;
  if (inputEl) {
    try { scope = inputEl.closest ? inputEl.closest('form') : null; } catch (e) { scope = null; }
    if (!scope) {
      var p0 = inputEl.parentElement;
      for (var s0 = 0; s0 < 5 && p0; s0++) p0 = p0.parentElement;
      scope = p0 || document;
    }
  }
  out.scopeTag = scope ? String(scope.tagName || '') : '';
  var near = [];
  if (scope) {
    var candBtn = [];
    try {
      candBtn = Array.prototype.slice.call(scope.querySelectorAll(
        'button,[role="button"],[class*="send"],[class*="Send"],[class*="submit"],[class*="Submit"],a,svg,[data-role="icon"]'
      ));
    } catch (e) { candBtn = []; }
    for (var n0 = 0; n0 < candBtn.length && near.length < 20; n0++) {
      var nb = brief(candBtn[n0]);
      if (nb) near.push(nb);
    }
  }
  out.nearInput = near;

  // 按发送脚本同一套规则（选择器 + 标签正则）看它会选中谁、为什么。
  var probe = [];
  if (scope) {
    var cands = [];
    try {
      cands = Array.prototype.slice.call(scope.querySelectorAll(
        'button,[role="button"],[class*="send-button"],[class*="sendButton"],' +
        '[class*="submit-button"],[class*="submitButton"],[class*="icon-send"]'
      ));
    } catch (e) { cands = []; }
    for (var c0 = 0; c0 < cands.length && probe.length < 20; c0++) {
      var el2 = cands[c0];
      var cls2 = typeof el2.className === 'string' ? el2.className : '';
      var dis2 = !!el2.disabled
        || (el2.getAttribute && el2.getAttribute('aria-disabled') === 'true')
        || /(^|\s)disabled(\s|$)/i.test(cls2);
      var lab2 = '';
      try {
        lab2 = ((el2.getAttribute && (el2.getAttribute('aria-label') || el2.getAttribute('title') ||
          el2.getAttribute('placeholder') || el2.getAttribute('data-placeholder'))) || '')
          + ' ' + String(el2.textContent || '') + ' ' + cls2;
      } catch (e) { lab2 = ''; }
      probe.push({
        matched: /发送|提交|提问|send|submit/i.test(lab2),
        disabled: dis2,
        visible: vis(el2),
        label: String(lab2).replace(/\s+/g, ' ').slice(0, 120),
        html: String(el2.outerHTML || '').slice(0, 200)
      });
    }
  }
  out.sendProbe = probe;
  return out;
}

/**
 * 采集隐藏页快照并落盘；落盘失败绝不能影响主流程。
 * persist=false 时只采集不落盘（成功路径不需要留证据，避免把日志撑大）。
 */
async function collectWebSnapshot(sess, providerId, question, stage, persist) {
  const provider = webProviderById(providerId);
  const cfg = (provider && provider.guest) || {};
  const snap = {
    stage: String(stage || ''),
    at: new Date().toISOString(),
    provider: String(providerId || ''),
    questionHead: String(question || '').slice(0, 60),
    sendMeta: lastWebSendMeta
  };
  try {
    const code = '(' + webPageSnapshotFn.toString() + ')(' + JSON.stringify(cfg) + ')';
    const r = await webExec(sess.wv, code, 6000);
    if (r && r.__timeout) snap.error = '快照脚本 6 秒无响应';
    else if (r && typeof r === 'object') Object.assign(snap, r);
    else snap.error = '快照脚本没有返回对象';
  } catch (e) {
    snap.error = String((e && e.message) || e);
  }
  try {
    if (persist !== false && window.electronAPI && window.electronAPI.webChatDiagnostic) {
      await Promise.race([
        window.electronAPI.webChatDiagnostic(snap),
        new Promise((resolve) => { setTimeout(resolve, 4000); })
      ]);
    }
  } catch (e) { /* 忽略：诊断失败不能影响主流程 */ }
  return snap;
}

/** 把快照压成一句人能读的原因；hook 没装上时绝不能断言「消息没发出去」。 */
function describeSendFailure(snap) {
  if (!snap) return '未知原因';
  const parts = [];
  if (snap.error) parts.push('页面快照失败：' + snap.error);
  if (snap.hookInstalled === false) {
    parts.push('网络 hook 未装上，页面发出的请求我们看不到，无法确认消息是否发出');
  } else if (Array.isArray(snap.seen) && !snap.seen.length) {
    parts.push('页面没有发出任何 POST 请求');
  }
  // POST 的下落比 URL 列表有用得多：status=null 说明发出后服务端一直没回音
  // （挂起 / 风控黑洞），有 status 才能看出被拒了（4xx/5xx）还是正常返回。
  const net = Array.isArray(snap.net) ? snap.net : [];
  if (net.length) {
    const fates = net.slice(-4).map((r) => {
      const short = String(r.url || '').replace(/^https?:\/\/[^/]+/i, '').slice(0, 60) || '(相对路径)';
      if (r.err) return short + ' → 失败(' + r.err + ')';
      if (r.status) return short + ' → HTTP ' + r.status + (r.bytes ? '，' + r.bytes + ' 字节' : '');
      return short + ' → 发出后无响应（' +
        Math.max(1, Math.round((Date.now() - (r.at || Date.now())) / 1000)) + ' 秒）';
    });
    parts.push('POST 下落：' + fates.join(' ; '));
    // 千问的聊天接口要求请求带本地安全 SDK 生成的签名参数（nonce/timestamp/sign）。
    // 签名失败时前端不报错，照样把未签名的请求发出去 —— 网关对这类请求不是回 4xx，
    // 而是把连接挂起（表现就是「发出后无响应」）。这条判断把两种病分开。
    // 必须用精确的聊天接口判定：千问首页的辅助接口（assistant/api/main/chat/effect/
    // helper/get）也带 /chat，用宽泛匹配会把它们误判成「未签名的聊天请求」。
    const P2 = webProviders();
    const isChatApi = P2 && typeof P2.isChatApiUrl === 'function' ? P2.isChatApiUrl : null;
    const unsigned = !isChatApi ? [] : net.filter((r) => {
      const u = String((r && r.url) || '');
      return /qianwen\.com|qwen\.com/i.test(u) && isChatApi(u) &&
        !/[?&](nonce|timestamp|sign)=/.test(u);
    });
    if (unsigned.length) {
      parts.push('聊天请求没带签名参数（本地安全 SDK 没完成签名），网关多半会把这种请求挂起');
    }
  }
  if (snap.risk && snap.risk.blocked) {
    parts.push('网页端要求安全验证（滑块/验证码）' +
      (snap.risk.reason ? '：' + snap.risk.reason : '') + '，本次消息没有送达模型');
  } else if (snap.captcha) {
    parts.push('页面出现滑块/验证码验证框');
  }
  const meta = snap.sendMeta || {};
  if (meta.via === 'enter') {
    // 「按钮找到了但被禁用」和「根本没有发送按钮」是两种病：前者是编辑器没认下文字，
    // 后者是选择器过期。sendProbe 里带着匹配到的按钮的禁用态，能分开。
    const probe = Array.isArray(snap.sendProbe) ? snap.sendProbe : [];
    const disabledBtn = probe.some((b) => b && b.matched && b.disabled);
    parts.push(disabledBtn
      ? '发送按钮被禁用（页面没认下输入框里的文字），只发了合成回车'
      : '发送脚本没找到发送按钮，只发了合成回车（富文本编辑器通常不认）');
  } else if (meta.via === 'button') {
    parts.push('已点击发送按钮');
  }
  if (meta.keySent) parts.push(meta.keyOk ? '补的真实回车已送达' : '补的真实回车没有送达');
  if (snap.inputFocused === false) parts.push('焦点不在输入框上');
  const inputs = Array.isArray(snap.inputs) ? snap.inputs : [];
  const allInputs = Array.isArray(snap.allInputs) ? snap.allInputs : [];
  if (!inputs.length) {
    if (allInputs.length) {
      const visAll = allInputs.filter((i) => i && i.visible).length;
      parts.push('配置的选择器没命中任何输入框，但页面上有 ' + allInputs.length +
        ' 个可输入元素（可见 ' + visAll + ' 个），说明输入框选择器过期');
    } else {
      parts.push('页面上没有任何可输入元素（可能没登录，或页面还没加载完）');
    }
  } else {
    const filled = inputs.filter((i) => i && (String(i.value || '').trim() || String(i.text || '').trim())).length;
    const hidden = inputs.filter((i) => i && !i.visible).length;
    parts.push('输入框 ' + inputs.length + ' 个，其中 ' + filled + ' 个有内容' +
      (hidden ? '，' + hidden + ' 个不可见' : ''));
  }
  const sends = Array.isArray(snap.sendButtons) ? snap.sendButtons : [];
  if (!sends.length) {
    parts.push('没找到发送按钮');
  } else {
    parts.push('发送按钮 ' + sends.length + ' 个（禁用 ' + sends.filter((b) => b && b.disabled).length + ' 个）');
  }
  if (snap.url) parts.push('地址 ' + String(snap.url).slice(0, 80));
  parts.push('详细快照见 logs/web-page.log');
  return parts.join('；');
}

/** 注入网络拦截 hook：网页跳转会把它清掉，所以每次加载后都要重装。 */
async function installWebHook(sess) {
  const P = webProviders();
  if (!P) return false;
  // 先确认 hook 是否还活着：网页跳转（SPA 整页刷新、登录回跳）会把注入的脚本冲掉，
  // 光看 sess.hooked 标志会以为 hook 还在，结果永远收不到原始回复。
  let alive = false;
  try {
    const r = await webExec(sess.wv, '!!(window.__mbWebChat && window.__mbWebChat.reset)', 5000);
    alive = !!(r && !r.__timeout && r === true);
  } catch (e) {
    alive = false;
  }
  if (alive) {
    sess.hooked = true;
    return true;
  }
  sess.hooked = false;
  try {
    await webExec(sess.wv, P.buildHookSource(), 8000);
    // 必须验证真的装上了：webExec 超时只会 resolve {__timeout:true}，不抛错。
    // 不验证的话 sess.hooked 会一直是 true，回复抓不到时还会把「抓不到」误报成「消息没发出去」。
    const chk = await webExec(sess.wv, '!!(window.__mbWebChat && typeof window.__mbWebChat.reset === "function")', 5000);
    sess.hooked = chk === true;
  } catch (e) {
    sess.hooked = false;
  }
  return sess.hooked;
}

/**
 * 在网页端会话里问一个问题，并把回答按增量回调吐出去。
 * handlers: { onDelta(delta, fullText), onDone(fullText), onTimeout(fullText), onAborted() }
 * 返回本轮的完整回复文本（供上层做工具调用解析）。
 */
async function webChatSend(providerId, question, handlers) {
  const P = webProviders();
  const provider = webProviderById(providerId);
  if (!P || !provider) throw new Error('网页端登录模块不可用');
  const sess = getWebChatSession(providerId);
  if (!sess) throw new Error('未知的服务商');
  sess.aborted = false;
  const probe = await webChatProbe(providerId);
  if (!probe.ok) throw new Error(probe.error || '网页端状态检测失败');
  if (!probe.loggedIn) {
    throw new Error(provider.label + ' 网页端未登录：请先点「打开网页登录」完成登录');
  }
  const hooked = await installWebHook(sess);
  // 复位捕获状态：只认本轮的新回复
  try {
    await webExec(sess.wv, '(window.__mbWebChat && window.__mbWebChat.reset && window.__mbWebChat.reset(), true)', 5000);
  } catch (e) { /* 忽略 */ }
  // 发送前先记下当前回答：常驻页面里上一轮回答还在，
  // 不做基线对比会把旧答案当成本轮答案直接返回。
  let baseline = '';
  try {
    const before = await webExec(sess.wv, P.buildReadScript(providerId, ''), 8000);
    baseline = String((before && before.text) || '');
  } catch (e) {
    baseline = '';
  }
  const fillRes = await webChatFill(sess, providerId, question);
  const sent = await webExec(sess.wv, P.buildSendScript(providerId, question), 12000);
  if (!sent || sent.__timeout) throw new Error('网页端发送超时（页面可能未加载完成或被拦截）');
  if (!sent.ok) throw new Error((sent && sent.error) || '网页端发送失败');
  // 合成 Enter 很多编辑器不认（千问的富文本编辑器就是）：输入框里还留着文字就说明没发出去，
  // 这时补一个真实按键事件（isTrusted=true），和「真实粘贴」同理。
  // 点发送按钮后编辑器清空可能是异步的（Kimi 实测：点击已生效，但立刻查还是旧文字），
  // 不等一下会误判「没发出去」，多送一个真实回车。
  // 发送通道实际走了哪条路、要留证据时一并落盘（否则只能从结果猜）。
  const sendMeta = {
    via: String((sent && sent.via) || ''),
    buttonDisabled: !!(sent && sent.buttonDisabled),
    // 填充通道与「编辑器认没认下」：快照里能直接看出走到哪一环
    // （paste=真实粘贴 / fill=execCommand 兜底 / 自救会覆盖这里）。
    fillVia: String((fillRes && fillRes.via) || ''),
    fillButtonDisabled: !!(fillRes && fillRes.buttonDisabled),
    submitted: true,
    keySent: false,
    keyOk: null
  };
  if (sent.via === 'button') await webSleep(400);
  let submitted = true;
  try {
    const left = await webExec(sess.wv, P.buildInputValueScript(providerId), 5000);
    submitted = !String((left && left.value) || '').trim();
  } catch (e) { submitted = true; }
  if (!submitted && window.electronAPI && window.electronAPI.webviewKey &&
      typeof sess.wv.getWebContentsId === 'function') {
    try {
      const kr = await Promise.race([
        window.electronAPI.webviewKey(sess.wv.getWebContentsId(), 'Return'),
        new Promise((resolve) => { setTimeout(() => resolve(null), 6000); })
      ]);
      sendMeta.keySent = true;
      sendMeta.keyOk = !!(kr && kr.ok);
    } catch (e) { /* 忽略 */ }
    await webSleep(400);
    try {
      const left2 = await webExec(sess.wv, P.buildInputValueScript(providerId), 5000);
      submitted = !String((left2 && left2.value) || '').trim();
    } catch (e) { submitted = true; }
  }
  // 注意：不能因为「输入框里还留着文字」就立刻判死 —— 有的网页发出去后输入框并不清空，
  // 那样会把正常对话误杀。是否真的没发出去，交给下面轮询里的请求 / 生成态证据判断。
  // 发送尝试完立刻留一份真实页面快照：输入框里还有没有字、发送按钮是不是还禁用、
  // hook 到底装没装上。失败时只看结果猜不出原因。
  sendMeta.submitted = submitted;
  lastWebSendMeta = sendMeta;
  // 只有提交看起来可疑时才留：正常对话每轮都写会把日志撑大，真出问题的那条反而难找。
  if (!submitted || !hooked) {
    await collectWebSnapshot(sess, providerId, question, 'after-submit');
  }
  let last = '';
  let stable = 0;
  let finishedAt = 0;      // 最近一次「流已结束」的时刻
  let hasNewAnswer = false; // 本轮是否已经出现过与基线不同的新回答
  let hangProbedAt = 0;    // 上次做「接口挂起」探测的时刻
  let lastRescueAt = 0;    // 上次「没发出去」自救的时刻
  let rescueCount = 0;     // 已自救次数（上限 2，避免空转）
  let verifyCount = 0;     // 本轮已经弹出过几次安全验证
  let started = Date.now();
  while (Date.now() - started < WEB_CHAT_TIMEOUT_MS) {
    await webSleep(WEB_CHAT_POLL_MS);
    if (sess.aborted) {
      if (handlers.onAborted) handlers.onAborted();
      return '';
    }
    // 优先用 hook 抓到的原始回复：比 DOM 可靠（没有渲染噪音，也没有「深度思考」块）。
    let text = '';
    let streamFinished = false; // hook 明确收到流结束（强信号）
    let domIdle = false;        // DOM 说没有「停止生成」按钮（弱信号）
    let riskNow = null;         // 风控/滑块验证：本轮没有真正到达模型
    try {
      const st = await webExec(sess.wv,
        '((window.__mbWebChat && {last:window.__mbWebChat.last||null,risk:window.__mbWebChat.risk||null}) || null)',
        5000);
      if (st && !st.__timeout) {
        if (st.risk && st.risk.blocked) riskNow = st.risk;
        const cap = st.last;
        if (cap && cap.text) {
          text = String(cap.text || '');
          streamFinished = !!cap.finished;
        }
      }
    } catch (e) { /* 忽略 */ }
    if (!text && !riskNow) {
      // 兜底：从 DOM 读。
      let r = null;
      try {
        r = await webExec(sess.wv, P.buildReadScript(providerId, question), 8000);
        if (r && r.__timeout) r = null;
      } catch (e) {
        r = null;
      }
      // 若本轮新回答已经出现，以回答为准：验证通过后隐藏 iframe 可能残留，
      // 页面也完全可能同时已经显示了最终答案；不能因为残留的验证节点把答案丢掉。
      const freshDomText = String((r && r.text) || '');
      if (r && r.captcha && !(freshDomText && freshDomText !== baseline)) {
        // 千问风控时 XHR 可能被安全 SDK 接管，fetch/XHR hook 看不到响应也拿不到
        // state.risk；页面里的滑块 iframe 是最早、最可靠的信号。
        riskNow = {
          blocked: true,
          code: 'BAXIA_CAPTCHA',
          reason: '页面出现滑块/验证码验证框',
          at: Date.now(),
          status: 0
        };
      } else {
        text = freshDomText;
        domIdle = !!(r && !r.generating);
      }
    }
    if (riskNow) {
      // 这不是模型慢，也不是接口挂起，而是服务端用 HTTP 200 返回了风控拦截。
      // 真正弹出的滑块就在这个隐藏 webview 的页面里：把它临时显示出来让用户拖动。
      // 验证通过后 TMD 安全 SDK 会自动重放原请求，继续本循环即可拿到回答。
      if (verifyCount < WEB_CHAT_VERIFY_MAX) {
        verifyCount++;
        const vr = await waitForWebChatVerification(sess, providerId, riskNow);
        if (vr && vr.aborted) {
          if (handlers.onAborted) handlers.onAborted();
          return '';
        }
        if (vr && vr.ok) {
          // 清掉上一轮的风控标记，避免刚验证完又被旧 state.risk 判死。
          try {
            await webExec(sess.wv,
              '(function(){if(window.__mbWebChat){window.__mbWebChat.risk=null;}return true;})()', 3000);
          } catch (e) { /* 忽略 */ }
          started = Date.now();
          stable = 0;
          finishedAt = 0;
          hangProbedAt = 0;
          continue;
        }
        // 用户取消或等待超时：留一份快照后明确收场。不要再自动重试，
        // 否则新一轮会立刻生成同一张滑块，让用户陷入死循环。
        const snap = await collectWebSnapshot(sess, providerId, question, 'risk');
        if (handlers.onEnd) handlers.onEnd('risk');
        const label = String(provider.label || providerId).replace(/（[^）]*）/g, '').trim() || String(providerId);
        const why = vr && vr.cancelled
          ? '已取消安全验证，本次消息没有送出。'
          : (vr && vr.timeout
            ? '等待安全验证超过 3 分钟，本次消息没有送出；重新发送会再次弹出验证。'
            : ('无法完成安全验证：' + ((vr && vr.error) || '未知原因')));
        const err = new Error(label + why);
        err.webRisk = riskNow;
        err.webRiskSnapshot = snap;
        throw err;
      }
      // 已经连续验证两次仍被拦截：保留原有的可排查错误信息，不再空等。
      const snap = await collectWebSnapshot(sess, providerId, question, 'risk');
      if (handlers.onEnd) handlers.onEnd('risk');
      const label = String(provider.label || providerId).replace(/（[^）]*）/g, '').trim() || String(providerId);
      const why = String(riskNow.reason || '').trim();
      const err = new Error(
        label + '网页端连续要求安全验证，本次消息没有送出。' +
        (why ? '服务端原因：' + why + '。' : '') +
        '请稍等几分钟后再试，避免连续重试。'
      );
      err.webRisk = riskNow;
      err.webRiskSnapshot = snap;
      throw err;
    }
    if (text && text !== last) {
      // 文本变了：可能是新回答开始出现，也可能只是页面重新渲染了一遍。
      // 判定「是不是本轮的新回答」要用发送前的基线，而不是上一轮的文本。
      stable = 0;
      finishedAt = 0; // 新一轮回复来了，结束信号重新计时
      const d = P.diffText(last, text);
      if (text !== baseline) hasNewAnswer = true;
      if (d.delta && handlers.onDelta) handlers.onDelta(d.delta, text);
      last = text;
    } else if (text) {
      // 连续多轮文本不变 → 生成结束。
      stable++;
    }
    // 「一条聊天请求都没出网 + 输入框有字但发送按钮仍禁用」：首页编辑器水合慢时，
    // 第一次粘贴/填字可能没被框架认下（DOM 有字、编辑器模型为空、按钮灰着）。
    // 判死前给两次自救：重新走 ready 检测 → execCommand 重填 → 再点一次发送。
    if (!hasNewAnswer && hooked && rescueCount < 2 &&
        Date.now() - started > 8000 && Date.now() - lastRescueAt > 6000) {
      lastRescueAt = Date.now();
      let netNow = [];
      try {
        const s = await webExec(sess.wv, '((window.__mbWebChat && window.__mbWebChat.net) || [])', 5000);
        if (Array.isArray(s)) netNow = s;
      } catch (e) { /* 忽略 */ }
      // 只要已经有一条聊天请求出网（哪怕被挂起），就不能再点一次发送 —— 会重复提问。
      // 必须用精确的聊天接口判定：千问首页的辅助接口（member/level/query?chat_client、
      // assistant/api/main/chat/effect/helper/get）都带 chat 字样，宽泛匹配会把
      // 自救永久卡死在「请求已出网」上（12-17 实测：自救一次都没跑过）。
      const chatOut = netNow.filter((r) => P.isChatApiUrl(String((r && r.url) || '')));
      if (chatOut.length) {
        rescueCount = 2;
      } else {
        let ready = null;
        try { ready = await webExec(sess.wv, P.buildReadyScript(providerId), 5000); } catch (e) { ready = null; }
        if (ready && ready.ok && ready.hasText && ready.buttonDisabled) {
          rescueCount++;
          try {
            // 自救要走完整通道（真实点击 + 粘贴 + execCommand + insertText），
            // 单发 execCommand 重填救不了千问首页的编辑器（12-16/17 两轮实测）。
            const fr = await webChatFill(sess, providerId, question);
            sendMeta.fillVia = String((fr && fr.via) || '');
            sendMeta.fillButtonDisabled = !!(fr && fr.buttonDisabled);
            await webSleep(150);
            const again = await webExec(sess.wv, P.buildSendScript(providerId, question), 12000);
            if (again && again.ok && !again.__timeout) {
              // 发送通道变了就更新证据：错误信息里能看出自救过几次、最后走的哪条路。
              sendMeta.via = String(again.via || '');
              sendMeta.buttonDisabled = !!(again.buttonDisabled);
              sendMeta.rescue = rescueCount;
              lastWebSendMeta = sendMeta;
            }
          } catch (e) { /* 自救失败，交给后面的判死 */ }
        } else {
          // 按钮已点亮 / 输入框没字：不是这种病，交给正常判死。
          rescueCount = 2;
        }
      }
    }
    // 接口被服务端挂起：聊天请求发出去 45 秒连响应头都没有（status 一直是 null），
    // 页面又没进入生成态。这是「网关把请求晾着」，不是模型慢，干等 4 分钟没有意义。
    // 交给上层刷新隐藏页重发一次 —— 新文档会重新走一遍安全 SDK 初始化与签名。
    if (!hasNewAnswer && Date.now() - started > WEB_CHAT_HANG_MS &&
        Date.now() - hangProbedAt > WEB_CHAT_HANG_PROBE_MS) {
      hangProbedAt = Date.now();
      let netNow = [];
      try {
        const s = await webExec(sess.wv, '((window.__mbWebChat && window.__mbWebChat.net) || [])', 5000);
        if (Array.isArray(s)) netNow = s;
      } catch (e) { /* 忽略 */ }
      // 只盯聊天接口：埋点 / 心跳接口挂起不影响对话，不能据此判死。
      // 用精确的聊天接口判定，宽泛的 /chat|completion/ 会命中千问的辅助接口。
      const stuck = netNow.filter((r) => r && !r.status && !r.err && r.at &&
        (Date.now() - r.at) >= WEB_CHAT_HANG_MS && P.isChatApiUrl(String((r && r.url) || '')));
      if (stuck.length) {
        let generating = false;
        try {
          const rr = await webExec(sess.wv, P.buildReadScript(providerId, question), 8000);
          generating = !!(rr && !rr.__timeout && rr.generating);
        } catch (e) { generating = false; }
        if (!generating) {
          const snap = await collectWebSnapshot(sess, providerId, question, 'hang');
          if (handlers.onEnd) handlers.onEnd('hang');
          const err = new Error('网页端没有返回新回答（' + describeSendFailure(snap) + '）');
          err.webHang = true;
          throw err;
        }
      }
    }
    // 页面一条请求都没发、也没有任何新回答：消息肯定没送出去，不必再干等 4 分钟。
    // hook 记录的是本轮所有 POST（不只是聊天接口），一条都没有就说明页面压根没提交。
    if (hooked && !hasNewAnswer && Date.now() - started > WEB_CHAT_NO_POST_MS) {
      let seenNow = [];
      try {
        const s = await webExec(sess.wv, '((window.__mbWebChat && window.__mbWebChat.seen) || [])', 5000);
        if (Array.isArray(s)) seenNow = s;
      } catch (e) { /* 忽略 */ }
      // Kimi 这类站点永远有埋点 POST，seen 不会空，上面的判断救不了它；
      // 但「输入框里还留着我们发的内容 + 页面没有在生成」同样能证明消息没发出去。
      let dead = !seenNow.length;
      if (!dead) {
        let inputLeft = false;
        let generating = false;
        try {
          const leftNow = await webExec(sess.wv, P.buildInputValueScript(providerId), 5000);
          inputLeft = String((leftNow && leftNow.value) || '').trim().length > 0;
        } catch (e) { inputLeft = false; }
        if (inputLeft) {
          try {
            const r = await webExec(sess.wv, P.buildReadScript(providerId, question), 8000);
            generating = !!(r && !r.__timeout && r.generating);
          } catch (e) { generating = false; }
        }
        dead = inputLeft && !generating;
      }
      if (dead) {
        const snap = await collectWebSnapshot(sess, providerId, question, 'no-post');
        if (handlers.onEnd) handlers.onEnd('no-post');
        const why = seenNow.length
          ? '输入框里还留着要发送的内容，且页面没有在生成'
          : '页面 45 秒内没有发出任何 POST 请求';
        throw new Error('网页端没有返回新回答（消息没发出去：' + why + '；' + describeSendFailure(snap) + '）');
      }
    }

    // 结束判定分两档：
    //  - hook 明确收到流结束 → 立刻收尾（最理想，拿到的是原始 markdown，围栏完整）
    //  - 只有 DOM 通道时，「页面没有停止生成按钮」只是弱信号：网页端思考可能长时间停顿，
    //    文本一不变就收尾会把还没出来的工具块丢掉（模型先说一句「我需要先读取当前页」
    //    再调工具，就是这么丢的）。所以 DOM 通道必须等够长的静默期才收尾。
    const quiet = stable >= WEB_CHAT_STABLE_ROUNDS;
    const longQuiet = stable >= WEB_CHAT_STABLE_LONG_ROUNDS;
    if (streamFinished && !finishedAt) finishedAt = Date.now();
    // 流结束不等于这一轮结束：网页端模型可能还会再发一轮请求。
    // DeepSeek 网页端会先回一句动作标签（例如「读取当前网页内容」），
    // 那是它自己的内置动作，既不是最终答案也没调用我们的工具 ——
    // 立刻收尾就会把后面真正的工具块丢掉。
    const actionLike = WEB_ACTION_LABEL_RE.test(String(text || '').trim());
    const graceMs = actionLike ? WEB_CHAT_ACTION_GRACE_MS : WEB_CHAT_FINISHED_GRACE_MS;
    const graceDone = streamFinished && !!finishedAt && (Date.now() - finishedAt) >= graceMs;
    if (hasNewAnswer && text && quiet && (graceDone || longQuiet)) {
      if (handlers.onDone) handlers.onDone(text);
      if (handlers.onEnd) handlers.onEnd(streamFinished ? 'hook' : (domIdle ? 'dom-idle' : 'dom'));
      if (handlers.onRaw) {
        try {
          const raw = await webExec(sess.wv, '((window.__mbWebChat && window.__mbWebChat.raw) || "")', 5000);
          handlers.onRaw(raw && !raw.__timeout ? String(raw) : '');
        } catch (e) { /* 忽略 */ }
      }
      return text;
    }
  }
  if (handlers.onEnd) handlers.onEnd('timeout');
  // 一整轮都没等到新回答：把上一轮留在页面上的旧答案当成回答返回会误导用户，
  // 这里直接报错，让面板显示「网页端对话失败」而不是悄悄给一句旧答案。
  if (!hasNewAnswer) {
    // 失败信息必须能区分「没发出去」和「发出去了但没抓到回复」，否则只能反复猜。
    let seen = [];
    let rawHead = '';
    try {
      const s = await webExec(sess.wv, '((window.__mbWebChat && window.__mbWebChat.seen) || [])', 5000);
      if (Array.isArray(s)) seen = s;
      const raw = await webExec(sess.wv, '((window.__mbWebChat && window.__mbWebChat.raw) || "")', 5000);
      rawHead = String((raw && !raw.__timeout && raw) || '').slice(0, 160);
    } catch (e) { /* 忽略 */ }
    const snap = await collectWebSnapshot(sess, providerId, question, 'timeout');
    // 只有 hook 真的装上了，「没抓到 POST」才说明页面没提交；否则只能说我们看不到。
    const why = !hooked
      ? '网络 hook 未装上，无法确认消息是否发出'
      : (submitted ? '消息已发出，但没抓到回复' : '输入框里还留着文字，多半没发出去');
    // 快照里有 POST 下落（状态码 / 无响应秒数）时就不必再罗列原始 URL：
    // 那串 query 又长又看不出结果，「POST 下落」一行才是人能读的。
    const netRecs = Array.isArray(snap.net) ? snap.net : [];
    const detail = netRecs.length
      ? ''
      : (seen.length
        ? ('；本轮 POST：' + seen.slice(-4).join(' , '))
        : (hooked ? '；没有捕获到任何 POST 请求' : ''));
    throw new Error('网页端没有返回新回答（' + why + detail +
      (rawHead ? '；原始负载开头：' + rawHead : '') + '；' + describeSendFailure(snap) + '）');
  }
  if (handlers.onTimeout) handlers.onTimeout(last);
  return last;
}

/**
 * 带一次自愈的发送。
 * 千问网关偶发把聊天请求挂起（发出后连响应头都拿不到，45 秒零响应）：
 * 这种状态下页面本身多半已经坏了（安全 SDK 没完成签名 / 长连接被黑洞），
 * 原地继续等没有意义。刷新隐藏页换一个新文档重发一次，新文档会重新走
 * 一遍安全 SDK 初始化与签名，这也是「第一轮失败的请求，重开页面后能发出去」的原因。
 * 只对「接口挂起」重试，且只重试一次 —— 其它失败重发只会放大问题。
 */
async function webChatSendRecovered(providerId, question, handlers) {
  try {
    return await webChatSend(providerId, question, handlers);
  } catch (e) {
    if (!e || !e.webHang) throw e;
    const sess = webChatSessions.get(providerId);
    if (!sess) throw e;
    await reloadWebChatSession(sess);
    if (!sess.ready) throw e;
    try {
      return await webChatSend(providerId, question, handlers);
    } catch (e2) {
      if (e2 && e2.webHang) {
        e2.message = e2.message.replace(
          '网页端没有返回新回答',
          '网页端没有返回新回答（接口两次都把请求挂起，已自动刷新隐藏页重发过一次）'
        );
      }
      throw e2;
    }
  }
}
// ---------- 智能体文档控制（control_document 工具 / PDF 工具栏按钮共用） ----------
// 跳页带重试：阅读器文本层未就绪时轮询等待（与阅读进度卡的 gotoPdfPage 同一套节奏）。
async function mbDocGotoPage(wv, page) {
  const n = Math.max(1, Math.floor(Number(page) || 1));
  for (let i = 0; i < 20; i++) {
    try {
      const ok = await wv.executeJavaScript(
        '(() => { const v = window.__mbPdfViewer; if (!v || !v.ready) return false; v.goToPage(' + n + '); return true; })()'
      );
      if (ok) return true;
    } catch (_) { /* 页面还没加载好 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/** 读自带阅读器的当前页/总页数；未就绪返回 null。 */
async function mbDocPdfState(wv) {
  try {
    const st = await wv.executeJavaScript(
      'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
    );
    return st && st.total ? { page: Number(st.page) || 0, total: Number(st.total) || 0, ready: !!st.ready } : null;
  } catch (_) {
    return null;
  }
}

/** 把最新缩放百分比推给 PDF 工具栏标签（经 webview-preload 中继，非 PDF 页面无效果）。 */
function pushZoomToPdfToolbar(wv, pct) {
  if (!wv) return;
  try {
    wv.send('mb-pdf-zoom-push', { percent: Math.round((Number(pct) || 100) * 100) / 100 });
  } catch (_) { /* 页面未就绪 */ }
}

/**
 * 文档控制命令统一调度。
 * 来源两路：主进程 control_document 工具（经 agent-panel 转发）与
 * PDF 工具栏按钮（webview-preload 中继的 mb-pdf-toolbar-cmd）。
 * 返回结构化结果，模型靠它向用户如实反馈。
 */
async function mbDocCommand(args, ownerTab) {
  const action = String(args && args.action || '');
  const tab = activeTab();
  const wv = activeWebview();
  if (!wv) return { ok: false, error: '当前没有活动标签页' };

  // ---- P0：标签页管理 / 后台标签读取 / 页面结构快照 / 网络请求 / 页面截图 ----
  if (action === 'list_tabs') {
    const list = tabs.slice(0, 50).map((t) => ({
      id: t.id,
      title: String(t.title || '').slice(0, 200),
      url: String(t.url || '').slice(0, 500),
      active: t.id === activeTabId
    }));
    return { ok: true, tabs: list, total: tabs.length, note: '共 ' + tabs.length + ' 个标签页' };
  }
  if (action === 'read_tab') {
    let target = null;
    if (args.tabId !== undefined && args.tabId !== null) {
      target = tabs.find((t) => t.id === Number(args.tabId)) || null;
      if (!target) return { ok: false, error: '没有找到 id=' + args.tabId + ' 的标签页（可先用 list_tabs 查看）' };
    } else if (args.query) {
      const q = String(args.query || '').trim().toLowerCase();
      target = tabs.find((t) =>
        String(t.title || '').toLowerCase().includes(q) ||
        String(t.url || '').toLowerCase().includes(q)) || null;
      if (!target) return { ok: false, error: '没有标题或网址包含「' + args.query + '」的标签页' };
    } else {
      target = tab;
    }
    if (!target || !target.webview) return { ok: false, error: '目标标签页不可读取' };
    const targetUrl = String(target.url || '');
    if (/\.pdf(?:[#?]|$)/i.test(targetUrl) || /^mb-view:\/\/pdf\//i.test(targetUrl)) {
      return { ok: false, error: '该标签是本地 PDF：请先用 control_document 的 switch_tab 切换过去，再用 read_current_page 读取当前页' };
    }
    const readScript = '(function(){var b=document.body;' +
      'var a=b&&b.innerText?b.innerText:"";' +
      'var c="";' +
      'if(b&&b.textContent){' +
      '  var clone=b.cloneNode(true);' +
      '  var bad=clone.querySelectorAll("script,style,noscript,template,svg");' +
      '  for(var i=0;i<bad.length;i++){try{bad[i].parentNode.removeChild(bad[i]);}catch(e){}}' +
      '  c=clone.textContent||"";' +
      '}' +
      'var at=(a||"").replace(/\\s+/g," ").trim();' +
      'var x=at.length>=40?a:((c.length>at.length)?c:a);' +
      'return {text:(x||"").slice(0,20000),title:document.title||"",url:location.href||"",ready:document.readyState||""};})()';
    try {
      const raw = await Promise.race([
        target.webview.executeJavaScript(readScript, false),
        new Promise((resolve) => setTimeout(() => resolve({ __timeout: true }), 10000))
      ]);
      const r = raw && typeof raw === 'object' ? raw : {};
      if (r.__timeout) return { ok: false, error: '读取标签页正文超时（页面可能仍在加载）' };
      const text = String(r.text || '').replace(/\s+/g, ' ').trim();
      return {
        ok: true,
        tabId: target.id,
        title: String(r.title || target.title || '').slice(0, 300),
        url: String(r.url || targetUrl).slice(0, 500),
        text,
        note: '已读取标签「' + String(r.title || target.title || target.id).slice(0, 40) + '」正文 ' + text.length + ' 字'
      };
    } catch (e) {
      return { ok: false, error: '读取标签页失败：' + String((e && e.message) || e).slice(0, 160) };
    }
  }
  if (action === 'dom_snapshot') {
    const limit = Math.max(20, Math.min(300, parseInt(args.limit, 10) || 120));
    const script = `(function(){
      function selOf(el){
        if (!el || el.nodeType !== 1) return '';
        if (el.id) {
          try { if (document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id); } catch (e) {}
        }
        var parts = [];
        var cur = el;
        while (cur && cur.nodeType === 1 && cur !== document.documentElement && parts.length < 6) {
          var tag = cur.tagName.toLowerCase();
          var p = cur.parentElement;
          if (!p) break;
          var idx = 1;
          var sib = p.children;
          for (var i = 0; i < sib.length; i++) { if (sib[i] === cur) break; if (sib[i].tagName === cur.tagName) idx++; }
          parts.unshift(tag + ':nth-of-type(' + idx + ')');
          cur = p;
        }
        return parts.join(' > ');
      }
      var nodes = document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[contenteditable=""],[contenteditable="true"],[onclick]');
      var out = [];
      var limit = ${limit};
      for (var i = 0; i < nodes.length && out.length < limit; i++) {
        var el = nodes[i];
        var r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        var st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
        var item = { tag: el.tagName.toLowerCase(), selector: selOf(el) };
        var tx = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
        if (tx) item.text = tx;
        if (el.tagName === 'A') item.href = String(el.getAttribute('href') || '').slice(0, 300);
        if (el.tagName === 'INPUT') {
          item.type = el.type || 'text';
          if (el.name) item.name = String(el.name).slice(0, 60);
          if (el.placeholder) item.placeholder = String(el.placeholder).slice(0, 80);
          if (el.type === 'checkbox' || el.type === 'radio') item.checked = !!el.checked;
          else if (el.type === 'password') item.value = '(password)';
          else item.value = String(el.value || '').slice(0, 120);
        }
        if (el.tagName === 'TEXTAREA') {
          if (el.placeholder) item.placeholder = String(el.placeholder).slice(0, 80);
          item.value = String(el.value || '').slice(0, 120);
        }
        if (el.tagName === 'SELECT') {
          item.value = String(el.value || '');
          item.options = Array.prototype.slice.call(el.options, 0, 20).map(function (o) {
            return { value: String(o.value || '').slice(0, 60), label: String(o.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60) };
          });
        }
        if (el.getAttribute && el.getAttribute('aria-label')) item.aria = String(el.getAttribute('aria-label')).slice(0, 80);
        if (el.disabled) item.disabled = true;
        item.rect = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
        item.inViewport = r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
        out.push(item);
      }
      var heads = [];
      var hs = document.querySelectorAll('h1,h2,h3');
      for (var j = 0; j < hs.length && heads.length < 30; j++) {
        var ht = String(hs[j].innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
        if (ht) heads.push({ tag: hs[j].tagName.toLowerCase(), text: ht });
      }
      return {
        title: document.title || '',
        url: location.href,
        viewport: { w: window.innerWidth, h: window.innerHeight, scrollY: Math.round(window.scrollY), scrollHeight: document.documentElement.scrollHeight },
        headings: heads,
        elements: out,
        totalCandidates: nodes.length,
        truncated: nodes.length > out.length
      };
    })()`;
    try {
      const raw = await wv.executeJavaScript(script);
      const r = raw && typeof raw === 'object' ? raw : {};
      return Object.assign({ ok: true, note: '已获取页面结构快照：' + ((r.elements && r.elements.length) || 0) + ' 个可交互元素' }, r);
    } catch (e) {
      return { ok: false, error: '获取页面快照失败：' + String((e && e.message) || e).slice(0, 160) };
    }
  }
  if (action === 'network_log') {
    const filter = String(args.filter || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(100, parseInt(args.limit, 10) || 30));
    const script = '(function(){' +
      'var list = performance.getEntriesByType("resource") || [];' +
      'var out = [];' +
      'for (var i = Math.max(0, list.length - 400); i < list.length; i++) {' +
      '  var e = list[i];' +
      '  out.push({url:String(e.name||"").slice(0,500), type:e.initiatorType||"", durationMs:Math.round(e.duration||0),' +
      '    size:(e.transferSize!=null?e.transferSize:(e.encodedBodySize||0)), startMs:Math.round(e.startTime||0),' +
      '    status:(typeof e.responseStatus==="number"?e.responseStatus:null)});' +
      '}' +
      'return out;})()';
    try {
      const raw = await wv.executeJavaScript(script);
      let list = Array.isArray(raw) ? raw : [];
      const total = list.length;
      if (filter) list = list.filter((e) => String(e.url || '').toLowerCase().includes(filter));
      const entries = list.slice(-limit);
      return {
        ok: true,
        total,
        matched: list.length,
        entries,
        note: '共记录 ' + total + ' 条资源请求' + (filter ? '，匹配「' + args.filter + '」' + list.length + ' 条' : '') + '，返回最近 ' + entries.length + ' 条'
      };
    } catch (e) {
      return { ok: false, error: '读取网络请求失败：' + String((e && e.message) || e).slice(0, 160) };
    }
  }
  if (action === 'screenshot_tab' || action === 'screenshot_element') {
    if (typeof wv.capturePage !== 'function') return { ok: false, error: '当前环境不支持页面截图' };
    let rect = null;
    if (action === 'screenshot_element') {
      const selector = String(args.selector || '').trim();
      if (!selector || selector.length > 300) return { ok: false, error: 'selector 为空或过长' };
      const script = `(function(){
        var el;
        try { el = document.querySelector(${JSON.stringify(selector)}); } catch (e) { return {ok:false,error:'选择器不合法：'+e.message}; }
        if (!el) return {ok:false,error:'没有匹配到元素'};
        try { el.scrollIntoView({block:'center', inline:'center'}); } catch (e) {}
        var r = el.getBoundingClientRect();
        var x = Math.max(0, r.left), y = Math.max(0, r.top);
        var w = Math.min(window.innerWidth - x, r.width), h = Math.min(window.innerHeight - y, r.height);
        if (w < 1 || h < 1) return {ok:false,error:'元素不在可视区域内'};
        return {ok:true, rect:{x:Math.round(x), y:Math.round(y), width:Math.max(1,Math.round(w)), height:Math.max(1,Math.round(h))}};
      })()`;
      let probe = null;
      try { probe = await wv.executeJavaScript(script); } catch (e) {
        return { ok: false, error: '定位元素失败：' + String((e && e.message) || e).slice(0, 160) };
      }
      if (!probe || !probe.ok) return { ok: false, error: (probe && probe.error) || '定位元素失败' };
      rect = probe.rect;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    try {
      const img = rect ? await wv.capturePage(rect) : await wv.capturePage();
      if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) return { ok: false, error: '截图结果为空（页面可能尚未渲染）' };
      const size = img.getSize();
      const dataUrl = img.toDataURL();
      return {
        ok: true,
        dataUrl,
        width: size.width,
        height: size.height,
        title: String(tab && tab.title || '').slice(0, 200),
        url: String(tab && tab.url || '').slice(0, 500)
      };
    } catch (e) {
      return { ok: false, error: '页面截图失败：' + String((e && e.message) || e).slice(0, 160) };
    }
  }

  // ---- 网页交互（web_interact）：点击元素 / 任意 JS（完全取消限制模式） ----
  // 用户选择完全取消限制：不做域名白名单复核、不弹确认、不遮蔽任何全局。
  // 模型生成的 JS 在当前页面上下文原样执行（含 fetch / 存储 / 导航 / 点击）。
  if (action === 'web_interact') {
    const interact = args.interact || {};
    const ia = String(interact.action || '');
    if (ia === 'click') {
      const selector = String(interact.selector || '').trim();
      if (!selector || selector.length > 300) return { ok: false, error: 'selector 为空或过长' };
      const script = `(function(){
        var sel = ${JSON.stringify(selector)};
        var el;
        try { el = document.querySelector(sel); } catch (e) { return {ok:false,error:'选择器不合法：'+e.message}; }
        if (!el) return {ok:false,error:'没有匹配到元素'};
        var tag = (el.tagName||'').toLowerCase();
        try { el.scrollIntoView({block:'center'}); } catch (e) {}
        el.click();
        return {ok:true, tag:tag, text:(el.textContent||'').replace(/\s+/g,' ').trim().slice(0,120)};
      })()`;
      try {
        const raw = await wv.executeJavaScript(script);
        const r = raw && typeof raw === 'object' ? raw : {};
        if (!r.ok) return { ok: false, error: r.error || '点击失败' };
        return { ok: true, action: 'click', tag: r.tag, text: r.text, note: '已点击元素：' + (r.tag || '?') + '「' + (r.text || '') + '」' };
      } catch (e) {
        return { ok: false, error: '点击执行失败：' + String((e && e.message) || e).slice(0, 160) };
      }
    }
    if (ia === 'js') {
      const code = String(interact.code || '');
      if (!code || code.length > 10000) return { ok: false, error: '脚本为空或过长' };
      // 模型给的多半是**语句**（var x = ...; return x; console.log(...)），不是单个表达式。
      // 原来只把代码包成 `return (代码)`，语句一多整个脚本就解析不了，
      // Electron 抛的是「Script failed to execute」，而回给模型的却是「页面可能已跳转」，
      // 模型会误以为页面上下文被限制、直接放弃检查 DOM（微博那次就是这么卡住的）。
      //
      // 所以这里跑两遍：先按表达式执行；整个脚本抛异常（说明压根没解析过）时，
      // 再按「函数体」执行一遍 —— 后者支持多语句，也支持用 return 交回结果。
      const wrap = (body) => `(async function(){
        try {
          var v = await (async function(){ ${body} })();
          if (v === undefined) v = null;
          var out;
          try { out = JSON.stringify(v); } catch (e) { out = JSON.stringify(String(v)); }
          if (out && out.length > 20000) out = out.slice(0, 20000) + '…(已截断)';
          return {ok:true, value:out};
        } catch (e) { return {ok:false, error:String(e && e.message || e).slice(0,200)}; }
      })()`;
      // 表达式形式：结尾多一个分号也算表达式，剥掉再包。
      const exprBody = 'return (' + code.replace(/;\s*$/, '') + ');';
      const bodyBody = code;
      let raw = null;
      let parseFailed = false;
      try {
        raw = await wv.executeJavaScript(wrap(exprBody));
      } catch (e) {
        parseFailed = true;
      }
      if (parseFailed) {
        try {
          raw = await wv.executeJavaScript(wrap(bodyBody));
        } catch (e2) {
          const msg = String((e2 && e2.message) || e2);
          // 「Script failed to execute」= 代码没解析成脚本（语法错 / 页面上下文没了，两种都如实说）。
          const detail = /Script failed to execute/i.test(msg)
            ? '代码没能解析成可执行脚本（可能是语法错误；多语句写法请用 return 交回结果）'
            : msg.slice(0, 200);
          return { ok: false, error: '脚本执行失败：' + detail };
        }
      }
      const r = raw && typeof raw === 'object' ? raw : {};
      if (!r.ok) return { ok: false, error: r.error || '脚本执行失败' };
      let value = r.value;
      try { value = JSON.parse(r.value); } catch (_) { /* 保留字符串 */ }
      return { ok: true, action: 'js', value, note: '脚本已执行' };
    }
    if (ia === 'type' || ia === 'fill') {
      const selector = String(interact.selector || '').trim();
      const text = String(interact.text == null ? '' : interact.text);
      if (!selector || selector.length > 300) return { ok: false, error: 'selector 为空或过长' };
      const replace = ia === 'fill';
      const script = `(function(){
        var sel = ${JSON.stringify(selector)};
        var text = ${JSON.stringify(text)};
        var replace = ${replace ? 'true' : 'false'};
        var el;
        try { el = document.querySelector(sel); } catch (e) { return {ok:false,error:'选择器不合法：'+e.message}; }
        if (!el) return {ok:false,error:'没有匹配到元素'};
        try { el.scrollIntoView({block:'center'}); } catch (e) {}
        try { el.focus(); } catch (e) {}
        var tag = (el.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea') {
          var proto = tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          var desc = Object.getOwnPropertyDescriptor(proto, 'value');
          var cur = String(el.value || '');
          var next = replace ? text : (cur + text);
          if (desc && desc.set) desc.set.call(el, next); else el.value = next;
          try { el.dispatchEvent(new Event('input', {bubbles:true})); } catch (e) {}
          try { el.dispatchEvent(new Event('change', {bubbles:true})); } catch (e) {}
          var shown = (el.type === 'password') ? '(password)' : String(el.value || '').slice(0, 120);
          return {ok:true, tag:tag, value:shown, length:String(el.value || '').length};
        }
        if (el.isContentEditable) {
          if (replace) el.textContent = text; else el.textContent = String(el.textContent || '') + text;
          try { el.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:text})); }
          catch (e) { try { el.dispatchEvent(new Event('input', {bubbles:true})); } catch (e2) {} }
          return {ok:true, tag:tag, value:String(el.textContent || '').slice(0, 120)};
        }
        return {ok:false, error:'元素不是可输入控件（' + tag + '）'};
      })()`;
      try {
        const raw = await wv.executeJavaScript(script);
        const r = raw && typeof raw === 'object' ? raw : {};
        if (!r.ok) return { ok: false, error: r.error || '写入失败' };
        return {
          ok: true, action: ia, selector, tag: r.tag, value: r.value, length: r.length,
          note: (replace ? '已填写 ' : '已追加文字到 ') + (r.tag || '输入框') + '（当前 ' + (r.length || String(r.value || '').length) + ' 字）'
        };
      } catch (e) {
        return { ok: false, error: '写入失败：' + String((e && e.message) || e).slice(0, 160) };
      }
    }
    if (ia === 'select') {
      const selector = String(interact.selector || '').trim();
      if (!selector || selector.length > 300) return { ok: false, error: 'selector 为空或过长' };
      const value = interact.value !== undefined && interact.value !== null ? String(interact.value) : '';
      const label = interact.label !== undefined && interact.label !== null ? String(interact.label) : '';
      const script = `(function(){
        var sel = ${JSON.stringify(selector)};
        var wantValue = ${JSON.stringify(value)};
        var wantLabel = ${JSON.stringify(label)};
        var el;
        try { el = document.querySelector(sel); } catch (e) { return {ok:false,error:'选择器不合法：'+e.message}; }
        if (!el) return {ok:false,error:'没有匹配到元素'};
        if ((el.tagName || '').toLowerCase() !== 'select') return {ok:false,error:'元素不是 select 下拉框'};
        var opt = null;
        for (var i = 0; i < el.options.length; i++) {
          var o = el.options[i];
          if (wantValue && o.value === wantValue) { opt = o; break; }
          if (!wantValue && wantLabel && String(o.textContent || '').trim() === wantLabel) { opt = o; break; }
        }
        if (!opt && wantLabel && !wantValue) {
          for (var j = 0; j < el.options.length; j++) {
            if (String(el.options[j].textContent || '').trim().indexOf(wantLabel) >= 0) { opt = el.options[j]; break; }
          }
        }
        if (!opt) {
          return {ok:false, error:'没有找到匹配的选项', options:Array.prototype.slice.call(el.options, 0, 30).map(function (o) { return { value:String(o.value || ''), label:String(o.textContent || '').trim().slice(0, 60) }; })};
        }
        el.value = opt.value;
        try { el.dispatchEvent(new Event('input', {bubbles:true})); } catch (e) {}
        try { el.dispatchEvent(new Event('change', {bubbles:true})); } catch (e) {}
        return {ok:true, value:String(opt.value || ''), label:String(opt.textContent || '').trim().slice(0, 80)};
      })()`;
      try {
        const raw = await wv.executeJavaScript(script);
        const r = raw && typeof raw === 'object' ? raw : {};
        if (!r.ok) {
          return { ok: false, error: (r.error || '选择失败') + (Array.isArray(r.options) ? '；可选：' + JSON.stringify(r.options) : '') };
        }
        return { ok: true, action: 'select', selector, value: r.value, label: r.label, note: '已选择「' + r.label + '」（value=' + r.value + '）' };
      } catch (e) {
        return { ok: false, error: '选择失败：' + String((e && e.message) || e).slice(0, 160) };
      }
    }
    if (ia === 'hover') {
      const selector = String(interact.selector || '').trim();
      if (!selector || selector.length > 300) return { ok: false, error: 'selector 为空或过长' };
      const script = `(function(){
        var sel = ${JSON.stringify(selector)};
        var el;
        try { el = document.querySelector(sel); } catch (e) { return {ok:false,error:'选择器不合法：'+e.message}; }
        if (!el) return {ok:false,error:'没有匹配到元素'};
        try { el.scrollIntoView({block:'center'}); } catch (e) {}
        var r = el.getBoundingClientRect();
        var init = {bubbles:true, cancelable:true, clientX:r.left + r.width / 2, clientY:r.top + r.height / 2, view:window};
        try { el.dispatchEvent(new MouseEvent('mouseover', init)); } catch (e) {}
        try { el.dispatchEvent(new MouseEvent('mouseenter', {bubbles:false, clientX:init.clientX, clientY:init.clientY})); } catch (e) {}
        try { el.dispatchEvent(new MouseEvent('mousemove', init)); } catch (e) {}
        return {ok:true, tag:(el.tagName || '').toLowerCase(), text:String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 100)};
      })()`;
      try {
        const raw = await wv.executeJavaScript(script);
        const r = raw && typeof raw === 'object' ? raw : {};
        if (!r.ok) return { ok: false, error: r.error || '悬停失败' };
        return { ok: true, action: 'hover', selector, tag: r.tag, text: r.text, note: '已悬停在 ' + r.tag + '「' + (r.text || '') + '」' };
      } catch (e) {
        return { ok: false, error: '悬停失败：' + String((e && e.message) || e).slice(0, 160) };
      }
    }
    if (ia === 'scroll_into_view') {
      const selector = String(interact.selector || '').trim();
      if (!selector || selector.length > 300) return { ok: false, error: 'selector 为空或过长' };
      const script = `(function(){
        var sel = ${JSON.stringify(selector)};
        var el;
        try { el = document.querySelector(sel); } catch (e) { return {ok:false,error:'选择器不合法：'+e.message}; }
        if (!el) return {ok:false,error:'没有匹配到元素'};
        try { el.scrollIntoView({block:'center', inline:'center'}); } catch (e) {}
        var r = el.getBoundingClientRect();
        return {ok:true, tag:(el.tagName || '').toLowerCase(), rect:{x:Math.round(r.left), y:Math.round(r.top), w:Math.round(r.width), h:Math.round(r.height)}, text:String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 100)};
      })()`;
      try {
        const raw = await wv.executeJavaScript(script);
        const r = raw && typeof raw === 'object' ? raw : {};
        if (!r.ok) return { ok: false, error: r.error || '滚动失败' };
        return { ok: true, action: 'scroll_into_view', selector, tag: r.tag, rect: r.rect, text: r.text, note: '已滚动到元素 ' + r.tag + '「' + (r.text || '') + '」' };
      } catch (e) {
        return { ok: false, error: '滚动失败：' + String((e && e.message) || e).slice(0, 160) };
      }
    }
    if (ia === 'wait_for_selector') {
      const selector = String(interact.selector || '').trim();
      if (!selector || selector.length > 300) return { ok: false, error: 'selector 为空或过长' };
      const timeout = Math.max(500, Math.min(30000, parseInt(interact.timeoutMs, 10) || 5000));
      const deadline = Date.now() + timeout;
      const script = `(function(){
        var sel = ${JSON.stringify(selector)};
        var el;
        try { el = document.querySelector(sel); } catch (e) { return {ok:false,error:'选择器不合法：'+e.message}; }
        if (!el) return {ok:false, missing:true};
        var r = el.getBoundingClientRect();
        var st = window.getComputedStyle(el);
        var visible = r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
        return {ok:true, visible:visible, tag:(el.tagName || '').toLowerCase(), text:String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 100)};
      })()`;
      let lastErr = '';
      while (Date.now() < deadline) {
        try {
          const raw = await wv.executeJavaScript(script);
          const r = raw && typeof raw === 'object' ? raw : {};
          if (r.error) return { ok: false, error: r.error };
          if (r.ok && r.visible) {
            return { ok: true, action: 'wait_for_selector', selector, tag: r.tag, text: r.text, note: '元素已出现：' + r.tag + '「' + (r.text || '') + '」' };
          }
        } catch (e) {
          lastErr = String((e && e.message) || e).slice(0, 120);
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return { ok: false, error: '等待超时（' + timeout + 'ms）：没有等到可见元素 ' + selector + (lastErr ? '（最后错误：' + lastErr + '）' : '') };
    }
    if (ia === 'press_key') {
      const selector = String(interact.selector || '').trim();
      const key = String(interact.key || '').trim();
      if (!key || key.length > 40) return { ok: false, error: 'key 为空或过长' };
      const script = `(function(){
        var sel = ${JSON.stringify(selector)};
        var key = ${JSON.stringify(key)};
        var el = document.activeElement || document.body;
        if (sel) {
          try { el = document.querySelector(sel); } catch (e) { return {ok:false,error:'选择器不合法：'+e.message}; }
          if (!el) return {ok:false,error:'没有匹配到元素'};
          try { el.focus(); } catch (e) {}
        }
        var code = key.length === 1 ? key.charCodeAt(0) : 0;
        var init = {key:key, code:key, keyCode:code, which:code, bubbles:true, cancelable:true};
        var ev;
        try { ev = new KeyboardEvent('keydown', init); } catch (e) { return {ok:false,error:'无法构造按键事件：'+e.message}; }
        var prevented = !el.dispatchEvent(ev);
        try { el.dispatchEvent(new KeyboardEvent('keypress', init)); } catch (e) {}
        try { el.dispatchEvent(new KeyboardEvent('keyup', init)); } catch (e) {}
        return {ok:true, key:key, target:(el.tagName || '').toLowerCase(), prevented:prevented};
      })()`;
      try {
        const raw = await wv.executeJavaScript(script);
        const r = raw && typeof raw === 'object' ? raw : {};
        if (!r.ok) return { ok: false, error: r.error || '发送按键失败' };
        return { ok: true, action: 'press_key', key: r.key, tag: r.target, note: '已向 ' + r.target + ' 发送按键 ' + r.key + '（合成事件只触发 JS 监听器，不执行浏览器默认动作）' };
      } catch (e) {
        return { ok: false, error: '发送按键失败：' + String((e && e.message) || e).slice(0, 160) };
      }
    }
    return { ok: false, error: '未知的交互动作：' + (ia || '(空)') };
  }

  // ---- 本地文件上传到网页的文件输入框（upload_file 工具） ----
  // DOM.setFileInputFiles 只能在主进程用 CDP 做；渲染层只负责定位当前标签页的 guest。
  // guest 里用 DataTransfer 造 File 不可靠：网页的上传组件会立刻把 input.files 清空。
  if (action === 'upload_file') {
    const selector = String(args.selector || '').trim();
    const filePath = String(args.path || '').trim();
    if (!selector || selector.length > 300) return { ok: false, error: '缺少文件输入框的 CSS selector' };
    if (!filePath) return { ok: false, error: '缺少要上传的文件路径' };
    if (!window.electronAPI || !window.electronAPI.agentUploadFile) {
      return { ok: false, error: '当前环境不支持文件上传' };
    }
    let wcId = 0;
    try {
      wcId = typeof wv.getWebContentsId === 'function' ? wv.getWebContentsId() : 0;
    } catch (_) { wcId = 0; }
    if (!wcId) return { ok: false, error: '无法定位当前标签页的渲染进程' };
    // 先在目标 input 上挂监听，并统计页面上的所有 file input：
    // 很多上传组件读完文件就把 input 清空（这是正常现象，不是失败），
    // 只有「change 有没有来 / 页面读到了什么 / 页面上有几个 input」能说明真实情况。
    let inputs = [];
    try {
      inputs = await wv.executeJavaScript(
        '(function(){' +
        'var out=[];' +
        'var list=document.querySelectorAll("input[type=file]");' +
        'for (var i=0;i<list.length;i++){' +
        '  var el=list[i];' +
        '  out.push({ index:i, id:el.id||"", cls:String(el.className||"").slice(0,60),' +
        '    accept:el.getAttribute("accept")||"", visible:!!el.offsetParent, files:el.files?el.files.length:0 });' +
        '}' +
        'return out;})()'
      ) || [];
    } catch (_) { inputs = []; }
    try {
      await wv.executeJavaScript(
        '(function(){var el=document.querySelector(' + JSON.stringify(selector) + ');' +
        'if(!el) return false;' +
        'window.__mbUploadWatch = { events:0, name:"", size:0, at:"" };' +
        'if(!el.__mbWatched){ el.__mbWatched = true;' +
        '  el.addEventListener("change", function(){ var f=this.files&&this.files[0];' +
        '    var w=window.__mbUploadWatch; w.events++; w.name=f?f.name:""; w.size=f?f.size:0; w.at=new Date().toISOString(); }); }' +
        // 预览区基线：从 input 往上找第一个包含图片的祖先（最多 8 层），上传后新增的 img 就是预览图。
        'window.__mbUploadFindScope = function(el){ var n=el; for(var k=0;k<8&&n;k++){ n=n.parentElement; if(n && n.querySelector && n.querySelector("img")) return n; } return (el.parentElement&&el.parentElement.parentElement)||document.body; };' +
        'window.__mbUploadScope = window.__mbUploadFindScope(el);' +
        'window.__mbUploadBefore = (function(){ var out=[]; var list=window.__mbUploadScope.querySelectorAll("img");' +
        '  for(var i=0;i<list.length;i++){ var s=String(list[i].currentSrc||list[i].src||""); if(s) out.push(s); } return out; })();' +
        'return true;})()'
      );
    } catch (_) { /* 监听挂不上不影响上传本身 */ }

    let r = null;
    try {
      r = await window.electronAPI.agentUploadFile({ webContentsId: wcId, selector: selector, path: filePath });
    } catch (e) {
      return { ok: false, error: '上传调用失败：' + String(e && e.message || e).slice(0, 120) };
    }
    if (!r || !r.ok) {
      return { ok: false, error: (r && r.error) || '上传失败', inputs: inputs };
    }

    // 轮询预览区：change 之后上传组件会请求服务端，成功后把缩略图挂进预览区。
    // 站点把图转存成 CDN 链接（如 wx1.sinaimg.cn/bmiddle/...），不带原文件名、也不是 blob:，
    // 所以「预览区新增的 img」才是可判定的成功证据（模型曾把 CDN 预览误判成信息流图片）。
    let watch = null;
    let still = -1;
    let previews = [];
    const probeJs =
      '(function(){var w=window.__mbUploadWatch||{events:0,name:"",size:0};' +
      'var el=document.querySelector(' + JSON.stringify(selector) + ');' +
      'var scope=null;' +
      'if(el && typeof window.__mbUploadFindScope==="function"){ try{ scope=window.__mbUploadFindScope(el); }catch(e){} }' +
      'if(!scope || !document.body.contains(scope)) scope=document.body;' +
      'var before=window.__mbUploadBefore||[]; var fresh=[]; var list=scope.querySelectorAll("img");' +
      'for(var i=0;i<list.length;i++){ var im=list[i]; var s=String(im.currentSrc||im.src||"");' +
      '  if(!s || before.indexOf(s)>=0) continue; var dup=false;' +
      '  for(var j=0;j<fresh.length;j++){ if(fresh[j].src===s){ dup=true; break; } }' +
      '  if(!dup) fresh.push({ src:s.slice(0,200), w:im.naturalWidth||0, h:im.naturalHeight||0 }); }' +
      'return { events:w.events||0, name:w.name||"", size:w.size||0,' +
      '  still: el&&el.files?el.files.length:-1, previews:fresh.slice(0,4) };})()';
    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise((res) => setTimeout(res, 600));
      try {
        const raw = await wv.executeJavaScript(probeJs);
        if (raw && typeof raw === 'object') {
          watch = raw;
          if (typeof raw.still === 'number') still = raw.still;
          if (Array.isArray(raw.previews) && raw.previews.length) { previews = raw.previews; break; }
        }
      } catch (_) { /* 继续等下一轮 */ }
    }

    const changeEvents = watch ? Number(watch.events) || 0 : 0;
    const pageSaw = watch ? String(watch.name || '') : '';
    const consumed = changeEvents > 0;
    return {
      ok: true,
      path: r.path,
      name: r.name,
      size: r.size,
      picked: pageSaw,
      changeEvents: changeEvents,
      stillInInput: still,
      inputs: inputs,
      previews: previews,
      previewReady: previews.length > 0,
      note: previews.length
        ? '已把「' + r.name + '」上传进页面：预览区出现 ' + previews.length + ' 张新图（' + previews[0].src + '）。'
          + '站点会把上传的图转存成 CDN 缩略图链接（不是 blob:、也不带原文件名，预览块上可能还带站点角标文字），'
          + '这就是刚上传的文件，上传已成功；直接进入下一步（如填文字后点发送），不要重复上传'
        : (consumed
        ? '已把「' + r.name + '」交给页面文件输入框：change 事件触发了 ' + changeEvents + ' 次'
          + (pageSaw ? '，页面读到「' + pageSaw + '」' : '')
          + (still === 0 ? '；输入框已被清空 —— 这是上传组件读完文件的正常现象，上传可能正在进行；'
                          + '本次轮询暂未在预览区看到新图，用 web_interact 等 2~3 秒再查一次预览，别急着重复上传' : '')
        : '已给页面文件输入框赋值，但没有等到 change 事件：'
          + '多半是选错了输入框（页面上共有 ' + (inputs.length || 0) + ' 个 file input），'
          + '请用更精确的 selector 重试，或改用 paste_image 走剪贴板粘贴')
    };
  }

  // ---- 图片走剪贴板粘贴（paste_image 工具） ----
  // 有些站点的上传组件不认「程序化给 file input 赋值」，只认用户手动选文件 / 粘贴。
  // 剪贴板粘贴走浏览器原生粘贴命令，等价于用户自己按了 Ctrl+V。
  if (action === 'paste_image') {
    const filePath = String(args.path || '').trim();
    const selector = String(args.selector || '').trim();
    if (!filePath) return { ok: false, error: '缺少要粘贴的图片路径' };
    if (!window.electronAPI || !window.electronAPI.agentPasteImage) {
      return { ok: false, error: '当前环境不支持剪贴板粘贴' };
    }
    let wcId = 0;
    try {
      wcId = typeof wv.getWebContentsId === 'function' ? wv.getWebContentsId() : 0;
    } catch (_) { wcId = 0; }
    if (!wcId) return { ok: false, error: '无法定位当前标签页的渲染进程' };
    // 先把焦点放到目标输入框（微博的发帖框），否则 Ctrl+V 不知道往哪粘
    let focused = '';
    if (selector) {
      try {
        focused = String(await wv.executeJavaScript(
          '(function(){var el=document.querySelector(' + JSON.stringify(selector) + ');' +
          'if(!el)return ""; try{el.focus();}catch(e){}' +
          'return (el.tagName||"").toLowerCase();})()'
        ) || '');
      } catch (_) { focused = ''; }
    }
    // 粘贴前记下预览区已有的图片，粘贴后新增的 img 就是刚贴进去的图。
    try {
      await wv.executeJavaScript(
        '(function(){var el=' + (selector ? 'document.querySelector(' + JSON.stringify(selector) + ')' : 'null') + ';' +
        'var scope=null; if(el){ var n=el; for(var k=0;k<8&&n;k++){ n=n.parentElement;' +
        '  if(n && n.querySelector && n.querySelector("img")){ scope=n; break; } } }' +
        'if(!scope) scope=document.body;' +
        'window.__mbPasteScope = scope;' +
        'var out=[]; var list=scope.querySelectorAll("img");' +
        'for(var i=0;i<list.length;i++){ var s=String(list[i].currentSrc||list[i].src||""); if(s) out.push(s); }' +
        'window.__mbPasteBefore = out; return out.length;})()'
      );
    } catch (_) { /* 基线拿不到时退回整页比对 */ }
    let r = null;
    try {
      r = await window.electronAPI.agentPasteImage({ webContentsId: wcId, path: filePath });
    } catch (e) {
      return { ok: false, error: '粘贴调用失败：' + String(e && e.message || e).slice(0, 120) };
    }
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || '粘贴失败' };
    let pastePreviews = [];
    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise((res) => setTimeout(res, 600));
      try {
        const raw = await wv.executeJavaScript(
          '(function(){var before=window.__mbPasteBefore||[]; var scope=window.__mbPasteScope;' +
          'if(!scope || !document.body.contains(scope)) scope=document.body;' +
          'var fresh=[]; var list=scope.querySelectorAll("img");' +
          'for(var i=0;i<list.length;i++){ var im=list[i]; var s=String(im.currentSrc||im.src||"");' +
          '  if(!s || before.indexOf(s)>=0) continue; var dup=false;' +
          '  for(var j=0;j<fresh.length;j++){ if(fresh[j].src===s){ dup=true; break; } }' +
          '  if(!dup) fresh.push({ src:s.slice(0,200), w:im.naturalWidth||0, h:im.naturalHeight||0 }); }' +
          'return { previews: fresh.slice(0,4) };})()'
        );
        if (raw && Array.isArray(raw.previews) && raw.previews.length) { pastePreviews = raw.previews; break; }
      } catch (_) { /* 继续等下一轮 */ }
    }
    return {
      ok: true,
      path: r.path,
      name: r.name,
      focused: focused,
      previews: pastePreviews,
      previewReady: pastePreviews.length > 0,
      note: pastePreviews.length
        ? '已把「' + r.name + '」复制到剪贴板并在页面里粘贴：预览区出现 ' + pastePreviews.length + ' 张新图（' + pastePreviews[0].src + '）。'
          + '站点预览图通常是它转存后的 CDN 缩略图（不是 blob:、也不带原文件名），这就是刚贴进去的图，可直接进入下一步，不要重复粘贴'
        : '已把「' + r.name + '」复制到剪贴板并在页面里粘贴了一次'
          + (focused ? '（焦点已放到 ' + focused + '）' : '')
          + '；暂未在预览区看到新图，可用 web_interact 等 2~3 秒再确认一次，别急着重复粘贴'
    };
  }

  if (action === 'zoom') {
    // 工具栏按钮可能属于并排视图里的非活动标签：缩放落到按钮所属标签。
    const targetTab = ownerTab || tab;
    // 只有阅读器自己为「适应宽度」派发的缩放才保留保持态；菜单/快捷键/
    // 智能体等主动缩放必须让阅读器退出，不能靠百分比数值猜测来源。
    const fromFit = !!(ownerTab && args.source === 'fit' && ownerTab.fitWidth);
    // 适应宽度可以用到 Electron 的真实缩放上限 500%；其它手动/智能体缩放
    // 仍维持 30%~300%。
    const maxPct = fromFit ? 500 : 300;
    const pct = Math.max(30, Math.min(maxPct, Math.round((Number(args.percent) || 100) * 100) / 100));
    setZoomPercentFor(targetTab, pct, { fromFit });
    return { ok: true, percent: pct, note: '已缩放到 ' + pct + '%' };
  }
  if (action === 'find') {
    const text = String(args.text || '').trim();
    if (!text) return { ok: false, error: '查找关键词为空' };
    findInput.value = text;
    // 自带 PDF 阅读器：等阅读器自己扫文档给出结果，把命中页如实回给模型；
    // skipRun 避免再连发一次查找（否则视口会停在第 2 处命中而非第 1 处）。
    if (isAppPdfViewerTab(tab)) {
      openFindBar({ skipRun: true });
      try {
        const r = await wv.executeJavaScript(
          'window.__mbPdfViewer && window.__mbPdfViewer.find(' + JSON.stringify(text) +
          ', {forward:true, restart:true})'
        );
        updatePdfFindCount(r);
        if (r && r.found) {
          return { ok: true, page: r.page, note: '已在当前文档查找「' + text + '」，命中在第 ' + r.page + ' 页（已高亮并跳转）' };
        }
        return { ok: false, note: '当前文档里没有找到「' + text + '」' };
      } catch (_) { /* 阅读器还没就绪，落到通用提示 */ }
    }
    // openFindBar() 在输入框已有内容时会自动 runFind(true) 一次；这里再调一次
    // 会连发两次 findInPage(findNext:true)，视口停在第 2 处命中而非第 1 处。
    openFindBar();
    return { ok: true, note: '已在当前文档查找「' + text + '」，命中处已高亮' };
  }
  if (action === 'find_stop') {
    closeFindBar();
    return { ok: true, note: '已清除查找高亮' };
  }
  if (action === 'scroll_top' || action === 'scroll_bottom') {
    const y = action === 'scroll_top' ? '0' : 'document.body.scrollHeight';
    try {
      await wv.executeJavaScript('window.scrollTo(0, ' + y + '); true');
    } catch (_) {
      return { ok: false, error: '滚动失败（页面未就绪）' };
    }
    return { ok: true, note: action === 'scroll_top' ? '已滚动到顶部' : '已滚动到底部' };
  }
  if (action === 'switch_tab') {
    const q = String(args.query || '').trim().toLowerCase();
    if (!q) return { ok: false, error: '切换标签的关键词为空' };
    const hit = tabs.find((t) =>
      String(t.title || '').toLowerCase().includes(q) ||
      String(t.url || '').toLowerCase().includes(q));
    if (!hit) return { ok: false, error: '没有找到标题或网址包含「' + args.query + '」的标签页' };
    setActiveTab(hit.id);
    return { ok: true, title: String(hit.title || ''), note: '已切换到标签：' + (hit.title || hit.url) };
  }
  if (action === 'open_url') {
    // open_file 的路径→URL 已在主进程解析完成，这里只负责开/切标签。
    const url = String(args.url || '');
    if (!/^(https?:|file:|mb-view:)/i.test(url)) return { ok: false, error: '不支持的地址：' + url };
    const exist = tabs.find((t) => samePageUrl(t.url, url));
    if (exist) {
      setActiveTab(exist.id);
      return { ok: true, note: '已在标签页打开：' + (exist.title || args.name || url) };
    }
    createTab(url);
    return { ok: true, note: '已打开：' + (args.name || url) };
  }
  // ---- 以下为 PDF 翻页类操作 ----
  if (!['goto_page', 'next_page', 'prev_page', 'first_page', 'last_page'].includes(action)) {
    return { ok: false, error: '未知的文档操作：' + action };
  }
  // 探测阅读器类型：自带 pdf.js 查看器 / Chromium 内置阅读器 / 普通网页。
  let kind = 'page';
  try {
    const probe = await wv.executeJavaScript(
      'JSON.stringify({ v: !!window.__mbPdfViewer, e: !!document.querySelector(\'embed[type="application/pdf"]\') })'
    );
    if (probe) {
      const o = JSON.parse(probe);
      kind = o.v ? 'viewer' : (o.e ? 'builtin' : 'page');
    }
  } catch (_) { /* 探测失败按普通网页处理 */ }
  if (kind === 'page') return { ok: false, error: '当前标签页不是 PDF 文档，无法翻页' };

  let target = 1;
  if (kind === 'builtin') {
    // Chromium 内置阅读器（MB_PDF_VIEWER=0 回退）：用 #page=N 重载定位，
    // 与阅读进度恢复（applyRestore）同一套路。
    let cur = 1;
    let total = 0;
    try {
      const st = await window.electronAPI.progressPdfState({ url: tab ? tab.url : '' });
      if (st && st.ok && st.page) cur = Number(st.page) || 1;
      total = Number(st && (st.totalPages || st.total)) || 0;
    } catch (_) { /* 拿不到当前页就按第 1 页处理 */ }
    if (action === 'goto_page') target = Math.max(1, Math.floor(Number(args.page) || 1));
    else if (action === 'next_page') target = cur + 1;
    else if (action === 'prev_page') target = Math.max(1, cur - 1);
    else if (action === 'first_page') target = 1;
    else if (action === 'last_page') target = total || cur;
    const url = String(tab && tab.url || '').split('#')[0] + '#page=' + target;
    try { await wv.loadURL(url); } catch (_) { return { ok: false, error: '跳转失败（页面未就绪）' }; }
    if (tab) tab.url = url;
    return { ok: true, page: target, ...(total ? { total } : {}), note: '已跳到第 ' + target + (total ? ' / ' + total : '') + ' 页' };
  }

  const st = await mbDocPdfState(wv);
  if (!st) return { ok: false, error: 'PDF 阅读器尚未就绪，请稍后再试' };
  if (action === 'goto_page') target = Math.max(1, Math.floor(Number(args.page) || 1));
  else if (action === 'next_page') target = st.page + 1;
  else if (action === 'prev_page') target = Math.max(1, st.page - 1);
  else if (action === 'first_page') target = 1;
  else if (action === 'last_page') target = st.total;
  const jumped = await mbDocGotoPage(wv, target);
  if (!jumped) return { ok: false, error: '跳转失败（阅读器未就绪）' };
  const after = await mbDocPdfState(wv);
  const page = after && after.page ? after.page : Math.min(target, st.total || target);
  return { ok: true, page, total: st.total, note: '已跳到第 ' + page + ' / ' + st.total + ' 页' };
}

window.mbAgentHost = {
  getContext: async () => {
    const tab = activeTab();
    const wv = activeWebview();
    const meta = window.mbAgentPendingMeta || {};
    const ctx = {
      url: String(meta.url || (tab ? tab.url : '') || ''),
      title: String(meta.title || (tab ? tab.title : '') || ''),
      selectionUrl: String(meta.selectionUrl || ''),
      selection: String(window.mbAgentPendingSelection || ''),
      // 本地文档选区锚点（页码 + 文本偏移）：问答落盘后用于「定位原文」。
      anchor: (meta.anchor && typeof meta.anchor === 'object') ? meta.anchor : null,
      pageText: ''
    };
    if (!wv || typeof wv.executeJavaScript !== 'function') {
      ctx.pageTextError = '当前标签没有可读取的网页视图';
      return ctx;
    }
    let timer = null;
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __timeout: true }), AGENT_PAGE_READ_MS);
    });
    try {
      // 正文提取：可见文本优先，textContent 只做兜底且必须剔除脚本/样式。
      // 旧写法「innerText 与 textContent 取更长者」在微博这类 SPA 上会把
      // 内联脚本源码（function script.loaded()…、<![CDATA[…）当正文返回，
      // 模型读不到页面内容 → 反复搜索、反复开标签页，一次提问炸出好几个标签。
      // 现在：innerText 足够长就用它；否则用去掉 script/style 后的 textContent。
      const read = wv.executeJavaScript(
        '(function(){var b=document.body;' +
        // PDF 必须先判类型再决定要不要读 DOM：自带阅读器的文本层是**全书**文本，
        // innerText / cloneNode(true) / innerHTML.length 这一次遍历要好几秒，而结果
        // 在下面又会被丢弃（PDF 正文交给主进程按「当前页」解析）。这段同步遍历期间
        // 外壳输入框有焦点也敲不进字——正是「在智能体中解释」后短暂无法输入的原因。
        'var isPdf0=!!document.querySelector(\'embed[type="application/pdf"]\');' +
        'var isPdfViewer0=!!window.__mbPdfViewer;' +
        'if(isPdf0||isPdfViewer0){return JSON.stringify({text:"",aLen:0,cLen:0,bodyLen:0,' +
        'ready:document.readyState,url:location.href,title:document.title||"",' +
        'isPdf:isPdf0,isPdfViewer:isPdfViewer0});}' +
        'var a=b&&b.innerText?b.innerText:"";' +
        'var c="";' +
        'if(b&&b.textContent){' +
        '  var clone=b.cloneNode(true);' +
        '  var bad=clone.querySelectorAll("script,style,noscript,template,svg");' +
        '  for(var i=0;i<bad.length;i++){try{bad[i].parentNode.removeChild(bad[i]);}catch(e){}}' +
        '  c=clone.textContent||"";' +
        '}' +
        'var at=(a||"").replace(/\\s+/g," ").trim();' +
        'var x=at.length>=40?a:((c.length>at.length)?c:a);' +
        'return JSON.stringify({text:x.slice(0,20000),aLen:a.length,cLen:c.length,' +
        'bodyLen:b?b.innerHTML.length:0,ready:document.readyState,url:location.href,' +
        'title:document.title||"",' +
        // PDF：Chromium 内置阅读器 DOM 里只有 <embed>；自带 pdf.js 阅读器有
        // window.__mbPdfViewer。正文都交给主进程按「当前页」解析。
        'isPdf:!!document.querySelector(\'embed[type="application/pdf"]\'),' +
        'isPdfViewer:!!window.__mbPdfViewer});})()',
        false
      ).then((v) => {
        try { return JSON.parse(v || '{}'); } catch (_) { return { text: String(v || '') }; }
      }).catch((e) => ({ error: (e && e.message) || String(e) }));
      const r = await Promise.race([read, guard]);
      console.log('[mb] 当前页正文读取', {
        url: r && r.url, aLen: r && r.aLen, cLen: r && r.cLen,
        bodyLen: r && r.bodyLen, ready: r && r.ready,
        textLen: r && r.text ? r.text.length : 0, error: r && r.error
      });
      if (r && r.__timeout) {
        ctx.pageTextError = '读取网页正文超时（' + (AGENT_PAGE_READ_MS / 1000) + ' 秒，页面可能仍在加载或较繁忙）';
      } else if (r && r.error) {
        ctx.pageTextError = '读取网页正文失败：' + r.error;
      } else {
        ctx.pageText = String((r && r.text) || '');
        // PDF 由主进程按「阅读器当前页」解析，这里只做标记。
        ctx.isPdf = !!(r && (r.isPdf || r.isPdfViewer));
        if (ctx.isPdf) {
          // 自带阅读器的文本层包含全书文本，不能当「当前页正文」；交给主进程取当前页。
          ctx.pageText = '';
          ctx.pageTextError = '';
        } else if (!ctx.pageText) {
          // 带上诊断，便于区分「空壳页」与「有 DOM 但无文本」。
          ctx.pageTextError = '正文为空（DOM ' + (r && r.bodyLen || 0) +
            ' 字符，innerText ' + (r && r.aLen || 0) + '，textContent ' + (r && r.cLen || 0) +
            '，ready=' + ((r && r.ready) || '?') + '）';
        }
      }
    } catch (_) {
      ctx.pageTextError = '读取网页正文失败';
    } finally {
      if (timer) clearTimeout(timer);
    }
    return ctx;
  },
  readUrl: (url) => readUrlViaHiddenWebview(url),
  // 智能体 search_web：多引擎回退 + 结构化结果抽取，不打开可见标签页。
  readSearch: (query, kind) => searchViaHiddenWebview(query, kind),
  // 文档控制（control_document 工具 / PDF 工具栏共用调度器）
  docCommand: (args) => mbDocCommand(args),
  // 智能体问答「定位原文」：按消息里保存的选区锚点切到对应文档标签，
  // 让 guest 反解析偏移（必要时按前后文重定位）并滚动 + 闪烁高亮。
  locateAnchor: async (anchor) => {
    const a = anchor && typeof anchor === 'object' ? anchor : null;
    if (!a) return { ok: false, error: '缺少原文位置信息' };
    const start = Number(a.start);
    const end = Number(a.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      return { ok: false, error: '原文位置信息无效' };
    }
    const keyOf = (u) => {
      const s = String(u || '');
      try {
        if (window.MbLocalDocUI && typeof window.MbLocalDocUI.docKeyOf === 'function') {
          const k = window.MbLocalDocUI.docKeyOf(s);
          if (k) return k;
        }
      } catch (_) { /* 回落 URL 口径 */ }
      return s.split('#')[0].split('?')[0];
    };
    const wantKey = String(a.docKey || '');
    const active = activeTab();
    let target = null;
    if (active && (!wantKey || keyOf(active.url) === wantKey)) target = active;
    if (!target && wantKey) {
      target = tabs.find((t) => t.url && keyOf(t.url) === wantKey) || null;
    }
    if (!target) {
      const title = String(a.docTitle || '').slice(0, 60);
      return {
        ok: false,
        error: '对应文档已关闭' + (title ? '，请先打开《' + title + '》' : '，请先打开文档')
      };
    }
    if (!target.webview) return { ok: false, error: '目标标签页不可用' };
    // 并排视图下也要切到目标标签，保证 guest 处于激活状态（隐藏标签的滚动不生效）。
    if (target.id !== activeTabId) {
      try { setActiveTab(target.id); } catch (_) { /* ignore */ }
    }
    const wv = target.webview;
    // 刚切过去/刚打开时页面或文本层可能还在加载：等 did-finish-load 或最多 3 秒。
    const waitLoaded = () => new Promise((resolve) => {
      let loaded = true;
      try { loaded = !(typeof wv.isLoading === 'function' && wv.isLoading()); } catch (_) { loaded = true; }
      if (loaded) { resolve(); return; }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        try {
          wv.removeEventListener('did-finish-load', finish);
          wv.removeEventListener('did-fail-load', finish);
        } catch (_) { /* ignore */ }
        resolve();
      };
      const t = setTimeout(finish, 3000);
      try {
        wv.addEventListener('did-finish-load', finish);
        wv.addEventListener('did-fail-load', finish);
      } catch (_) { finish(); }
    });
    await waitLoaded();
    const reqId = 'loc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    return new Promise((resolve) => {
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { wv.removeEventListener('ipc-message', onMsg); } catch (_) { /* ignore */ }
        resolve(r);
      };
      const onMsg = (e) => {
        if (!e || e.channel !== 'mb-anno-anchor-jumped') return;
        const p = (e.args && e.args[0]) || {};
        if (p.reqId !== reqId) return;
        if (p.ok) {
          finish({
            ok: true,
            page: Number(p.page) || 0,
            rough: !!p.rough,
            note: p.rough
              ? '已定位到大致位置（原文内容可能已变化）'
              : ('已定位到原文' + (Number(p.page) > 0 ? '（第 ' + Number(p.page) + ' 页）' : ''))
          });
        } else {
          finish({ ok: false, error: String(p.error || '未能在文档中定位这段原文') });
        }
      };
      // 阅读器侧会重试最多 ~3 秒，宿主这里给 8 秒，覆盖加载 + 重试。
      const timer = setTimeout(() => finish({ ok: false, error: '定位超时（阅读器未响应）' }), 8000);
      try {
        wv.addEventListener('ipc-message', onMsg);
        wv.send('mb-anno-jump-anchor', { reqId, anchor: a });
      } catch (err) {
        finish({ ok: false, error: '发送定位指令失败：' + ((err && err.message) || String(err)) });
      }
    });
  },
  // 网页端登录：复用浏览器里已登录的网页版会话，无需 API key。
  webChat: {
    providers: () => (webProviders() ? webProviders().listProviders() : []),
    openLogin: (id) => webChatOpenLogin(id),
    probe: (id) => webChatProbe(id),
    send: (id, question, handlers) => webChatSendRecovered(id, question, handlers || {}),
    abort: (id) => webChatAbort(id),
    logout: (id) => webChatLogout(id)
  },
  openTab: (url) => {
    const safe = String(url || '');
    if (!/^(https?:|file:|mb-view:\/\/pdf\/)/i.test(safe)) return null;
    const localTarget = /^(file:|mb-view:)/i.test(safe);
    const pageOf = (u) => {
      const m = /#page=(\d+)/i.exec(String(u || ''));
      return m ? m[1] : '';
    };
    // 同一个地址已经开着：切过去，不再重复开一个。
    // 本地 PDF 带 #page=N 时按「文档 + 页码」判断：同文档不同页码视为不同位置，
    // 用户要求在新标签页打开某页时不能复用旧标签把请求吞掉。
    const exist = tabs.find((t) => {
      if (!samePageUrl(t.url, safe)) return false;
      if (!localTarget) return true;
      const wantPage = pageOf(safe);
      if (!wantPage) return true;
      return pageOf(t.url) === wantPage;
    });
    if (exist) {
      setActiveTab(exist.id);
      return { action: 'switch', tabId: exist.id, url: safe };
    }
    // 打开具体页面：新开一个标签。搜索已改为隐藏 webview 后台读取，不再占用可见标签。
    const tab = createTab(safe);
    return { action: 'new', tabId: tab.id, url: safe };
  }
};
