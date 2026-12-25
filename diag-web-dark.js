'use strict';

/**
 * 诊断：主工具栏「夜间模式」+ 网页夜间化（CDP 原生自动深色）。
 *
 * 覆盖：
 *   A 初始态：按钮存在且未激活；普通网页保持白底；侧栏浅色
 *   B 点击按钮：aria-pressed=true / settings.docDark=true；guest 调试会话已 attach、
 *     宿主截图像素确认页面变深（CDP 自动深色约 rgb(18,18,18)，不同于 CSS 反色的死黑）；
 *     侧栏跟随深色；外壳（标签栏 / 工具栏）也跟随深色（即使系统为浅色）
 *   C 导航后保持：切到第二个白底页面仍为深色
 *   D 新标签继承：开启状态下新建的标签自动变深；切回旧标签同样保持深色
 *   E 再次点击关闭：两个标签都恢复白底，调试会话已 detach；侧栏回浅色；按钮态归零
 *   F 网页标签右键菜单：「进入/退出夜间阅读」可按；全局开关是唯一状态源（无 PDF 局部例外）
 *   G 网页 → 本地纯文本文档导航：撤掉 CDP 覆盖（debugger 不再 attach），改走文档深色
 *   H 目标不存在时 IPC 返回 ok:false（不抛异常，渲染层可据此兜底）
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox diag-web-dark.js
 */

const { app, BrowserWindow, webContents, nativeTheme } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { setupWebDark } = require('./web-dark.js');

const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 独立 userData：诊断会改设置，不能污染真实 profile。
const TMP = path.join(os.tmpdir(), 'mb-diag-webdark-' + process.pid);
app.setPath('userData', path.join(TMP, 'ud'));
fs.mkdirSync(TMP, { recursive: true });

function writePage(name, title) {
  const file = path.join(TMP, name);
  fs.writeFileSync(
    file,
    '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' +
      'html,body{margin:0;height:100%;background:#ffffff;color:#111111}' +
      'h1{font:700 32px Arial,sans-serif;margin:16px}' +
      '</style></head><body><h1>' + title + '</h1></body></html>',
    'utf8'
  );
  return pathToFileURL(file).href;
}
const PAGE1 = writePage('white1.html', 'White Page One');
const PAGE2 = writePage('white2.html', 'White Page Two');
const TXT_PATH = path.join(TMP, 'note.txt');
fs.writeFileSync(TXT_PATH, '第一行 hello world\n第二行 纯文本文档\n', 'utf8');
const TXT_URL = pathToFileURL(TXT_PATH).href;

const PAGE_READY = 'document.readyState === "complete" && !!document.querySelector("h1")';
const TXT_READY = '!!document.querySelector("pre")';

function hostEval(wc, code) {
  return wc.executeJavaScript(code);
}

/** 在活动标签 guest 里执行脚本。 */
function guestEval(wc, code) {
  return wc.executeJavaScript(
    '(function(){var t=activeTab();return t.webview.executeJavaScript(' + JSON.stringify(code) + ');})()'
  );
}

async function waitGuest(wc, code, timeoutMs, label) {
  const t0 = Date.now();
  let lastErr = '';
  while (Date.now() - t0 < (timeoutMs || 20000)) {
    try {
      const v = await guestEval(wc, code);
      if (v) return v;
    } catch (e) {
      lastErr = String((e && e.message) || e);
    }
    await wait(250);
  }
  throw new Error('等待超时：' + label + (lastErr ? '（' + lastErr + '）' : ''));
}

async function navTo(wc, url) {
  await hostEval(wc, '(() => { const t = activeTab(); t.webview.src = ' + JSON.stringify(url) + '; })();');
}

