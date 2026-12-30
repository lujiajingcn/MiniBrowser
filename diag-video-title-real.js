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

const TMP = path.join(__dirname, '.tmp-title-real');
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
app.setPath('userData', USER_DATA);
fs.writeFileSync(
  path.join(USER_DATA, 'settings.json'),
  JSON.stringify({ downloadDir: DL_DIR }, null, 2),
  'utf8'
);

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
  guest.setAudioMuted(true);

  console.log('  [info] 目标页面：' + TARGET);
  console.log('  [info] 等待页面上报视频（真实站点可能要十几秒）...');

  // 等一个**非空**的视频列表
  let entry = null;
  for (let i = 0; i < 90 && !entry; i++) {
    await sleep(1000);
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

  const signals = JSON.parse(await guest.executeJavaScript(PAGE_SIGNALS_JS));
  const { safeBaseName } = require('./video-ffmpeg');
  const title = String(entry.title || '');
  const oldTitle = signals.title || signals.host; // 旧行为：document.title || location.host
  const fileName = safeBaseName(title, 'video') + '.mp4';

  console.log('  [info] 页面自身信号：' + JSON.stringify(signals, null, 2));
  console.log('  [info] 上报标题    ：' + JSON.stringify(title));
  console.log('  [info] 旧行为标题  ：' + JSON.stringify(oldTitle));
  console.log('  [info] 期望文件名  ：' + JSON.stringify(fileName));

  check('上报标题非空', !!title);
  check('上报标题不是纯域名', title !== signals.host, title);
  check(
    '上报标题与旧行为（页面标题/域名）不同 —— 说明做了改进',
    title !== oldTitle,
    'title=' + JSON.stringify(title) + ' old=' + JSON.stringify(oldTitle)
  );
  // 最强的证据：标题等于页面里离视频最近的标题文字
  if (signals.h1) {
    const h1n = signals.h1.replace(/\s+/g, ' ').trim();
    check('上报标题与页面首个 h1 文字一致（取自视频周边文字）', h1n === title,
      'h1=' + JSON.stringify(h1n) + ' title=' + JSON.stringify(title));
  }
  if (signals.ogTitle) {
    const ogN = signals.ogTitle.replace(/\s+/g, ' ').trim();
    const ogBare = ogN.replace(/[_\-–—|·]*\s*\S+\s*$/, '');
    check('标题至少包含 og:title 的主体文字', title.indexOf(ogBare.slice(0, 8)) === 0 || ogBare.indexOf(title) === 0,
      'og=' + JSON.stringify(ogN) + ' title=' + JSON.stringify(title));
  }

  // ---- 可选：走生产下载链路，核对落盘文件名 ----
  if (WANT_DOWNLOAD) {
    const src = (entry.sources || [])[0];
    check('上报的源可直接下载', !!src && /\.webm|\.ogv|\.mp4|\.m4v/i.test(src.url),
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
