'use strict';

const { contextBridge, shell, ipcRenderer } = require('electron');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

// 正式窗口（由 main.js 创建）带有该标记，主进程已注册侧边栏同步 IPC 通道；
// 诊断脚本等自行创建的窗口没有标记，避免 sendSync 因无监听而永久阻塞。
const SIDEBAR_SYNC = process.argv.includes('--mb-sidebar-sync');

// 无痕窗口：渲染层据此给 <webview> 设内存分区，并在界面上打标记。
const INCOGNITO = process.argv.includes('--mb-incognito');

// 本地 PDF 阅读器 URL 工具。
// 【为什么内联】<webview>/preload 的沙箱不能 require 本地模块（会直接让 preload
// 崩溃，页面表现为 ERR_FAILED）；主进程侧的同名实现见 pdf-url.js，两边保持同步。
const PDF_VIEW_RE = /^mb-view:\/\/pdf\//i;
const PDF_DATA_PREFIX = '__data__';
const PDF_ASSET_PREFIX = '__asset__';

function pdfIsViewUrl(url) {
  return PDF_VIEW_RE.test(String(url || ''));
}

function pdfParseViewUrl(url) {
  if (!pdfIsViewUrl(url)) return null;
  const raw = String(url || '').split('#')[0].split('?')[0]
    .replace(/^mb-view:\/\/[^/]+\/?/i, '');
  if (!raw) return null;
  const segs = raw.split('/');
  if (segs[0] === PDF_DATA_PREFIX || segs[0] === PDF_ASSET_PREFIX) return null;
  let decoded = '';
  try { decoded = decodeURIComponent(raw); } catch (_) { return null; }
  if (!/\.pdf$/i.test(decoded)) return null;
  return { filePath: path.resolve(decoded) };
}

function pdfFilePathOf(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (pdfIsViewUrl(s)) {
    const p = pdfParseViewUrl(s);
    return p ? p.filePath : '';
  }
  if (/^file:\/\//i.test(s)) {
    try {
      const p = fileURLToPath(s.split('#')[0].split('?')[0]);
      return /\.pdf$/i.test(p) ? p : '';
    } catch (_) { return ''; }
  }
  return '';
}

function pdfFileUrlOf(url) {
  const p = pdfFilePathOf(url);
  return p ? pathToFileURL(p).href : '';
}

function mbKeyFromUrl(url) {
  try {
    const u = new URL(String(url || ''));
    return u.searchParams.get('mbKey') || '';
  } catch (_) { return ''; }
}

function pdfDocKeyOf(url) {
  // 文档库副本携带原文档 docKey：标注/进度/全文索引继续命中历史数据。
  const mb = mbKeyFromUrl(url);
  if (mb) return mb;
  const fu = pdfFileUrlOf(url);
  if (fu) return fu;
  return String(url || '').split('#')[0].split('?')[0];
}

function buildPdfViewUrl(filePath) {
  return 'mb-view://pdf/' + encodeURIComponent(path.resolve(String(filePath || '')));
}

// 允许交给系统处理器的协议白名单。
// 【为什么必须在这里校验】renderer.js 会把网页里 new-window / ipc-message /
// will-navigate 带来的 URL 中「非 http(s)/about/file」的部分转交给本方法，
// 也就是说入参是**网页可控**的。shell.openExternal 会直接调用系统默认处理器，
// 若不加白名单，恶意网页可用任意注册协议拉起本地程序（Electron 安全基线明令禁止）。
// http(s) 由应用自身开新标签，不会走到这里；这里只放行无副作用的通信协议。
const EXTERNAL_URL_RE = /^(https?:\/\/|mailto:|tel:)/i;

/**
 * 受控的桥接层：只暴露受控方法给渲染进程，
 * 不暴露完整的 Node / Electron 能力，避免任意网页篡改宿主。
 */
contextBridge.exposeInMainWorld('electronAPI', {
  // 用系统默认处理器打开外部协议；非白名单协议直接拒绝。
  openExternal: (url) => {
    if (typeof url !== 'string') return false;
    const target = url.trim();
    if (!EXTERNAL_URL_RE.test(target)) return false;
    return shell.openExternal(target);
  },
  platform: process.platform,
  // 供 <webview> 使用的内部 preload 脚本 file:// URL
  getWebviewPreloadPath: () => pathToFileURL(path.join(__dirname, 'webview-preload.js')).href,
  // 启动参数中最后一个形如 http(s):// 的网址（用于「electron . <url>」直接打开指定页）
  getLaunchUrl: () => {
    if (process.env && process.env.DEMO_URL && /^https?:\/\//i.test(process.env.DEMO_URL)) {
      return process.env.DEMO_URL;
    }
    const argv = process.argv || [];
    for (let i = argv.length - 1; i >= 0; i--) {
      if (/^https?:\/\//i.test(argv[i])) return argv[i];
    }
    return '';
  },
  // 主进程拦截到的弹窗（window.open / target="_blank"）请求在新标签打开
  onOpenInTab: (cb) => {
    const listener = (_e, url) => cb(url);
    ipcRenderer.on('mb-open-in-tab', listener);
    return () => ipcRenderer.removeListener('mb-open-in-tab', listener);
  },
  // 主进程设置（下载目录、是否询问保存位置等，存于 userData/settings.json）
  getMainSettings: () => ipcRenderer.invoke('mb-settings-get'),
  setMainSetting: (key, value) => ipcRenderer.invoke('mb-settings-set', key, value),
  // 弹出系统目录选择框，返回所选路径（取消则返回空串）
  chooseDownloadDir: () => ipcRenderer.invoke('mb-choose-download-dir'),
  // 弹出文件选择框选择 ffmpeg 可执行文件，写入设置并返回路径（取消则返回空串）
  chooseFfmpegPath: () => ipcRenderer.invoke('mb-choose-ffmpeg'),
  // 当前生效的 ffmpeg（{ ok, path, source }），供设置面板展示
  ffmpegStatus: () => ipcRenderer.invoke('mb-ffmpeg-status'),
  // 用户数据文件存储（书签/历史/界面设置）：userData 下 JSON 文件，替代 localStorage
  // 同步通道仅在正式窗口可用（需主进程已注册同步 IPC，避免诊断窗口永久阻塞）
  userStoreGetSync: (name) =>
    SIDEBAR_SYNC ? ipcRenderer.sendSync('mb-user-store-get-sync', name) : { ok: false, exists: false, data: null, disabled: true },
  userStoreSetSync: (name, data) =>
    SIDEBAR_SYNC ? ipcRenderer.sendSync('mb-user-store-set-sync', name, data) : { ok: false, disabled: true },
  userStoreRemoveSync: (name) =>
    SIDEBAR_SYNC ? ipcRenderer.sendSync('mb-user-store-remove-sync', name) : { ok: false, disabled: true },
  // 其它窗口修改了用户数据（目前仅界面设置）时主进程广播，渲染层刷新内存缓存避免被旧值覆盖
  onUserStoreChanged: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-user-store-changed', listener);
    return () => ipcRenderer.removeListener('mb-user-store-changed', listener);
  },
  // 自动备份：状态 / 配置 / 选择目录 / 立即备份
  backupStatus: () => ipcRenderer.invoke('mb-backup-status'),
  backupSet: (patch) => ipcRenderer.invoke('mb-backup-set', patch),
  backupChooseDir: () => ipcRenderer.invoke('mb-backup-choose-dir'),
  backupRun: () => ipcRenderer.invoke('mb-backup-run'),
  // 从备份 ZIP 恢复（主进程弹选择框 + 确认框；成功后写回数据并自动重启应用）
  backupRestore: () => ipcRenderer.invoke('mb-backup-restore'),
  // WebDAV 多设备同步：状态 / 配置 / 立即同步；本地数据被云端更新时通知渲染层刷新缓存
  syncStatus: () => ipcRenderer.invoke('mb-sync-status'),
  syncSet: (patch) => ipcRenderer.invoke('mb-sync-set', patch),
  syncRun: () => ipcRenderer.invoke('mb-sync-run'),
  onSyncApplied: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-sync-applied', listener);
    return () => ipcRenderer.removeListener('mb-sync-applied', listener);
  },
  // 打开本地文件：可渲染类型返回 {ok:true,mode:'tab',url}，其余返回 {ok:true,mode:'system'}
  openLocalFile: () => ipcRenderer.invoke('mb-open-local-file'),
  // 文档库：把当前本地 PDF / 单文件转换文档复制保存到应用目录，原文件删除后仍可打开
  saveDocToLibrary: (url) => ipcRenderer.invoke('mb-doc-library-save', url),
  listDocLibrary: () => ipcRenderer.invoke('mb-doc-library-list'),
  openDocLibrary: (id) => ipcRenderer.invoke('mb-doc-library-open', id),
  deleteDocLibrary: (id) => ipcRenderer.invoke('mb-doc-library-delete', id),
  revealDocLibrary: (id) => ipcRenderer.invoke('mb-doc-library-reveal', id),
  openDocLibraryDir: () => ipcRenderer.invoke('mb-doc-library-dir'),
  // 本地 PDF 阅读器 URL 工具：渲染层统一用它判断 PDF、还原文件路径、
  // 生成历史一致的 docKey（file:// 形式）。
  pdfIsViewUrl: (url) => pdfIsViewUrl(url),
  pdfFilePathOf: (url) => pdfFilePathOf(url),
  pdfFileUrlOf: (url) => pdfFileUrlOf(url),
  pdfDocKeyOf: (url) => pdfDocKeyOf(url),
  buildPdfViewUrl: (filePath) => buildPdfViewUrl(filePath),
  // 下载事件推送：added / updated / done
  onDownloadEvent: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-download', listener);
    return () => ipcRenderer.removeListener('mb-download', listener);
  },
  // 下载操作：pause / resume / cancel / retry / open / folder
  downloadAction: (id, action) => ipcRenderer.send('mb-download-action', { id, action }),
  // 视频下载：descriptor = { url, kind:'hls'|'direct', title, referer, pageUrl, ua }
  downloadVideo: (descriptor) => ipcRenderer.invoke('mb-download-video', descriptor),
  // 视频下载的操作：cancel / open / folder
  videoDownloadAction: (id, action) => ipcRenderer.send('mb-video-action', { id, action }),
  // 网络层嗅探到的媒体候选（主进程按 webContents 归集，含 m3u8/MPD 解析出的清晰度变体）
  listSniffedVideos: (webContentsId) => ipcRenderer.invoke('mb-video-sniff-list', webContentsId),
  onVideoSniffUpdated: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-video-sniff-updated', listener);
    return () => ipcRenderer.removeListener('mb-video-sniff-updated', listener);
  },
  // 视频下载兜底：无 DRM 时捕获播放器原始分片；有 DRM 时区域录屏
  fallbackCaptureStart: (payload) => ipcRenderer.invoke('mb-fallback-capture-start', payload),
  fallbackCaptureStatus: () => ipcRenderer.invoke('mb-fallback-capture-status'),
  fallbackCaptureFinish: (payload) => ipcRenderer.invoke('mb-fallback-capture-finish', payload),
  fallbackCaptureCancel: () => ipcRenderer.invoke('mb-fallback-capture-cancel'),
  fallbackRecordStart: (payload) => ipcRenderer.invoke('mb-fallback-record-start', payload),
  fallbackRecordStop: () => ipcRenderer.invoke('mb-fallback-record-stop'),
  fallbackRecordCancel: () => ipcRenderer.invoke('mb-fallback-record-cancel'),
  // 带音频录屏：主进程提供 desktopCapturer 源；录制完成后回传 blob 写盘
  fallbackRecordSources: () => ipcRenderer.invoke('mb-fallback-record-sources'),
  fallbackRecordSave: (payload) => ipcRenderer.invoke('mb-fallback-record-save', payload),
  onFallbackEvent: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-fallback', listener);
    return () => ipcRenderer.removeListener('mb-fallback', listener);
  },
  // 保存页面（离线查看）：webContentsId = 活动 webview 的 guest webContents id，type = 'MHTML' | 'HTMLComplete'
  savePage: (webContentsId, type) => ipcRenderer.invoke('mb-save-page', webContentsId, type),
  // 「已保存页面」：扫描程序同级 SavedPages/ 里的 .mhtml / .html 存档；
  // reveal 仅定位文件；deleteSavedPage 把存档移入回收站（可恢复），经主进程白名单校验
  listSavedPages: () => ipcRenderer.invoke('mb-saved-pages-list'),
  revealSavedPage: (filePath) => ipcRenderer.invoke('mb-saved-pages-reveal', filePath),
  deleteSavedPage: (filePath) => ipcRenderer.invoke('mb-saved-pages-delete', filePath),
  // 文字收藏：保存 JSON 到程序同级 TextClips/，列出/按需读取正文/定位/删除（回收站）
  saveTextClip: (payload) => ipcRenderer.invoke('mb-text-clip-save', payload),
  listTextClips: () => ipcRenderer.invoke('mb-text-clip-list'),
  readTextClip: (filePath) => ipcRenderer.invoke('mb-text-clip-read', filePath),
  revealTextClip: (filePath) => ipcRenderer.invoke('mb-text-clip-reveal', filePath),
  deleteTextClip: (filePath) => ipcRenderer.invoke('mb-text-clip-delete', filePath),
  // 站点专属功能：注册表（站点 → 功能列表）由主进程 site-tools.js 存取与校验；
  // 运行时按当前页面地址向主进程要「这个页面该生效哪些功能」，保存的 JSON 落在程序同级 <dirName>/。
  siteToolsGet: () => ipcRenderer.invoke('mb-site-tools-get'),
  siteToolsSave: (doc) => ipcRenderer.invoke('mb-site-tools-save', doc),
  siteToolsReset: (siteId) => ipcRenderer.invoke('mb-site-tools-reset', siteId),
  siteToolsForUrl: (url) => ipcRenderer.invoke('mb-site-tools-for-url', url),
  siteToolsSavedIds: (featureId) => ipcRenderer.invoke('mb-site-tools-saved-ids', featureId),
  siteToolsSaveItems: (payload) => ipcRenderer.invoke('mb-site-tools-save-items', payload),
  siteToolsDir: (dirName) => ipcRenderer.invoke('mb-site-tools-dir', dirName),
  // 个人知识库：统一检索 TextClips + Annotations，支持标签/个人笔记
  kbList: (params) => ipcRenderer.invoke('mb-kb-list', params),
  kbGet: (id) => ipcRenderer.invoke('mb-kb-get', id),
  kbSetMeta: (payload) => ipcRenderer.invoke('mb-kb-set-meta', payload),
  kbRefresh: () => ipcRenderer.invoke('mb-kb-refresh'),
  kbReveal: () => ipcRenderer.invoke('mb-kb-reveal'),
  kbDelete: (payload) => ipcRenderer.invoke('mb-kb-delete', payload),
  // 笔记：单条 JSON 存储的 Markdown 笔记（列表/详情/保存/删除/目录/导出 .md）
  noteList: (params) => ipcRenderer.invoke('mb-note-list', params),
  noteGet: (id) => ipcRenderer.invoke('mb-note-get', id),
  noteSave: (payload) => ipcRenderer.invoke('mb-note-save', payload),
  noteDelete: (payload) => ipcRenderer.invoke('mb-note-delete', payload),
  noteReveal: () => ipcRenderer.invoke('mb-note-reveal'),
  noteExport: (payload) => ipcRenderer.invoke('mb-note-export', payload),
  kbExportMarkdown: (payload) => ipcRenderer.invoke('mb-kb-export-markdown', payload),
  kbExportBackup: (payload) => ipcRenderer.invoke('mb-kb-export-backup', payload),
  kbImportBackup: () => ipcRenderer.invoke('mb-kb-import-backup'),
  // 文档标注（高亮/下划线/批注/书签）：按 docKey 分文件存于程序同级 Annotations/
  annoList: (docKey) => ipcRenderer.invoke('mb-anno-list', docKey),
  annoSave: (payload) => ipcRenderer.invoke('mb-anno-save', payload),
  annoDelete: (payload) => ipcRenderer.invoke('mb-anno-delete', payload),
  annoExport: (docKey) => ipcRenderer.invoke('mb-anno-export', docKey),
  // 标注写回副本：把高亮/下划线/批注/书签写进原文档的副本，不覆盖原文件
  annoWriteback: (payload) => ipcRenderer.invoke('mb-anno-writeback', payload),
  annoRevealFile: (filePath) => ipcRenderer.invoke('mb-anno-reveal-file', filePath),
  // 阅读进度与续读：按 docKey 存于程序同级 ReadingProgress/
  progressGet: (docKey) => ipcRenderer.invoke('mb-progress-get', docKey),
  progressSave: (payload) => ipcRenderer.invoke('mb-progress-save', payload),
  progressClear: (docKey) => ipcRenderer.invoke('mb-progress-clear', docKey),
  // PDF 阅读器的当前页码（主进程用 pdf-text.js 探测，guest 侧读不到时兜底）
  progressPdfState: (payload) => ipcRenderer.invoke('mb-progress-pdf-state', payload),
  // PDF 朗读的扫描件兜底：主进程渲染该页 PNG 后走 Windows OCR（pdf-speak-main.js）
  pdfOcrPageText: (payload) => ipcRenderer.invoke('mb-pdf-ocr-page-text', payload),
  // 全文视野：后台分块索引，供「总结这本书 / 第几章讲什么」检索。均为只读。
  bookIndexStatus: (payload) => ipcRenderer.invoke('mb-book-index-status', payload),
  bookIndexEnsure: (payload) => ipcRenderer.invoke('mb-book-index-ensure', payload),
  // 全书 OCR 缓存：扫描书图片页后台补文字层，只读查询/手动启停
  bookOcrStatus: (payload) => ipcRenderer.invoke('mb-book-ocr-status', payload),
  bookOcrStart: (payload) => ipcRenderer.invoke('mb-book-ocr-start', payload),
  bookOcrStop: (payload) => ipcRenderer.invoke('mb-book-ocr-stop', payload),
  // 跨文档库全文检索：聚合 BookIndex 全部索引（含 OCR 文本），只读
  bookSearchAll: (payload) => ipcRenderer.invoke('mb-book-search-all', payload),
  // 摘要缓存：分块摘要 + 整书概览，命中缓存零模型成本
  bookSummaryStatus: (payload) => ipcRenderer.invoke('mb-book-summary-status', payload),
  bookSummaryBuild: (payload) => ipcRenderer.invoke('mb-book-summary-build', payload),
  bookSummaryEnsure: (payload) => ipcRenderer.invoke('mb-book-summary-ensure', payload),
  bookSummaryDigest: (docKey) => ipcRenderer.invoke('mb-book-summary-digest', docKey),
  bookSummaryBlocks: (payload) => ipcRenderer.invoke('mb-book-summary-blocks', payload),
  bookSummaryClear: (docKey) => ipcRenderer.invoke('mb-book-summary-clear', docKey),
  // 划词翻译/词典：离线查词 + AI 兜底翻译
  dictLookup: (word) => ipcRenderer.invoke('mb-dict-lookup', word),
  dictTranslate: (text) => ipcRenderer.invoke('mb-dict-translate', text),
  // 单词本：收藏单词（含在正文中的位置锚点）、列出、删除、打开目录
  wordbookAdd: (payload) => ipcRenderer.invoke('mb-wordbook-add', payload),
  wordbookList: () => ipcRenderer.invoke('mb-wordbook-list'),
  wordbookDelete: (id) => ipcRenderer.invoke('mb-wordbook-delete', id),
  wordbookReveal: () => ipcRenderer.invoke('mb-wordbook-reveal'),
  // 导出收藏夹：bookmarks = [{title,url}]，主进程弹保存框并写出 Netscape 书签 HTML
  exportBookmarks: (bookmarks) => ipcRenderer.invoke('mb-export-bookmarks', bookmarks),
  // 请求主进程打开一个独立的新窗口；referrer = 来源页（新窗口首个请求要带 Referer）
  createWindow: (url, referrer, opts) => ipcRenderer.send('mb-create-window', {
    url,
    referrer: referrer || '',
    incognito: !!(opts && opts.incognito)
  }),
  // 当前窗口是否无痕（主进程创建窗口时通过 additionalArguments 传入）
  isIncognito: () => INCOGNITO,

  // ---- 打印 / 导出 PDF ----
  printPage: (webContentsId) => ipcRenderer.invoke('mb-print-page', webContentsId),
  exportPdf: (webContentsId, opts) => ipcRenderer.invoke('mb-export-pdf', webContentsId, opts || {}),

  // ---- 广告 / 跟踪拦截 ----
  adblockGet: () => ipcRenderer.invoke('mb-adblock-get'),
  adblockSet: (patch) => ipcRenderer.invoke('mb-adblock-set', patch),
  adblockTest: (url, initiatorUrl) => ipcRenderer.invoke('mb-adblock-test', url, initiatorUrl),
  adblockResetStats: () => ipcRenderer.invoke('mb-adblock-reset-stats'),

  // ---- 稍后读 ----
  readingListGet: () => ipcRenderer.invoke('mb-reading-list-get'),
  readingListAdd: (item) => ipcRenderer.invoke('mb-reading-list-add', item),
  readingListRemove: (id) => ipcRenderer.invoke('mb-reading-list-remove', id),
  readingListSetRead: (id, read) => ipcRenderer.invoke('mb-reading-list-set-read', id, !!read),
  readingListClearRead: () => ipcRenderer.invoke('mb-reading-list-clear-read'),

  // ---- 密码管理器（列表与填充都不回明文，只有显式 reveal 才给）----
  passwordList: () => ipcRenderer.invoke('mb-password-list'),
  passwordForUrl: (url) => ipcRenderer.invoke('mb-password-for-url', url),
  passwordReveal: (id) => ipcRenderer.invoke('mb-password-reveal', id),
  passwordSave: (payload) => ipcRenderer.invoke('mb-password-save', payload),
  passwordRemove: (id) => ipcRenderer.invoke('mb-password-remove', id),
  passwordFill: (id, webContentsId) => ipcRenderer.invoke('mb-password-fill', id, webContentsId),

  // ---- 用户脚本 ----
  userscriptList: () => ipcRenderer.invoke('mb-userscript-list'),
  userscriptGet: (id) => ipcRenderer.invoke('mb-userscript-get', id),
  userscriptSave: (payload) => ipcRenderer.invoke('mb-userscript-save', payload),
  userscriptRemove: (id) => ipcRenderer.invoke('mb-userscript-remove', id),
  userscriptToggle: (id, enabled) => ipcRenderer.invoke('mb-userscript-toggle', id, !!enabled),
  userscriptForUrl: (url) => ipcRenderer.invoke('mb-userscript-for-url', url),

  // ---- 视频：字幕下载 / 播放列表批量下载 ----
  subtitleDownload: (payload) => ipcRenderer.invoke('mb-subtitle-download', payload),
  videoDownloadBatch: (payload) => ipcRenderer.invoke('mb-video-download-batch', payload),

  // ---- 整页翻译（复用智能体的翻译通道）----
  translateBatch: (texts) => ipcRenderer.invoke('mb-translate-batch', texts),

  // ---- 整页摘要（当前页正文 → 摘要通道）----
  // payload: { url, title, text, force }；同一 URL 且正文未变时主进程直接返回缓存摘要，
  // force=true 跳过缓存强制重新生成。兼容旧调用：直接传字符串正文。
  summarizePage: (payload) => ipcRenderer.invoke('mb-page-summarize', payload),

  // ---- 密码捕获候选：主进程暂存明文，渲染层只拿到 id / origin / 用户名 ----
  onPasswordCandidate: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-password-candidate', listener);
    return () => ipcRenderer.removeListener('mb-password-candidate', listener);
  },
  passwordSaveCandidate: (id) => ipcRenderer.invoke('mb-password-save-candidate', id),
  passwordDismissCandidate: (id) => ipcRenderer.invoke('mb-password-dismiss-candidate', id),
  // 新窗口启动时取「在新窗口中打开」的目标地址（没有则返回 null）
  takeWindowLaunch: () => ipcRenderer.invoke('mb-take-window-launch'),
  // 无边框窗口控制：action = 'min' | 'max' | 'close'
  windowControl: (action) => ipcRenderer.send('mb-win-control', action),
  // 侧边栏展开/收起时按宽度变化量调整窗口（非最大化时保持网页区大小不变），
  // 返回 { bounds, prevWidth }（未调整返回 null）。
  adjustWindowForSidebar: (delta) =>
    ipcRenderer.invoke('mb-adjust-window-for-sidebar', delta),
  // 同步版：正式窗口使用，确保窗口 resize 完成前渲染层不提交新布局（避免闪一帧）
  canAdjustWindowForSidebarSync: () =>
    SIDEBAR_SYNC && !!ipcRenderer.sendSync('mb-can-adjust-window-for-sidebar'),
  adjustWindowForSidebarSync: (delta) =>
    SIDEBAR_SYNC ? ipcRenderer.sendSync('mb-adjust-window-for-sidebar-sync', delta) : null,
  // 切换侧边栏时的屏幕遮罩：切换前盖住浏览器主体，切换完成后再隐藏，避免窗口
  // 移动/缩放瞬间露出旧画面造成闪烁。
  sidebarCoverPrepare: (payload) => ipcRenderer.invoke('mb-sidebar-cover-prepare', payload),
  sidebarCoverShowSidebar: (payload) => ipcRenderer.invoke('mb-sidebar-cover-sidebar', payload),
  sidebarCoverHide: () => ipcRenderer.invoke('mb-sidebar-cover-hide'),
  // 打开宿主窗口的开发者工具（看侧边栏/智能体日志；区别于 <webview> 网页的 DevTools）
  openHostDevTools: () => ipcRenderer.send('mb-open-host-devtools'),
  // 「钉在桌面」：窗口置顶但不抢焦点（类似 QQ 截图的「钉在桌面」）。
  // on 省略时表示切换；返回值是设置后的实际状态（以主进程为准）。
  setPinned: (on) => ipcRenderer.invoke('mb-pin-window', on),
  // 主进程通知置顶状态变化（用户可能从窗口标题栏菜单改过）
  onPinnedChanged: (cb) => {
    const listener = (_e, value) => cb(!!value);
    ipcRenderer.on('mb-pinned-changed', listener);
    return () => ipcRenderer.removeListener('mb-pinned-changed', listener);
  },
  // 隐藏当前窗口（进程与下载继续；主进程会弹恢复提示通知，再次启动或运行 node show.js 也可恢复）
  hideWindow: () => ipcRenderer.send('mb-hide-window'),
  // Alt+左键拖动移动窗口：仅在「按下」与「松开」两个时刻通知主进程，
  // 拖动过程中的位置更新由主进程按屏幕坐标自行轮询（见 window-drag.js）。
  windowDragStart: (clientX, clientY) =>
    ipcRenderer.send('mb-window-drag-start', { clientX, clientY }),
  windowDragEnd: () => ipcRenderer.send('mb-window-drag-end'),

  // 智能体（侧边栏）：配置只回脱敏视图，密钥明文不进渲染进程。
  agentConfigGet: (fresh) => ipcRenderer.invoke('mb-agent-config-get', !!fresh),
  agentConfigSet: (patch) => ipcRenderer.invoke('mb-agent-config-set', patch),
  agentTest: (patch) => ipcRenderer.invoke('mb-agent-test', patch),
  agentRenderMarkdown: (src) => ipcRenderer.invoke('mb-agent-render-markdown', src),
  agentChat: (payload) => ipcRenderer.invoke('mb-agent-chat', payload),
  // 本地文件挂到网页的文件输入框（真正的赋值在主进程用 CDP 完成，见 agent-upload.js）
  agentUploadFile: (payload) => ipcRenderer.invoke('mb-agent-upload-file', payload),
  // 图片进剪贴板并在页面里粘贴一次（绕过不认程序化赋值的上传组件）
  agentPasteImage: (payload) => ipcRenderer.invoke('mb-agent-paste-image', payload),
  agentStop: (requestId) => ipcRenderer.invoke('mb-agent-stop', requestId),
  // 语音识别（麦克风输入）：渲染层只负责采集音频，转写与密钥都在主进程。
  asrConfigGet: (fresh) => ipcRenderer.invoke('mb-asr-config-get', !!fresh),
  // 复用信息：智能体当前的接口 / 密钥，以及该接口能否顺带做语音识别
  asrInheritInfo: () => ipcRenderer.invoke('mb-asr-inherit-info'),
  asrConfigSet: (patch) => ipcRenderer.invoke('mb-asr-config-set', patch),
  asrTranscribe: (payload) => ipcRenderer.invoke('mb-asr-transcribe', payload),
  asrTest: (patch) => ipcRenderer.invoke('mb-asr-test', patch),
  agentSessionsList: () => ipcRenderer.invoke('mb-agent-sessions-list'),
  // 文档内问答标记：扫该文档会话里有原文锚点的提问（点标记回到对应问答）
  agentQaMarkers: (docKey) => ipcRenderer.invoke('mb-agent-qa-markers', docKey),
  agentSessionForDoc: (payload) => ipcRenderer.invoke('mb-agent-session-for-doc', payload),
  agentSessionLoad: (id) => ipcRenderer.invoke('mb-agent-session-load', id),
  agentSessionDelete: (id) => ipcRenderer.invoke('mb-agent-session-delete', id),
  agentSessionRename: (id, title) => ipcRenderer.invoke('mb-agent-session-rename', id, title),
  agentSessionPin: (id, pinned) => ipcRenderer.invoke('mb-agent-session-pin', id, pinned),
  agentSessionPinBatch: (ids, pinned) => ipcRenderer.invoke('mb-agent-session-pin-batch', ids, pinned),
  agentSessionDeleteBatch: (ids) => ipcRenderer.invoke('mb-agent-session-delete-batch', ids),
  agentSessionExport: (id) => ipcRenderer.invoke('mb-agent-session-export', id),
  // 执行产物：扫描会话里的 write_file 等结果，支持预览/打开/定位
  agentArtifactsList: () => ipcRenderer.invoke('mb-agent-artifacts-list'),
  agentArtifactsRead: (payload) => ipcRenderer.invoke('mb-agent-artifacts-read', payload),
  agentArtifactsOpen: (payload) => ipcRenderer.invoke('mb-agent-artifacts-open', payload),
  agentArtifactsReveal: (payload) => ipcRenderer.invoke('mb-agent-artifacts-reveal', payload),
  // 网页端登录模式：直接落盘一段对话（不经过模型接口）
  agentSessionSaveRaw: (payload) => ipcRenderer.invoke('mb-agent-session-save-raw', payload),
  // 网页端登录模式：把网页端回复交给主进程执行工具，返回要回填的结果
  agentWebTurn: (payload) => ipcRenderer.invoke('mb-agent-web-turn', payload),
  // 网页端模式的工具提示词（含可用工具清单）
  agentWebPrompt: () => ipcRenderer.invoke('mb-agent-web-prompt'),
  // 往网页端输入框「真实粘贴」一段文字（合成事件可能被网页忽略）
  webviewPaste: (webContentsId, text) => ipcRenderer.invoke('mb-webview-paste', webContentsId, text),
  // 网页夜间模式：对 guest 挂 CDP 会话下发 Chromium 原生自动深色（失败由渲染层 CSS 兜底）
  webDark: (webContentsId, on) => ipcRenderer.invoke('mb-web-dark', webContentsId, !!on),
  // 往网页端发一个真实按键（合成 KeyboardEvent 很多富文本编辑器不认）
  webviewKey: (webContentsId, keyCode) => ipcRenderer.invoke('mb-webview-key', webContentsId, keyCode),
  // 网页端真实页面快照（排查发送失败用），主进程落盘到 logs/web-page.log
  webChatDiagnostic: (snap) => ipcRenderer.invoke('mb-webchat-diagnostic', snap),
  // 清除某个站点的登录态（退出网页端登录用）
  clearSiteData: (domain) => ipcRenderer.invoke('mb-clear-site-data', domain),
  // 主进程需要当前网页正文时向渲染层发请求（webview 在 guest 进程）
  onAgentContextRequest: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-agent-context-request', listener);
    return () => ipcRenderer.removeListener('mb-agent-context-request', listener);
  },
  agentContextResponse: (token, payload) =>
    ipcRenderer.send('mb-agent-context-response', { token, payload }),
  // 工具审批回传（fire-and-forget），token 与主进程发出的审批请求一一对应。
  agentApprovalResponse: (token, approved) =>
    ipcRenderer.send('mb-agent-approval-response', { token, approved: !!approved }),
  // 三期：技能 / MCP / 工作区
  agentSkillsList: () => ipcRenderer.invoke('mb-agent-skills-list'),
  agentMcpStatus: () => ipcRenderer.invoke('mb-agent-mcp-status'),
  agentMcpSync: () => ipcRenderer.invoke('mb-agent-mcp-sync'),
  agentWorkspace: () => ipcRenderer.invoke('mb-agent-workspace'),
  onAgentEvent: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-agent-event', listener);
    return () => ipcRenderer.removeListener('mb-agent-event', listener);
  },
  onAgentOpenTab: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-agent-open-tab', listener);
    return () => ipcRenderer.removeListener('mb-agent-open-tab', listener);
  },
  // 主进程请求后台读取搜索结果：渲染层用隐藏 webview 取正文后回传，不开可见标签。
  onAgentSearchRequest: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-agent-search-request', listener);
    return () => ipcRenderer.removeListener('mb-agent-search-request', listener);
  },
  agentSearchResponse: (token, payload) =>
    ipcRenderer.send('mb-agent-search-response', { token, payload }),
  // 主进程下发文档控制命令（control_document 工具：跳页/缩放/查找/切标签/开文件），
  // 渲染层执行后经 agentDocCommandResponse 回传结果。
  onAgentDocCommand: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('mb-agent-doc-command', listener);
    return () => ipcRenderer.removeListener('mb-agent-doc-command', listener);
  },
  agentDocCommandResponse: (token, payload) =>
    ipcRenderer.send('mb-agent-doc-command-response', { token, payload })
});

