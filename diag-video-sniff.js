'use strict';

/**
 * 端到端验证「网络层嗅探 + 清晰度选择 + Cookie 注入」三件事。
 *
 * 起一个本地 HTTP 服务，扮演一个「带防盗链 / 要登录态」的视频站：
 *   - /hls/master.m3u8      master playlist（360p + 1080p 两个变体）
 *   - /hls/v360|v1080/...   各自的 media playlist
 *   - /hls/seg-N.ts         真实 TS 分片，**没有 Cookie 一律 403**
 *   - /media/play           无扩展名但 Content-Type: video/mp4（只有嗅探能抓到）
 *   - /                     页面：用 fetch/XHR 请求上面这些资源，并种下 Cookie
 *
 * 然后用**生产模块**验证：
 *   ① video-sniff 抓到 master.m3u8 与无扩展名 mp4（DOM 上根本没有 <video>）
 *   ② 清单被解析成两个带清晰度标签的变体
 *   ③ 用 1080p 变体走 video-download 真实下载，产物是合法 MP4
 *   ④ 服务端确认分片请求**带上了 Cookie**（否则 403，下载必然失败）
 *
 * 用法：electron --disable-gpu --no-sandbox diag-video-sniff.js
 * 退出码 0 = 全链路通过。
 */
const { app, BrowserWindow, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawnSync } = require('node:child_process');

const TMP = path.join(__dirname, '.tmp-sniff');
const OUT_DIR = path.join(TMP, 'out');
const SEG_DIR = path.join(TMP, 'seg');
const FFMPEG = process.env.MB_FFMPEG || 'D:\\ffmpeg\\ffmpeg.exe';
const WEBVIEW_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.234 Electron/31.7.7 Safari/537.36';

// 必须在 require 任何会读 userData 的模块之前改路径，避免污染真实用户配置
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(SEG_DIR, { recursive: true });
app.setPath('userData', path.join(TMP, 'userData'));
fs.mkdirSync(path.join(TMP, 'userData'), { recursive: true });
fs.writeFileSync(
  path.join(TMP, 'userData', 'settings.json'),
  JSON.stringify({ downloadDir: OUT_DIR, askWhereToSave: false }, null, 2),
  'utf8'
);
process.env.MB_FFMPEG = FFMPEG;

const sniff = require('./video-sniff');
const { startVideoDownload } = require('./video-download');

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

// 服务端请求日志：用来验证 ffmpeg 真的带上了 Cookie
const reqLog = [];
let base = '';

function makeSegments() {
  for (let i = 1; i <= 3; i++) {
    const out = path.join(SEG_DIR, 'seg-' + i + '.ts');
    const r = spawnSync(
      FFMPEG,
      [
        '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mpegts', out
      ],
      { encoding: 'utf8', timeout: 60000, windowsHide: true }
    );
    if (r.status !== 0 || !fs.existsSync(out)) {
      throw new Error('生成分片失败：' + (r.stderr || '').slice(-400));
    }
  }
}

const MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
  'v360/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1920x1080',
  'v1080/index.m3u8'
].join('\n');

function mediaPlaylist() {
  return [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    '#EXTINF:2.0,',
    '/hls/seg-1.ts',
    '#EXTINF:2.0,',
    '/hls/seg-2.ts',
    '#EXTINF:2.0,',
    '/hls/seg-3.ts',
    '#EXT-X-ENDLIST'
  ].join('\n');
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>嗅探诊断页</title>
<script>
  // 故意不用 <video>：DOM 扫描方案在这里什么都抓不到，只有网络嗅探能命中
  fetch('/hls/master.m3u8');
  var x = new XMLHttpRequest();
  x.open('GET', '/hls/master.m3u8?via=xhr');
  x.send();
  fetch('/media/play');
</script>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = req.url.split('?')[0];
      reqLog.push({ url, cookie: req.headers.cookie || '', ua: req.headers['user-agent'] || '' });
      const send = (code, type, body, extraHeaders) => {
        res.writeHead(code, Object.assign({ 'Content-Type': type }, extraHeaders || {}));
        res.end(body);
      };
      if (url === '/') {
        // 种下 Cookie：后面的分片请求必须带上它
        return send(200, 'text/html; charset=utf-8', PAGE, {
          'Set-Cookie': 'mbdiag=1; Path=/'
        });
      }
      if (url === '/hls/master.m3u8') return send(200, 'application/vnd.apple.mpegurl', MASTER);
      if (/^\/hls\/v(360|1080)\/index\.m3u8$/.test(url)) {
        return send(200, 'application/vnd.apple.mpegurl', mediaPlaylist());
      }
      if (/^\/hls\/seg-\d\.ts$/.test(url)) {
        // 门禁：没 Cookie 就是 403（模拟登录态 / 防盗链站点）
        if (!/mbdiag=1/.test(req.headers.cookie || '')) return send(403, 'text/plain', 'forbidden');
        const f = path.join(SEG_DIR, path.basename(url));
        return send(200, 'video/mp2t', fs.readFileSync(f));
      }
      if (url === '/media/play') {
        // 无扩展名，靠 Content-Type 才能认出来
        return send(200, 'video/mp4', fs.readFileSync(path.join(SEG_DIR, 'seg-1.ts')));
      }
      send(404, 'text/plain', 'nope');
    });
    server.listen(0, '127.0.0.1', () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve(server);
    });
  });
}

