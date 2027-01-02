'use strict';

// 终端输出必须先于一切加载：下面的 ELECTRON_RUN_AS_NODE 自愈分支在
// require('electron') 之前就会用到 writeErrLine。若留到第 111 行才声明，
// 该 catch 会在 const 暂时性死区里访问它，异常处理自身抛 ReferenceError。
const { writeLine, writeErrLine } = require('./console-encoding');

/**
 * ---------- 崩溃诊断 ----------
 *
 * 打包版是 GUI 程序：未捕获的异常只会弹一个原生 Error 对话框，
 * stderr / stdout 都看不到（也没有终端可看），
 * 于是「双击后窗口一闪就没了」这类问题**完全无从排查**。
 *
 * 逻辑已抽到 crash-guard.js（可单测）：把未捕获异常与未处理的 Promise
 * 拒绝写进 %TEMP%\minibrowser-start-error.log。其中 Electron 内部的
 * 「Render frame was disposed before WebFrameMain could be accessed」
 * 是良性竞态，只记录不退出 —— 否则首次点微博「登录/注册」会闪退。
 */
require('./crash-guard').installCrashLogging();

/**
 * ---------- 环境自愈：ELECTRON_RUN_AS_NODE ----------
 *
 * 某些开发环境（嵌在别的 Electron 应用里跑、被 IDE/CI 包装过的终端）
 * 会在环境里注入 ELECTRON_RUN_AS_NODE=1。这个变量让 electron.exe
 * **以纯 Node 的方式运行**：不创建窗口，且 require('electron') 返回的
 * 是普通 Node 模块 —— app / ipcMain / BrowserWindow 全是 undefined，
 * 于是 main.js 直接抛 "Cannot read properties of undefined (reading 'whenReady')"，
 * 表现为「跑起来不像个应用」。
 *
 * 注意：必须在 require('electron') **之前**判断 —— 一旦 require 了，
 * 再去判断就晚了（electron 模块已被加载，且是残缺的 Node 版本）。
 * 这里用 process.env 提前判断，并用动态 require 避开顶层解构。
 */
if (process.env.ELECTRON_RUN_AS_NODE === '1') {
  // 【打包后不能自动重启】
  // 打包产物里应用代码在 app.asar 内，__dirname 指向 asar 内部路径，
  // 拿它当「应用路径」重新拉起是错的（会启动出一个空白实例）。
  // 而且打包后的 exe 是给最终用户用的，不该在用户眼前弹控制台报错。
  // 所以：仅在**开发模式**（未打包）下自愈重启；
  // 打包后遇到该变量直接退出，并在临时目录留下说明。
  const isPackaged = __dirname.indexOf('app.asar') >= 0;

  if (isPackaged) {
    try {
      require('node:fs').appendFileSync(
        require('node:path').join(require('node:os').tmpdir(), 'minibrowser-start-error.log'),
        '[MiniBrowser] 检测到 ELECTRON_RUN_AS_NODE=1，已退出。' +
          '该环境变量会让 Electron 以纯 Node 模式运行，无法创建窗口。\r\n'
      );
    } catch (_) {
      /* ignore */
    }
    process.exit(1);
  }

  // 开发模式：清理环境变量并重新拉起真正的 Electron 进程。
  // 用 spawn 而非 execFileSync：前者不阻塞，且能让新进程脱离当前终端。
  const { spawn } = require('node:child_process');
  const { execPath } = process;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // 透传用户参数（如 electron . https://example.com）：否则自愈重启后
  // 打开的会是默认首页，指定 URL / 开关全部丢失。过滤掉应用目录本身避免重复。
  const extraArgs = process.argv.slice(2).filter((a) => a && a !== __dirname && a !== '.');
  try {
    const child = spawn(execPath, [__dirname, ...extraArgs], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env,
    });
    child.unref();
    // 不再往下走：当前进程以纯 Node 模式运行，留着也没用
    process.exit(0);
  } catch (e) {
    // 拉起失败时只能提示（此时已无 Electron API 可用）
    writeErrLine('[main] 清除 ELECTRON_RUN_AS_NODE 后重新启动失败：', e && e.message);
    process.exit(1);
  }
}

// 到这里才安全地 require electron
const { app, BrowserWindow, webContents, ipcMain, dialog, protocol, session, clipboard, Notification } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const localFile = require('./local-file');
const contentProtocol = require('./content-protocol');

// Electron 没有 skipTaskbar 状态的 getter（BrowserWindow 只有 setSkipTaskbar，
// isSkipTaskbar 不存在）；show-server 的 status 要报告「窗口是否被隐藏功能
// 摘掉了任务栏入口」，只能自行跟踪。三个 setSkipTaskbar 调用点同步维护。
const skipTaskbarWins = new Set();

// mb-view:// 必须在 app ready 之前声明为 standard scheme，
// 否则 Markdown 里的相对图片 URL 无法正确解析。
contentProtocol.registerPrivileges(protocol);

/**
 * ---------- 应用身份：任务栏名称 / 图标 ----------
 *
 * 不设置 AppUserModelID 时，Windows 把窗口归到系统默认的 Electron 组：
 * 任务栏右键菜单显示「Electron」并配 Electron 原生图标，
 * 即使 exe 已被 rcedit 注入图标/版本信息也一样（显示名取自 AppUserModelID）。
 * 必须在 app ready 之前调用，否则任务栏分组已定型。
 *
 * 窗口图标单独指定：exe 图标只影响「任务栏按钮」，
 * Alt+Tab / 任务视图 / 窗口本身还要靠 BrowserWindow 的 icon。
 * 打包版图标随 extraResources 放到 resources/icon.ico（asar 内路径不能
 * 直接喂给 nativeImage），开发版直接用 build/icon.ico。
 */
const APP_USER_MODEL_ID = 'com.minibrowser.app';
app.setName('MiniBrowser');
if (app.setAppUserModelId) app.setAppUserModelId(APP_USER_MODEL_ID);
const APP_ICON = app.isPackaged
  ? path.join(process.resourcesPath, 'icon.ico')
  : path.join(__dirname, 'build', 'icon.ico');

/**
 * 恢复被「隐藏窗口」藏起来的窗口：撤掉任务栏跳过、还原最小化、显示并聚焦。
 * show-server 的 show 命令、second-instance 与隐藏提示通知的点击共用这一处 ——
 * 只 show() 不恢复任务栏入口的话，用户依然找不到窗口。
 */
function restoreHiddenWindow(w) {
  if (!w || w.isDestroyed()) return;
  try {
    w.setSkipTaskbar(false);
    skipTaskbarWins.delete(w.id);
    if (w.isMinimized()) w.restore();
    if (!w.isVisible()) w.show();
    w.focus();
  } catch (_) {
    /* ignore */
  }
}

