'use strict';

/**
 * 诊断：文档夜间阅读（黑底白字）。
 *
 * 覆盖：
 *   A PDF 阅读器：工具栏已无独立夜间按钮；主工具栏全局夜间按钮 → canvas 反色；
 *     右键菜单项带选中态、点击可切换全局开关；reload 后仍随全局开关保持深色；
 *     另一份 PDF 同样跟随全局开关（无按文档记忆）。
 *   B 转换文档（md）：初始无 data-mb-dark → 菜单切换后挂属性且深色生效；
 *     reload 后保持；全局开关带动第二份文档；再切回恢复。
 *   C file:// 纯文本：开启后强制黑底白字；关闭后按系统深浅色回落
 *     （系统深色时保留补底色注入，修「白字白底」缺陷；浅色时恢复原样）。
 *   D 纯文本视图覆盖层配色跟随夜间阅读。
 *   E 普通网页标签（file:// HTML）右键菜单出现「进入夜间阅读」项（全局开关覆盖网页）。
 *
 * 夹具：运行时在临时目录生成 sample.txt / sample.md / sample2.md / 两个
 * 最小合法 PDF（脚本内构建 xref，无外部依赖）。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-doc-dark.js
 */

const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

// mb-view:// 是自定义协议：与 diag-pdf-viewer.js 同口径，诊断脚本自己注册
// （特权声明必须在 app ready 之前，协议处理器在 ready 之后）。
const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);

// 独立 userData：诊断会改设置存储，不能污染真实 profile。
const TMP = path.join(os.tmpdir(), 'minibrowser-diag-docdark-' + process.pid);
app.setPath('userData', path.join(TMP, 'ud'));
fs.mkdirSync(TMP, { recursive: true });

const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- 夹具 ----------------

const HTML_PATH = path.join(TMP, 'sample.html');
const TXT_PATH = path.join(TMP, 'sample.txt');
const MD_PATH = path.join(TMP, 'sample.md');
const MD2_PATH = path.join(TMP, 'sample2.md');
const PDF_PATH = path.join(TMP, 'book-a.pdf');
const PDF2_PATH = path.join(TMP, 'book-b.pdf');

fs.writeFileSync(HTML_PATH,
  '<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff;color:#111}</style></head><body><h1>普通网页</h1></body></html>', 'utf8');
fs.writeFileSync(TXT_PATH, '第一行 hello world\n第二行 测试中文内容\nthird line\n', 'utf8');
fs.writeFileSync(MD_PATH, '# 夜间阅读测试\n\n这是 **第一份** 转换文档。\n', 'utf8');
fs.writeFileSync(MD2_PATH, '# 第二份文档\n\n全局开关应带动它。\n', 'utf8');

/** 构建最小合法单页 PDF（Helvetica 一行文字）；xref 偏移按字节精确计算。 */
function buildMinimalPdf(textLine) {
  const content = 'BT /F1 18 Tf 72 700 Td (' + textLine + ') Tj ET';
  const heads = {
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    4: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  };
  let head = '%PDF-1.4\n';
  let body = '';
  const offsets = [];
  for (let i = 1; i <= 5; i++) {
    offsets[i] = head.length + body.length;
    if (i === 5) {
      body += '5 0 obj\n<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream\nendobj\n';
    } else {
      body += i + ' 0 obj\n' + heads[i] + '\nendobj\n';
    }
  }
  const xrefPos = head.length + body.length;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  const trailer = 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
  return Buffer.from(head + body + xref + trailer, 'latin1');
}

fs.writeFileSync(PDF_PATH, buildMinimalPdf('Hello Dark Mode A'));
fs.writeFileSync(PDF2_PATH, buildMinimalPdf('Hello Dark Mode B'));

// URL 构造：与打开链路同一套模块（pdf-url / content-convert 均为纯逻辑）。
const PDFURL = require(path.join(ROOT, 'pdf-url.js'));
const CC = require(path.join(ROOT, 'content-convert.js'));
const PDF_VIEW_URL = PDFURL.buildPdfViewUrl(PDF_PATH);
const PDF2_VIEW_URL = PDFURL.buildPdfViewUrl(PDF2_PATH);
const MD_VIEW_URL = CC.buildViewUrl('markdown', MD_PATH);
const MD2_VIEW_URL = CC.buildViewUrl('markdown', MD2_PATH);
const HTML_URL = pathToFileURL(HTML_PATH).href;
const TXT_URL = pathToFileURL(TXT_PATH).href;

