'use strict';

/**
 * UI 端到端验证：真实 index.html + 真实 preload + 真实 webview，
 * 验证「嗅探候选 + 清晰度变体」确实出现在下载选择面板里，工具栏角标也正确。
 *
 * 本地起一个只提供清单的 HLS 站点（不需要分片，因为这里不下载，只验证 UI）：
 *   /            页面：用 fetch/XHR 请求 master.m3u8（故意不放 <video>）
 *   /hls/master.m3u8   两个变体（360p / 1080p）
 *   /hls/v360|v1080/index.m3u8 各变体的 media playlist
 *
 * 用法：electron --disable-gpu --no-sandbox diag-video-picker.js
 * 退出码 0 = 全过。
 */
const { app, BrowserWindow, session } = require('electron');
const { setupAgent } = require('./agent-core');
setupAgent(); // 生产外壳加载了智能体面板，诊断脚本需注册同一组 IPC
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const TMP = path.join(__dirname, '.tmp-picker');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
app.setPath('userData', path.join(TMP, 'userData'));
fs.mkdirSync(path.join(TMP, 'userData'), { recursive: true });

const sniff = require('./video-sniff');
const { setupVideoDownloads } = require('./video-download');
const { setupSettingsIpc } = require('./settings-store');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS  ' + name);
  } else {
    fail++;
    console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : ''));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MASTER = [
  '#EXTM3U',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
  'v360/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1920x1080',
  'v1080/index.m3u8'
].join('\n');
const MEDIA = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXTINF:2.0,', '/hls/seg-1.ts', '#EXT-X-ENDLIST'].join('\n');
// DASH 清单：两条视频 Representation + 一条音频 Representation（只验证 UI，不需要真分片）
const MPD = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT6.0S">
  <Period id="0">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v360" bandwidth="400000" width="640" height="360" codecs="avc1.42e01e">
        <SegmentTemplate timescale="12800" initialization="init-v360.m4s" media="seg-v360-$Number$.m4s" startNumber="1" />
      </Representation>
      <Representation id="v1080" bandwidth="2400000" width="1920" height="1080" codecs="avc1.640028">
        <SegmentTemplate timescale="12800" initialization="init-v1080.m4s" media="seg-v1080-$Number$.m4s" startNumber="1" />
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2">
        <SegmentTemplate timescale="44100" initialization="init-a128.m4s" media="seg-a128-$Number$.m4s" startNumber="1" />
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
const PAGE = `<!doctype html><meta charset="utf-8"><title>清晰度面板诊断页</title>
<script>
  fetch('/hls/master.m3u8');
  var x = new XMLHttpRequest(); x.open('GET','/hls/master.m3u8?via=xhr'); x.send();
  fetch('/dash/manifest.mpd');
</script>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = req.url.split('?')[0];
      const send = (type, body) => {
        res.writeHead(200, { 'Content-Type': type });
        res.end(body);
      };
      if (url === '/') return send('text/html; charset=utf-8', PAGE);
      if (url === '/hls/master.m3u8') return send('application/vnd.apple.mpegurl', MASTER);
      if (/^\/hls\/v(360|1080)\/index\.m3u8$/.test(url)) return send('application/vnd.apple.mpegurl', MEDIA);
      if (url === '/dash/manifest.mpd') return send('application/dash+xml', MPD);
      res.writeHead(404);
      res.end('nope');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  console.log('[diag] 启动本地服务…');
  const server = await startServer();
  const base = 'http://127.0.0.1:' + server.address().port;
  console.log('[diag] 服务就绪 ' + base);

  await app.whenReady();
  console.log('[diag] app ready，挂载嗅探与下载模块');
  sniff.setupVideoSniff();
  setupVideoDownloads();
  setupSettingsIpc();
  await session.defaultSession.setProxy({ mode: 'direct' });

  const win = new BrowserWindow({
    // show:false —— 本环境没有可用的显示输出，创建可见窗口会卡住；
    // 这里的断言只读 DOM 与样式，不依赖 CSS transition（那才需要 show:true）。
    show: false,
    width: 1280,
    height: 820,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.loadFile(path.join(__dirname, 'index.html'));
  const wc = win.webContents;
  await sleep(1200);

  // 探针：记录主进程推送到达情况（角标只靠推送刷新，主动查询是另一条路）
  await wc.executeJavaScript(`(function(){
    window.__sniffEvents = [];
    window.electronAPI.onVideoSniffUpdated(function(p){ window.__sniffEvents.push(p); });
    return true;
  })()`);

  // 让现有标签的 webview 打开诊断页
  await wc.executeJavaScript(`(function(){
    var wv = document.querySelector('webview');
    if (!wv) return 'no-webview';
    wv.src = ${JSON.stringify(base + '/')};
    return 'ok';
  })()`);
  await sleep(3000);

  console.log('[1] 工具栏角标');
  const probe = await wc.executeJavaScript(`(function(){
    var wv = document.querySelector('webview');
    return {
      guestId: wv && wv.getWebContentsId ? wv.getWebContentsId() : -1,
      events: (window.__sniffEvents||[]).map(function(p){ return (p&&p.summary)||[]; }),
      hasBtn: !!document.getElementById('video-dl')
    };
  })()`);
  console.log('  probe ' + JSON.stringify(probe));
  const badge = await wc.executeJavaScript(
    `(function(){var b=document.querySelector('#video-dl .video-badge');return b?b.textContent:'';})()`
  );
  ok('角标显示嗅探到的数量', Number(badge) >= 1, 'badge=' + JSON.stringify(badge));

  console.log('[2] 下载选择面板');
  await wc.executeJavaScript("document.getElementById('video-dl').click(); true");
  await sleep(2500);
  const panel = await wc.executeJavaScript(`(function(){
    var ov = document.querySelector('.video-picker-overlay');
    var items = Array.prototype.slice.call(document.querySelectorAll('.video-picker .vp-item'));
    return {
      visible: !!ov && !ov.classList.contains('hidden'),
      sub: (document.getElementById('vp-sub')||{}).textContent || '',
      items: items.map(function(li){
        return {
          kind: (li.querySelector('.vp-kind')||{}).textContent || '',
          meta: (li.querySelector('.vp-meta')||{}).textContent || '',
          host: (li.querySelector('.vp-host')||{}).textContent || ''
        };
      })
    };
  })()`);
  ok('面板已弹出', panel.visible, JSON.stringify(panel));
  ok('至少 2 个可选源（两个变体 + 自动选流）', panel.items.length >= 2, JSON.stringify(panel.items));
  const has1080 = panel.items.some((i) => /1080p/.test(i.kind));
  const has360 = panel.items.some((i) => /360p/.test(i.kind));
  ok('列出 1080p 变体', has1080, JSON.stringify(panel.items));
  ok('列出 360p 变体', has360, JSON.stringify(panel.items));
  ok('标签里带码率信息', panel.items.some((i) => /Mbps|Kbps/.test(i.kind)), JSON.stringify(panel.items));
  ok('副标题说明数量', /可下载源/.test(panel.sub), panel.sub);

  console.log('[2b] DASH 分轨候选');
  const dashItems = panel.items.filter((i) => /DASH/.test(i.kind));
  ok('面板列出 DASH 条目', dashItems.length >= 2, JSON.stringify(panel.items));
  ok('DASH 列出 1080p 档', dashItems.some((i) => /1080p/.test(i.kind)), JSON.stringify(dashItems));
  ok('DASH 列出 360p 档', dashItems.some((i) => /360p/.test(i.kind)), JSON.stringify(dashItems));
  ok('DASH 条目说明分轨合并', panel.items.some((i) => /分轨/.test(i.meta)), JSON.stringify(panel.items));

  console.log('[3] 面板排版不溢出');
  const layout = await wc.executeJavaScript(`(function(){
    var box = document.querySelector('.video-picker');
    var r = box.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), inView: r.top >= 0 && r.bottom <= window.innerHeight + 1 };
  })()`);
  ok('面板在可视范围内', layout.inView, JSON.stringify(layout));

  try {
    server.close();
  } catch (_) {
    /* ignore */
  }
  console.log('\n==== RESULT: ' + pass + ' passed, ' + fail + ' failed ====');
  setTimeout(() => app.exit(fail === 0 ? 0 : 1), 300);
}

const watchdog = setTimeout(() => {
  console.log('\n==== RESULT: FAILED（超时） ====');
  app.exit(3);
}, 120000);

main()
  .catch((e) => {
    console.error('诊断异常：', e);
    clearTimeout(watchdog);
    app.exit(2);
  })
  .finally(() => clearTimeout(watchdog));