/**
 * 「隐藏窗口」之后的恢复提示。
 *
 * 隐藏时任务栏入口也被摘掉（setSkipTaskbar(true) + hide()），窗口瞬间消失，
 * 用户很容易以为程序已退出、不知道还能怎么找回。隐藏后发一条系统通知：
 * 写明两种恢复方式（再次启动 MiniBrowser / 命令行运行 node show.js），
 * 点击通知直接恢复窗口。系统不支持通知时退回控制台日志。
 */
let hideHintNote = null;
function showHideHint(win) {
  try {
    if (!Notification.isSupported()) {
      writeLine('[main] 窗口已隐藏；再次启动 MiniBrowser 或运行 node show.js 可恢复');
      return;
    }
    if (hideHintNote) {
      try { hideHintNote.close(); } catch (_) { /* ignore */ }
      hideHintNote = null;
    }
    const note = new Notification({
      title: 'MiniBrowser 已隐藏',
      body: '再次启动 MiniBrowser，或在命令行运行 node show.js 可恢复窗口。点击本通知可直接恢复。',
      icon: APP_ICON,
      silent: true
    });
    hideHintNote = note;
    note.on('click', () => restoreHiddenWindow(win));
    note.on('close', () => { if (hideHintNote === note) hideHintNote = null; });
    note.show();
    writeLine('[main] 窗口已隐藏；已发出恢复提示（再次启动 MiniBrowser 或运行 node show.js 可恢复）');
  } catch (e) {
    writeLine('[main] 隐藏窗口提示通知发送失败：' + ((e && e.message) || String(e)));
  }
}

const net = require('node:net');
const { setupDownloads } = require('./downloads');
const { setupSettingsIpc } = require('./settings-store');
const { setupUserStoreIpc } = require('./user-store');
const { setupAutoBackup } = require('./auto-backup');
const { setupWebdavSync } = require('./webdav-sync');
const { setupVideoDownloads } = require('./video-download');
const { setupVideoSniff } = require('./video-sniff');
const { setupSavePage } = require('./save-page');
const { setupSavedPages, applySavedPagePolicy } = require('./saved-pages');
const { setupDocLibrary } = require('./doc-library');
const { setupPdfSpeakIpc } = require('./pdf-speak-main');
const { setupTextClips } = require('./text-clips');
const { setupNotes } = require('./notes');
const { setupWordbook } = require('./wordbook');
const { buildNetscapeBookmarks } = require('./bookmarks-io');
const { setupWindowDrag } = require('./window-drag');
const { setupWindowMaximize, toggle: toggleWindowMaximize } = require('./window-maximize');
const { setupSidebarCover } = require('./sidebar-cover');
const { setupWebDark } = require('./web-dark');
const { setupAgent } = require('./agent-core');
// 语音识别（麦克风输入）：配置 / 转写都在主进程，渲染层只做采集。
const { setupAsr, setupAsrPermission } = require('./asr-core');
const { setupPagePrint } = require('./page-print');
const { setupAdblock, attachSession: attachAdblockSession } = require('./adblock');
const { setupReadingList } = require('./reading-list');
const { setupPasswordStore } = require('./password-store');
const { setupUserscript } = require('./userscript');
const { setupVideoExtra } = require('./video-extra');
const { setupPageTranslate } = require('./page-translate');
const PAGE_SUMMARY = require('./page-summary-cache');

// 无痕窗口用的内存分区：不带 persist: 前缀 => 不落盘，关闭即销毁。
// 渲染层通过 preload 的 isIncognito() 给 <webview> 设同名 partition。
const INCOGNITO_PARTITION = 'mb-incognito';

/**
 * 整页摘要缓存的落盘目录：userData/PageSummary（按 URL 哈希分文件，属于可重建数据，
 * 不进入自动备份与 WebDAV 同步）。MB_PAGE_SUMMARY_DIR 环境变量可覆盖（诊断/测试用）。
 */
function pageSummaryDir() {
  if (process.env.MB_PAGE_SUMMARY_DIR) return path.resolve(process.env.MB_PAGE_SUMMARY_DIR);
  return path.join(app.getPath('userData'), 'PageSummary');
}

/**
 * ---------- 独立的用户数据目录 ----------
 *
 * 开发模式与打包版若共用同一个 userData 目录会互相踩：
 * 开发模式的 Electron 默认用 %APPDATA%\Electron，打包版用 %APPDATA%\<产品名>；
 * 但只要产品名撞上（或开发者手工指定过路径），两边就会抢同一份
 * Chromium 缓存，表现为打包版启动时报
 *   "Unable to move the cache: 拒绝访问 (0x5)" / "Unable to create cache"，
 * 窗口起不来。
 *
 * 这里给打包版指定一个专属目录名，与开发模式彻底隔离。
 * 必须在 app ready 之前设置（setPath 对 userData 生效需早于 ready）。
 *
 * MB_USER_DATA_DIR 环境变量可覆盖该路径：单实例锁是**依赖 userData 路径**的，
 * 所以想同时跑第二个实例（例如自动化诊断脚本，而用户的应用还开着）时，
 * 指定一个不同的目录就能绕开锁，互不干扰。
 */
const USER_DATA_DIR = process.env.MB_USER_DATA_DIR
  ? path.resolve(process.env.MB_USER_DATA_DIR)
  : path.join(app.getPath('appData'), 'MiniBrowser');
app.setPath('userData', USER_DATA_DIR);

/**
 * 窗口关闭前先让渲染层把当前本地文档的阅读位置落盘，再真正关闭。
 *
 * 滚动进度上报有 600ms 防抖、PDF 页码 3 秒轮询一次，用户读完立刻退出时
 * 最后一次位置可能还没写到 ReadingProgress/。这里阻止首次 close，
 * 调用 window.mbReadingProgress.flushForExit()（同步查询 guest 当前滚动位置 /
 * 阅读器页码后 await 保存），完成或超时后再关窗口。
 */
function attachCloseFlush(win) {
  // idle：尚未关闭；flushing：阻止关闭并等待渲染层落盘；closing：落盘结束，放行关闭
  let state = 'idle';
  win.on('close', (event) => {
    if (state === 'closing') return;
    const wc = win.webContents;
    if (!wc || wc.isDestroyed()) return;
    event.preventDefault();
    if (state === 'flushing') return; // 保存期间重复点关闭，继续等待本次保存
    state = 'flushing';
    let finished = false;
    let timer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      state = 'closing';
      try {
        if (!win.isDestroyed()) win.close();
      } catch (_) { /* ignore */ }
    };
    // 兜底超时：渲染层异常/guest 无响应时也要能正常退出。
    timer = setTimeout(finish, 1800);
    try {
      const p = wc.executeJavaScript(
        "(function(){try{var m=window.mbReadingProgress;" +
        "if(!m||typeof m.flushForExit!=='function')return null;" +
        "return m.flushForExit();}catch(e){return null;}})()"
      );
      Promise.resolve(p).catch(() => null).then(finish, finish);
    } catch (_) {
      finish();
    }
  });
}