// ---------------- 宿主/guest 求值助手 ----------------

/** 在宿主页面执行脚本。 */
function hostEval(wc, code) {
  return wc.executeJavaScript(code);
}

/** 在当前活动标签的 guest 里执行脚本（返回值经 Electron 自动解包 Promise）。 */
function guestEval(wc, code) {
  return wc.executeJavaScript(
    '(function(){var t=activeTab();return t.webview.executeJavaScript(' + JSON.stringify(code) + ');})()'
  );
}

/** 轮询 guest 条件直到为真；导航中的 reject 视为暂不满足。 */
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

/** 把活动标签导航到指定 URL。 */
async function navTo(wc, url) {
  await hostEval(wc, '(() => { const t = activeTab(); t.webview.src = ' + JSON.stringify(url) + '; })();');
}

const PDF_READY = '(function(){try{return !!(window.__mbPdfViewer && window.__mbPdfViewer.getState && window.__mbPdfViewer.getState().total);}catch(e){return false;}})()';
const MD_READY = '!!(document.querySelector(".md-body") && document.readyState === "complete")';
const TXT_READY = '!!document.querySelector("pre")';

/** 右键菜单快照：返回 { text, items:[{label,checked}] }。 */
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

/** 点击右键菜单里文案包含 needle 的项。 */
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

/** 侧栏（智能体面板）深浅色快照：跟随类、底色、标题前景色。 */
function sidebarSnap(wc) {
  return hostEval(wc, `JSON.stringify((() => {
    const sb = document.getElementById('sidebar');
    const title = document.querySelector('.sidebar-title');
    return {
      follow: document.body.classList.contains('sidebar-doc-dark'),
      bg: sb ? getComputedStyle(sb).backgroundColor : '',
      title: title ? getComputedStyle(title).color : ''
    };
  })())`).then((s) => JSON.parse(s));
}

// ---------------- 主流程 ----------------

