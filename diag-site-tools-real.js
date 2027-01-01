'use strict';

/**
 * 真实站点端到端验证：下载文件名是否取自「视频元素周围的文字」而不是网站名。
 *
 * 与 diag-video-title.js（本地 fixture）互补——那个验证规则本身，这个验证
 * 真实站点的 DOM 能不能真的提供到那些文字。
 *
 * 流程：
 *   ① 用**生产** webview-preload.js 打开真实网址，等页面把视频上报上来
 *   ② 从页面里读出它自己的信号（<title> / og:title / 首个 h1 / host）
 *   ③ 对比「上报的标题」与这些信号：应当来自周边文字，而不是站点名
 *   ④ --download 时走**生产** video-download 下载，并把产物名与期望文件名比对
 *
 * 用法：
 *   electron --disable-gpu --no-sandbox diag-video-title-real.js "https://example.com/page"
 *   electron --disable-gpu --no-sandbox diag-video-title-real.js "https://example.com/page" --download
 *
 * 隔离：userData 与下载目录都指向临时目录，绝不碰用户真实的设置与下载文件夹。
 */

const { app, BrowserWindow, webContents } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const TARGET = process.argv.find((a) => /^https?:\/\//.test(a)) || '';
const WANT_DOWNLOAD = process.argv.indexOf('--download') >= 0;
// --profile：把**真实** MiniBrowser 配置里的 Cookie 复制到隔离的临时 userData。
// 微博/B 站这类站点没有 Cookie 就是登录墙，视频元素根本不会加载，
// 复制过来（只读复制，不动用户原配置）才能测到真实页面上的标题。
const USE_PROFILE = process.argv.indexOf('--profile') >= 0;
// --play：页面上视频是懒加载的（微博博文页的视频要点播放才有 src），自动点一下播放
const WANT_PLAY = process.argv.indexOf('--play') >= 0;

// 每次运行用独立子目录：多个实例并行时不会互相删掉对方的临时数据
const TMP = path.join(__dirname, '.tmp-title-real-' + process.pid);
const USER_DATA = path.join(TMP, 'userdata');
const DL_DIR = path.join(TMP, 'downloads');
const HOST_HTML = path.join(TMP, 'host.html');

// 下载目录必须是临时目录：否则会在用户真实的「下载」文件夹里留垃圾
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch (_) {}
fs.mkdirSync(USER_DATA, { recursive: true });
fs.mkdirSync(DL_DIR, { recursive: true });
// 必须在 app ready 之前改 userData，否则 settings-store 会读到用户真实设置
if (USE_PROFILE) {
  const srcProfile = process.env.MB_USER_DATA_DIR
    ? path.resolve(process.env.MB_USER_DATA_DIR)
    : path.join(app.getPath('appData'), 'MiniBrowser');
  say('  [info] 从真实配置复制登录态：' + srcProfile);
  const copied = copyProfileInto(srcProfile, USER_DATA);
  say('  [info] 已复制：' + JSON.stringify(copied));
}
app.setPath('userData', USER_DATA);
// 注意：settings.json 必须在复制之后写，否则会被真实配置里的同名文件盖掉
fs.writeFileSync(
  path.join(USER_DATA, 'settings.json'),
  JSON.stringify({ downloadDir: DL_DIR }, null, 2),
  'utf8'
);

// 页面跳转（微博无 Cookie 时会跳登录页）会让 guest 的渲染帧被销毁，
// Electron 内部会抛出 "Render frame was disposed" —— 诊断脚本里忽略即可。
process.on('uncaughtException', (e) => {
  say('  [info] 忽略未捕获异常：' + (e && e.message ? e.message : String(e)));
});
process.on('unhandledRejection', (e) => {
  say('  [info] 忽略未处理拒绝：' + (e && e.message ? e.message : String(e)));
});

// 复制真实配置里跟登录态相关的部分（只读源文件，目标在临时目录里）
function copyProfileInto(srcDir, dstDir) {
  const copied = [];
  const copyOne = (rel) => {
    const s = path.join(srcDir, rel);
    const d = path.join(dstDir, rel);
    try {
      if (!fs.existsSync(s) || !fs.statSync(s).isFile()) return;
      fs.mkdirSync(path.dirname(d), { recursive: true });
      try {
        fs.copyFileSync(s, d);
      } catch (e) {
        // 文件被正在运行的实例占用时，copyFile 会失败：退回到自己读写
        fs.writeFileSync(d, fs.readFileSync(s));
      }
      copied.push(rel);
    } catch (e) {
      say('  [info] 复制 ' + rel + ' 失败：' + (e && e.message));
    }
  };
  const copyDir = (rel) => {
    const s = path.join(srcDir, rel);
    const d = path.join(dstDir, rel);
    try {
      if (!fs.existsSync(s)) return;
      fs.mkdirSync(d, { recursive: true });
      const names = fs.readdirSync(s);
      for (let i = 0; i < names.length; i++) copyOne(path.join(rel, names[i]));
    } catch (e) {
      say('  [info] 复制目录 ' + rel + ' 失败：' + (e && e.message));
    }
  };
  // Local State 里有 os_crypt.encrypted_key（DPAPI 保护，同一 Windows 账号可解密）
  copyOne('Local State');
  copyOne('Network/Cookies');
  copyOne('Network/Cookies-journal');
  copyOne('Network/Network Persistent State');
  copyDir('Local Storage');
  return copied;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = [];
function check(name, cond, extra) {
  if (cond) console.log('  PASS  ' + name);
  else {
    failures.push(name);
    console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : ''));
  }
}