function isMp4(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(12);
    fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    return buf.toString('latin1', 4, 8) === 'ftyp';
  } catch (_) {
    return false;
  }
}

async function main() {
  makeSegments();
  const server = await startServer();

  await app.whenReady();
  sniff.setupVideoSniff();
  // 诊断必须直连本机，否则 ffmpeg 会把请求丢给系统代理
  await session.defaultSession.setProxy({ mode: 'direct' });

  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true } });
  await win.loadURL(base + '/');
  await sleep(1500);

  console.log('[1] 网络层嗅探');
  const listed = await sniff.listFor(win.webContents.id);
  const cands = listed.candidates || [];
  console.log('  抓到的候选：' + cands.map((c) => c.kind + ' ' + c.url.replace(base, '')).join(' | '));
  const master = cands.find((c) => c.kind === 'hls' && /master\.m3u8$/.test(c.url));
  ok('抓到 master.m3u8（页面无 <video>，DOM 扫描抓不到）', !!master);
  const extless = cands.find((c) => /\/media\/play$/.test(c.url));
  ok('抓到无扩展名媒体（靠 Content-Type）', !!extless && extless.kind === 'mp4',
    JSON.stringify(extless));

  console.log('[2] 清单解析出清晰度变体');
  const variants = (master && master.variants) || [];
  ok('解析出 2 个变体', variants.length === 2, JSON.stringify(variants));
  ok('按分辨率降序（1080p 在前）', variants[0] && variants[0].height === 1080,
    JSON.stringify(variants.map((v) => v.height)));
  ok('变体带可读标签', variants[0] && /1080p/.test(variants[0].label || ''),
    JSON.stringify(variants[0] && variants[0].label));
  ok('master 清单类型正确', master && master.manifest && master.manifest.type === 'master');
  ok('变体地址已绝对化', variants[0] && /^http/.test(variants[0].url));

  console.log('[3] 用 1080p 变体真实下载（分片要求 Cookie）');
  const target = variants[0];
  const before = reqLog.length;
  // 记录主进程发给渲染层的下载事件，失败时能看到具体原因
  const events = [];
  const origSend = win.webContents.send.bind(win.webContents);
  win.webContents.send = (ch, payload) => {
    if (ch === 'mb-download') {
      events.push(payload);
      console.log('  [event] ' + JSON.stringify(payload));
    }
    return origSend(ch, payload);
  };
  console.log('  downloadDir=' + require('./settings-store').getSetting('downloadDir'));
  const r = await startVideoDownload(
    { sender: win.webContents },
    {
      url: target.url,
      kind: 'hls',
      title: 'diag',
      quality: target.label || '',
      referer: base + '/',
      pageUrl: base + '/',
      ua: WEBVIEW_UA
    }
  );
  ok('下载任务已启动', r && r.ok, JSON.stringify(r));

  // 等产物落盘：文件存在 + 是合法 MP4 + 大小稳定
  let file = '';
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const files = fs.readdirSync(OUT_DIR).filter((f) => f.endsWith('.mp4'));
    if (files.length && isMp4(path.join(OUT_DIR, files[0]))) {
      const p = path.join(OUT_DIR, files[0]);
      const s1 = fs.statSync(p).size;
      await sleep(1200);
      if (fs.statSync(p).size === s1 && s1 > 1024) {
        file = p;
        break;
      }
    }
    await sleep(500);
  }
  ok('产物是合法 MP4（ftyp 头）且非空', !!file, 'OUT_DIR=' + fs.readdirSync(OUT_DIR).join(','));
  ok('文件名带清晰度标记', /1080p/.test(path.basename(file || '')), path.basename(file || ''));

  console.log('[4] 服务端确认 Cookie / 请求头');
  const after = reqLog.slice(before);
  const segReqs = after.filter((x) => /^\/hls\/seg-\d\.ts$/.test(x.url));
  ok('分片被请求（3 个）', segReqs.length === 3, JSON.stringify(segReqs.map((x) => x.url)));
  ok('分片请求带上了 Cookie（否则 403，下载不可能成功）',
    segReqs.length > 0 && segReqs.every((x) => /mbdiag=1/.test(x.cookie)),
    JSON.stringify(segReqs.map((x) => x.cookie)));
  ok('请求带上了指定 UA',
    segReqs.length > 0 && segReqs.every((x) => /Electron/.test(x.ua)),
    JSON.stringify(segReqs.map((x) => x.ua)));
  ok('只请求了选中的 1080p 清单',
    after.some((x) => /^\/hls\/v1080\/index\.m3u8$/.test(x.url)) &&
      !after.some((x) => /^\/hls\/v360\/index\.m3u8$/.test(x.url)),
    JSON.stringify(after.map((x) => x.url)));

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
}, 180000);

main()
  .catch((e) => {
    console.error('诊断异常：', e);
    clearTimeout(watchdog);
    app.exit(2);
  })
  .finally(() => clearTimeout(watchdog));