/**
 * 创建主窗口。
 * 安全配置：关闭 nodeIntegration、开启 contextIsolation，
 * 仅通过 preload 暴露受限的 electronAPI 给渲染进程。
 * @param {boolean} offscreen 是否以离屏渲染模式创建（用于无显示器环境截图）
 */
function createWindow(offscreen) {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 320,
    minHeight: 240,
    show: !offscreen,
    icon: APP_ICON, // 任务栏/Alt+Tab 显示应用图标，而非 Electron 默认图标
    // transparent:true 让窗口本身支持透明合成（透明模式下桌面可透出）。
    // 注意：开启 transparent 时必须把 backgroundColor 设为透明色，否则整窗仍不透明。
    // 普通模式下各部件（工具栏/网页）自带不透明背景，外观不变，仅“透明模式”才会真正透出桌面。
    transparent: true,
    backgroundColor: '#00000000',
    frame: false, // 无边框：去掉系统原生标题栏，无框模式下网页可铺满整窗
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true, // 允许在渲染进程中使用 <webview> 标签
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 侧边栏切换时主窗口会被遮罩窗口暂时盖住（处于 occluded 状态），
      // 关闭后台节流保证渲染层仍能及时绘制新布局，避免遮罩撤掉后仍是旧帧。
      backgroundThrottling: false,
      // 告知 preload：主进程已注册侧边栏同步调整窗口的 IPC，可走 sendSync 路径
      additionalArguments: ['--mb-sidebar-sync'],
      offscreen: !!offscreen
    }
  });

  win.loadFile(path.join(__dirname, 'index.html'));
  attachCloseFlush(win);
  // 夜间模式诊断：渲染层 [night] 前缀的 console 消息写入 web-dark-trace.log
  require('./web-dark').setupNightConsoleBridge(win);

  // 置顶状态变化时通知渲染层：用户可能从系统窗口菜单改过置顶状态，
  // 工具栏上的图钉按钮需要跟着变。
  win.on('always-on-top-changed', (_e, isOnTop) => {
    if (!win.webContents || win.webContents.isDestroyed()) return;
    win.webContents.send('mb-pinned-changed', !!isOnTop);
  });

  // 报告窗口已创建及其位置。
  // 【为什么要有这一行】
  // 「npm start 之后看不到窗口」是最常见的困惑：可能是窗口被隐藏了、
  // 可能跑到屏幕外了、也可能压根没创建出来。
  // 把实际 bounds 打出来，用户一眼就能判断是哪一种 ——
  // 而不是对着黑屏猜。
  try {
    const b = win.getBounds();
    writeLine('[main] 窗口已创建: ' + b.width + 'x' + b.height +
      ' @ (' + b.x + ',' + b.y + ')' +
      (win.isVisible() ? '' : '  [注意：当前不可见]'));
  } catch (_) {
    /* ignore */
  }

  const args = parseLaunchArgs();
  if (args.autoDemo || args.captureOut) {
    runDemoSequence(win, args.captureOut);
  }
  return win;
}

function parseLaunchArgs() {
  // 优先读取环境变量（避免 Windows/Electron CLI 对 -- 参数解析不一致）
  const autoDemo = process.env.AUTO_DEMO === '1' || process.argv.includes('--auto-demo');
  const captureOut = process.env.CAPTURE_OUT || '';
  return { autoDemo, captureOut };
}

async function captureActiveWebview(win, outPath) {
  const wcs = webContents.getAllWebContents().filter((wc) => wc.getType() === 'webview');
  if (!wcs.length) {
    console.log('[capture] no webview');
    return;
  }
  const wc = wcs[wcs.length - 1];

  // 无显示器环境下 <webview> 的 capturePage() 通常是全黑的，因此同时尝试
  // printToPDF()（基于页面 DOM，不依赖 GPU/显示输出）保存为 PDF。
  try {
    const pdf = await wc.printToPDF({ printBackground: true, preferCSSPageSize: true });
    const pdfPath = outPath.replace(/\.png$/i, '.pdf');
    fs.writeFileSync(pdfPath, pdf);
    console.log('[capture] saved pdf', pdfPath, pdf.length);
  } catch (e) {
    console.log('[capture] printToPDF failed:', e && e.message);
  }

  // 仍然保留 PNG 捕获（正常桌面环境可见）。
  try {
    const img = await wc.capturePage();
    fs.writeFileSync(outPath, img.toPNG());
    const size = img.getSize();
    console.log('[capture] saved png', outPath, size.width + 'x' + size.height);
  } catch (e) {
    console.log('[capture] capturePage failed:', e && e.message);
  }
}

// 诊断辅助：读取当前外壳里的标签数量与各 webview 的 URL
async function tabReport(win) {
  try {
    return await win.webContents.executeJavaScript(
      '(function(){' +
        'var wvs = Array.prototype.slice.call(document.querySelectorAll("webview"));' +
        'return { count: wvs.length, srcs: wvs.map(function(w){ return w.src; }) };' +
        '})()'
    );
  } catch (e) {
    return { count: -1, srcs: [], err: e && e.message };
  }
}

async function runDemoSequence(win, captureOut) {
  await new Promise((r) => setTimeout(r, 3500));

  const before = await tabReport(win);
  console.log('[auto-demo] tabs before =', JSON.stringify(before));

  if (captureOut) {
    await captureActiveWebview(win, captureOut.replace(/\.png$/i, '-before.png'));
  }

  try {
    const res = await win.webContents.executeJavaScript(
      'window.mbAutoDemoClick ? window.mbAutoDemoClick() : "no-fn"'
    );
    console.log('[auto-demo] click result =', res);
  } catch (e) {
    console.log('[auto-demo] err:', e && e.message);
  }

  await new Promise((r) => setTimeout(r, 6000));
  const after = await tabReport(win);
  console.log('[auto-demo] tabs after  =', JSON.stringify(after));
  console.log(
    '[auto-demo] verdict =',
    after.count > before.count
      ? 'NEW_TAB (拦截生效)'
      : JSON.stringify(before.srcs) !== JSON.stringify(after.srcs)
        ? 'NAVIGATE (拦截未生效，原地跳转)'
        : 'NO_OP (点击被吞，无任何反应)'
  );

  if (captureOut) {
    await new Promise((r) => setTimeout(r, 6000));
    await captureActiveWebview(win, captureOut.replace(/\.png$/i, '-after.png'));
    console.log('[capture] all done');
    setTimeout(() => app.quit(), 500);
  }
}

