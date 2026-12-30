'use strict';

/**
 * 端到端诊断：验证「下载文件名取自视频元素周围的文字，而不是网站名」。
 *
 * 背景：下载文件名原先取页面标题，而很多站点的页面标题就是网站名（甚至干脆没有），
 * 于是同一站点下的所有视频都存成同一个名字。现在改为采集视频元素周边文字
 * （标题元素 / og:title / 页面标题 / 域名）择优出文件名。
 *
 * 覆盖四个真实场景：
 *   [A] 页面标题就是网站名，但视频上方有 <h1> → 应取 h1 的文字
 *   [B] 播放器在同源 iframe 里，标题写在父页面 → 应跨 iframe 取父页面标题
 *   [C] 页面没有任何标题元素，只有 og:title → 应取 og:title
 *   [D] 什么都没有，页面标题 == og:site_name（纯网站名）→ 应退回域名
 *
 * 用本地 HTTP 服务托管 fixture：只有真正的 http(s) 源才有正常的同源语义，
 * file:// 在 Chromium 里是非透明源，同源 iframe 穿透会失真。
 *
 * 运行：node_modules/.bin/electron --disable-gpu --no-sandbox diag-video-title.js
 * 退出码 0 = 通过，1 = 失败。
 */

const { app, BrowserWindow, webContents } = require('electron');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');

const HEAD = '<meta charset="utf-8">';

// A：页面标题/og:title 都是网站名，视频上方有 h1
const CASE_A = `<!doctype html>
<html><head>${HEAD}<title>示例视频站</title>
<meta property="og:site_name" content="示例视频站">
<meta property="og:title" content="示例视频站">
</head><body>
  <article class="video-item">
    <h1 class="video-title">红烧肉的三种做法</h1>
    <video id="v" src="/media/clip-a.mp4"></video>
  </article>
</body></html>`;

// B：播放器在同源 iframe 里，标题写在父页面
const CASE_B = `<!doctype html>
<html><head>${HEAD}<title>示例视频站</title>
<meta property="og:site_name" content="示例视频站">
</head><body>
  <h1>iframe 里的视频标题</h1>
  <iframe id="playerFrame" src="/player.html" width="640" height="360"></iframe>
</body></html>`;

// F：微博首页信息流复现场景（用户实测下载出「ColorWhiteBlackRedGreenBlueYellowMagenta.mp4」）
//   - 左栏有 <h3>自定义分组</h3>：在文档顺序上排在视频前面，但不是视频的标题
//   - 播放器里有隐藏的字幕设置面板，<select> 的选项拼成类名串
//   - 真正的标题是帖子正文
const CASE_F = `<!doctype html>
<html><head>${HEAD}<title>微博 – 随时随地发现新鲜事</title>
<style>.vjs-hidden{display:none}.layout{display:flex;gap:24px}</style>
</head><body>
  <div class="layout">
    <div class="side-panel" style="width:200px">
      <div class="panel-main">
        <h3 class="side-title">自定义分组</h3>
        <div class="side-links"><a href="#">首页</a><a href="#">最新微博</a></div>
      </div>
    </div>
    <div class="main-col" style="flex:1">
      <div class="card">
        <div class="card-text weibo-text">这是一条真实的微博正文，用来验证下载文件名取的是正文而不是别处的文字。</div>
        <div class="video-box">
          <div class="video-js">
            <video id="v" src="/media/clip-f.mp4" width="480" height="270"></video>
            <div class="vjs-modal-dialog vjs-hidden vjs-text-track-settings">
              <div class="vjs-modal-dialog-content">
                <select class="vjs-text-color">
                  <option>Color</option><option>White</option><option>Black</option><option>Red</option>
                  <option>Green</option><option>Blue</option><option>Yellow</option><option>Magenta</option>
                </select>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</body></html>`;

// E：同一页面多个视频，每个视频应拿到**自己**那一块的标题
const CASE_E = `<!doctype html>
<html><head>${HEAD}<title>示例视频站</title>
<meta property="og:site_name" content="示例视频站">
</head><body>
  <div class="feed">
    <div class="video-card"><h2 class="card-title">第一个视频 猫猫</h2><video id="v" src="/media/clip-e1.mp4"></video></div>
    <div class="video-card"><h2 class="card-title">第二个视频 狗狗</h2><video id="v" src="/media/clip-e2.mp4"></video></div>
    <div class="video-card"><h2 class="card-title">第三个视频 仓鼠</h2><video id="v" src="/media/clip-e3.mp4"></video></div>
  </div>
</body></html>`;
const PLAYER = `<!doctype html>
<html><head>${HEAD}<title>player</title></head>
<body><video id="fv" src="/media/clip-b.mp4"></video></body></html>`;

// C：没有任何标题元素，只有 og:title
const CASE_C = `<!doctype html>
<html><head>${HEAD}<title>示例视频站</title>
<meta property="og:site_name" content="示例视频站">
<meta property="og:title" content="og 里的视频标题">
</head><body><video id="v" src="/media/clip-c.mp4"></video></body></html>`;

// D：什么都没有，页面标题 == og:site_name（纯网站名）→ 只能退回域名
const CASE_D = `<!doctype html>
<html><head>${HEAD}<title>示例视频站</title>
<meta property="og:site_name" content="示例视频站">
</head><body><video id="v" src="/media/clip-d.mp4"></video></body></html>`;

function buildHostHtml(preloadUrl) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>host</title></head><body>
  <webview id="wv" src="/case-a.html" preload="${preloadUrl}"></webview>
  <script>
    window.__mbMsgs = [];
    const wv = document.getElementById('wv');
    wv.addEventListener('ipc-message', (e) => {
      window.__mbMsgs.push({ channel: e.channel, payload: e.args && e.args[0] });
    });
  </script>
</body></html>`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function guestWebContents() {
  return webContents.getAllWebContents().filter((wc) => wc.getType() === 'webview');
}

async function readMsgs(win) {
  try {
    return await win.webContents.executeJavaScript('JSON.stringify(window.__mbMsgs)').then(JSON.parse);
  } catch (_) {
    return [];
  }
}

function startServer(hostHtml) {
  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    const send = (type, body) => {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    };
    if (url === '/' || url === '/index.html') return send('text/html; charset=utf-8', hostHtml);
    if (url === '/case-a.html') return send('text/html; charset=utf-8', CASE_A);
    if (url === '/case-b.html') return send('text/html; charset=utf-8', CASE_B);
    if (url === '/case-c.html') return send('text/html; charset=utf-8', CASE_C);
    if (url === '/case-d.html') return send('text/html; charset=utf-8', CASE_D);
    if (url === '/case-e.html') return send('text/html; charset=utf-8', CASE_E);
    if (url === '/case-f.html') return send('text/html; charset=utf-8', CASE_F);
    if (url === '/player.html') return send('text/html; charset=utf-8', PLAYER);
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// 在 guest 里对指定视频派发一次合成 contextmenu（与真实右键同一条代码路径）
function syntheticContextMenu(guest, where) {
  const target =
    where === 'frame'
      ? "document.getElementById('playerFrame').contentDocument.getElementById('fv')"
      : "document.getElementById('v')";
  return guest.executeJavaScript(
    `(function(){
       var el = ${target};
       if(!el) return 'no-target';
       el.dispatchEvent(new MouseEvent('contextmenu', {
         bubbles: true, cancelable: true, composed: true,
         clientX: 10, clientY: 10
       }));
       return 'dispatched';
     })()`
  );
}

async function main() {
  const preloadUrl = pathToFileURL(path.join(__dirname, 'webview-preload.js')).href;
  const failures = [];
  const check = (name, cond, extra) => {
    if (cond) console.log('  PASS  ' + name);
    else {
      failures.push(name);
      console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : ''));
    }
  };

  const { server, port } = await startServer(buildHostHtml(preloadUrl));

  // 与 main.js 一致：webview 预加载需要 require 本地纯逻辑模块（video-detect.js），故 sandbox=false
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (_ev, webPreferences) => {
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = false;
    });
  });

  const win = new BrowserWindow({
    width: 1024,
    height: 760,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  await win.loadURL('http://127.0.0.1:' + port + '/index.html');
  await sleep(1800);

  const guests = guestWebContents();
  check('webview guest 已创建', guests.length === 1, 'count=' + guests.length);
  if (!guests.length) {
    console.log('\n==== RESULT: FAILED (webview 未创建) ====');
    server.close();
    app.exit(1);
    return;
  }
  const guest = guests[0];
  guest.setAudioMuted(true);

  const base = 'http://127.0.0.1:' + port;

  // 逐个场景：导航 → 等 preload 装好 → 派发右键 → 读回上报的标题
  const cases = [
    { id: 'A', url: base + '/case-a.html', target: 'top', want: '红烧肉的三种做法' },
    { id: 'B', url: base + '/case-b.html', target: 'frame', want: 'iframe 里的视频标题' },
    { id: 'C', url: base + '/case-c.html', target: 'top', want: 'og 里的视频标题' },
    { id: 'D', url: base + '/case-d.html', target: 'top', want: '127.0.0.1:' + port },
    { id: 'F', url: base + '/case-f.html', target: 'top', want: '这是一条真实的微博正文，用来验证下载文件名取的是正文而不是别处的文字' }
  ];
  // 期望的最终文件名：走生产用的 safeBaseName（主进程 video-ffmpeg.js 同一个函数）
  const { safeBaseName } = require('./video-ffmpeg');
  for (const c of cases) c.wantFile = safeBaseName(c.want, 'video') + '.mp4';

  for (const c of cases) {
    console.log('  [case ' + c.id + '] ' + c.url);
    // 采样起点放在导航之前：mb-videos-updated 是页面加载后上报的，
    // 落在导航之后就会漏掉它，列表标题那条断言就形同虚设。
    const before = (await readMsgs(win)).length;
    await guest.loadURL(c.url);

    // 等页面把视频上报上来。注意：预加载在 document_start 就执行，
    // 首个报告发生在 DOM 解析完成之前（列表为空），真正的视频要等
    // 2 秒的扫描周期才被发现 —— 所以这里等「非空列表」而不是固定时长。
    let list = null;
    for (let i = 0; i < 16 && !list; i++) {
      await sleep(500);
      const lists = (await readMsgs(win))
        .slice(before)
        .filter((m) => m.channel === 'mb-videos-updated');
      for (const l of lists) {
        if (Array.isArray(l.payload) && l.payload.length) {
          list = l;
          break;
        }
      }
    }
    check('case ' + c.id + '：上报了页面视频', !!list);

    // 预加载的 contextmenu 监听是装在「视频所在文档」上的。iframe 里的文档是
    // 导航后新建的，要等扫描周期（2s）重新走一遍 accessibleDocuments 才装得上，
    // 所以这里轮询重试而不是等固定时长。
    let hit = null;
    let fresh = [];
    for (let attempt = 0; attempt < 8 && !hit; attempt++) {
      const dispatched = await syntheticContextMenu(guest, c.target).catch(() => 'error');
      if (dispatched === 'no-target') {
        await sleep(800);
        continue;
      }
      await sleep(700);
      fresh = (await readMsgs(win)).slice(before);
      const hits = fresh.filter((m) => m.channel === 'mb-video-context-menu');
      hit = hits[hits.length - 1] || null;
      if (!hit) await sleep(800);
    }
    const errs = fresh.filter((m) => m.channel === 'mb-page-handler-error');
    if (errs.length) console.log('  [info] 页内处理器异常：' + JSON.stringify(errs[errs.length - 1].payload));
    check('case ' + c.id + '：收到 mb-video-context-menu', !!hit,
      'channels=' + JSON.stringify(fresh.map((m) => m.channel)));
    if (hit) {
      const t = String((hit.payload || {}).title || '');
      check('case ' + c.id + '：标题取自周边文字「' + c.want + '」', t === c.want, 'got=' + JSON.stringify(t));
      // 落到磁盘上的文件名（用户真正看到的东西）
      const fname = safeBaseName(t, 'video') + '.mp4';
      check('case ' + c.id + '：下载文件名是「' + c.wantFile + '」', fname === c.wantFile,
        'got=' + JSON.stringify(fname));
    }
    // 工具栏「下载页面视频」走的是 mb-videos-updated，标题应与右键一致
    const arr = list && Array.isArray(list.payload) ? list.payload : [];
    if (arr.length) {
      check('case ' + c.id + '：mb-videos-updated 的标题一致', String(arr[0].title) === c.want,
        'got=' + JSON.stringify(arr.map((x) => x.title)));
    }
  }


// ---------- case E：同一页面多个视频，各取各的标题 ----------
{
  const before = (await readMsgs(win)).length;
  await guest.loadURL(base + '/case-e.html');
  let arr = [];
  for (let i = 0; i < 16 && arr.length < 3; i++) {
    await sleep(500);
    const lists = (await readMsgs(win)).slice(before).filter((m) => m.channel === 'mb-videos-updated');
    for (const l of lists) {
      if (Array.isArray(l.payload) && l.payload.length >= 3) { arr = l.payload; break; }
    }
  }
  check('case E：上报了 3 个视频', arr.length >= 3, 'n=' + arr.length);
  const want = ['第一个视频 猫猫', '第二个视频 狗狗', '第三个视频 仓鼠'];
  const got = arr.map((x) => String(x.title || ''));
  check('case E：每个视频拿到自己那一块的标题',
    want.every((w) => got.indexOf(w) >= 0), 'got=' + JSON.stringify(got));
}
  // 页面级标题（mb-page-title）：跨域 iframe 里的视频 DOM 看不到，只能靠它命名
  const msgs = await readMsgs(win);
  const pageTitles = msgs.filter((m) => m.channel === 'mb-page-title').map((m) => String(m.payload || ''));
  check('上报了页面级标题', pageTitles.length > 0, JSON.stringify(pageTitles));
  check('页面级标题来自 og:title（case C）', pageTitles.indexOf('og 里的视频标题') >= 0,
    JSON.stringify(pageTitles));

  console.log('\n==== RESULT: ' + (failures.length ? 'FAILED (' + failures.length + ')' : 'ALL PASSED') + ' ====');
  server.close();
  win.destroy();
  app.exit(failures.length ? 1 : 0);
}

app.whenReady().then(() => {
  main().catch((e) => {
    console.error('[diag-video-title] 异常：', e && e.stack ? e.stack : e);
    app.exit(1);
  });
});
