'use strict';

/**
 * 诊断：15 项新增功能的端到端验证（真实 main.js + preload + renderer + webview）。
 *
 * 做法：require('./main.js') 让完整应用启动（所有 IPC 处理器都在），
 * 再从主进程驱动宿主页面与 <webview>，逐项断言并截图。
 * 测试页面由本地 HTTP 服务器提供，不依赖外网。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-features.js
 * 结果：%TEMP%/mb-features-diag/result.json 与 *.png
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const OUT = path.join(os.tmpdir(), 'mb-features-diag');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const UD = path.join(OUT, 'userData');
fs.mkdirSync(UD, { recursive: true });

const { app, BrowserWindow } = require('electron');
// 必须用环境变量隔离：main.js 会在 require 时用 MB_USER_DATA_DIR（或 appData/MiniBrowser）
// 覆盖 app.setPath('userData')，只调 setPath 会被它改回真实用户目录，诊断就会污染用户配置。
process.env.MB_USER_DATA_DIR = UD;
app.setPath('userData', UD);

const result = { at: new Date().toISOString(), cases: [], errors: [], pass: false };
function check(name, ok, detail) {
  const d = detail === undefined ? '' : String(detail);
  result.cases.push({ name, ok: !!ok, detail: d });
  console.log((ok ? '  ok   - ' : '  FAIL - ') + name + (d ? ' :: ' + d : ''));
  if (!ok) process.exitCode = 1;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 本地测试站点 ----------
const ARTICLE = '<!doctype html><html><head><meta charset="utf-8">' +
  '<title>诊断文章</title><meta name="description" content="这是一篇用于诊断的测试文章。"></head>' +
  '<body><nav>导航噪音</nav><article><h1>诊断文章标题</h1>' +
  Array.from({ length: 12 }, (_, i) =>
    '<p>第 ' + (i + 1) + ' 段：MiniBrowser 新增能力诊断用正文，内容足够长以便阅读模式判定为主内容。' +
    '这一段还包含一些额外文字来提高文本密度，让抽取算法更容易选中文章容器。</p>').join('') +
  '<img src="/pic.png" alt="示意图">' +
  '<table><tr><th>列一</th><th>列二</th></tr><tr><td>值一</td><td>值二</td></tr></table>' +
  '</article><footer>页脚噪音</footer></body></html>';

const LOGIN = '<!doctype html><html><head><meta charset="utf-8"><title>登录</title></head>' +
  '<body><form id="f" action="/login" method="post">' +
  '<input type="text" name="user" autocomplete="username" value="demo">' +
  '<input type="password" name="pass" value="secret">' +
  '<button type="submit">登录</button></form></body></html>';

const VIDEO = '<!doctype html><html><head><meta charset="utf-8"><title>视频页</title></head>' +
  '<body><video controls><source src="/v.mp4" type="video/mp4">' +
  '<track kind="subtitles" srclang="zh" label="中文字幕" src="/sub.vtt"></video></body></html>';

const SUB = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n诊断字幕\n';

let server = null;
let base = '';
function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const u = req.url.split('?')[0];
      if (u === '/article') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(ARTICLE); return; }
      if (u === '/login') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(LOGIN); return; }
      if (u === '/video') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(VIDEO); return; }
      if (u === '/sub.vtt') { res.writeHead(200, { 'content-type': 'text/vtt; charset=utf-8' }); res.end(SUB); return; }
      if (u === '/pic.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(Buffer.alloc(0)); return; }
      if (u === '/v.mp4') { res.writeHead(200, { 'content-type': 'video/mp4' }); res.end(Buffer.alloc(0)); return; }
      res.writeHead(404); res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
}

function shot(win, name) {
  return win.webContents.capturePage().then((png) => {
    const file = path.join(OUT, name + '.png');
    fs.writeFileSync(file, png.toPNG());
    return file;
  }).catch((e) => { result.errors.push('screenshot ' + name + ': ' + e.message); return ''; });
}

// ---------- 启动完整应用 ----------
require('./main.js');

app.whenReady().then(async () => {
  let js = null;
  const openPanel = async () => {
    await js('(function(){var p=document.getElementById("mb-feat-panel"); if(p&&p.classList.contains("hidden")) document.getElementById("mb-feat-hub").click();})()');
    await wait(300);
  };
  const closePanel = async () => {
    await js('(function(){var p=document.getElementById("mb-feat-panel"); if(p&&!p.classList.contains("hidden")) document.getElementById("mb-feat-hub").click();})()');
    await wait(250);
  };
  const gotoSection = async (label) => {
    await openPanel();
    await js('(function(){var b=[].slice.call(document.querySelectorAll("#mb-feat-panel nav button")).find(function(x){return x.textContent===' + JSON.stringify(label) + '}); if(b) b.click();})()');
    await wait(800);
  };
  const panelText = () => js('(function(){var b=document.querySelector("#mb-feat-panel .mb-feat-body"); return b?b.textContent:"";})()');

  try {
    await startServer();
    await wait(3500);
    // sidebar-cover.js 会额外开两个透明 data: 窗口，必须按 URL 挑出真正的主窗口。
    const isMain = (w) => (w.webContents.getURL() || '').indexOf('index.html') >= 0;
    const win = BrowserWindow.getAllWindows().find(isMain);
    if (!win) throw new Error('主窗口未创建');
    const wc = win.webContents;
    js = (code) => wc.executeJavaScript(code, true);
    // 渲染层控制台转发到诊断输出：注入失败、脚本 404、运行时报错都在这里现形。
    wc.on('console-message', function (a, b, c) {
      const msg = (a && a.message) ? a.message : (typeof b === 'string' ? b : String(c || ''));
      if (msg) console.log('[renderer] ' + msg);
    });
    wc.on('did-fail-load', function (_e, code, desc, url) {
      console.log('[did-fail-load] ' + code + ' ' + desc + ' ' + url);
    });
    console.log('  窗口数：' + BrowserWindow.getAllWindows().length);
    BrowserWindow.getAllWindows().forEach(function (w, i) {
      console.log('  窗口[' + i + '] url=' + w.webContents.getURL() + ' type=' + w.webContents.getType());
    });
    try { win.show(); } catch (_) { /* 无桌面环境时忽略 */ }
    await wait(1500);

    // ---------- 1. 注入与工具栏 ----------
    const boot = await js('({api: !!window.electronAPI, ui: !!window.__mbFeaturesUI, msg: typeof window.__mbOnGuestMessage, ready: typeof window.__mbOnGuestReady, reader: !!document.getElementById("mb-feat-reader"), translate: !!document.getElementById("mb-feat-translate"), readlater: !!document.getElementById("mb-feat-readlater"), hub: !!document.getElementById("mb-feat-hub"), cores: !!(window.TabGroupsCore && window.GestureCore), scripts: Array.from(document.querySelectorAll("script[src]")).map(function(s){return s.getAttribute("src");}), injected: Array.from(document.querySelectorAll("script[id]")).map(function(s){return s.id;})})');
    const pageInfo = await js('({href: location.href, title: document.title, rs: document.readyState, head: document.documentElement.outerHTML.slice(0, 300)})');
    console.log('  页面信息：' + JSON.stringify(pageInfo));
    console.log('  脚本标签：' + JSON.stringify(boot.scripts));
    console.log('  注入标签：' + JSON.stringify(boot.injected));
    check('features-ui.js 已注入宿主页面', boot.ui && boot.msg === 'function' && boot.ready === 'function', JSON.stringify(boot));
    check('工具栏 4 个新按钮已挂载', boot.reader && boot.translate && boot.readlater && boot.hub);
    check('标签组 / 手势内核已注入', boot.cores);
    await shot(win, '01-toolbar');

    // ---------- 2. 面板与各分区 ----------
    await openPanel();
    const panelOpen = await js('!document.getElementById("mb-feat-panel").classList.contains("hidden")');
    check('功能面板可打开', panelOpen);
    await shot(win, '02-panel-page');
    const labels = [['readlater', '稍后读'], ['groups', '标签组'], ['gesture', '鼠标手势'], ['privacy', '隐私与拦截'], ['hibernate', '标签休眠'], ['userscript', '用户脚本'], ['password', '密码'], ['video', '视频']];
    for (const [id, label] of labels) {
      await gotoSection(label);
      const text = await panelText();
      check('分区「' + label + '」渲染出内容', text.trim().length > 0, '字符数 ' + text.trim().length);
      await shot(win, '03-section-' + id);
    }
    await closePanel();

    // ---------- 3. 打印 / 导出 PDF ----------
    const printProbe = await js('window.electronAPI.printPage(999999)');
    check('打印 IPC 已注册（无效 id 返回明确错误）', printProbe && printProbe.ok === false && !!printProbe.error, JSON.stringify(printProbe));

    // ---------- 4. 打开测试文章页 ----------
    await js('createTab(' + JSON.stringify(base + '/article') + ', true)');
    await wait(2500);
    const url1 = await js('(function(){var wv=document.querySelector("webview.active"); return wv ? wv.getURL() : "";})()');
    check('测试文章页已加载', url1.indexOf('/article') > 0, url1);

    // ---------- 5. 阅读模式 ----------
    await js('document.getElementById("mb-feat-reader").click()');
    await wait(2800);
    const reader = await js('(async function(){var wv=document.querySelector("webview.active"); var on=await wv.executeJavaScript("!!(window.__mbReaderMode&&window.__mbReaderMode.isOn())"); var root=await wv.executeJavaScript("!!document.getElementById(\\"mb-reader-root\\")"); var text=await wv.executeJavaScript("(window.__mbReaderMode&&window.__mbReaderMode.getText)?window.__mbReaderMode.getText(200):\\"\\""); return {on:on, root:root, textLen:(text||"").length};})()');
    check('阅读模式进入并渲染阅读视图', reader.on && reader.root, JSON.stringify(reader));
    check('阅读模式能取出正文', reader.textLen > 50, '长度 ' + reader.textLen);
    await shot(win, '04-reader-mode');
    await js('document.getElementById("mb-feat-reader").click()');
    await wait(1500);
    const readerOff = await js('(async function(){var wv=document.querySelector("webview.active"); return await wv.executeJavaScript("!(window.__mbReaderMode&&window.__mbReaderMode.isOn())");})()');
    check('阅读模式可退出并还原', readerOff === true);

    // ---------- 6. 整页翻译（未配置模型时应如实报错，不崩） ----------
    await js('document.getElementById("mb-feat-translate").click()');
    await wait(5000);
    await gotoSection('页面');
    const pageText = await panelText();
    check('整页翻译给出明确结果或错误提示', /翻译|模型|失败/.test(pageText), pageText.replace(/\s+/g, ' ').slice(0, 140));
    await shot(win, '05-translate');
    await closePanel();

    // ---------- 7. 整页摘要（未配置模型时应如实报错，不崩） ----------
    await js('(function(){var b=[].slice.call(document.querySelectorAll("#mb-feat-panel nav button"));})()');
    await openPanel();
    await js('(function(){var p=document.getElementById("mb-feat-panel"); var btn=p.querySelector("[data-act=summarize]"); if(btn) btn.click();})()');
    await wait(5000);
    const sumText = await panelText();
    check('整页摘要给出明确结果或错误提示', /摘要|模型|失败|正文/.test(sumText), sumText.replace(/\s+/g, ' ').slice(0, 140));
    await shot(win, '06-summary');
    await closePanel();

    // ---------- 8. 稍后读 ----------
    const rlAdd = await js('window.electronAPI.readingListAdd({url:' + JSON.stringify(base + '/article') + ', title:"诊断文章", excerpt:"摘要"})');
    check('稍后读加入成功', rlAdd && rlAdd.ok && rlAdd.list && rlAdd.list.length >= 1, JSON.stringify(rlAdd && rlAdd.item));
    const rlSet = await js('window.electronAPI.readingListSetRead(' + JSON.stringify(rlAdd.item.id) + ', true)');
    check('稍后读可标为已读', rlSet && rlSet.ok && rlSet.item && rlSet.item.read === true);
    const rlClear = await js('window.electronAPI.readingListClearRead()');
    check('稍后读可清除已读', rlClear && rlClear.ok && rlClear.removed >= 1);
    await gotoSection('稍后读');
    await shot(win, '07-reading-list');
    await closePanel();

    // ---------- 9. 广告拦截 ----------
    const abOff = await js('window.electronAPI.adblockGet()');
    check('广告拦截默认关闭', abOff && abOff.ok && abOff.config.enabled === false, JSON.stringify(abOff && abOff.config));
    const abTest = await js('window.electronAPI.adblockTest("https://doubleclick.net/a.js", "https://example.com")');
    check('内置规则能判定广告地址', abTest && abTest.blocked === true, JSON.stringify(abTest));
    const abOn = await js('window.electronAPI.adblockSet({enabled:true})');
    check('广告拦截可开启', abOn && abOn.ok && abOn.config.enabled === true);
    await js('window.electronAPI.adblockSet({enabled:false})');

    // ---------- 10. 用户脚本 ----------
    const usCode = '// ==UserScript==\n// @name 诊断脚本\n// @match ' + base + '/*\n// @run-at document-end\n// ==/UserScript==\nwindow.__mbDiagScriptRan = true;';
    const usSave = await js('window.electronAPI.userscriptSave({code:' + JSON.stringify(usCode) + '})');
    check('用户脚本保存成功', usSave && usSave.ok && usSave.script && usSave.script.meta && usSave.script.meta.name === '诊断脚本', JSON.stringify(usSave && usSave.script && usSave.script.meta));
    const usFor = await js('window.electronAPI.userscriptForUrl(' + JSON.stringify(base + '/article') + ')');
    check('用户脚本按 @match 命中', usFor && usFor.ok && usFor.scripts.length === 1);
    await gotoSection('用户脚本');
    const usPanelText = await panelText();
    check('用户脚本面板显示 @match 地址', usPanelText.indexOf(base + '/*') >= 0 && usPanelText.indexOf('未声明 @match') < 0, usPanelText.slice(0, 140));
    check('用户脚本面板提示站点配套功能走「站点功能」', usPanelText.indexOf('站点功能') >= 0);
    await closePanel();
    await js('createTab(' + JSON.stringify(base + '/article') + ', true)');
    await wait(2500);
    const ran = await js('(async function(){var wv=document.querySelector("webview.active"); return await wv.executeJavaScript("!!window.__mbDiagScriptRan");})()');
    check('用户脚本已在页面主世界执行', ran === true);
    const usDel = await js('window.electronAPI.userscriptRemove(' + JSON.stringify(usSave.script.id) + ')');
    check('用户脚本可删除', usDel && usDel.ok);

    // ---------- 11. 密码管理器 ----------
    const pwList0 = await js('window.electronAPI.passwordList()');
    check('密码列表 IPC 可用', pwList0 && pwList0.ok && Array.isArray(pwList0.entries), 'available=' + (pwList0 && pwList0.available));
    if (pwList0 && pwList0.available) {
      const pwSave = await js('window.electronAPI.passwordSave({url:' + JSON.stringify(base + '/login') + ', username:"demo", password:"s3cret!"})');
      check('密码保存成功（safeStorage 加密）', pwSave && pwSave.ok, JSON.stringify(pwSave));
      const pwList1 = await js('window.electronAPI.passwordList()');
      const entry = pwList1 && pwList1.entries && pwList1.entries[0];
      check('密码列表只回脱敏视图', !!entry && !!entry.masked && !('password' in entry), JSON.stringify(entry));
      const pwReveal = await js('window.electronAPI.passwordReveal(' + JSON.stringify(entry.id) + ')');
      check('显式查看可取回明文', pwReveal && pwReveal.ok && pwReveal.password === 's3cret!');
      let raw = '';
      try { raw = fs.readFileSync(path.join(app.getPath('userData'), 'passwords.json'), 'utf8'); } catch (_) { raw = ''; }
      check('落盘文件里没有明文密码', raw.length > 0 && raw.indexOf('s3cret!') < 0, '文件长度 ' + raw.length);
      await gotoSection('密码');
      await shot(win, '08-password-panel');
      await closePanel();
    } else {
      result.errors.push('safeStorage 不可用：密码保存路径未实测');
    }

    // ---------- 12. 登录表单检测 + 候选提示条 ----------
    await js('createTab(' + JSON.stringify(base + '/login') + ', true)');
    await wait(2800);
    const barText = await js('(function(){var b=document.getElementById("mb-feat-bar"); return b&&!b.classList.contains("hidden")?b.textContent:"";})()');
    check('检测到登录表单后提示可用已保存账号', /填充|登录表单/.test(barText), barText.slice(0, 90));
    await shot(win, '09-login-bar');
    wc.send('mb-password-candidate', { id: 'diag-fake', origin: base, url: base + '/login', username: 'demo' });
    await wait(700);
    const candBar = await js('(function(){var b=document.getElementById("mb-feat-bar"); return b&&!b.classList.contains("hidden")?b.textContent:"";})()');
    check('密码捕获候选提示条可显示（不含明文）', /保存/.test(candBar) && candBar.indexOf('s3cret') < 0, candBar.slice(0, 90));
    await shot(win, '10-password-candidate');
    await js('window.electronAPI.passwordDismissCandidate("diag-fake")');
    // 登录表单提示已验证完，这里再清掉测试密码，避免污染后续断言。
    await js('(async function(){var r=await window.electronAPI.passwordList(); var n=(r.entries||[]).length; for (var i=0;i<n;i++){ await window.electronAPI.passwordRemove(r.entries[i].id); } return n;})()');

    // ---------- 13. 字幕探测 + 下载 ----------
    await js('createTab(' + JSON.stringify(base + '/video') + ', true)');
    await wait(2800);
    await gotoSection('视频');
    const videoPanel = await panelText();
    check('视频分区列出探测到的字幕', /中文字幕/.test(videoPanel), videoPanel.replace(/\s+/g, ' ').slice(0, 160));
    await shot(win, '11-video-panel');
    await closePanel();
    const subDl = await js('window.electronAPI.subtitleDownload({track:{url:' + JSON.stringify(base + '/sub.vtt') + ', lang:"zh", label:"中文字幕"}, title:"诊断视频", referer:' + JSON.stringify(base + '/video') + '})');
    check('字幕下载成功并落盘', subDl && subDl.ok && fs.existsSync(subDl.path), JSON.stringify(subDl));

    // ---------- 14. 鼠标手势 ----------
    const gesture = await js('(function(){var t=null;try{t=tabs;}catch(e){return null;} if(!t||!t.length) return null; var a=t[t.length-1]; var before=t.length; window.__mbOnGuestMessage(a,"mb-gesture",{points:[[300,300],[180,300]],trigger:"right"}); return {before:before, after:t.length, bar:(document.getElementById("mb-feat-bar")||{}).textContent||""};})()');
    check('手势 L 被识别为「后退」且不关标签', gesture && gesture.before === gesture.after && /后退/.test(gesture.bar || ''), JSON.stringify(gesture));
    const jitter = await js('(function(){var t=null;try{t=tabs;}catch(e){return null;} var a=t[t.length-1]; var before=t.length; window.__mbOnGuestMessage(a,"mb-gesture",{points:[[300,300],[303,302]],trigger:"right"}); return {before:before, after:t.length};})()');
    check('原地抖动不算手势', jitter && jitter.before === jitter.after, JSON.stringify(jitter));

    // ---------- 15. 标签组 ----------
    await gotoSection('标签组');
    await js('document.querySelector("#mb-feat-panel [data-act=gCreate]").click()');
    await wait(700);
    const groupMark = await js('(function(){var el=document.querySelector(".tab.mb-has-group"); return el?{badge:(el.querySelector(".mb-tab-group")||{}).textContent||"", color:el.style.getPropertyValue("--mb-group-color")}:null;})()');
    check('标签组创建并标记到标签上', groupMark && groupMark.badge === '新分组', JSON.stringify(groupMark));
    await shot(win, '12-tab-groups');
    await closePanel();

    // ---------- 16. 垂直标签 ----------
    const vtabs = await js('(function(){document.body.classList.add("mb-vtabs"); var main=document.getElementById("app-main"); var bar=document.getElementById("tab-bar"); var prev=bar.previousElementSibling; var top=prev.getBoundingClientRect().bottom-main.getBoundingClientRect().top; main.style.setProperty("--mb-vtabs-top", Math.round(top)+"px"); return {cls:document.body.classList.contains("mb-vtabs"), w:Math.round(bar.getBoundingClientRect().width), top:Math.round(top)};})()');
    check('垂直标签把标签栏变成左侧竖列', vtabs.cls && vtabs.w > 150 && vtabs.w < 260, JSON.stringify(vtabs));
    // capturePage 抓的是上一帧合成结果：布局刚变必须等一帧，否则截到的是旧画面。
    await wait(800);
    const vtabs2 = await js('(function(){var bar=document.getElementById("tab-bar"); var cs=getComputedStyle(bar); return {cls:document.body.classList.contains("mb-vtabs"), pos:cs.position, dir:cs.flexDirection, w:Math.round(bar.getBoundingClientRect().width), h:Math.round(bar.getBoundingClientRect().height)};})()');
    check('垂直标签样式确实生效（等待一帧后复核）', vtabs2.cls && vtabs2.pos === 'absolute' && vtabs2.dir === 'column', JSON.stringify(vtabs2));
    await shot(win, '13-vertical-tabs');
    await js('document.body.classList.remove("mb-vtabs")');

    // ---------- 17. 标签休眠 ----------
    await gotoSection('标签休眠');
    const hibBtn = await js('(function(){var b=document.querySelector("#mb-feat-panel [data-act=hibAll]"); if(b) b.click(); return !!b;})()');
    await wait(1800);
    const hibState = await js('(function(){var t=null;try{t=tabs;}catch(e){return null;} var act=null;try{act=activeTabId;}catch(e){} var bg=t.filter(function(x){return x.id!==act;}); return {total:t.length, asleep:bg.filter(function(x){return !!x._mbHibernated;}).length};})()');
    check('休眠全部后台标签生效', hibBtn && hibState && hibState.asleep >= 1, JSON.stringify(hibState));
    await shot(win, '14-hibernate');
    await closePanel();
    const woke = await js('(function(){var t=null;try{t=tabs;}catch(e){return null;} var act=null;try{act=activeTabId;}catch(e){} var asleep=t.filter(function(x){return !!x._mbHibernated;}); if(!asleep.length) return {n:0}; var target=asleep[0]; var before=!!target._mbHibernated; setActiveTab(target.id); return {n:asleep.length, before:before};})()');
    await wait(1200);
    const wokeAfter = await js('(function(){var t=null;try{t=tabs;}catch(e){return null;} return t.filter(function(x){return !!x._mbHibernated;}).length;})()');
    check('切到休眠标签会自动唤醒', woke && woke.n > 0 && wokeAfter < woke.n, JSON.stringify({ before: woke, after: wokeAfter }));

    // ---------- 18. 无痕窗口 ----------
    const before = BrowserWindow.getAllWindows().filter(isMain).length;
    const idsBefore = new Set(BrowserWindow.getAllWindows().map(function (w) { return w.id; }));
    await js('window.electronAPI.createWindow("about:blank", "", {incognito:true})');
    await wait(4000);
    const wins = BrowserWindow.getAllWindows().filter(isMain);
    // 新窗口按 id 差集找，不能靠数组下标：getAllWindows 的顺序不保证是创建顺序。
    const inc = BrowserWindow.getAllWindows().find(function (w) { return !idsBefore.has(w.id) && isMain(w); });
    if (!inc) throw new Error('未找到新建的无痕窗口');
    let incognito = false;
    let part = '';
    try { incognito = await inc.webContents.executeJavaScript('window.electronAPI.isIncognito()', true); } catch (_) { /* ignore */ }
    try { part = await inc.webContents.executeJavaScript('(function(){var wv=document.querySelector("webview"); return wv?wv.getAttribute("partition"):"no-webview";})()', true); } catch (_) { /* ignore */ }
    check('无痕窗口已创建且 isIncognito() 为真', wins.length === before + 1 && incognito === true, '窗口数 ' + before + '→' + wins.length + '，isIncognito=' + incognito);
    check('无痕窗口里的 webview 使用内存分区', part === 'mb-incognito', String(part));
    try { await shot(inc, '15-incognito'); } catch (_) { /* ignore */ }
    try { inc.destroy(); } catch (_) { /* ignore */ }

    result.pass = result.cases.every((c) => c.ok);
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
    console.log('\n======== 新增功能诊断 ========');
    console.log('  通过 ' + result.cases.filter((c) => c.ok).length + ' / ' + result.cases.length);
    if (result.errors.length) {
      console.log('  备注：');
      result.errors.forEach((e) => console.log('   - ' + e));
    }
    console.log('  截图目录：' + OUT);
    console.log('================================');
  } catch (e) {
    result.errors.push(String((e && e.stack) || e));
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
    console.error('诊断脚本异常：', e && e.stack);
    process.exitCode = 1;
  }
  try { if (server) server.close(); } catch (_) { /* ignore */ }
  setTimeout(() => { try { app.quit(); } catch (_) { /* ignore */ } }, 600);
}).catch((e) => { console.error(e && e.stack); process.exitCode = 1; });
