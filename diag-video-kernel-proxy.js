'use strict';

/**
 * 端到端诊断：内核代理（video-proxy.js）。
 *
 * 复现真机场景（2026-12-05 missav.ws → c.surrit.com）：
 *   浏览器内核取得到（200），ffmpeg 直连被 403 —— 站点按连接特征拦截，补请求头无效。
 *
 * 本地模拟方式：CDN 要求 `X-MB-Kernel: 1`（只有内核代理会带）+ 完整 Referer，
 * 缺一个就 403。清单里故意放一个**跨源**分片（另一个端口 = 另一个 origin），
 * 顺带验证清单重写；再用一次 Range 请求验证透传。
 *
 * 断言：
 *   ① ffmpeg 直连上游 → 失败、0 字节
 *   ② ffmpeg 走内核代理 → 成功、产物完整，且跨源分片也经代理取到
 *   ③ Range 透传 → 206 + Content-Range
 *
 * 运行：unset ELECTRON_RUN_AS_NODE && ./node_modules/electron/dist/electron.exe --disable-gpu --no-sandbox diag-video-kernel-proxy.js
 */

const { app, session } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const proxy = require('./video-proxy');
const ff = require('./video-ffmpeg');

const FFMPEG = process.env.MB_FFMPEG || 'D:/ffmpeg/ffmpeg.exe';
// 本地 CDN 是 http：内核会按 referrer policy 拦掉「https Referer → http 目标」（降级），
// 所以这里用 http 页面地址。生产环境是 https→https，不受此影响。
const PAGE_URL = 'http://missav.ws/en/fc2-ppv-4744291';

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-kernel-'));