// 本地“显示”服务：仅在 127.0.0.1 监听，接收来自 show.js（cmd 命令行）的指令：
//   show   —— 还原最小化/隐藏的窗口；
//   status —— 报告窗口真实状态；
//   normal —— 关掉透明/无框模式（窗口因全透明而“看不见”时的逃生开关）。
// 端口固定，作为“指定的命令行”所对应的端点。
// show-server 的端口。可用 MB_SHOW_PORT 覆盖 —— 用户的应用正开着时
// （占用默认端口），自动化诊断脚本用另一个端口即可并存，不会刷 EADDRINUSE 噪音。
const SHOW_PORT = (() => {
  const v = parseInt(process.env.MB_SHOW_PORT || '', 10);
  return v > 0 && v < 65536 ? v : 39321;
})();
const SHOW_HOST = '127.0.0.1';
let _showServerStarted = false;

/**
 * 「恢复普通视图」脚本：关掉透明/完全透明/无框，并把状态持久化。
 *
 * 【为什么要从主进程注入】
 * 用户把窗口调成全透明后，界面和右键菜单都看不见，没法从 UI 里退出来。
 * show.js 的 normal 命令走本地服务端口，由主进程在渲染层执行这段脚本，
 * 相当于一个「无论界面是否可见都能用」的逃生开关。
 *
 * 顺序：先用 setTransparentLevel(0) 一次性把透明档位归零
 * （普通透明与完全透明是同一根轴上的两档，分两次关会留下半吊子状态），
 * 最后撤无框模式（旧版「无框模式2」已并入无框模式）。
 */
const RESET_VIEW_JS = `(function () {
  function off(name) {
    try {
      if (typeof window[name] !== 'function') return name + ':missing';
      window[name](false);
      return name + ':ok';
    } catch (e) {
      return name + ':error:' + ((e && e.message) || String(e));
    }
  }
  var results = [
    (function () {
      try {
        if (typeof window.setTransparentLevel !== 'function') return 'setTransparentLevel:missing';
        window.setTransparentLevel(0);
        return 'setTransparentLevel:ok';
      } catch (e) {
        return 'setTransparentLevel:error:' + ((e && e.message) || String(e));
      }
    })(),
    off('applyFullTransparent'),
    off('applyTransparent'),
    off('applyFrameless'),
  ];
  try {
    ['mb_full_transparent', 'mb_transparent', 'mb_full_auto_transparent',
     'mb_frameless']
      .forEach(function (k) { localStorage.setItem(k, '0'); });
    // 旧版独立「无框模式2」遗留的键，一并清掉
    localStorage.removeItem('mb_frameless2');
  } catch (_) { /* 存储不可用时忽略，class 已改，当前窗口可见即可 */ }
  return results.join(',');
})()`;

function setupShowServer() {
  if (_showServerStarted) return;
  _showServerStarted = true;
  const server = net.createServer((socket) => {
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 64) {
        socket.end();
        return;
      }
      const cmd = buf.trim();
      if (cmd === 'show') {
        // 把所有窗口显示出来：取消任务栏跳过 + 还原最小化 + 显示 + 聚焦
        BrowserWindow.getAllWindows().filter((w) => !w.__mbSidebarCover).forEach(restoreHiddenWindow);
        socket.write('ok\n');
      } else if (cmd === 'normal' || cmd === 'reset') {
        // 恢复普通视图：关闭透明/无框等「让窗口看不见」的模式。
        // executeJavaScript 是异步的，这里自己负责回复与关闭 socket（不走末尾的 socket.end）。
        const wins = BrowserWindow.getAllWindows().filter((w) => !w.__mbSidebarCover);
        let pending = wins.length;
        let okCount = 0;
        let detail = '';
        let replied = false;
        let timer = null;
        const finish = (ok) => {
          if (replied) return;
          replied = true;
          if (timer) clearTimeout(timer);
          writeLine('[show-server] 恢复普通视图：' + okCount + '/' + wins.length +
            ' 个窗口成功' + (detail ? '（' + detail + '）' : ''));
          socket.write(ok ? 'ok\n' : 'err\n');
          socket.end();
        };
        if (!pending) {
          finish(false);
          return;
        }
        // 页面同步死循环或 webContents 尚未加载完时，executeJavaScript 可能永不 settle。
        // 这个命令本身就是「界面看不见时的逃生开关」，绝不能把自己挂死：超时按失败回复。
        timer = setTimeout(() => {
          detail += 'timeout;';
          finish(false);
        }, 5000);
        wins.forEach((w) => {
          Promise.resolve()
            .then(() => w.webContents.executeJavaScript(RESET_VIEW_JS))
            .then((r) => {
              okCount++;
              detail += String(r || '') + ';';
            })
            .catch((e) => {
              detail += 'error:' + ((e && e.message) || String(e)) + ';';
            })
            .then(() => {
              if (--pending > 0 || replied) return;
              finish(okCount > 0);
            });
        });
        return;
      } else if (cmd === 'status') {
        // 报告所有窗口的实际状态。
        //
        // 【为什么需要】
        // 「任务栏有图标、点开却看不到界面」这类问题，光看进程活着没用 ——
        // 窗口可能是隐藏的、被最小化的、跑到屏幕外、或者尺寸异常。
        // 把 visible / minimized / bounds 原样报出来，才能判断是哪一种。
        const wins = BrowserWindow.getAllWindows().filter((w) => !w.__mbSidebarCover).map((w) => {
          let b = null;
          try {
            b = w.getBounds();
          } catch (_) {
            /* ignore */
          }
          return {
            visible: w.isVisible(),
            minimized: w.isMinimized(),
            focused: w.isFocused(),
            // BrowserWindow 没有 isSkipTaskbar getter（旧代码调它必抛、恒为 null）；
            // 用三个 setSkipTaskbar 调用点自行维护的跟踪表如实上报。
            skipTaskbar: skipTaskbarWins.has(w.id),
            bounds: b,
          };
        });
        socket.write(JSON.stringify({
          ok: true,
          windowCount: wins.length,
          windows: wins,
          displays: require('electron').screen.getAllDisplays().map((d) => ({
            bounds: d.bounds,
            workArea: d.workArea,
            scaleFactor: d.scaleFactor,
          })),
        }) + '\n');
      } else {
        socket.write('err\n');
      }
      socket.end();
    });
    socket.on('error', () => socket.destroy());
  });
  server.on('error', (e) => {
    // 端口被占用（例如多个实例）/ 权限不足：打印告警但不阻断主流程。
    // 打包版是 GUI 程序，stderr 往往看不到 —— 所以**同时写进日志文件**，
    // 否则「窗口起不来但没有任何提示」这类问题完全无从排查。
    const msg = e && e.message ? e.message : String(e);
    writeErrLine('[show-server] 启动失败：', msg);
    try {
      const fs2 = require('node:fs');
      const os2 = require('node:os');
      fs2.appendFileSync(
        require('node:path').join(os2.tmpdir(), 'minibrowser-start-error.log'),
        '[show-server] 启动失败（端口 ' + SHOW_PORT + '）：' + msg + '\r\n'
      );
    } catch (_) {
      /* ignore */
    }
  });
  server.listen(SHOW_PORT, SHOW_HOST, () => {
    writeLine('[show-server] 已启动，监听 ' + SHOW_HOST + ':' + SHOW_PORT +
      '（用时运行 show.js 恢复窗口）');
  });
}

/**
 * ---------- 单实例锁 ----------
 *
 * 正常桌面应用的必备行为：重复双击图标时应该**聚焦已有窗口**，
 * 而不是开出第二个实例。两个实例会互相抢端口（show-server 的 39321）
 * 与 Chromium 缓存目录，表现为「第二个窗口起不来 / 报缓存访问被拒」。
 *
 * 注意：单实例锁依赖 userData 路径，故必须放在 setPath('userData') 之后。
 */
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  // 已有实例在跑，本进程直接退出。
  // 用 process.exit 而不是 app.quit()：app.quit() 只是发起退出请求，
  // 下面的同步代码仍会继续执行（创建窗口、起端口服务），导致
  // 第二个实例照样抢端口与缓存。这里直接结束进程最干脆。
  //
  // 【为什么要打印这一行】
  // 静默 exit(0) 会让「npm start」看起来像「什么都没发生」——
  // 用户完全无从判断是已有实例在跑、还是启动失败了。
  // 已有实例会收到 second-instance 事件并把窗口显示/聚焦出来，
  // 所以这里明确告诉用户「发生了什么、接下来该看哪里」。
  writeLine('[main] 已有实例在运行，本次启动退出；' +
    '已请求已有实例显示窗口（若窗口仍不可见，可运行 node show.js 强制唤起）');
  process.exit(0);
} else {
  app.on('second-instance', () => {
    // 第二次启动：把已有窗口全部显示出来并聚焦
    // （含被「隐藏窗口」摘掉任务栏入口的情况，restoreHiddenWindow 会一并恢复）
    let shown = 0;
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.__mbSidebarCover) continue;
      restoreHiddenWindow(w);
      shown++;
    }
    if (shown) {
      writeLine('[main] 已有实例已显示窗口');
    } else {
      // macOS 关掉唯一窗口后进程仍在后台：此时再启动走的是 second-instance，
      // 没有任何窗口可显示。与 activate 分支保持一致，重建一个窗口。
      writeLine('[main] 已有实例无窗口，正在创建新窗口');
      createWindow(false);
    }
  });
}

