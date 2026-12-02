'use strict';
/**
 * 视频下载兜底端到端诊断（无真实网络依赖）。
 *
 * 验证：
 *  1) 注入脚本能装到页面主世界，appendBuffer hook 捕获到字节；
 *  2) pull() 能取回分片且 DRM 信号正确；
 *  3) 拼接 plan 识别 fMP4/TS；
 *  4) record regionToCrop 在高分屏下的换算（纯逻辑，另一脚本已覆盖，这里做集成引用）。
 */
const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const path = require('node:path');
const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const core = require('./video-fallback-core');
const inject = require('./video-capture-inject');

const failures = [];
function check(name, ok, extra) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
  if (!ok) failures.push(name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
}

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const html = `<!doctype html><html><body>
        <video id="v" muted></video>
        <script>
          window.__testReady = false;
          try {
            const vb = new MediaSource();
            document.getElementById('v').src = URL.createObjectURL(vb);
            vb.addEventListener('sourceopen', () => {
              const sb = vb.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
              window.__sb = sb;
              window.__testReady = true;
            });
          } catch (e) { window.__testError = String(e); window.__testReady = true; }
        </script>
      </body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

async function main() {
  if (!app.isReady()) await app.whenReady();
  const { srv, port } = await startServer();
  const win = new BrowserWindow({
    show: false, width: 640, height: 480,
    webPreferences: {
      offscreen: true, contextIsolation: true, nodeIntegration: false,
      preload: path.join(ROOT, 'preload.js'), webviewTag: true, sandbox: false
    }
  });
  const wc = win.webContents;
  await wc.loadURL(`http://127.0.0.1:${port}/`);
  await wait(600);

  console.log('\n========== 视频下载兜底 诊断 ==========');

  // 1) 注入脚本
  const injected = await wc.executeJavaScript(inject.buildInjectScript(), true);
  check('注入脚本返回 true', injected === true, injected);

  // 2) 启动捕获
  await wc.executeJavaScript('window.__mbCap.start()', true);
  const status = await wc.executeJavaScript(inject.STATUS_EXPRESSION, true);
  check('捕获已开启', status && status.on === true, status);

  // 3) 触发 appendBuffer（构造 fMP4 init 片段）
  const appended = await wc.executeJavaScript(`(function(){
    if (!window.__sb) return {ok:false, why:'no sourcebuffer', err: window.__testError||''};
    try {
      var b = new ArrayBuffer(16);
      var dv = new DataView(b);
      dv.setUint32(0, 16);
      b = new Uint8Array(b);
      'ftyp'.split('').forEach(function(c,i){ b[4+i]=c.charCodeAt(0); });
      window.__sb.appendBuffer(b.buffer);
      return {ok:true};
    } catch(e) { return {ok:false, err:String(e)}; }
  })()`, true);
  check('appendBuffer 调用成功', appended && appended.ok, appended);
  await wait(200);

  // 4) pull 取回
  const snap = await wc.executeJavaScript(inject.PULL_EXPRESSION, true);
  check('pull 返回分片', snap && Array.isArray(snap.chunks) && snap.chunks.length > 0,
    snap && snap.chunks && snap.chunks.length);
  const first = snap && snap.chunks && snap.chunks[0];
  check('分片含 base64 字节', first && typeof first.b === 'string' && first.b.length > 0,
    first && first.t);
  check('分片来源=mse', first && first.t === 'mse', first && first.t);

  // 5) base64 解码 + plan
  if (first) {
    const buf = Buffer.from(first.b, 'base64');
    const plan = core.planFragmentMerge([buf]);
    check('分片识别为 fMP4', plan.format === 'fmp4', plan);
    check('含 init → concat-mp4', plan.strategy === 'concat-mp4', plan.strategy);
  }

  // 6) DRM 检测（构造 mediaKeys 假信号）
  const fakeDrm = await wc.executeJavaScript(`(function(){
    var v = document.getElementById('v');
    try { Object.defineProperty(v, 'mediaKeys', {value:{}, configurable:true}); } catch(e){}
    return window.__mbCap.status().drm;
  })()`, true);
  const drm = core.assessDrm(fakeDrm);
  check('DRM 信号 detected', drm.drm === true && drm.confidence === 'high', drm);

  // 7) 去重：重复 append **完全相同**的字节不新增
  // 必须与第 3 步构造一致：长度头 16 + 'ftyp'，否则签名不同本就该收下。
  const before = await wc.executeJavaScript('window.__mbCap.status().count', true);
  await wc.executeJavaScript(`(function(){
    if (!window.__sb) return;
    var b = new ArrayBuffer(16); var dv = new DataView(b);
    dv.setUint32(0, 16);
    var u = new Uint8Array(b);
    'ftyp'.split('').forEach(function(c,i){ u[4+i]=c.charCodeAt(0); });
    try { window.__sb.appendBuffer(b); } catch(e){}
  })()`, true);
  await wait(100);
  const after = await wc.executeJavaScript('window.__mbCap.status().count', true);
  check('相同分片被去重', after === before, { before, after });

  win.destroy();
  srv.close();

  if (failures.length) {
    console.log('\n失败 ' + failures.length + ' 项：\n - ' + failures.join('\n - '));
    app.exit(1);
  } else {
    console.log('\n全部通过：注入 / appendBuffer 捕获 / pull / DRM 检测 / 去重 / 拼接规划。');
    app.exit(0);
  }
}

main().catch((e) => {
  console.error('诊断异常：', e && e.stack || e);
  app.exit(1);
});