function lum(c) {
  if (!c) return -1;
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** 活动 webview 的 guest webContents id（主进程侧判断 debugger 是否 attach 用）。 */
async function activeGuestWc(wc) {
  const id = await hostEval(wc, `(() => {
    try { const t = activeTab(); return t && t.webview ? t.webview.getWebContentsId() : 0; } catch (_) { return 0; }
  })()`);
  return id ? webContents.fromId(id) : null;
}

async function isDebuggerAttached(wc) {
  const g = await activeGuestWc(wc);
  try { return !!(g && !g.isDestroyed() && g.debugger.isAttached()); } catch (_) { return false; }
}

/**
 * 采样活动标签 guest 自身渲染画面的右下角像素（页面整页纯色底，无文字遮挡）。
 * 直接对 guest webContents 做 capturePage：既含 CDP 自动深色后的最终像素，
 * 又不受宿主窗口合成/缩放影响（背景标签会先 setActiveTab 再采）。
 */
async function sampleActive(wc) {
  const g = await activeGuestWc(wc);
  if (!g || g.isDestroyed()) return null;
  const img = await g.capturePage();
  const buf = img.toBitmap();
  const size = img.getSize();
  if (!size.width || !size.height) return null;
  const x = Math.max(0, size.width - 20);
  const y = Math.max(0, size.height - 20);
  const i = (y * size.width + x) * 4;
  return [buf[i + 2], buf[i + 1], buf[i]];
}

async function waitPixel(wc, wantDark, timeoutMs, label) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < (timeoutMs || 8000)) {
    try {
      last = await sampleActive(wc);
      const l = lum(last);
      if (l >= 0 && (wantDark ? l < 100 : l > 200)) return last;
    } catch (_) { /* 截图瞬时失败，重试 */ }
    await wait(250);
  }
  throw new Error('等待页面像素' + (wantDark ? '变深' : '恢复浅色') + '超时（' + label + '），最后=' + JSON.stringify(last));
}

function sidebarSnap(wc) {
  return hostEval(wc, `JSON.stringify((() => {
    const sb = document.getElementById('sidebar');
    return {
      follow: document.body.classList.contains('sidebar-doc-dark'),
      bg: sb ? getComputedStyle(sb).backgroundColor : ''
    };
  })())`).then((s) => JSON.parse(s));
}

function chromeSnap(wc) {
  return hostEval(wc, `JSON.stringify((() => {
    const tb = document.querySelector('.toolbar');
    const tbar = document.querySelector('.tab-bar');
    const sel = document.getElementById('set-theme');
    return {
      theme: document.documentElement.dataset.theme,
      toolbarBg: tb ? getComputedStyle(tb).backgroundColor : '',
      tabbarBg: tbar ? getComputedStyle(tbar).backgroundColor : '',
      hasThemeSelect: !!sel
    };
  })())`).then((s) => JSON.parse(s));
}

const CHROME_LIGHT_TOOLBAR = 'rgb(241, 244, 248)';
const CHROME_LIGHT_TABBAR = 'rgb(232, 237, 243)';
const CHROME_DARK_TOOLBAR = 'rgb(18, 21, 26)';
const CHROME_DARK_TABBAR = 'rgb(26, 29, 33)';

function menuSnapshot(wc) {
  return hostEval(wc, `
    (() => {
      showPageContextMenu(0, 0);
      const list = document.getElementById('context-menu-list');
      const items = Array.from(list.querySelectorAll('li'))
        .filter((li) => !li.classList.contains('divider'))
        .map((li) => ({ label: li.textContent, checked: li.getAttribute('aria-checked') }));
      const text = list.textContent || '';
      hideContextMenu();
      return JSON.stringify({ text, items });
    })();
  `).then((s) => JSON.parse(s));
}

function clickMenuItem(wc, needle) {
  return hostEval(wc, `
    (() => {
      showPageContextMenu(0, 0);
      const list = document.getElementById('context-menu-list');
      const li = Array.from(list.querySelectorAll('li'))
        .find((x) => (x.textContent || '').indexOf(${JSON.stringify(needle)}) >= 0);
      if (!li) return false;
      li.click();
      return true;
    })();
  `);
}

async function waitDetached(wc, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 5000)) {
    if (!(await isDebuggerAttached(wc))) return true;
    await wait(200);
  }
  return !(await isDebuggerAttached(wc));
}