app.whenReady().then(() => {
  // 内容转换通道：mb-view:// 提供 Markdown 等格式的渲染（相对资源读兄弟文件）。
  contentProtocol.registerHandler(protocol);
  setupDownloads();
  // 网页夜间模式：主进程 CDP 桥（对 guest 下发 Emulation.setAutoDarkModeOverride）
  setupWebDark();
  setupSettingsIpc();
  setupUserStoreIpc();
  setupAutoBackup();
  setupWebdavSync();
  setupVideoDownloads();
  // 网络层媒体嗅探：补齐 DOM 扫描抓不到的源（跨域 iframe / DASH / 无扩展名 / 分离音轨）
  setupVideoSniff();
  // 视频下载兜底：无 DRM 捕获原始分片 / 有 DRM 区域录屏
  require('./video-fallback').setupVideoFallback();
  setupSavePage();
  setupSavedPages();
  setupDocLibrary();
  // PDF 朗读的宿主 OCR 兜底：扫描件页无文本层时由 vendor 阅读器经
  // speak_ocr 工具栏命令中继过来，这里调 pdf-text.ocrPageText 出文本。
  setupPdfSpeakIpc();
  setupTextClips();
  setupNotes();
  setupWordbook();
  // 侧边栏智能体：配置 / 会话 / 流式模型 / 工具白名单（纯逻辑在 agent-protocol.js）
  setupAgent();
  // 任务产物抽屉：从会话的工具结果里索引生成文件，供侧边栏内层面板查看
  require('./agent-artifacts').setupAgentArtifacts();
  // 语音识别：独立配置与转写通道（纯逻辑在 asr-protocol.js）
  setupAsr();
  // 麦克风权限：只给主窗口开「媒体采集」，访客页面一律拒绝（实现在 asr-core.js）。
  try { setupAsrPermission(); } catch (_) { /* 权限处理失败不影响其它功能 */ }
  // Alt+左键拖动移动窗口（无边框窗口没有系统标题栏时的替代拖动方式）
  setupWindowDrag();
  // 无边框窗口的「最大化」：显式铺到显示器工作区，避免原生 maximize 的隐形边框压住任务栏
  setupWindowMaximize();
  // 新增能力：打印/导出 PDF、稍后读、密码库、用户脚本、字幕与批量下载、整页翻译
  setupPagePrint();
  setupReadingList();
  setupPasswordStore();
  setupUserscript();
  setupVideoExtra();
  setupPageTranslate();

  // 整页摘要：复用智能体的摘要通道（不入会话历史、不带工具）。
  // 结果按「页面 URL + 正文哈希」缓存在 userData/PageSummary：同一页面内容不变时
  // 再次点摘要直接读缓存、不调模型；正文变了缓存视为过期自动重算；force=true 强制重算。
  // 页面正文可能极长，超过上限时截断并如实告知渲染层，不假装读完了全文。
  ipcMain.handle('mb-page-summarize', async (_e, payload) => {
    const p = typeof payload === 'string' ? { text: payload }
      : (payload && typeof payload === 'object' ? payload : {});
    const src = String(p.text || '').trim();
    if (!src) return { ok: false, error: '页面没有可摘要的正文' };
    const url = PAGE_SUMMARY.normalizePageUrl(p.url || '');
    const hash = PAGE_SUMMARY.textHash(src);
    const cacheDir = pageSummaryDir();
    if (url && !p.force) {
      const hit = PAGE_SUMMARY.load(cacheDir, url, hash);
      if (hit.ok && hit.record) {
        return {
          ok: true,
          summary: hit.record.summary,
          truncated: !!hit.record.truncated,
          cached: true,
          updatedAt: hit.record.updatedAt || ''
        };
      }
    }
    const MAX = 12000;
    const clipped = src.length > MAX ? src.slice(0, MAX) + '\n\n（正文过长，已截断）' : src;
    try {
      const out = await require('./agent-core').summarizeBookText(clipped, 'block');
      if (!out) return { ok: false, error: '模型没有返回内容' };
      const truncated = src.length > MAX;
      if (url) {
        // 缓存写入失败不影响本次返回：降级为「本次正常生成、下次仍会重算」。
        try { PAGE_SUMMARY.save(cacheDir, url, { title: p.title, textHash: hash, summary: out, truncated }); } catch (_) { /* ignore */ }
      }
      return { ok: true, summary: out, truncated, cached: false };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  // 打开本地文件：渲染进程没有 dialog 权限，必须由主进程弹文件框。
  // 文件框只列出 Chromium 能内嵌渲染的类型；对话框过滤器只是「显示过滤」，
  // 用户仍可手动输入任意路径，因此这里再按扩展名硬校验一次：
  // 非内嵌类型（Office/电子书/压缩包/表格等）一律拒绝，不交给系统应用。
  // 中文/空格路径交给 pathToFileURL 做百分号编码，避免手工拼接 URL 出错。
  async function openLocalFile(event) {
    const win = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: '打开本地文件',
      properties: ['openFile'],
      filters: localFile.OPEN_FILTERS
    });
    if (canceled || !filePaths || !filePaths.length) return { ok: false, canceled: true };
    const filePath = path.resolve(filePaths[0]);
    try {
      if (!fs.statSync(filePath).isFile()) return { ok: false, error: '所选路径不是文件' };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
    // 路径 → URL 判定在 local-file.js（与智能体 open_file 共用，防两处漂移）。
    const resolved = localFile.resolveLocalPathToTab(filePath);
    if (!resolved.ok) return resolved;
    // resolved 已带 name/filePath/url/kind/converted，这里只补 mode；
    // 不要再引用外部变量——重构时 const name 已删，残留引用会抛 ReferenceError。
    return Object.assign({ ok: true, mode: 'tab' }, resolved);
  }
  // 清除某个站点的登录态（网页端登录的「退出登录」用）。
  // 只允许 http(s) 域名，避免误删本机其它存储。
  ipcMain.handle('mb-clear-site-data', async (_e, rawDomain) => {
    const d = String(rawDomain || '').trim().toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return { ok: false, error: '域名不合法' };
    try {
      const ses = session.defaultSession;
      const cookies = await ses.cookies.get({});
      for (const c of cookies) {
        const cd = String(c.domain || '').replace(/^\./, '');
        if (cd !== d && !cd.endsWith('.' + d)) continue;
        try { await ses.cookies.remove(c.domain, c.path, c.name); } catch (_) { /* 忽略单个失败 */ }
      }
      try {
        await ses.clearStorageData({ origin: 'https://' + d, storages: ['cookies', 'localstorage'] });
      } catch (_) { /* 部分站点没有 localStorage，忽略 */ }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  // 往网页端输入框「真实粘贴」一段文字。
  // 网页版聊天多是 React 受控组件，合成 input 事件常被忽略；
  // 走系统剪贴板 + 真实 Ctrl+V 按键事件（isTrusted=true）才稳。
  // mode='type' 时改走「输入法通道」：真实点击编辑器 → 全选已有内容 → insertText。
  // 它产生 beforeinput(insertText, isTrusted)（Ctrl+V 是 insertFromPaste），
  // beforeinput 驱动的编辑器（千问首页新版）只认这种输入 —— 粘贴与 execCommand
  // 都只改 DOM、不改编辑器模型，发送按钮会一直禁用。
  ipcMain.handle('mb-webview-paste', async (_e, webContentsId, text, mode) => {
    const id = Number(webContentsId) || 0;
    const wc = webContents.fromId(id);
    if (!wc || wc.isDestroyed()) return { ok: false, error: '目标页面不可用' };
    const value = String(text == null ? '' : text);
    if (!value) return { ok: false, error: '内容为空' };
    // 通道意图由渲染层通过 guest 侧标记传进来：preload 的 webviewPaste 桥只转发
    // (webContentsId, text) 两个参数，多余的参数会被丢掉，所以不能在函数签名上传。
    // 渲染层要 type 模式时会先写 window.__mbPasteMode='type'。
    let how = String(mode || '');
    if (!how) {
      try {
        how = String((await wc.executeJavaScript('(window.__mbPasteMode || "paste")', true)) || 'paste');
      } catch (_) { how = 'paste'; }
    }
    try {
      wc.focus();
      // 粘贴前先补一个真实鼠标点击（isTrusted=true）。千问首页的新编辑器实测：
      // 只做 JS focus() 时，Ctrl+V 的文字会进 DOM，但编辑器自己的模型收不到
      // input 事件，发送按钮一直禁用（回车也没人理）。真实点击会走完整的
      // pointer/mouse 流程，编辑器才会建立选区与监听。坐标由 guest 的
      // prepare 模式记在 window.__mbEditorRect。
      try {
        const pt = await wc.executeJavaScript('(window.__mbEditorRect || null)', true);
        if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
          wc.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
          wc.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
      } catch (_) { /* 点不到就照常粘贴 */ }
      if (how === 'type') {
        // 全选编辑器现有内容再提交，避免和粘贴留下的文字叠加；
        // 只在焦点确实在可编辑元素上时才动选区（点击没落进编辑器就什么也不做，
        // insertText 对不可编辑元素同样不生效，不会破坏页面）。
        try {
          await wc.executeJavaScript(
            '(function(){var e=document.activeElement;' +
            'if(!e||!e.isContentEditable)return false;' +
            'var s=getSelection();if(!s)return false;' +
            'var r=document.createRange();r.selectNodeContents(e);' +
            's.removeAllRanges();s.addRange(r);return true;})()', true);
        } catch (_) { /* 忽略 */ }
        await wc.insertText(value);
        return { ok: true, via: 'type' };
      }
      clipboard.writeText(value);
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Control' });
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control'] });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control'] });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
      return { ok: true, via: 'paste' };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  // 往网页端发一个「真实按键」（isTrusted=true）。
  // 合成 KeyboardEvent 很多富文本编辑器不认（千问新版输入区就是），
  // 发送按钮被禁用、合成 Enter 也不生效时，用它补一次真实回车。
  ipcMain.handle('mb-webview-key', async (_e, webContentsId, keyCode) => {
    const id = Number(webContentsId) || 0;
    const wc = webContents.fromId(id);
    if (!wc || wc.isDestroyed()) return { ok: false, error: '目标页面不可用' };
    const code = String(keyCode || 'Return');
    try {
      wc.focus();
      // 只发 keyDown / keyUp：再加 char 会往编辑器里插一个换行。
      wc.sendInputEvent({ type: 'keyDown', keyCode: code });
      wc.sendInputEvent({ type: 'keyUp', keyCode: code });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  // 网页端「真实页面快照」：发送失败时把隐藏页的真实状态落盘到 logs/web-page.log。
  // 没有这份数据就只能靠猜（输入框找错 / 按钮没点中 / hook 没装上 / 回答选择器不匹配）。
  ipcMain.handle('mb-webchat-diagnostic', async (_e, snap) => {
    try {
      const dir = path.join(app.getPath('userData'), 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const body = JSON.stringify(snap == null ? {} : snap, null, 2);
      fs.appendFileSync(path.join(dir, 'web-page.log'),
        '\n---- ' + new Date().toISOString() + ' ----\n' + body + '\n', 'utf8');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  // 网页端「网络层证据」：渲染层的 fetch hook 只能证明「页面调了 fetch」，
  // 分不出请求到底有没有出网、卡在连接还是等响应头。session 层旁路把千问域名的
  // 真实请求按阶段记进 logs/web-net.log（只读，不改任何请求）——
  // 「消息已发出但几分钟零响应」这类问题以这份日志为准。
  // 实现在 web-net-tap.js：可被诊断脚本复用测试，且刻意不占用
  // onBeforeSendHeaders / onHeadersReceived（video-sniff.js 已挂，同事件只留最后一个监听器）。
  // web-net-tap 只提供记录函数，不再自己注册 onBeforeRequest：
  // 该事件被 adblock.js 独占（同一事件只保留最后一个监听器），
  // 由 adblock 在拦截判断前回调这里的 beforeRequest，两边都不丢。
  let netTapBeforeRequest = null;
  try {
    const tap = require('./web-net-tap').installWebNetTap({
      session: session.defaultSession,
      fs, path,
      dir: path.join(app.getPath('userData'), 'logs'),
      registerBeforeRequest: false
    });
    if (tap && typeof tap.beforeRequest === 'function') netTapBeforeRequest = tap.beforeRequest;
  } catch (_) { /* 旁路记录失败不影响主流程 */ }

  try {
    setupAdblock({ session: session.defaultSession, tapBeforeRequest: netTapBeforeRequest });
  } catch (_) { /* 拦截器装不上时保持不拦截 */ }

  ipcMain.handle('mb-open-local-file', openLocalFile);

  // 导出收藏夹：弹出保存对话框，生成 Netscape 书签 HTML 写入磁盘
  ipcMain.handle('mb-export-bookmarks', async (event, bookmarks) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '导出收藏夹',
      defaultPath: 'bookmarks.html',
      filters: [{ name: 'HTML 书签文件', extensions: ['html'] }]
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    try {
      const html = buildNetscapeBookmarks(bookmarks || [], 'MiniBrowser 收藏夹');
      fs.writeFileSync(filePath, html, 'utf-8');
      return { ok: true, path: filePath };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  // 打开「宿主窗口」的开发者工具（区别于 <webview> 网页自己的 DevTools）。
  // 智能体 / 侧边栏的日志（如来源链接提取、链接正文轮询）都输出在宿主渲染进程，
  // 必须开这个才能看到。用 dock（嵌在主窗口内）模式，具体原因见下方 openDevTools 处注释。
  ipcMain.on('mb-open-host-devtools', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !win.webContents || win.webContents.isDestroyed()) return;
    try {
      const wc = win.webContents;
      // 用 dock 模式（嵌在主窗口内），与 <webview> 的 openDevTools() 默认行为一致。
      // 不要用 mode:'detach'/'undocked'：主窗口是 transparent + frameless，
      // 实测这两种模式下 isDevToolsOpened() 会变成 true，但独立 DevTools 窗口
      // 根本不会被创建/显示（getAllWindows 里查不到），用户看到的就是「点了没反应」。
      // dock 模式随主窗口一起显示/置顶，能被可靠看到。
      if (wc.isDevToolsOpened()) wc.closeDevTools();
      wc.openDevTools({ mode: 'bottom' });
    } catch (_) {
      /* 已被打开或环境不支持时忽略 */
    }
  });

  // 无边框窗口的窗口控制：最小化 / 最大化切换 / 关闭（由渲染进程的工具栏按钮或右键菜单触发）
  ipcMain.on('mb-win-control', (event, action) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (action === 'min') win.minimize();
    else if (action === 'max') {
      // 不用原生 maximize：无边框窗口的 maximized 矩形会多出 Chromium 的隐形 resize
      // 边框（实测四边各 8~9px），正好压在系统任务栏上；而最大化状态下 setBounds
      // 又会被 Windows 忽略，事后没法收敛。改成显式铺到工作区，窗口矩形严格等于
      // 工作区，从结构上保证盖不住任务栏。详见 window-maximize.js。
      toggleWindowMaximize(win);
    } else if (action === 'close') win.close();
  });

  // ---------- 侧边栏切换遮罩与窗口同步调整 ----------
  // 遮罩窗口（含透明模式的透明遮罩）与窗口 bounds 调整的具体实现在 sidebar-cover.js。
  const { ensureSidebarCovers } = setupSidebarCover();

  // 「钉在桌面」：窗口置顶但**不抢焦点**。
  //
  // Electron 的 setAlwaysOnTop 文档明确写着「regardless of whether it's
  // focused or not」—— 它只改窗口的 Z 序，不改焦点，
  // 所以用户点图钉之后仍然可以操作下面的窗口，这与 QQ 截图的
  // 「钉在桌面」是同一个语义（区别于「抢焦点置顶」）。
  //
  // level 用 'normal'：置顶窗口排在其他置顶窗口之下，
  // 但仍在普通窗口之上 —— 不会盖住别的应用的置顶弹窗（如系统音量条）。
  ipcMain.handle('mb-pin-window', (event, on) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    const next = typeof on === 'boolean' ? on : !win.isAlwaysOnTop();
    try {
      win.setAlwaysOnTop(next, 'normal');
    } catch (_) {
      /* 某些平台/状态下可能失败，忽略 */
    }
    return win.isAlwaysOnTop();
  });

  // 隐藏窗口：仅从应用内触发（右键菜单「隐藏窗口」）。窗口被隐藏但进程与下载任务继续运行；
  // 重新显示：再次启动 MiniBrowser（second-instance）或运行 show.js（本地服务端口 show 命令），
  // 隐藏后还会弹一条系统通知说明这两种恢复方式，点击通知可直接恢复。
  ipcMain.on('mb-hide-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    const wasVisible = win.isVisible();
    win.setSkipTaskbar(true); // 连任务栏入口也去掉，做到“真正隐藏”
    skipTaskbarWins.add(win.id);
    win.hide();
    // 已经不可见时不重复提示（连续触发 hide 只弹一次通知）
    if (wasVisible) showHideHint(win);
  });

  // 启动本地“显示”服务：监听固定端口，只处理来自本机的 show 指令，用于 cmd 命令行恢复界面。
  setupShowServer();

  const args = parseLaunchArgs();
  const launchWin = createWindow(!!args.captureOut);
  // 预热侧边栏切换用的遮罩窗口（隐藏状态），避免首次点击时现创建窗口造成延迟
  if (!args.captureOut && launchWin) {
    ensureSidebarCovers(launchWin).catch(() => {});
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(false);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 「在新窗口中打开」的目标地址：按 webContents.id 暂存，由新窗口的渲染进程主动来取。
// 不能靠 did-finish-load 时 executeJavaScript 写全局变量：那发生在渲染脚本执行之后，
// 新窗口只会停在默认首页。
const pendingWindowLaunch = new Map(); // webContents.id -> { url, referrer }

ipcMain.handle('mb-take-window-launch', (event) => {
  const rec = pendingWindowLaunch.get(event.sender.id) || null;
  pendingWindowLaunch.delete(event.sender.id);
  return rec;
});

ipcMain.on('mb-create-window', (event, payload) => {
  // 兼容旧调用（直接传 url）与新调用（{ url, referrer }）。
  const url = typeof payload === 'string' ? payload : (payload && payload.url) || '';
  const referrer = typeof payload === 'string' ? '' : (payload && payload.referrer) || '';
  const incognito = !!(payload && payload.incognito);
  if (!url || typeof url !== 'string') return;
  const w = new BrowserWindow({
    width: 1280,
    height: 820,
    icon: APP_ICON, // 与主窗口一致：任务栏显示应用图标
    transparent: true, // 与主窗口保持一致：支持透明模式
    backgroundColor: '#00000000',
    frame: false, // 与主窗口保持一致：无边框
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      additionalArguments: incognito ? ['--mb-sidebar-sync', '--mb-incognito'] : ['--mb-sidebar-sync']
    }
  });
  if (incognito) {
    // 无痕分区同样要装拦截器，否则无痕窗口等于没拦截。
    try { attachAdblockSession(session.fromPartition(INCOGNITO_PARTITION)); } catch (_) { /* ignore */ }
  }
  const wcId = w.webContents.id;
  pendingWindowLaunch.set(wcId, { url, referrer });
  w.webContents.once('destroyed', () => pendingWindowLaunch.delete(wcId));
  w.loadFile(path.join(__dirname, 'index.html'));
  attachCloseFlush(w);
});

/**
 * 安全加固：拦截所有 webview 的创建与窗口弹出，
 * 强制剥离危险的 preload/nodeIntegration，并禁止独立的弹窗窗口。
 */
// 已注册过 mb-view:// 处理器的 PDF 分区名，幂等防重复注册。
const pdfPartitionsWithHandler = new Set();
function ensurePdfPartitionHandler(name) {
  if (!name || pdfPartitionsWithHandler.has(name)) return;
  pdfPartitionsWithHandler.add(name);
  const ses = session.fromPartition(name); // 无 persist: 前缀 = 内存分区，随进程销毁
  contentProtocol.registerHandler(ses.protocol);
}
app.on('web-contents-created', (event, contents) => {
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    // PDF 阅读器标签的独立内存分区（mb-pdf-<tabId>，见 renderer.js createTab）：
    // 该分区此前不存在，必须先给它注册 mb-view:// 协议处理器，webview 才能加载
    // 阅读器页面/PDF 字节/静态资源。attach 发生在导航之前，这里是注册的可靠时机。
    const wpPartition = String(webPreferences.partition || params.partition || '');
    if (/^mb-pdf-/.test(wpPartition)) {
      try { ensurePdfPartitionHandler(wpPartition); } catch (_) { /* 注册失败会在 did-fail-load 体现 */ }
    }
    // 安全加固：强制关闭危险能力。preload 只允许本应用自带的 webview-preload.js，
    // 任何 guest 试图注入的其它 preload（理论上 guest 无法设置本宿主 webview 的属性，
    // 但为稳妥仍做校验）一律剥离，避免任意代码执行。
    const wpPreload = webPreferences.preloadURL || webPreferences.preload || '';
    if (wpPreload && !/webview-preload\.js$/.test(wpPreload)) {
      delete webPreferences.preloadURL;
      delete webPreferences.preload;
    }
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.webSecurity = true;
    // 注意：webview 预加载需要 require 本地纯逻辑模块（video-detect.js），
    // 沙箱下只允许 require('electron')，故这里保持与「主窗口预加载」一致的 sandbox:false。
    // 页面 JS 仍被 contextIsolation 隔离，无法触达预加载。
    webPreferences.sandbox = false;
    webPreferences.allowRunningInsecureContent = false;
    // 存档是静态快照：原站点脚本在 file:// 下会反复重载同一 URL，必须关掉。
    applySavedPagePolicy(webPreferences, params);
  });

  // 页面 window.open() / target="_blank" 弹窗：
  // 不能一律 deny —— 那会让「JS 打开的链接」静默无反应（用户反馈的打不开）。
  // 正确做法：把 http(s) 目标 URL 转发给宿主窗口，由渲染进程在新标签打开后，再 deny 原生窗口。
  contents.setWindowOpenHandler((details) => {
    const url = (details && details.url) || '';
    if (/^https?:/i.test(url)) {
      // 转发给宿主窗口在新标签打开。
      // 注意：微博登录按钮触发 window.open 时，guest 的 frame 往往正在销毁/重建，
      // 此刻读 contents.hostWebContents 或向宿主 send 都可能抛
      // 「Render frame was disposed before WebFrameMain could be accessed」。
      // 弹窗转发是「尽力而为」，失败只影响这一个新标签，绝不能让异常冒泡到
      // 全局处理器（否则用户看到的就是整个程序闪退）。
      try {
        const host = contents.hostWebContents || contents;
        const win = BrowserWindow.fromWebContents(host);
        // 带上来源页：新标签的首个请求需要 Referer（微博图片 CDN 会拦无 Referer 的请求）。
        // details.referrer 已按页面的 referrer policy 计算过；页面声明 no-referrer 时
        // 这里就是空串，不要再拿 guest 当前地址补回去（那等于改写站点隐私策略）。
        const pageUrl = (details && details.referrer && details.referrer.url) || '';
        if (win) win.webContents.send('mb-open-in-tab', { url, referrer: pageUrl });
      } catch (e) {
        require('./crash-guard').dump('popup-forward-skipped',
          (e && e.stack) || String(e));
      }
    }
    return { action: 'deny' };
  });
});