function buildHostHtml(guestUrl, preloadUrl) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>host</title>
<style>html,body{margin:0;height:100%}webview{position:absolute;inset:0;width:100%;height:100%}</style>
</head><body>
  <webview id="wv" src="${guestUrl}" preload="${preloadUrl}"></webview>
  <script>
    window.__mbMsgs = [];
    const wv = document.getElementById('wv');
    wv.addEventListener('ipc-message', (e) => {
      window.__mbMsgs.push({ channel: e.channel, payload: e.args && e.args[0] });
    });
  </script>
</body></html>`;
}

async function readMsgs(win) {
  try {
    return await win.webContents.executeJavaScript('JSON.stringify(window.__mbMsgs)').then(JSON.parse);
  } catch (_) {
    return [];
  }
}

// 页面自己的信号：用来判断「上报标题」到底来自哪
const PAGE_SIGNALS_JS = `(function(){
  function txt(el){ return el ? String(el.textContent||'').replace(/\\s+/g,' ').trim() : ''; }
  function meta(p){
    var el=document.querySelector('meta[property="'+p+'"], meta[name="'+p+'"]');
    return el ? String(el.getAttribute('content')||'').trim() : '';
  }
  var h1=document.querySelector('h1');
  return JSON.stringify({
    title: String(document.title||''),
    ogTitle: meta('og:title'),
    siteName: meta('og:site_name'),
    h1: txt(h1),
    h1Tag: h1 ? h1.tagName : '',
    host: String(location.host||'')
  });
})()`;


// ---------- 站点专属功能诊断专用 ----------
// 注意：给 Electron 脚本多传位置参数会让进程静默退出，参数一律走环境变量。
const FEAT_ID = process.env.MB_STT_FEAT || 'zhihu-answers';
const STT_URL = process.env.MB_STT_URL || TARGET;
const REGISTRY_FILE = path.join(process.env.MB_USER_DATA_DIR || path.join(app.getPath('appData'), 'MiniBrowser'), 'site-tools.json');

function featureConfig(fid) {
  try {
    const doc = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    for (const s of (doc.sites || [])) {
      for (const f of (s.features || [])) {
        if (f.id === fid) return { site: s, feature: f };
      }
    }
  } catch (e) { say('  [info] 读注册表失败：' + (e && e.message)); }
  return null;
}

// 从生产代码 site-tools-ui.js 里取出 guestInstall（页面内提取引擎）
function extractGuestInstall() {
  const s = fs.readFileSync(path.join(__dirname, 'site-tools-ui.js'), 'utf8');
  const at = s.indexOf('function guestInstall(fid, cfg, savedIds)');
  if (at < 0) throw new Error('site-tools-ui.js 里找不到 guestInstall');
  let depth = 0, end = -1;
  for (let i = s.indexOf('{', at); i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  const body = s.slice(at, end).replace(/^function guestInstall/, 'function');
  return eval('(' + body + ')');
}

// DOM 普查：把页面上真实存在的候选选择器与祖先链打出来
function censusCode(sel) {
  const sels = ['.AnswerItem', '.List-item', '.ContentItem', '[data-zop]', 'article.woo-panel-main',
    '.woo-panel-main', '.RichText', '.ContentItem-time', '[itemprop="acceptedAnswer"]',
    '[class*="Answer"]', '[class*="woo-panel"]', '[class*="tweet"]'];
  return '(function (sel) {' +
    'var counts = {};' +
    'for (var i = 0; i < sels.length; i++) {' +
    'try { counts[sels[i]] = document.querySelectorAll(sels[i]).length; } catch (e) { counts[sels[i]] = "ERR"; }' +
    '}' +
    'var selCount = -1;' +
    'try { selCount = document.querySelectorAll(sel).length; } catch (e) { selCount = "ERR"; }' +
    'var chains = [];' +
    'var rich = document.querySelectorAll(".RichText, .wbpro-feed-content, article.woo-panel-main");' +
    'for (var r = 0; r < Math.min(rich.length, 3); r++) {' +
    'var chain = []; var el = rich[r];' +
    'for (var k = 0; k < 8 && el; k++) {' +
    'chain.push(el.tagName + "." + String(el.className || "").split(/\s+/).filter(Boolean).slice(0, 3).join("."));' +
    'el = el.parentElement;' +
    '}' +
    'chains.push(chain);' +
    '}' +
    'return { sel: sel, selCount: selCount, counts: counts, chains: chains,' +
    'title: String(document.title || "").slice(0, 50), url: location.href };' +
    '})(' + JSON.stringify(sel) + ');';
}

// 日志同时写文件：进程卡住时终端里的输出可能还没刷出来
const LOG = path.join(__dirname, 'diag-site-tools-real.log');
function say(line) {
  console.log(line);
  try { fs.appendFileSync(LOG, String(line) + '\n', 'utf8'); } catch (_) { }
}

// executeJavaScript 加超时：页面卡住时不能无限等
function js(guest, code, ms) {
  return Promise.race([
    guest.executeJavaScript(code, true),
    new Promise(function (resolve) { setTimeout(function () { resolve('__TIMEOUT__'); }, ms || 15000); })
  ]);
}
async function main() {
  if (!STT_URL) {
    console.log('用法：设置 MB_STT_URL / MB_STT_FEAT 后运行 electron diag-site-tools-real.js [--profile]');
    app.exit(2);
    return;
  }
  const preloadUrl = pathToFileURL(path.join(__dirname, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, buildHostHtml(STT_URL, preloadUrl), 'utf8');

  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (_ev, wp) => {
      wp.nodeIntegration = false;
      wp.nodeIntegrationInSubFrames = false;
      wp.contextIsolation = true;
      wp.sandbox = false;
    });
  });

  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  // 不 await：父页面 load 可能被子页面（知乎是重型 SPA）拖住，等它会把诊断卡死
  win.loadURL(pathToFileURL(HOST_HTML).href).catch(function () { });
  await sleep(3000);

  const guests = webContents.getAllWebContents().filter(function (wc) { return wc.getType() === 'webview'; });
  check('webview guest 已创建', guests.length === 1, 'count=' + guests.length);
  if (!guests.length) { app.exit(1); return; }
  const guest = guests[0];
  try { guest.setAudioMuted(true); } catch (_) { }

  let ready = '';
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    ready = await js(guest, 'document.readyState', 8000);
    if (ready === '__TIMEOUT__') { ready = 'TIMEOUT'; break; }
    if (ready === 'complete') break;
  }
  check('页面加载完成', ready === 'complete', ready);
  let realUrl = '';
  try { realUrl = guest.getURL(); } catch (_) { }
  say('  [info] 目标 URL：' + STT_URL);
  say('  [info] 实际 URL：' + realUrl);
  await sleep(3000);

  say('  [info] 功能 id：' + FEAT_ID);
  const hit = featureConfig(FEAT_ID);
  if (!hit) { check('注册表里有这个功能', false, FEAT_ID); app.exit(2); return; }
  const cfg = hit.feature.config || {};
  say('  [info] 卡片选择器：' + (cfg.cardSelector || '(空)'));
  say('  [info] 站点匹配：' + JSON.stringify(hit.site.match));

  const guestInstall = extractGuestInstall();
  const installCode = '(' + guestInstall.toString() + ')(' + JSON.stringify(FEAT_ID) + ',' + JSON.stringify(cfg) + ',[])';
  let injectOk = false, injectErr = '';
  try {
    const r = await js(guest, installCode, 20000);
    if (r === '__TIMEOUT__') injectErr = 'executeJavaScript 超时（20s）';
    else injectOk = true;
  } catch (e) { injectErr = (e && e.message) || String(e); }
  check('executeJavaScript 注入成功（页面 CSP 没挡住）', injectOk, injectErr);

  let poll = null;
  try {
    poll = await js(guest, 'window.__mbSiteTools&&window.__mbSiteTools[' + JSON.stringify(FEAT_ID) + ']?window.__mbSiteTools[' + JSON.stringify(FEAT_ID) + '].poll():null', 20000);
    if (poll === '__TIMEOUT__') poll = 'TIMEOUT';
  } catch (e) { say('  [info] 轮询失败：' + ((e && e.message) || String(e))); }
  say('  [info] 引擎状态：' + JSON.stringify(poll));
  check('引擎认到卡片（total > 0）', !!(poll && poll.ok && poll.total > 0), JSON.stringify(poll));

  let census = null;
  try {
    census = await js(guest, censusCode(cfg.cardSelector || '.mb-nothing'), 20000);
    if (census === '__TIMEOUT__') census = 'TIMEOUT';
  } catch (e) { say('  [info] 普查失败：' + ((e && e.message) || String(e))); }
  if (census) {
    say('  [info] DOM 普查：' + JSON.stringify(census, null, 2));
  }
}