app.whenReady().then(async () => {
  cp.registerHandler(protocol);
  const fails = [];
  const log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  const win = new BrowserWindow({
    width: 1100, height: 760, show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: false
    }
  });
  const wc = win.webContents;
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(2600);

  const firstTabId = await hostEval(wc, 'activeTab() ? activeTab().id : -1');

  try {
    // 侧栏跟随断言要求外壳主题为浅色：整页深色时侧栏本来就是深色，会掩盖跟随效果。
    await hostEval(wc, `(() => {
      const s = document.getElementById('set-theme');
      s.value = 'light';
      s.dispatchEvent(new Event('change'));
      return document.documentElement.dataset.theme;
    })()`);
    await wait(200);
    const sidebarLight = 'rgb(247, 247, 247)'; // --sidebar-bg 浅色 #F7F7F7
    const sidebarDark = 'rgb(34, 39, 46)';     // --sidebar-bg 深色 #22272e
    const s0 = await sidebarSnap(wc);
    log.push(['F0 初始侧栏', JSON.stringify(s0)]);
    exp(s0.follow === false && s0.bg === sidebarLight, 'F0：普通标签下侧栏不应跟随深色，实际 ' + JSON.stringify(s0));

    // ---------- E. 普通网页标签也有「夜间阅读」菜单项（全局开关覆盖网页） ----------
    const webMenuTabId = await hostEval(wc, `(() => { const t = createTab(${JSON.stringify(HTML_URL)}, false); return t.id; })()`);
    await hostEval(wc, `setActiveTab(${webMenuTabId})`);
    await wait(600);
    let menu = await menuSnapshot(wc);
    log.push(['E 网页菜单', menu.text.replace(/\s+/g, ' ').slice(0, 120)]);
    const webDarkLi = menu.items.find((x) => x.label.includes('夜间阅读'));
    exp(!!webDarkLi && webDarkLi.label === '进入夜间阅读',
      'E：普通网页标签菜单应出现「进入夜间阅读」，实际 ' + JSON.stringify(webDarkLi || null));
    await hostEval(wc, `closeTab(${webMenuTabId})`);
    await hostEval(wc, `setActiveTab(${firstTabId})`);
    await wait(300);

    // ---------- A. PDF 阅读器（跟随全局夜间模式开关，阅读器内不再有独立按钮） ----------
    await navTo(wc, PDF_VIEW_URL);
    await waitGuest(wc, PDF_READY, 25000, 'PDF 阅读器就绪');
    await wait(600);

    let st = JSON.parse(await guestEval(wc, `JSON.stringify({
      cls: document.documentElement.classList.contains("mb-pdf-dark"),
      hasDarkBtn: !!document.getElementById("mbTbDark"),
      hasFitBtn: !!document.getElementById("mbTbFitWidth"),
      toolbarVisible: (() => { const tb = document.getElementById("mbPdfToolbar"); return !!(tb && !tb.hidden); })()
    })`));
    const a1Btn = JSON.parse(await hostEval(wc, `JSON.stringify({
      pressed: document.getElementById('night-mode').getAttribute('aria-pressed'),
      docDark: !!settings.docDark,
      legacyDocs: 'docDarkDocs' in settings
    })`));
    log.push(['A1 PDF 初始', JSON.stringify({ ...st, ...a1Btn })]);
    exp(st.cls === false, 'A1：PDF 初始不应有 mb-pdf-dark 类');
    exp(st.hasDarkBtn === false, 'A1：PDF 工具栏不应再有自己的夜间按钮 #mbTbDark');
    exp(st.hasFitBtn === true && st.toolbarVisible === true, 'A1：PDF 工具栏其余按钮应正常显示（只移除夜间按钮）');
    exp(a1Btn.pressed === 'false' && a1Btn.docDark === false, 'A1：初始全局夜间开关应为关闭，实际 ' + JSON.stringify(a1Btn));
    exp(a1Btn.legacyDocs === false, 'A1：settings 不应再有遗留 docDarkDocs 字段，实际 ' + JSON.stringify(a1Btn));

    // A2：点主工具栏月亮按钮 → PDF canvas 反色（executeJavaScript setDark + preload 推送双通道）
    await hostEval(wc, `document.getElementById('night-mode').click(); true`);
    await wait(1000);
    st = JSON.parse(await guestEval(wc, `JSON.stringify({
      cls: document.documentElement.classList.contains("mb-pdf-dark"),
      filter: getComputedStyle(document.querySelector(".page canvas")).filter,
      pageBg: getComputedStyle(document.querySelector(".page")).backgroundColor
    })`));
    const a2Btn = JSON.parse(await hostEval(wc, `JSON.stringify({
      pressed: document.getElementById('night-mode').getAttribute('aria-pressed'),
      docDark: !!settings.docDark
    })`));
    log.push(['A2 点击后', JSON.stringify({ ...st, ...a2Btn })]);
    exp(st.cls === true, 'A2：点击全局夜间按钮后 PDF 应有 mb-pdf-dark 类');
    exp(a2Btn.pressed === 'true' && a2Btn.docDark === true, 'A2：主工具栏夜间按钮应为按下且 docDark=true，实际 ' + JSON.stringify(a2Btn));
    exp(/invert\(1\)/.test(String(st.filter)), 'A2：canvas 反色滤镜未生效，filter=' + st.filter);
    exp(st.pageBg === 'rgb(13, 17, 23)', 'A2：页面底色应为深色，实际 ' + st.pageBg);

    // F1：PDF 开启夜间阅读 → 左侧智能体侧栏同步深色；body 下的智能体弹层也走深色变量表
    let s = await sidebarSnap(wc);
    const popBg = await hostEval(wc, `(() => {
      const d = document.createElement('div');
      d.className = 'ag-session-menu';
      document.body.appendChild(d);
      const bg = getComputedStyle(d).backgroundColor;
      d.remove();
      return bg;
    })()`);
    log.push(['F1 PDF 深色侧栏', JSON.stringify({ ...s, popBg })]);
    exp(s.follow === true && s.bg === sidebarDark, 'F1：PDF 夜间阅读时侧栏应为深色，实际 ' + JSON.stringify(s));
    exp(s.title === 'rgb(228, 231, 235)', 'F1：侧栏标题应为浅色文字，实际 ' + s.title);
    exp(popBg === 'rgb(34, 39, 46)', 'F1：body 下智能体弹层应同步深色，实际 ' + popBg);

    // A3：右键菜单项存在且带选中态，点击切回（PDF 也走全局开关）
    menu = await menuSnapshot(wc);
    const darkLi = menu.items.find((x) => x.label.includes('夜间阅读'));
    log.push(['A3 PDF 菜单项', darkLi ? JSON.stringify(darkLi) : '缺失']);
    exp(!!darkLi && darkLi.label === '退出夜间阅读', 'A3：PDF 标签菜单应有「退出夜间阅读」');
    exp(!!darkLi && darkLi.checked === 'true', 'A3：开启时菜单项应带选中态');
    const clicked = await clickMenuItem(wc, '夜间阅读');
    exp(clicked === true, 'A3：菜单里应能点到「夜间阅读」项');
    await wait(900);
    st = JSON.parse(await guestEval(wc,
      'JSON.stringify({cls:document.documentElement.classList.contains("mb-pdf-dark")})'));
    const a3Btn = JSON.parse(await hostEval(wc, `JSON.stringify({
      pressed: document.getElementById('night-mode').getAttribute('aria-pressed'),
      docDark: !!settings.docDark
    })`));
    log.push(['A3 菜单关闭', JSON.stringify({ ...st, ...a3Btn })]);
    exp(st.cls === false, 'A3：菜单点击后 PDF 应退出夜间阅读');
    exp(a3Btn.pressed === 'false' && a3Btn.docDark === false, 'A3：菜单关闭应复位全局开关，实际 ' + JSON.stringify(a3Btn));

    // F2：关闭夜间阅读 → 侧栏回到外壳浅色
    s = await sidebarSnap(wc);
    log.push(['F2 关闭后侧栏', JSON.stringify(s)]);
    exp(s.follow === false && s.bg === sidebarLight, 'F2：退出夜间阅读后侧栏应恢复浅色，实际 ' + JSON.stringify(s));

    // A4：全局开启后 reload，toolbar_ready 重新推送 → 仍为深色
    exp(await clickMenuItem(wc, '夜间阅读') === true, 'A4：重新打开菜单切换');
    await wait(900);
    await hostEval(wc, 'activeTab().webview.reload(); true');
    await waitGuest(wc, PDF_READY, 25000, 'PDF reload 后就绪');
    await wait(1200);
    st = JSON.parse(await guestEval(wc,
      'JSON.stringify({cls:document.documentElement.classList.contains("mb-pdf-dark")})'));
    log.push(['A4 reload 后', JSON.stringify(st)]);
    exp(st.cls === true, 'A4：reload 后应按全局开关恢复夜间阅读');

    // F3：切到普通网页标签侧栏跟随回浅色，切回深色文档再变深
    s = await sidebarSnap(wc);
    exp(s.follow === true && s.bg === sidebarDark, 'F3：reload 后侧栏应保持深色，实际 ' + JSON.stringify(s));
    const webTabId = await hostEval(wc, `(() => { const t = createTab('about:blank', false); return t.id; })()`);
    await hostEval(wc, `setActiveTab(${webTabId})`);
    await wait(400);
    s = await sidebarSnap(wc);
    log.push(['F3 切到网页标签', JSON.stringify(s)]);
    exp(s.follow === false && s.bg === sidebarLight, 'F3：切到网页标签后侧栏应回浅色，实际 ' + JSON.stringify(s));
    await hostEval(wc, `setActiveTab(${firstTabId})`);
    await wait(400);
    s = await sidebarSnap(wc);
    exp(s.follow === true && s.bg === sidebarDark, 'F3：切回深色文档后侧栏应变深，实际 ' + JSON.stringify(s));
    await hostEval(wc, `closeTab(${webTabId})`);
    await wait(300);

    // A5：另一份 PDF 也跟随全局开关（没有按文档记忆的局部例外）
    await navTo(wc, PDF2_VIEW_URL);
    await waitGuest(wc, PDF_READY, 25000, 'PDF-B 就绪');
    await wait(800);
    st = JSON.parse(await guestEval(wc,
      'JSON.stringify(document.documentElement.classList.contains("mb-pdf-dark"))'));
    log.push(['A5 PDF-B 跟随全局', String(st)]);
    exp(st === true, 'A5：另一份 PDF 也应跟随全局夜间开关变深');
    s = await sidebarSnap(wc);
    exp(s.follow === true && s.bg === sidebarDark, 'F4：PDF-B 深色时侧栏应跟随深色，实际 ' + JSON.stringify(s));

    // A6：通过菜单关闭全局开关 → PDF-B 恢复浅色；后续 B 段从「全局关闭」开始
    exp(await clickMenuItem(wc, '退出夜间阅读') === true, 'A6：菜单应能关闭全局夜间模式');
    await wait(900);
    st = JSON.parse(await guestEval(wc,
      'JSON.stringify(document.documentElement.classList.contains("mb-pdf-dark"))'));
    const a6Btn = JSON.parse(await hostEval(wc, `JSON.stringify({
      pressed: document.getElementById('night-mode').getAttribute('aria-pressed'),
      docDark: !!settings.docDark
    })`));
    log.push(['A6 关闭全局', JSON.stringify({ cls: st, ...a6Btn })]);
    exp(st === false && a6Btn.docDark === false && a6Btn.pressed === 'false',
      'A6：关闭全局开关后 PDF-B 应恢复浅色且按钮复位，实际 ' + JSON.stringify({ cls: st, ...a6Btn }));
    s = await sidebarSnap(wc);
    exp(s.follow === false && s.bg === sidebarLight, 'F4b：关闭后侧栏应恢复浅色，实际 ' + JSON.stringify(s));

    // ---------- B. 转换文档（md） ----------
    await navTo(wc, MD_VIEW_URL);
    await waitGuest(wc, MD_READY, 15000, 'md 文档就绪');
    await wait(400);

    let attr = await guestEval(wc, 'document.documentElement.getAttribute("data-mb-dark")');
    exp(attr === null, 'B1：转换文档初始不应有 data-mb-dark，实际 ' + attr);

    exp(await clickMenuItem(wc, '进入夜间阅读') === true, 'B2：菜单应有「进入夜间阅读」');
    await wait(700);
    let b = JSON.parse(await guestEval(wc, `JSON.stringify({
      attr: document.documentElement.getAttribute("data-mb-dark"),
      bg: getComputedStyle(document.body).backgroundColor,
      color: getComputedStyle(document.body).color
    })`));
    log.push(['B2 md 开启后', JSON.stringify(b)]);
    exp(b.attr === '1', 'B2：应挂 data-mb-dark="1"');
    exp(b.bg === 'rgb(13, 17, 23)', 'B2：body 底色应为深色，实际 ' + b.bg);
    exp(b.color === 'rgb(230, 237, 243)', 'B2：文字应为浅色，实际 ' + b.color);
    s = await sidebarSnap(wc);
    log.push(['F5 md 深色侧栏', JSON.stringify(s)]);
    exp(s.follow === true && s.bg === sidebarDark, 'F5：转换文档夜间阅读时侧栏应为深色，实际 ' + JSON.stringify(s));

    // B3：reload 后保持
    await hostEval(wc, 'activeTab().webview.reload(); true');
    await waitGuest(wc, MD_READY, 15000, 'md reload 后就绪');
    await wait(800);
    attr = await guestEval(wc, 'document.documentElement.getAttribute("data-mb-dark")');
    exp(attr === '1', 'B3：reload 后 data-mb-dark 应保持，实际 ' + attr);

    // B4：全局开关带动第二份文档；再切回全局关闭
    await navTo(wc, MD2_VIEW_URL);
    await waitGuest(wc, MD_READY, 15000, 'md2 就绪');
    await wait(500);
    attr = await guestEval(wc, 'document.documentElement.getAttribute("data-mb-dark")');
    exp(attr === '1', 'B4：全局开启后第二份文档也应是深色，实际 ' + attr);
    exp(await clickMenuItem(wc, '退出夜间阅读') === true, 'B4：菜单应能切回');
    await wait(700);
    attr = await guestEval(wc, 'document.documentElement.getAttribute("data-mb-dark")');
    exp(attr === null, 'B4：全局关闭后属性应移除，实际 ' + attr);
    s = await sidebarSnap(wc);
    log.push(['F6 md 关闭后侧栏', JSON.stringify(s)]);
    exp(s.follow === false && s.bg === sidebarLight, 'F6：全局关闭夜间阅读后侧栏应恢复浅色，实际 ' + JSON.stringify(s));

    // ---------- C. file:// 纯文本 + D. 纯文本视图联动 ----------
    await navTo(wc, TXT_URL);
    await waitGuest(wc, TXT_READY, 15000, 'txt 就绪');
    await wait(600);

    const osDark = await guestEval(wc, 'matchMedia("(prefers-color-scheme: dark)").matches');
    let c1 = JSON.parse(await guestEval(wc, `JSON.stringify({
      bg: getComputedStyle(document.documentElement).backgroundColor
    })`));
    log.push(['C1 txt 关闭态', JSON.stringify({ osDark, ...c1 })]);
    if (osDark) {
      exp(c1.bg === 'rgb(13, 17, 23)', 'C1：系统深色下应注入补底色（修白字白底），实际 ' + c1.bg);
    } else {
      exp(c1.bg === 'rgba(0, 0, 0, 0)' || c1.bg === 'rgb(255, 255, 255)',
        'C1：系统浅色下底色应保持原样，实际 ' + c1.bg);
    }
    // F7：txt 未开夜间阅读时，侧栏跟随实际显示深浅（系统深色下 txt 会补黑底，侧栏同样变深）
    s = await sidebarSnap(wc);
    log.push(['F7 txt 关闭态侧栏', JSON.stringify({ osDark, ...s })]);
    if (osDark) {
      exp(s.follow === true && s.bg === sidebarDark, 'F7：系统深色下 txt 补黑底时侧栏也应深色，实际 ' + JSON.stringify(s));
    } else {
      exp(s.follow === false && s.bg === sidebarLight, 'F7：系统浅色下 txt 未开夜间阅读时侧栏应浅色，实际 ' + JSON.stringify(s));
    }

    exp(await clickMenuItem(wc, '进入夜间阅读') === true, 'C2：txt 菜单应有「进入夜间阅读」');
    await wait(700);
    let c2 = JSON.parse(await guestEval(wc, `JSON.stringify({
      bg: getComputedStyle(document.documentElement).backgroundColor,
      pre: getComputedStyle(document.querySelector("pre")).color
    })`));
    log.push(['C2 txt 开启后', JSON.stringify(c2)]);
    exp(c2.bg === 'rgb(13, 17, 23)', 'C2：html 底色应为深色，实际 ' + c2.bg);
    exp(c2.pre === 'rgb(230, 237, 243)', 'C2：pre 文字应为浅色，实际 ' + c2.pre);
    s = await sidebarSnap(wc);
    exp(s.follow === true && s.bg === sidebarDark, 'F8：txt 开启夜间阅读时侧栏应为深色，实际 ' + JSON.stringify(s));

    // D：纯文本视图覆盖层跟随深色
    await hostEval(wc, 'togglePlainText(); true');
    await wait(800);
    const d = JSON.parse(await guestEval(wc, `JSON.stringify((() => {
      const el = document.getElementById("__mb_plain_text_view");
      if (!el) return { exists: false };
      const cs = getComputedStyle(el);
      return { exists: true, bg: cs.backgroundColor, color: cs.color };
    })())`));
    log.push(['D 覆盖层', JSON.stringify(d)]);
    exp(d.exists === true, 'D：纯文本覆盖层应存在');
    exp(d.bg === 'rgb(13, 17, 23)', 'D：夜间阅读下覆盖层应为深底，实际 ' + d.bg);
    exp(d.color === 'rgb(230, 237, 243)', 'D：夜间阅读下覆盖层文字应为浅色，实际 ' + d.color);
    await hostEval(wc, 'togglePlainText(); true');
    await wait(400);

    // C3：关闭后回落（按系统深浅色断言）
    exp(await clickMenuItem(wc, '退出夜间阅读') === true, 'C3：菜单应能退出');
    await wait(700);
    let c3 = JSON.parse(await guestEval(wc, `JSON.stringify({
      bg: getComputedStyle(document.documentElement).backgroundColor
    })`));
    log.push(['C3 txt 关闭后', JSON.stringify(c3)]);
    if (osDark) {
      exp(c3.bg === 'rgb(13, 17, 23)', 'C3：系统深色下关闭后仍应有补底色，实际 ' + c3.bg);
    } else {
      exp(c3.bg === 'rgba(0, 0, 0, 0)' || c3.bg === 'rgb(255, 255, 255)',
        'C3：系统浅色下关闭后应恢复原样，实际 ' + c3.bg);
    }
  } catch (e) {
    fails.push('运行异常：' + String((e && e.stack) || e));
  }

  console.log('\n======== 文档夜间阅读 验证 ========');
  log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(16, ' ') + v));
  console.log('====================================');
  if (fails.length) {
    console.error('\n失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('全部通过：PDF 反色/跟随全局、转换文档属性深色、txt 强制深色与系统深色修复、覆盖层联动、网页菜单可用。');
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });