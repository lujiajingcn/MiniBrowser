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
  console.log('  [info] 从真实配置复制登录态：' + srcProfile);
  const copied = copyProfileInto(srcProfile, USER_DATA);
  console.log('  [info] 已复制：' + JSON.stringify(copied));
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
  console.log('  [info] 忽略未捕获异常：' + (e && e.message ? e.message : String(e)));
});
process.on('unhandledRejection', (e) => {
  console.log('  [info] 忽略未处理拒绝：' + (e && e.message ? e.message : String(e)));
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
      console.log('  [info] 复制 ' + rel + ' 失败：' + (e && e.message));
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
      console.log('  [info] 复制目录 ' + rel + ' 失败：' + (e && e.message));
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

async function main() {
  if (!TARGET) {
    console.log('用法：electron diag-video-title-real.js "<url>" [--download]');
    app.exit(2);
    return;
  }
  const preloadUrl = pathToFileURL(path.join(__dirname, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, buildHostHtml(TARGET, preloadUrl), 'utf8');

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
  // 下载进度/完成事件是主进程用 webContents.send('mb-download', ...) 直发的，
  // 不是 ipc-message —— 必须挂钩 send 本身才能收到。
  const dlEvents = {};
  const origSend = win.webContents.send.bind(win.webContents);
  win.webContents.send = (ch, payload) => {
    if (ch === 'mb-download' && payload && payload.id) {
      (dlEvents[payload.id] = dlEvents[payload.id] || []).push(payload);
    }
    return origSend(ch, payload);
  };

  await win.loadURL(pathToFileURL(HOST_HTML).href);
  await sleep(3000);

  const guests = webContents.getAllWebContents().filter((wc) => wc.getType() === 'webview');
  check('webview guest 已创建', guests.length === 1, 'count=' + guests.length);
  if (!guests.length) {
    app.exit(1);
    return;
  }
  const guest = guests[0];
  try { guest.setAudioMuted(true); } catch (_) { /* 页面可能已跳转 */ }

  // 滚动页面：微博信息流的视频是滚到视口里才加载 src 的
  async function tryScroll() {
    try {
      await guest.executeJavaScript('try{window.scrollBy(0,900);}catch(e){}');
    } catch (e) {
      /* 页面可能正在跳转 */
    }
  }

  // 自动点播放：懒加载的视频要点一下才会有 src（微博博文页就是这种）
  async function tryPlay() {
    if (!WANT_PLAY) return;
    try {
      await guest.executeJavaScript(
        "(function(){try{" +
        "var b=document.querySelectorAll('.vjs-big-play-button,.wbpv-big-play-button,.vjs-play-button,[class*=play-btn],[class*=btn-play]');" +
        "for(var i=0;i<b.length;i++){try{b[i].click();}catch(e){}}" +
        "var v=document.querySelectorAll('video');" +
        "for(var j=0;j<v.length;j++){try{var p=v[j].play();if(p&&p.catch)p.catch(function(){});}catch(e){}}" +
        "return 1;}catch(e){return 0;}})()"
      );
    } catch (e) {
      /* 页面可能正在跳转 */
    }
  }

  console.log('  [info] 目标页面：' + TARGET);
  console.log('  [info] 等待页面上报视频（真实站点可能要十几秒）...');

  // 等一个**非空**的视频列表
  let entry = null;
  for (let i = 0; i < 90 && !entry; i++) {
    await sleep(1000);
    if (i > 2) await tryPlay();
    if (i > 1) await tryScroll();
    const msgs = await readMsgs(win);
    const lists = msgs.filter((m) => m.channel === 'mb-videos-updated');
    for (const l of lists) {
      if (Array.isArray(l.payload) && l.payload.length) {
        entry = l.payload[0];
        break;
      }
    }
  }
  check('页面上报了视频', !!entry);
  if (!entry) {
    const msgs = await readMsgs(win);
    console.log('  [info] 收到的通道：' + JSON.stringify(msgs.map((m) => m.channel)));
    app.exit(1);
    return;
  }

  // 先把上报内容打出来：即使页面随后跳转导致读不到页面信号，这次的核心结论也已经在手
  console.log('  [info] 上报条目：' + JSON.stringify({
    title: entry.title,
    pageUrl: entry.pageUrl,
    sources: (entry.sources || []).map((s) => ({ kind: s.kind, url: String(s.url || '').slice(0, 180) }))
  }, null, 2));

  // 页面可能随时跳转（微博无 Cookie 时会跳登录页），读信号要能容忍失败
  let signals = null;
  for (let attempt = 0; attempt < 6 && !signals; attempt++) {
    try {
      const g2 = webContents.getAllWebContents().filter((wc) => wc.getType() === 'webview')[0] || guest;
      signals = JSON.parse(await g2.executeJavaScript(PAGE_SIGNALS_JS));
    } catch (err) {
      signals = null;
      await sleep(1500);
    }
  }
  if (!signals) console.log('  [info] 页面已跳转/销毁，读不到页面自身信号（信号类校验跳过）');
  const { safeBaseName } = require('./video-ffmpeg');
  const title = String(entry.title || '');
  const oldTitle = (signals && (signals.title || signals.host)) || ''; // 旧行为：document.title || location.host
  const fileName = safeBaseName(title, 'video') + '.mp4';

  if (signals) console.log('  [info] 页面自身信号：' + JSON.stringify(signals, null, 2));
  console.log('  [info] 上报标题    ：' + JSON.stringify(title));
  console.log('  [info] 旧行为标题  ：' + JSON.stringify(oldTitle));
  console.log('  [info] 期望文件名  ：' + JSON.stringify(fileName));

  check('上报标题非空', !!title);
  check('上报标题不是纯域名', !signals || title !== signals.host, title);
  check(
    '上报标题与旧行为（页面标题/域名）不同 —— 说明做了改进',
    !oldTitle || title !== oldTitle,
    'title=' + JSON.stringify(title) + ' old=' + JSON.stringify(oldTitle)
  );
  // 最强的证据：标题等于页面里离视频最近的标题文字
  if (signals && signals.h1) {
    const h1n = signals.h1.replace(/\s+/g, ' ').trim();
    check('上报标题与页面首个 h1 文字一致（取自视频周边文字）', h1n === title,
      'h1=' + JSON.stringify(h1n) + ' title=' + JSON.stringify(title));
  }
  if (signals && signals.ogTitle) {
    const ogN = signals.ogTitle.replace(/\s+/g, ' ').trim();
    const ogBare = ogN.replace(/[_\-–—|·]*\s*\S+\s*$/, '');
    check('标题至少包含 og:title 的主体文字', title.indexOf(ogBare.slice(0, 8)) === 0 || ogBare.indexOf(title) === 0,
      'og=' + JSON.stringify(ogN) + ' title=' + JSON.stringify(title));
  }

  // ---- 可选：走生产下载链路，核对落盘文件名 ----
  if (WANT_DOWNLOAD) {
    const src = (entry.sources || [])[0];
    // 只要求是 http(s) 链接：微博信息流里的视频源可能是 video.weibo.com 的
    // livephoto 代理地址（URL 里没有扩展名），但生产下载链路照样能下下来。
    check('上报的源是 http(s) 链接', !!src && /^https?:\/\//i.test(src.url || ''),
      src ? src.url : 'no source');
    if (src) {
      const descriptor = {
        url: src.url,
        kind: src.kind,
        title: title, // ← 生产链路用的就是这个标题
        referer: entry.pageUrl || TARGET,
        pageUrl: entry.pageUrl || TARGET,
        ua: ''
      };
      const video = require('./video-download');
      video.setupVideoDownloads();
      const started = await video.startVideoDownload({ sender: win.webContents }, descriptor);
      console.log('  [info] 下载已启动：' + JSON.stringify({ ok: started.ok, id: started.id, url: src.url }));
      const done = await new Promise((resolve) => {
        const t0 = Date.now();
        const iv = setInterval(() => {
          const list = dlEvents[started.id] || [];
          const d = list.find((p) => p.type === 'done');
          if (d) {
            clearInterval(iv);
            resolve(d);
            return;
          }
          if (Date.now() - t0 > 600000) {
            clearInterval(iv);
            resolve(null);
          }
        }, 500);
      });
      check('生产下载链路跑完（done 事件）', !!done, JSON.stringify(dlEvents[started.id] || []).slice(0, 300));
      if (done) {
        console.log('  [info] 下载结果：' + JSON.stringify(done));
        const p = done.savePath || '';
        const base = path.basename(p);
        check('落盘文件名就是期望的文件名', base === fileName,
          'disk=' + JSON.stringify(base) + ' expect=' + JSON.stringify(fileName));
        check('产物在临时下载目录里（没污染用户下载夹）', p.indexOf(DL_DIR) === 0, p);
        let size = 0, ftyp = false;
        try {
          size = fs.statSync(p).size;
          const head = fs.readFileSync(p).slice(0, 64);
          ftyp = head.slice(4, 8).toString() === 'ftyp';
        } catch (_) {}
        check('产物非空', size > 0, 'size=' + size);
        check('产物是合法 MP4（ftyp 头）', ftyp);
        console.log('  [info] 产物：' + JSON.stringify({ path: p, size: size, ftyp: ftyp }));
      }
    }
  }

  console.log('\n==== RESULT: ' + (failures.length ? 'FAILED (' + failures.length + ')' : 'ALL PASSED') + ' ====');
  app.exit(failures.length ? 1 : 0);
}

app.whenReady().then(() => {
  main().catch((e) => {
    console.error('[diag-video-title-real] 异常：', e && e.stack ? e.stack : e);
    app.exit(1);
  });
});
