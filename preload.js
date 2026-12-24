'use strict';

const { contextBridge, shell, ipcRenderer } = require('electron');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

// 正式窗口（由 main.js 创建）带有该标记，主进程已注册侧边栏同步 IPC 通道；
// 诊断脚本等自行创建的窗口没有标记，避免 sendSync 因无监听而永久阻塞。
const SIDEBAR_SYNC = process.argv.includes('--mb-sidebar-sync');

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
  // 用户数据文件存储（书签/历史/界面设置）：userData 下 JSON 文件，替代 localStorage
  // 同步通道仅在正式窗口可用（需主进程已注册同步 IPC，避免诊断窗口永久阻塞）
  userStoreGetSync: (name) =>
    SIDEBAR_SYNC ? ipcRenderer.sendSync('mb-user-store-get-sync', name) : { ok: false, exists: false, data: null, disabled: true },
  userStoreSet: (name, data) => ipcRenderer.invoke('mb-user-store-set', name, data),
  userStoreSetSync: (name, data) =>
    SIDEBAR_SYNC ? ipcRenderer.sendSync('mb-user-store-set-sync', name, data) : { ok: false, disabled: true },
  userStoreRemoveSync: (name) =>
    SIDEBAR_SYNC ? ipcRenderer.sendSync('mb-user-store-remove-sync', name) : { ok: false, disabled: true },
  // 自动备份：状态 / 配置 / 选择目录 / 立即备份
  backupStatus: () => ipcRenderer.invoke('mb-backup-status'),
  backupSet: (patch) => ipcRenderer.invoke('mb-backup-set', patch),
  backupChooseDir: () => ipcRenderer.invoke('mb-backup-choose-dir'),
  backupRun: () => ipcRenderer.invoke('mb-backup-run'),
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
  // 旧接口保留为别名（内部已走同一条通用通道）
  openLocalPdf: () => ipcRenderer.invoke('mb-open-local-file'),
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
  pdfIsLocalPdf: (url) => !!pdfFilePathOf(url),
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
  clearSniffedVideos: (webContentsId) => ipcRenderer.invoke('mb-video-sniff-clear', webContentsId),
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
  // 个人知识库：统一检索 TextClips + Annotations，支持标签/个人笔记
  kbList: (params) => ipcRenderer.invoke('mb-kb-list', params),
  kbGet: (id) => ipcRenderer.invoke('mb-kb-get', id),
  kbSetMeta: (payload) => ipcRenderer.invoke('mb-kb-set-meta', payload),
  kbRefresh: () => ipcRenderer.invoke('mb-kb-refresh'),
  kbReveal: () => ipcRenderer.invoke('mb-kb-reveal'),
  kbDelete: (payload) => ipcRenderer.invoke('mb-kb-delete', payload),
  kbExportMarkdown: (payload) => ipcRenderer.invoke('mb-kb-export-markdown', payload),
  kbExportBackup: (payload) => ipcRenderer.invoke('mb-kb-export-backup', payload),
  kbImportBackup: () => ipcRenderer.invoke('mb-kb-import-backup'),
  // 文档标注（高亮/下划线/批注/书签）：按 docKey 分文件存于程序同级 Annotations/
  annoList: (docKey) => ipcRenderer.invoke('mb-anno-list', docKey),
  annoSave: (payload) => ipcRenderer.invoke('mb-anno-save', payload),
  annoDelete: (payload) => ipcRenderer.invoke('mb-anno-delete', payload),
  annoListAll: () => ipcRenderer.invoke('mb-anno-list-all'),
  annoExport: (docKey) => ipcRenderer.invoke('mb-anno-export', docKey),
  annoReveal: () => ipcRenderer.invoke('mb-anno-reveal'),
  // 标注写回副本：把高亮/下划线/批注/书签写进原文档的副本，不覆盖原文件
  annoWriteback: (payload) => ipcRenderer.invoke('mb-anno-writeback', payload),
  annoRevealFile: (filePath) => ipcRenderer.invoke('mb-anno-reveal-file', filePath),
  // 阅读进度与续读：按 docKey 存于程序同级 ReadingProgress/
  progressGet: (docKey) => ipcRenderer.invoke('mb-progress-get', docKey),
  progressSave: (payload) => ipcRenderer.invoke('mb-progress-save', payload),
  progressClear: (docKey) => ipcRenderer.invoke('mb-progress-clear', docKey),
  progressList: () => ipcRenderer.invoke('mb-progress-list'),
  // PDF 阅读器的当前页码（主进程用 pdf-text.js 探测，guest 侧读不到时兜底）
  progressPdfState: (payload) => ipcRenderer.invoke('mb-progress-pdf-state', payload),
  // 全文视野：后台分块索引，供「总结这本书 / 第几章讲什么」检索。均为只读。
  bookIndexStatus: (payload) => ipcRenderer.invoke('mb-book-index-status', payload),
  bookIndexEnsure: (payload) => ipcRenderer.invoke('mb-book-index-ensure', payload),
  bookIndexSearch: (payload) => ipcRenderer.invoke('mb-book-index-search', payload),
  bookIndexReadPages: (payload) => ipcRenderer.invoke('mb-book-index-read-pages', payload),
  bookIndexOutline: (docKey) => ipcRenderer.invoke('mb-book-index-outline', docKey),
  bookIndexClear: (docKey) => ipcRenderer.invoke('mb-book-index-clear', docKey),
  // 摘要缓存：分块摘要 + 整书概览，命中缓存零模型成本
  bookSummaryStatus: (payload) => ipcRenderer.invoke('mb-book-summary-status', payload),
  bookSummaryBuild: (payload) => ipcRenderer.invoke('mb-book-summary-build', payload),
  bookSummaryEnsure: (payload) => ipcRenderer.invoke('mb-book-summary-ensure', payload),
  bookSummaryDigest: (docKey) => ipcRenderer.invoke('mb-book-summary-digest', docKey),
  bookSummaryBlocks: (payload) => ipcRenderer.invoke('mb-book-summary-blocks', payload),
  bookSummaryClear: (docKey) => ipcRenderer.invoke('mb-book-summary-clear', docKey),
  // 划词翻译/词典：离线查词 + AI 兜底翻译
  dictLookup: (word) => ipcRenderer.invoke('mb-dict-lookup', word),
  dictStatus: () => ipcRenderer.invoke('mb-dict-status'),
  dictTranslate: (text) => ipcRenderer.invoke('mb-dict-translate', text),
  // 单词本：收藏单词（含在正文中的位置锚点）、列出、删除、打开目录
  wordbookAdd: (payload) => ipcRenderer.invoke('mb-wordbook-add', payload),
  wordbookList: () => ipcRenderer.invoke('mb-wordbook-list'),
  wordbookDelete: (id) => ipcRenderer.invoke('mb-wordbook-delete', id),
  wordbookReveal: () => ipcRenderer.invoke('mb-wordbook-reveal'),
  // 导出收藏夹：bookmarks = [{title,url}]，主进程弹保存框并写出 Netscape 书签 HTML
  exportBookmarks: (bookmarks) => ipcRenderer.invoke('mb-export-bookmarks', bookmarks),
  // 请求主进程打开一个独立的新窗口；referrer = 来源页（新窗口首个请求要带 Referer）
  createWindow: (url, referrer) => ipcRenderer.send('mb-create-window', { url, referrer: referrer || '' }),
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
  // 隐藏当前窗口（进程与下载继续；重新显示需在 cmd 中运行 show.js 连接本地服务）
  hideWindow: () => ipcRenderer.send('mb-hide-window'),
  // Alt+左键拖动移动窗口：仅在「按下」与「松开」两个时刻通知主进程，
  // 拖动过程中的位置更新由主进程按屏幕坐标自行轮询（见 window-drag.js）。
  windowDragStart: (clientX, clientY) =>
    ipcRenderer.send('mb-window-drag-start', { clientX, clientY }),
  windowDragEnd: () => ipcRenderer.send('mb-window-drag-end'),

  // 智能体（侧边栏）：配置只回脱敏视图，密钥明文不进渲染进程。
  agentConfigGet: () => ipcRenderer.invoke('mb-agent-config-get'),
  agentConfigSet: (patch) => ipcRenderer.invoke('mb-agent-config-set', patch),
  agentTest: (patch) => ipcRenderer.invoke('mb-agent-test', patch),
  agentRenderMarkdown: (src) => ipcRenderer.invoke('mb-agent-render-markdown', src),
  agentChat: (payload) => ipcRenderer.invoke('mb-agent-chat', payload),
  // 本地文件挂到网页的文件输入框（真正的赋值在主进程用 CDP 完成，见 agent-upload.js）
  agentUploadFile: (payload) => ipcRenderer.invoke('mb-agent-upload-file', payload),
  // 图片进剪贴板并在页面里粘贴一次（绕过不认程序化赋值的上传组件）
  agentPasteImage: (payload) => ipcRenderer.invoke('mb-agent-paste-image', payload),
  agentStop: (requestId) => ipcRenderer.invoke('mb-agent-stop', requestId),
  agentSessionsList: () => ipcRenderer.invoke('mb-agent-sessions-list'),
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

// guest 坐标换算层：先注入，供标注工具栏/词典卡/右键菜单/点读卡共用。
// 页面被宿主放大（setZoomLevel）后，guest 的 CSS 像素与宿主像素不再 1:1，
// 浮层若直接相加坐标会整体偏到左上角。
(function injectGuestCoords() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-guest-coords-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-guest-coords-script';
      s.src = 'guest-coords.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 本地文档 UI 判定层：先注入，供标注/索引/摘要/词典/进度共用。
// 只有当前激活标签是本地文档时，这些伴读按钮和卡片才显示。
(function injectLocalDocUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-local-doc-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-local-doc-ui-script';
      s.src = 'local-doc-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 文档标注 UI 由独立脚本注入宿主页面。
// 之所以不在 index.html 里加 <script>：工作树里该文件有他人进行中的改动，
// 聚在 preload 里可以做到零侵入；script 元素由 preload 插入后在主世界执行，
// 通过 contextBridge 暴露的 electronAPI 访问标注 IPC。
(function injectAnnotationsUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-annotations-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-annotations-ui-script';
      s.src = 'annotations-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 阅读进度 UI 同样独立注入：不改 index.html / styles.css / renderer.js，
// 避免与工作树里他人进行中的改动冲突。
(function injectReadingProgressUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-reading-progress-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-reading-progress-ui-script';
      s.src = 'reading-progress-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 全文索引状态 UI 独立注入：打开本地 PDF 时显示后台索引的构建进度与就绪状态。
(function injectBookIndexUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-book-index-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-book-index-ui-script';
      s.src = 'book-index-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 摘要状态 UI 独立注入：打开本地 PDF 时显示后台摘要的构建进度与缓存就绪状态。
(function injectBookSummaryUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-book-summary-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-book-summary-ui-script';
      s.src = 'book-summary-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 划词翻译 UI 独立注入：选中文字时弹词典卡片，不改任何他人 WIP 文件。
(function injectDictionaryUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-dictionary-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-dictionary-ui-script';
      s.src = 'dictionary-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 点读 UI 独立注入：工具栏「点读」开关 + 单击单词查词并朗读，不改任何他人 WIP 文件。
// 注入顺序在词典 UI 之后 —— 点读复用同一张词典卡片。
(function injectPointReadUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-point-read-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-point-read-ui-script';
      s.src = 'point-read-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 会话-文档归属 UI 独立注入：给历史会话补「某书笔记」徽标，不改 agent-panel.js。
(function injectSessionDocUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-session-doc-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-session-doc-ui-script';
      s.src = 'session-doc-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 个人知识库 UI 独立注入：工具栏入口 + 检索/标签/笔记面板，不改 index.html / styles.css / renderer.js。
(function injectKnowledgeBaseUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-knowledge-base-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-knowledge-base-ui-script';
      s.src = 'knowledge-base-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 单词本 UI 独立注入：工具栏入口 + 收藏单词列表/定位面板，不改 index.html / styles.css / renderer.js。
(function injectWordbookUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-wordbook-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-wordbook-ui-script';
      s.src = 'wordbook-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 单词本悬浮释义 UI 独立注入：工具栏「悬浮释义」开关 —— 本地文档里收藏的单词
// 在原文对应词附近悬浮显示音标与释义，不改 index.html / styles.css / renderer.js。
// 注入顺序在单词本 UI 之后 —— 两者共用同一份单词本数据（electronAPI.wordbookList）。
(function injectWordbookFloatUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-wordbook-float-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-wordbook-float-ui-script';
      s.src = 'wordbook-float-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();

// 执行产物面板独立注入：在智能体侧边栏内、对话右侧加一栏产物列表/预览，不改 agent-panel.js / styles.css。
(function injectAgentArtifactsUI() {
  try {
    const add = () => {
      if (!document || document.getElementById('mb-agent-artifacts-ui-script')) return;
      const s = document.createElement('script');
      s.id = 'mb-agent-artifacts-ui-script';
      s.src = 'agent-artifacts-ui.js';
      s.async = false;
      (document.body || document.documentElement).appendChild(s);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', add, { once: true });
    } else {
      add();
    }
  } catch (_) { /* 注入失败不影响浏览器主流程 */ }
})();
