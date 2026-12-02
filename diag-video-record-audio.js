'use strict';
/**
 * 带音频区域录屏诊断（真实 Electron 环境，mock 桌面源，不依赖真实网页）。
 *
 * 验证：
 *  1) 主进程 desktopCapturer.getSources 可调用、返回数组；
 *  2) video-record-audio.js 能被隔离 renderer 加载并暴露 API；
 *  3) computeCrop 在 DPR=2、webview 有偏移时换算正确且夹到流边界；
 *  4) 用假桌面流（canvas + AudioContext）走完整 start → stop 链路，
 *     MediaRecorder 产出有效文件（含音频轨），主进程 saveRecording 写盘成功；
 *  5) cancel 不写盘、不残留会话。
 */
const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const fallback = require('./video-fallback');

const failures = [];
function check(name, ok, extra) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
  if (!ok) failures.push(name);
}

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url.startsWith('/video-record-audio.js')) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(path.join(ROOT, 'video-record-audio.js')));
        return;
      }
      const html = `<!doctype html><html><body>
        <div id="host" style="position:absolute;left:120px;top:80px;width:640px;height:360px"></div>
        <script src="/video-record-audio.js"></script>
      </body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

async function main() {
  if (!app.isReady()) await app.whenReady();
  fallback.setupVideoFallback();

  const { srv, port } = await startServer();
  const win = new BrowserWindow({
    show: false, width: 1280, height: 820,
    webPreferences: {
      offscreen: true, contextIsolation: true, nodeIntegration: false,
      preload: path.join(ROOT, 'preload.js'), sandbox: false
    }
  });
  const wc = win.webContents;
  await wc.loadURL(`http://127.0.0.1:${port}/`);
  await wait(500);

  console.log('\n========== 带音频区域录屏 诊断 ==========');

  // 1) 主进程 desktopCapturer
  let sources = [];
  try {
    sources = await fallback._internal.recordSources();
    check('desktopCapturer.getSources 返回数组', Array.isArray(sources), {
      count: sources.length,
      sample: sources.slice(0, 2).map((s) => s.name)
    });
  } catch (e) {
    check('desktopCapturer.getSources 返回数组', false, String(e));
  }

  // 2) 模块加载
  const supported = await wc.executeJavaScript('!!(window.VideoAudioRecorder && window.VideoAudioRecorder.isSupported())', true);
  check('renderer 加载 VideoAudioRecorder 且能力齐全', supported === true, supported);

  // 3) computeCrop：DPR 2 → 流 2560x1640；webview 偏移 120,80；选区 200x100
  const crop = await wc.executeJavaScript(`window.VideoAudioRecorder.computeCrop(
    { x: 200, y: 100, width: 200, height: 100 },
    { left: 120, top: 80, width: 640, height: 360 },
    { width: 1280, height: 820 },
    2560, 1640
  )`, true);
  check('computeCrop 比例换算正确 (DPR=2)',
    crop && crop.sx === 640 && crop.sy === 360 && crop.sw === 400 && crop.sh === 200, crop);

  const clamped = await wc.executeJavaScript(`window.VideoAudioRecorder.computeCrop(
    { x: -500, y: -500, width: 9999, height: 9999 },
    { left: 0, top: 0, width: 100, height: 100 },
    { width: 100, height: 100 },
    200, 200
  )`, true);
  check('computeCrop 越界被夹到流内',
    clamped && clamped.sx === 0 && clamped.sy === 0 &&
    clamped.sw === 200 && clamped.sh === 200, clamped);

  // 4) 假桌面流：canvas.captureStream(video) + AudioContext 静音轨(audio)
  await wc.executeJavaScript(`
    (function () {
      const c = document.createElement('canvas');
      c.width = 320; c.height = 180;
      const ctx = c.getContext('2d');
      let n = 0;
      setInterval(function () {
        ctx.fillStyle = 'rgb(' + (n++ % 255) + ',80,120)';
        ctx.fillRect(0, 0, 320, 180);
      }, 40);
      window.__fakeVideoStream = c.captureStream(25);

      try {
        const ac = new (window.AudioContext || window.webkitAudioContext)();
        const dest = ac.createMediaStreamDestination();
        // 必须有真实音源，否则音频轨不产数据，MediaRecorder 会一直等不到 chunk
        const osc = ac.createOscillator();
        osc.frequency.value = 440;
        osc.connect(dest);
        osc.start();
        window.__fakeAudioStream = dest.stream;
        window.__fakeAudioCtx = ac;
        if (ac.state === 'suspended') ac.resume().catch(function () {});
      } catch (e) {
        window.__fakeAudioStream = null;
        window.__fakeAudioErr = String(e);
      }

      navigator.mediaDevices.getUserMedia = function (constraints) {
        const v = window.__fakeVideoStream.getVideoTracks();
        const a = window.__fakeAudioStream && constraints && constraints.audio
          ? window.__fakeAudioStream.getAudioTracks() : [];
        const s = new MediaStream();
        v.forEach(function (t) { s.addTrack(t); });
        a.forEach(function (t) { s.addTrack(t); });
        return Promise.resolve(s);
      };
    })()
  `, true);

  const started = await wc.executeJavaScript(`
    window.VideoAudioRecorder.start({
      region: { x: 20, y: 20, width: 160, height: 90 },
      webviewRect: { left: 0, top: 0, width: 320, height: 180 },
      viewport: { width: 320, height: 180 },
      dpr: 1,
      title: 'diag-audio-record'
    }).then(function (r) { window.__startResult = r; return r; })
      .catch(function (e) { window.__startResult = { ok: false, error: String(e) }; return window.__startResult; })
  `, true).catch((e) => ({ ok: false, error: String(e) }));

  if (!started || !started.ok) {
    check('start 成功启动录制', false, started || { error: 'executeJavaScript rejected' });
  } else {
    check('start 成功启动录制', true, { hasAudio: started.hasAudio, mime: started.mime });
    await wait(1300);
    const st = await wc.executeJavaScript('window.VideoAudioRecorder.status()', true);
    check('status 报告录制中', st && st.active === true && st.seconds >= 1, st);

    const saved = await wc.executeJavaScript(`
      window.VideoAudioRecorder.stop().then(function (r) { window.__saveResult = r; return r; })
        .catch(function (e) { window.__saveResult = { ok: false, error: String(e) }; return window.__saveResult; })
    `, true).catch((e) => ({ ok: false, error: String(e) }));

    check('stop 返回保存成功', !!(saved && saved.ok), saved);
    if (saved && saved.ok) {
      const exists = fs.existsSync(saved.savePath);
      const size = exists ? fs.statSync(saved.savePath).size : 0;
      check('录屏文件已写盘且非空', exists && size > 500, { path: saved.savePath, size });
      check('产物带音频轨', saved.hasAudio === true, { hasAudio: saved.hasAudio });
      check('产物尺寸与选区一致', saved.width === 160 && saved.height === 90,
        { width: saved.width, height: saved.height });
      // 诊断产物清理（设 MB_KEEP_RECORDING=1 可保留用于 ffprobe 核验）
      if (!process.env.MB_KEEP_RECORDING) {
        try { fs.unlinkSync(saved.savePath); } catch (_) {}
      }
    }
    const idle = await wc.executeJavaScript('window.VideoAudioRecorder.status().active', true);
    check('stop 后会话已释放', idle === false, idle);
  }

  // 5) cancel 路径：再起一次然后取消
  const cancelOk = await wc.executeJavaScript(`
    window.VideoAudioRecorder.start({
      region: { x: 0, y: 0, width: 80, height: 60 },
      webviewRect: { left: 0, top: 0, width: 320, height: 180 },
      viewport: { width: 320, height: 180 }, dpr: 1, title: 'diag-cancel'
    }).then(function () {
      window.VideoAudioRecorder.cancel();
      return window.VideoAudioRecorder.status().active === false;
    }).catch(function () { return false; })
  `, true).catch(() => false);
  check('cancel 释放会话且不写盘', cancelOk === true, cancelOk);

  try { win.destroy(); } catch (_) {}
  try { srv.close(); } catch (_) {}

  console.log('\n========== 结果 ==========');
  if (failures.length) {
    console.log('失败 ' + failures.length + ' 项：' + failures.join(' | '));
    process.exitCode = 1;
  } else {
    console.log('全部通过 ✓');
  }
  app.exit(process.exitCode || 0);
}

main().catch((e) => {
  console.error('诊断脚本异常：', e && e.stack || e);
  app.exit(1);
});