app.whenReady().then(async () => {
  setupWebDark();
  const fails = [];
  const log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  const win = new BrowserWindow({
    width: 1100, height: 760, show: false,
    webPreferences: {
      offscreen: true, // 与 diag-grayscale 一致：无显示器环境下也能对宿主截图采样像素
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: false,
      backgroundThrottling: false
    }
  });
  const wc = win.webContents;
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(2600);

  try {
    // 外壳深浅只跟随系统 prefers-color-scheme（+夜间模式）：诊断里把系统固定为浅色，
    // 侧栏跟随断言才不会被整页深色掩盖。
    nativeTheme.themeSource = 'light';
    await wait(300);
    const sidebarLight = 'rgb(247, 247, 247)';
    const sidebarDark = 'rgb(34, 39, 46)';

    // ---------- A. 初始态 ----------
    const t1 = await hostEval(wc, `(() => { const t = createTab(${JSON.stringify(PAGE1)}, true); return t.id; })()`);
    await waitGuest(wc, PAGE_READY, 15000, 'PAGE1 就绪');
    await wait(400);
    let st = JSON.parse(await hostEval(wc, `JSON.stringify((() => {
      const b = document.getElementById('night-mode');
      return { exists: !!b, pressed: b ? b.getAttribute('aria-pressed') : null, docDark: !!settings.docDark };
    })())`));
    log.push(['A1 初始按钮', JSON.stringify(st)]);
    exp(st.exists === true, 'A1：主工具栏应有 #night-mode 按钮');
    exp(st.pressed === 'false' && st.docDark === false, 'A1：初始按钮应为未按下且 docDark=false，实际 ' + JSON.stringify(st));
    const a1Px = await sampleActive(wc);
    log.push(['A2 初始像素', JSON.stringify(a1Px)]);
    exp(lum(a1Px) > 200, 'A1：初始网页应为白底，实际像素 ' + JSON.stringify(a1Px));
    let sb = await sidebarSnap(wc);
    exp(sb.follow === false && sb.bg === sidebarLight, 'A1：普通网页初始侧栏应浅色，实际 ' + JSON.stringify(sb));
    let ch = await chromeSnap(wc);
    log.push(['A3 初始外壳', JSON.stringify(ch)]);
    exp(ch.theme === 'light' && ch.toolbarBg === CHROME_LIGHT_TOOLBAR && ch.tabbarBg === CHROME_LIGHT_TABBAR,
      'A3：初始外壳应跟随系统浅色，实际 ' + JSON.stringify(ch));
    exp(ch.hasThemeSelect === false, 'A3：设置面板不应再有外观主题下拉框 #set-theme，实际 ' + JSON.stringify(ch));

    // ---------- B. 点击全局夜间模式按钮 ----------
    await hostEval(wc, `document.getElementById('night-mode').click(); true`);
    const bPx = await waitPixel(wc, true, 10000, '点击后 PAGE1');
    const bAttached = await isDebuggerAttached(wc);
    st = JSON.parse(await hostEval(wc, `JSON.stringify({
      pressed: document.getElementById('night-mode').getAttribute('aria-pressed'),
      docDark: !!settings.docDark,
      legacyDocs: 'docDarkDocs' in settings
    })`));
    log.push(['B1 点击后', JSON.stringify({ ...st, px: bPx, attached: bAttached })]);
    exp(st.pressed === 'true' && st.docDark === true, 'B1：点击后按钮应为按下且 docDark=true，实际 ' + JSON.stringify(st));
    exp(st.legacyDocs === false, 'B1：settings 不应再有遗留 docDarkDocs 字段，实际 ' + JSON.stringify(st));
    exp(bAttached === true, 'B1：应通过主进程 CDP 调试会话生效（debugger 未 attach，可能走了兜底）');
    // Chromium 原生自动深色把白底映射为约 rgb(18,18,18)（CSS 反色兜底是死黑），据此确认主路径。
    exp(lum(bPx) < 100 && bPx[0] > 5, 'B1：网页像素应为原生自动深色（约 18,18,18），实际 ' + JSON.stringify(bPx));
    sb = await sidebarSnap(wc);
    log.push(['B2 侧栏', JSON.stringify(sb)]);
    exp(sb.follow === true && sb.bg === sidebarDark, 'B2：网页夜间时侧栏应同步深色，实际 ' + JSON.stringify(sb));
    ch = await chromeSnap(wc);
    log.push(['B3 外壳跟随', JSON.stringify(ch)]);
    exp(ch.theme === 'dark' && ch.toolbarBg === CHROME_DARK_TOOLBAR && ch.tabbarBg === CHROME_DARK_TABBAR,
      'B3：点击夜间模式后外壳（标签栏/工具栏）应跟随深色，实际 ' + JSON.stringify(ch));

    // ---------- C. 导航后保持 ----------
    await navTo(wc, PAGE2);
    await waitGuest(wc, PAGE_READY, 15000, 'PAGE2 就绪');
    const cPx = await waitPixel(wc, true, 10000, 'PAGE2 导航后');
    log.push(['C 导航后', JSON.stringify({ px: cPx, attached: await isDebuggerAttached(wc) })]);
    exp(lum(cPx) < 100, 'C：导航到第二页后应保持深色，实际像素 ' + JSON.stringify(cPx));

    // ---------- D. 新标签继承 + 旧标签保持 ----------
    const t2 = await hostEval(wc, `(() => { const t = createTab(${JSON.stringify(PAGE1)}, true); return t.id; })()`);
    await waitGuest(wc, PAGE_READY, 15000, '新标签 PAGE1 就绪');
    const dPx = await waitPixel(wc, true, 10000, '新标签继承');
    log.push(['D1 新标签', JSON.stringify(dPx)]);
    exp(lum(dPx) < 100, 'D1：新建标签应继承夜间模式，实际像素 ' + JSON.stringify(dPx));
    // 切回旧标签确认后台标签同样保持深色（CDP 会话跟着 webContents 走）
    await hostEval(wc, `setActiveTab(${t1}); true`);
    await wait(500);
    const dOldPx = await waitPixel(wc, true, 10000, '旧标签保持');
    log.push(['D2 旧标签', JSON.stringify(dOldPx)]);
    exp(lum(dOldPx) < 100, 'D2：后台旧标签应保持深色，实际像素 ' + JSON.stringify(dOldPx));

    // ---------- E. 再次点击关闭 ----------
    await hostEval(wc, `setActiveTab(${t2}); true`);
    await wait(400);
    await hostEval(wc, `document.getElementById('night-mode').click(); true`);
    const ePx = await waitPixel(wc, false, 10000, '关闭后当前标签');
    st = JSON.parse(await hostEval(wc, `JSON.stringify({
      pressed: document.getElementById('night-mode').getAttribute('aria-pressed'),
      docDark: !!settings.docDark
    })`));
    log.push(['E1 关闭后', JSON.stringify({ ...st, px: ePx })]);
    exp(st.pressed === 'false' && st.docDark === false, 'E1：关闭后按钮应复位且 docDark=false，实际 ' + JSON.stringify(st));
    exp(lum(ePx) > 200, 'E1：关闭后当前标签应恢复白底，实际像素 ' + JSON.stringify(ePx));
    await hostEval(wc, `setActiveTab(${t1}); true`);
    await wait(500);
    const eOldPx = await waitPixel(wc, false, 10000, '关闭后旧标签');
    const eOldAttached = await isDebuggerAttached(wc);
    log.push(['E2 旧标签', JSON.stringify({ px: eOldPx, attached: eOldAttached })]);
    exp(lum(eOldPx) > 200, 'E2：关闭后后台标签也应恢复白底，实际像素 ' + JSON.stringify(eOldPx));
    exp(eOldAttached === false, 'E2：关闭后应 detach 调试会话');
    sb = await sidebarSnap(wc);
    exp(sb.follow === false && sb.bg === sidebarLight, 'E3：关闭夜间模式后侧栏应回浅色，实际 ' + JSON.stringify(sb));
    ch = await chromeSnap(wc);
    log.push(['E4 外壳恢复', JSON.stringify(ch)]);
    exp(ch.theme === 'light' && ch.toolbarBg === CHROME_LIGHT_TOOLBAR && ch.tabbarBg === CHROME_LIGHT_TABBAR,
      'E4：关闭夜间模式后外壳应恢复浅色（系统浅色），实际 ' + JSON.stringify(ch));
    // E5：系统切到深色 → 即使夜间模式关闭，外壳也跟随系统变深；切回浅色即恢复。
    nativeTheme.themeSource = 'dark';
    await wait(400);
    ch = await chromeSnap(wc);
    log.push(['E5 系统深色', JSON.stringify(ch)]);
    exp(ch.theme === 'dark' && ch.toolbarBg === CHROME_DARK_TOOLBAR && ch.tabbarBg === CHROME_DARK_TABBAR,
      'E5：系统深色时外壳应跟随变深，实际 ' + JSON.stringify(ch));
    // 外壳深色而网页未开夜间模式：页面本身仍应是白底（夜间模式只管内容）
    const e5Px = await sampleActive(wc);
    exp(lum(e5Px) > 200, 'E5：夜间模式关闭时系统深色不应把网页内容变深，实际像素 ' + JSON.stringify(e5Px));
    nativeTheme.themeSource = 'light';
    await wait(400);
    ch = await chromeSnap(wc);
    exp(ch.theme === 'light' && ch.toolbarBg === CHROME_LIGHT_TOOLBAR,
      'E5：系统切回浅色后外壳应恢复浅色，实际 ' + JSON.stringify(ch));
    await hostEval(wc, `setActiveTab(${t2}); true`);
    await wait(400);

    // ---------- F. 网页标签右键菜单（切换全局夜间模式） ----------
    let menu = await menuSnapshot(wc);
    const li = menu.items.find((x) => x.label.includes('夜间阅读'));
    log.push(['F1 网页菜单项', li ? JSON.stringify(li) : '缺失']);
    exp(!!li && li.label === '进入夜间阅读' && li.checked === 'false',
      'F1：网页标签菜单应有「进入夜间阅读」（未选中），实际 ' + JSON.stringify(li || null));
    exp(await clickMenuItem(wc, '夜间阅读') === true, 'F2：菜单里应能点到「夜间阅读」项');
    await waitPixel(wc, true, 10000, '菜单开启');
    st = JSON.parse(await hostEval(wc, `JSON.stringify({
      docDark: !!settings.docDark,
      pressed: document.getElementById('night-mode').getAttribute('aria-pressed')
    })`));
    log.push(['F2 菜单开启后', JSON.stringify(st)]);
    exp(st.docDark === true && st.pressed === 'true', 'F2：菜单开启后应为全局夜间态，实际 ' + JSON.stringify(st));
    exp(await clickMenuItem(wc, '夜间阅读') === true, 'F3：菜单应能再次点击关闭');
    await waitPixel(wc, false, 10000, '菜单关闭');
    st = JSON.parse(await hostEval(wc, `JSON.stringify({ docDark: !!settings.docDark, pressed: document.getElementById('night-mode').getAttribute('aria-pressed') })`));
    exp(st.docDark === false && st.pressed === 'false', 'F3：菜单关闭后应复位，实际 ' + JSON.stringify(st));

    // ---------- G. 网页 → 本地纯文本文档：撤 CDP，走文档深色 ----------
    await hostEval(wc, `document.getElementById('night-mode').click(); true`);
    await waitPixel(wc, true, 10000, 'G 开启网页夜间');
    await navTo(wc, TXT_URL);
    await waitGuest(wc, TXT_READY, 15000, 'txt 就绪');
    await wait(1200);
    const gAttached = await isDebuggerAttached(wc);
    const gPx = await sampleActive(wc);
    const gStyle = JSON.parse(await guestEval(wc, `JSON.stringify({
      htmlBg: getComputedStyle(document.documentElement).backgroundColor,
      preColor: getComputedStyle(document.querySelector('pre')).color
    })`));
    log.push(['G 切到 txt', JSON.stringify({ px: gPx, attached: gAttached, ...gStyle })]);
    exp(gStyle.htmlBg === 'rgb(13, 17, 23)', 'G：txt 文档 html 底色应为 #0d1117，实际 ' + gStyle.htmlBg);
    exp(gStyle.preColor === 'rgb(230, 237, 243)', 'G：txt 正文应为浅色，实际 ' + gStyle.preColor);
    exp(gAttached === false, 'G：切到本地文档后必须撤销网页 CDP 覆盖（debugger 仍 attach）');
    exp(gPx && gPx[0] === 13 && gPx[1] === 17 && gPx[2] === 23,
      'G：txt 文档深色底色应为 rgb(13,17,23)，实际像素 ' + JSON.stringify(gPx));
    const gChrome = await chromeSnap(wc);
    exp(gChrome.theme === 'dark' && gChrome.toolbarBg === CHROME_DARK_TOOLBAR,
      'G：切到 txt 文档后外壳仍应保持深色，实际 ' + JSON.stringify(gChrome));
    // 再切回网页：网页夜间应重新生效
    await navTo(wc, PAGE1);
    await waitGuest(wc, PAGE_READY, 15000, 'PAGE1 返回');
    const g2Px = await waitPixel(wc, true, 10000, '返回网页');
    log.push(['G2 切回网页', JSON.stringify(g2Px)]);
    exp(lum(g2Px) < 100, 'G2：从本地文档切回网页后应重新变深，实际像素 ' + JSON.stringify(g2Px));

    // ---------- H. 非法目标不抛异常 ----------
    const h = JSON.parse(await hostEval(wc, `window.electronAPI.webDark(999999, true).then(r => JSON.stringify(r)).catch(e => JSON.stringify({ reject: String(e).slice(0, 80) }))`));
    log.push(['H 非法目标', JSON.stringify(h)]);
    exp(h && h.ok === false, 'H：不存在的 webContentsId 应返回 ok:false，实际 ' + JSON.stringify(h));
  } catch (e) {
    fails.push('运行异常：' + String((e && e.stack) || e));
  }

  console.log('\n======== 网页夜间模式 验证 ========');
  log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(16, ' ') + v));
  console.log('====================================');
  if (fails.length) {
    console.error('\n失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('全部通过：按钮/持久态、CDP 自动深色、导航保持、新标签继承、多标签同步、菜单开关、切本地文档互斥。');
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });
