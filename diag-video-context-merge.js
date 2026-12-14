'use strict';
/**
 * 端到端诊断：验证「右键视频菜单」把网络层嗅探到的源合并进来。
 *
 * 复现 Vimeo 类失效场景：guest 页面 <video> 的 currentSrc 是 blob:（MSE 播放），
 * DOM / <source> / performance 里都没有可下载地址；真实流地址 .m3u8 只出现在
 * 网络请求里。改前右键菜单只读 payload.sources → 恒显示「无可下载的视频源」；
 * 改后应与工具栏共用 buildVideoEntries，把嗅探到的 m3u8 列进右键菜单。
 *
 * 关键：加载的是真实 index.html（真实 renderer.js），断言读的是真实 DOM
 * (#context-menu-list)，不测副本。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-video-context-merge.js
 * 退出码 0 = 全通过。
 */
const { app, BrowserWindow, webContents, session } = require('electron');
const { setupAgent } = require('./agent-core');
setupAgent(); // 生产外壳加载了智能体面板，诊断脚本需注册同一组 IPC
const path = require('node:path');
const http = require('node:http');
const { setupVideoSniff } = require('./video-sniff');

const MASTER = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080',
  '/hls/v1080/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720',
  '/hls/v720/index.m3u8',
  '#EXT-X-ENDLIST'
].join('\n');
const MEDIA = [
  '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2',
  '#EXTINF:2.0,', '/hls/seg.ts', '#EXT-X-ENDLIST'
].join('\n');

// DOM 上只有一个 blob: 视频，模拟 MSE/DASH 播放器；真实地址靠页面 fetch 走网络层。
const GUEST_HTML = `<!doctype html><meta charset="utf-8"><title>vimeo-like</title>
<style>html,body{margin:0;background:#111}video{position:absolute;left:40px;top:40px;width:600px;height:320px;background:#000}</style>
<video id="v"></video>
<script>
  var v = document.getElementById('v');
  try {
    var ms = new MediaSource();
    v.src = URL.createObjectURL(ms);
  } catch (e) { v.src = 'blob:fake-mse-src'; }
  fetch('/hls/master.m3u8');
  window.__ready = true;
</script>`;

function startServer() {
  let base = '';
  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    const send = (type, body) => {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    };
    if (url === '/guest.html') return send('text/html; charset=utf-8', GUEST_HTML);
    if (url === '/hls/master.m3u8') return send('application/vnd.apple.mpegurl', MASTER);
    if (/^\/hls\/v(720|1080)\/index\.m3u8$/.test(url)) {
      return send('application/vnd.apple.mpegurl', MEDIA);
    }
    res.writeHead(404);
    res.end('nope');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve({ server, base });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
function ok(name, cond, extra) {
  if (cond) console.log('  PASS  ' + name);
  else {
    failures.push(name);
    console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : ''));
  }
}

async function main() {
  const { server, base } = await startServer();
  await app.whenReady();
  setupVideoSniff(); // 与 main.js 一致：宿主需要注册嗅探 IPC
  try { await session.defaultSession.setProxy({ mode: 'direct' }); } catch (_) {}

  // 与生产 main.js 一致的安全策略
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (_ev, wp) => {
      wp.nodeIntegration = false;
      wp.nodeIntegrationInSubFrames = false;
      wp.contextIsolation = true;
      wp.webSecurity = true;
      wp.sandbox = false;
    });
  });

  const win = new BrowserWindow({
    width: 1200, height: 860, show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: false
    }
  });
  await win.loadFile(path.join(__dirname, 'index.html'));
  await sleep(800);

  // 让 app 的首个标签指向 fixture（走真实 renderer.js 的 webview 创建链路）
  await win.webContents.executeJavaScript(`
    (function(){
      var wv = document.querySelector('#webview-container webview');
      if (!wv) return false;
      wv.src = ${JSON.stringify(base + '/guest.html')};
      return true;
    })()
  `);
  await sleep(2200); // 等 guest 加载 + fetch m3u8 + 嗅探候选入库

  // 1) 先确认 DOM 路径确实拿不到直链（复现前提成立）
  const guest = webContents.getAllWebContents().filter((wc) => wc.getType() === 'webview')[0];
  ok('webview guest 已创建', !!guest);
  if (!guest) return finish(server);
  const domSrc = await guest.executeJavaScript(
    "(function(){var v=document.getElementById('v');return v?(v.currentSrc||v.src||''):''})()"
  );
  ok('复现前提：DOM 视频无直链（blob:）', /^blob:/.test(String(domSrc)), String(domSrc));

  // 2) 确认网络嗅探抓到了 m3u8（改后右键菜单应当能拿到它）
  const sniffed = await win.webContents.executeJavaScript(`
    (function(){
      if (!window.electronAPI || !window.electronAPI.listSniffedVideos) return null;
      var wv = document.querySelector('#webview-container webview');
      return window.electronAPI.listSniffedVideos(
        wv && wv.getWebContentsId ? wv.getWebContentsId() : 0
      ).then(function(r){ return (r && r.candidates) || []; });
    })()
  `);
  const urls = (sniffed || []).map((c) => c.url);
  ok('网络嗅探抓到 master.m3u8', urls.some((u) => /master\.m3u8$/.test(u)), JSON.stringify(urls));

  // 3) 在 blob 视频上派发合成右键（走 webview-preload 的真实上下文菜单处理器）
  await guest.executeJavaScript(`
    (function(){
      var v = document.getElementById('v');
      v.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, composed: true, clientX: 300, clientY: 180
      }));
    })()
  `);
  await sleep(1000); // 等 showVideoContextMenu 的 async 嗅探查询 + 渲染

  // 4) 读真实菜单 DOM：应列出嗅探到的 HLS 源，而不是「无可下载的视频源」
  const menuText = await win.webContents.executeJavaScript(
    "(document.getElementById('context-menu-list')||{}).textContent || ''"
  );
  console.log('  [info] 右键菜单文本：' + String(menuText).trim());
  ok('右键菜单不再显示「无可下载的视频源」', !/无可下载的视频源/.test(menuText), menuText);
  ok('右键菜单列出 HLS 流（来自网络嗅探）', /HLS/.test(menuText), menuText);
  ok('右键菜单列出 1080p 清晰度', /1080p/.test(menuText), menuText);
  ok('右键菜单保留完整面板入口', /查看全部清晰度/.test(menuText), menuText);

  finish(server);
}

function finish(server) {
  try { server.close(); } catch (_) {}
  console.log('\n==== RESULT: ' + (failures.length ? 'FAILED (' + failures.length + ')' : 'ALL PASSED') + ' ====');
  setTimeout(() => app.exit(failures.length ? 1 : 0), 200);
}

const wd = setTimeout(() => {
  console.log('\n==== RESULT: FAILED (watchdog 120s) ====');
  app.exit(5);
}, 120000);
app.whenReady().then(() => {
  main().catch((e) => {
    clearTimeout(wd);
    console.error('diag error:', e && e.stack ? e.stack : e);
    app.exit(1);
  });
});