function makeFixture() {
  // -g 15：每秒一个关键帧，否则 testsrc 默认 GOP 很长，3 秒只会切出一个分片，
  // 清单里就没有「第 2 个分片」可供改成跨源地址。
  execFileSync(FFMPEG, [
    '-y', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0',
    '-c:a', 'aac',
    '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
    '-hls_segment_filename', path.join(dir, 'seg%02d.ts'),
    path.join(dir, 'playlist.m3u8')
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
}

/** 起一个「只认内核特征」的 CDN。 */
function startCdn(label, hits) {
  const server = http.createServer((req, res) => {
    const problems = [];
    if (req.headers['x-mb-kernel'] !== '1') problems.push('no-kernel-marker');
    // 跨源只允许 origin 形式的 Referer（内核会拦带路径的），所以这里按 origin 校验
    if (req.headers.referer !== 'http://missav.ws/') problems.push('referer=' + (req.headers.referer || '(none)'));
    hits.push({ label, url: req.url, range: req.headers.range || '', problems });
    if (problems.length) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('forbidden: ' + problems.join('; '));
      return;
    }
    const p = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
    const f = path.join(dir, p);
    if (!f.startsWith(dir) || !fs.existsSync(f)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const body = fs.readFileSync(f);
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      res.writeHead(206, {
        'Content-Type': p.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        'Content-Range': 'bytes ' + start + '-' + end + '/' + body.length,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes'
      });
      res.end(body.slice(start, end + 1));
      return;
    }
    res.writeHead(200, {
      'Content-Type': p.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
      'Content-Length': body.length,
      'Accept-Ranges': 'bytes'
    });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function runFfmpeg(url, out, descriptor) {
  return new Promise((resolve) => {
    const args = ff.buildFfmpegArgs(url, out, descriptor, '');
    const child = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (b) => { err += b.toString(); });
    child.on('close', (code) => {
      const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
      resolve({ code, size, err });
    });
  });
}

function httpGet(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { headers: headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

app.whenReady().then(async () => {
  try {
    try { await session.defaultSession.setProxy({ mode: 'direct' }); } catch (_) { /* ignore */ }
    makeFixture();

    const hits = [];
    const cdnA = await startCdn('A', hits);
    const cdnB = await startCdn('B', hits);

    // 把第 2 个分片改成**跨源绝对地址**（另一个端口 = 另一个 origin），验证清单重写
    const plPath = path.join(dir, 'playlist.m3u8');
    let pl = fs.readFileSync(plPath, 'utf8');
    let n = 0;
    pl = pl.split(/\r?\n/).map((line) => {
      const t = line.trim();
      if (!t || t.charAt(0) === '#') return line;
      n++;
      return n === 2 ? 'http://127.0.0.1:' + cdnB.port + '/' + t : line;
    }).join('\n');
    fs.writeFileSync(plPath, pl);
    ok('fixture 有 ≥2 个分片（跨源用例前提）', n >= 2, 'segments=' + n);

    const entryUrl = 'http://127.0.0.1:' + cdnA.port + '/playlist.m3u8';
    const descriptor = {
      kind: 'hls',
      ua: 'MB-UA/9',
      referer: PAGE_URL,
      pageUrl: PAGE_URL,
      extraHeaders: [
        { name: 'Referer', value: PAGE_URL },
        { name: 'Accept', value: '*/*' },
        { name: 'Sec-Fetch-Site', value: 'cross-site' }
      ]
    };

    console.log('[1] ffmpeg 直连上游（模拟站点按连接特征拦截）');
    const direct = await runFfmpeg(entryUrl, path.join(dir, 'direct.mp4'), descriptor);
    ok('直连失败', direct.code !== 0 && direct.size === 0, 'code=' + direct.code + ' size=' + direct.size);
    ok('直连拿到 403', /403|forbidden|denied/i.test(direct.err), direct.err.slice(-160));

    console.log('[2] ffmpeg 走内核代理');
    const kp = await proxy.startKernelProxy({ entryUrl, descriptor });
    const proxyUrl = kp.urlFor(entryUrl);
    ok('代理地址已生成', /^http:\/\/127\.0\.0\.1:\d+\/playlist\.m3u8$/.test(proxyUrl), proxyUrl);
    const viaProxy = await runFfmpeg(proxyUrl, path.join(dir, 'proxied.mp4'), { kind: 'hls' });
    ok('经代理下载成功', viaProxy.code === 0 && viaProxy.size > 1000,
      'code=' + viaProxy.code + ' size=' + viaProxy.size + ' ' + viaProxy.err.slice(-200));
    ok('清单经代理取到', hits.some((h) => h.label === 'A' && /playlist\.m3u8/.test(h.url) && !h.problems.length));
    ok('同源分片经代理取到', hits.some((h) => h.label === 'A' && /seg00\.ts/.test(h.url) && !h.problems.length));
    ok('跨源分片也经代理取到（清单已重写）',
      hits.some((h) => h.label === 'B' && /seg01\.ts/.test(h.url) && !h.problems.length),
      JSON.stringify(hits.filter((h) => h.label === 'B')));

    console.log('[3] Range 透传');
    const r = await httpGet(kp.urlFor('http://127.0.0.1:' + cdnA.port + '/seg00.ts'), { Range: 'bytes=0-9' });
    ok('返回 206', r.status === 206, 'status=' + r.status + ' body=' + r.body.toString().slice(0, 200));
    ok('带 Content-Range', /bytes 0-9\/\d+/.test(r.headers['content-range'] || ''), r.headers['content-range']);
    ok('长度正确', r.body.length === 10, 'len=' + r.body.length);
    ok('上游确实收到 Range', hits.some((h) => /seg00\.ts/.test(h.url) && h.range === 'bytes=0-9'));

    console.log('[4] 代理回收');
    await kp.close();
    let closed = false;
    try {
      await httpGet(kp.urlFor(entryUrl));
    } catch (_) {
      closed = true;
    }
    ok('关闭后端口不再服务', closed);

    cdnA.server.close();
    cdnB.server.close();
  } catch (e) {
    fail++;
    console.log('  FAIL  诊断脚本异常  -> ' + ((e && e.stack) || e));
  }

  console.log('\n==== RESULT: ' + pass + ' passed, ' + fail + ' failed ====');
  process.exit(fail === 0 ? 0 : 1);
});