// 以下独立脚本按顺序注入宿主页面：不改 index.html / styles.css / renderer.js，
// 由 preload 在页面主世界插入 <script>（通过 contextBridge 暴露的 electronAPI 访问 IPC）。
// 顺序有依赖：guest-coords 最先（标注/词典/点读共用）；词典在点读之前；单词本在悬浮释义之前。
function injectUiScript(id, src) {
  try {
    const add = () => {
      if (!document || document.getElementById(id)) return;
      const s = document.createElement('script');
      s.id = id;
      s.src = src;
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
}

// 浮层面板统一调度：最先注入，供宿主静态面板（renderer.js）与下面各注入 UI 面板共用。
// index.html 里已有同 id 的同步 <script>，此处注入会被 injectUiScript 跳过。
injectUiScript('mb-float-panels-script', 'float-panels.js');
// guest 坐标换算层：先注入，供标注工具栏/词典卡/右键菜单/点读卡共用。
// 页面被宿主放大（setZoomLevel）后，guest 的 CSS 像素与宿主像素不再 1:1，
// 浮层若直接相加坐标会整体偏到左上角。
injectUiScript('mb-guest-coords-script', 'guest-coords.js');
// 本地文档 UI 判定层：供标注/索引/摘要/词典/进度共用。
injectUiScript('mb-local-doc-ui-script', 'local-doc-ui.js');
// 文档标注 UI。
injectUiScript('mb-annotations-ui-script', 'annotations-ui.js');
// 文档内常驻问答标记 UI：带原文锚点的提问在正文对应位置可点击高亮，点标记回到问答。
// 依赖 local-doc-ui（LD）与 annotations-ui 同口径的 PDF 文本层就绪信号。
injectUiScript('mb-qa-mark-ui-script', 'qa-mark-ui.js');
// 阅读进度 UI。
injectUiScript('mb-reading-progress-ui-script', 'reading-progress-ui.js');
// 本地文档状态 UI：全文索引 + 摘要缓存两个徽标（统一检测与轮询，见 book-status-ui.js）。
injectUiScript('mb-book-status-ui-script', 'book-status-ui.js');
// 划词翻译 UI：选中文字时弹词典卡片。
injectUiScript('mb-dictionary-ui-script', 'dictionary-ui.js');
// 点读 UI：工具栏「点读」开关 + 单击单词查词并朗读。
// 必须在词典 UI 之后 —— 点读复用同一张词典卡片。
injectUiScript('mb-point-read-ui-script', 'point-read-ui.js');
// 会话-文档归属 UI：给历史会话补「某书笔记」徽标。
injectUiScript('mb-session-doc-ui-script', 'session-doc-ui.js');
// 个人知识库 UI：工具栏入口 + 检索/标签/笔记面板。
injectUiScript('mb-knowledge-base-ui-script', 'knowledge-base-ui.js');
// 文档全文跨库检索 UI：零侵入挂在知识库面板下方，共用其搜索框（须在 KB 之后）。
injectUiScript('mb-book-search-ui-script', 'book-search-ui.js');
// 笔记 UI：工具栏入口 + 列表/编辑器面板（在知识库之后，入口按钮排在知识库右侧）。
injectUiScript('mb-notes-ui-script', 'notes-ui.js');
// 单词本 UI：工具栏入口 + 收藏单词列表/定位面板。
injectUiScript('mb-wordbook-ui-script', 'wordbook-ui.js');
// 单词本悬浮释义 UI：本地文档里收藏的单词在原文对应词附近悬浮显示音标与释义。
// 必须在单词本 UI 之后 —— 两者共用同一份单词本数据（electronAPI.wordbookList）。
injectUiScript('mb-wordbook-float-ui-script', 'wordbook-float-ui.js');
// 执行产物面板：在智能体侧边栏内、对话右侧加一栏产物列表/预览。
injectUiScript('mb-agent-artifacts-ui-script', 'agent-artifacts-ui.js');
// 新增能力的纯逻辑内核（标签分组 / 鼠标手势）：先于 features-ui 注入，
// 宿主页面里分别挂到 window.TabGroupsCore / window.GestureCore。
injectUiScript('mb-tab-groups-core-script', 'tab-groups-core.js');
injectUiScript('mb-gesture-core-script', 'gesture-core.js');
// 新增功能面板：打印/导出 PDF、整页翻译与摘要、稍后读、标签组、垂直标签、
// 鼠标手势、无痕窗口、广告拦截、标签休眠、用户脚本、密码、字幕与批量下载。
// 必须最后注入 —— 它依赖 renderer.js 的全局（tabs / createTab / closeTab 等）。
injectUiScript('mb-features-ui-script', 'features-ui.js');
// 站点专属功能：运行时 + 管理面板，都必须在 features-ui 之后注入 ——
// 运行时要在 features-ui 注册的 window.__mbOnGuestMessage / __mbOnGuestReady /
// __mbOnTabActivated 外面再包一层（保留原有能力，只追加自己的通道处理）；
// 管理面板依赖运行时暴露的 window.__mbSiteTools，所以排在运行时之后。
injectUiScript('mb-site-tools-ui-script', 'site-tools-ui.js');
injectUiScript('mb-site-tools-panel-script', 'site-tools-panel.js');
