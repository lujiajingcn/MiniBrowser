'use strict';

/**
 * 视频下载兜底（主进程）。
 *
 * 两条路：
 *   ① 无 DRM —— video-capture-inject.js 在页面主世界 hook appendBuffer/fetch/XHR，
 *      把播放器实际收到的原始分片指纹+base64 拉回主进程，按序落盘、拼接、
 *      用 ffmpeg 转封装为 MP4。拿到的是与播放器完全一致的字节（含鉴权态）。
 *   ② 有 DRM —— 明文不经过 JS（CDM 直接送显），捕获不到；改用 CDP
 *      Page.startScreencast 抓帧，按用户选定的页面区域裁剪后由 ffmpeg 合成 MP4。
 *
 * 设计原则：
 *   - 兜底是「附加能力」，失败不应影响既有下载流程（所有 IPC 都吞异常）；
 *   - 分片只在内存暂存，用户点「完成」才落盘，取消即丢弃；
 *   - 捕获脚本注入幂等，webContents 重建后重新注入即可。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ipcMain, webContents, BrowserWindow, app, desktopCapturer } = require('electron');

const core = require('./video-fallback-core');
const inject = require('./video-capture-inject');
const { getSetting } = require('./settings-store');
const { ffmpegCandidates, escapeConcatPath } = require('./video-ffmpeg');
const { uniquePath } = require('./downloads');

const sessions = new Map(); // sessionId -> 捕获会话
let pollTimer = null;
let recorder = null; // 当前录屏会话

function findFfmpeg() {
  const isFile = (p) => {
    try { return !!p && fs.existsSync(p) && fs.statSync(p).isFile(); } catch (_) { return false; }
  };
  const list = [];
  try {
    const configured = getSetting('ffmpegPath');
    if (configured) list.push(configured);
  } catch (_) {}
  if (process.env && process.env.MB_FFMPEG) list.push(process.env.MB_FFMPEG);
  try {
    const p = require('ffmpeg-static');
    if (p) list.push(p);
  } catch (_) {}
  ffmpegCandidates(process.platform).forEach((p) => list.push(p));
  for (let i = 0; i < list.length; i++) {
    if (list[i] !== 'ffmpeg' && isFile(list[i])) return list[i];
  }
  return 'ffmpeg';
}

function downloadDir() {
  try { return getSetting('downloadDir') || app.getPath('downloads'); } catch (_) { return os.homedir(); }
}

function push(win, payload) {
  if (win && win.webContents && !win.isDestroyed()) {
    try { win.webContents.send('mb-fallback', payload); } catch (_) {}
  }
}

// ---------- 分片捕获 ----------

async function resolveGuest(guestId) {
  const all = webContents.getAllWebContents();
  let wc = all.find((w) => w.id === Number(guestId));
  if (wc && wc.getType && wc.getType() === 'webview') return wc;
  // 兜底：取最近的 webview（单标签场景）
  wc = all.filter((w) => w.getType && w.getType() === 'webview').slice(-1)[0];
  return wc || null;
}

async function startCapture(event, payload) {
  const p = payload || {};
  const guest = await resolveGuest(p.guestId);
  if (!guest) return { ok: false, error: '找不到当前网页的 webContents' };

  const id = core.makeSessionId(Date.now(), Math.random().toString(36).slice(2));
  const win = BrowserWindow.fromWebContents(event.sender);
  sessions.set(id, {
    id, guestId: guest.id, win,
    guest,
    title: p.title || 'video',
    pageUrl: p.pageUrl || '',
    chunks: [],      // {b64, via, url}
    drm: null,
    polling: false
  });

  try {
    // 注入脚本（幂等）+ 启动捕获，一次 executeJavaScript 完成
    await guest.executeJavaScript(inject.buildStartExpression(), true);
  } catch (e) {
    sessions.delete(id);
    return { ok: false, error: '注入捕获脚本失败：' + (e && e.message) };
  }

  startPolling();
  push(win, { type: 'capture-started', sessionId: id });
  return { ok: true, sessionId: id };
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (!sessions.size) return;
    for (const rec of sessions.values()) {
      if (rec.polling) continue;
      rec.polling = true;
      try {
        if (rec.guest.isDestroyed()) continue;
        const snapshot = await rec.guest.executeJavaScript(inject.PULL_EXPRESSION, true);
        if (snapshot && Array.isArray(snapshot.chunks) && snapshot.chunks.length) {
          for (const c of snapshot.chunks) {
            if (rec.chunks.length < 20000) rec.chunks.push(c);
          }
        }
        if (snapshot && snapshot.drm) rec.drm = core.assessDrm(snapshot.drm);
        push(rec.win, {
          type: 'capture-progress',
          sessionId: rec.id,
          count: rec.chunks.length,
          drm: rec.drm
        });
      } catch (_) {
        /* 页面跳转 / 销毁：等下一次或用户取消 */
      } finally {
        rec.polling = false;
      }
    }
  }, 700);
}

async function stopPollingIfIdle() {
  if (pollTimer && !sessions.size) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** 查询当前捕获会话的 DRM 状态与分片数（不需要 sessionId，取最近一个）。 */
function captureStatus() {
  const rec = Array.from(sessions.values()).slice(-1)[0];
  if (!rec) return { ok: false, active: false };
  return {
    ok: true,
    active: true,
    sessionId: rec.id,
    count: rec.chunks.length,
    drm: rec.drm || core.assessDrm({})
  };
}

/** 取消并丢弃分片。 */
function cancelCapture() {
  const ids = Array.from(sessions.keys());
  for (const id of ids) {
    const rec = sessions.get(id);
    if (rec && rec.guest && !rec.guest.isDestroyed()) {
      try { rec.guest.executeJavaScript(inject.STOP_EXPRESSION, true).catch(() => {}); } catch (_) {}
    }
    sessions.delete(id);
  }
  stopPollingIfIdle();
  return { ok: true };
}

/** 把捕获到的分片拼接成 MP4（无 DRM 路径）。 */
async function finishCapture(event, payload) {
  const p = payload || {};
  const rec = sessions.get(p.sessionId) || Array.from(sessions.values()).slice(-1)[0];
  if (!rec) return { ok: false, error: '没有进行中的捕获' };
  const win = rec.win || BrowserWindow.fromWebContents(event.sender);

  try {
    if (rec.guest && !rec.guest.isDestroyed()) {
      await rec.guest.executeJavaScript(inject.STOP_EXPRESSION, true);
    }
  } catch (_) {}

  if (!rec.chunks.length) {
    sessions.delete(rec.id);
    stopPollingIfIdle();
    return { ok: false, error: '没有捕获到任何分片（视频可能尚未播放或受 DRM 保护）', drm: rec.drm };
  }

  const buffers = [];
  for (const c of rec.chunks) {
    try { buffers.push(Buffer.from(c.b, 'base64')); } catch (_) {}
  }
  const plan = core.planFragmentMerge(buffers);
  const merged = core.concatFragments(buffers);

  const dir = downloadDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const outName = String(rec.title || 'video').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 80) || 'video';
  const savePath = uniquePath(dir, (outName || 'video') + '.mp4');

  // 直接写入拼接结果；fMP4 本身可播放，TS 需要转封装
  try {
    fs.writeFileSync(savePath, merged);
  } catch (e) {
    sessions.delete(rec.id);
    stopPollingIfIdle();
    return { ok: false, error: '写入文件失败：' + (e && e.message) };
  }

  let finalPath = savePath;
  let warning = '';
  if (plan.format === 'ts') {
    // TS → MP4 转封装（-c copy 无损）
    const tmp = savePath + '.remux.mp4';
    const ok = await runFfmpeg([
      '-y', '-i', savePath, '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
      '-movflags', '+faststart', tmp
    ], 300000);
    let renamed = false;
    if (ok) {
      try { fs.renameSync(tmp, savePath); renamed = true; } catch (_) {}
    }
    if (!renamed) {
      // 转封装失败不能谎报成功：清掉半成品 tmp，把产物按 .ts 保存（拼接的 TS 流
      // 用 VLC/PotPlayer 等仍可播放），并在结果里如实说明。旧实现失败后仍回
      // ok:true，用户拿到的是扩展名 .mp4、内容实为原始 TS 字节的文件。
      try { fs.unlinkSync(tmp); } catch (_) {}
      const tsPath = savePath.replace(/\.mp4$/i, '.ts');
      try {
        fs.renameSync(savePath, tsPath);
        finalPath = tsPath;
        warning = 'TS 转封装 MP4 失败，已按 .ts 保存（VLC/PotPlayer 等可播放）';
      } catch (_) {
        sessions.delete(rec.id);
        stopPollingIfIdle();
        return { ok: false, error: '转封装失败且无法改名为 .ts：' + savePath };
      }
    }
  } else if (plan.format === 'fmp4' && plan.initSegments === 0) {
    // 缺 init 段的 fMP4 拼接后没有 moov 元数据，实际上无从修复——如实告知，
    // 不再沿用 core 里「需 ffmpeg 尝试修复」的虚假承诺。
    warning = 'fMP4 分片缺少 init 段，拼接产物可能无法播放（缺少 moov 元数据）';
  } else if (plan.format === 'unknown') {
    warning = '分片格式未识别，拼接产物可能无法播放';
  }

  const result = {
    ok: true,
    savePath: finalPath,
    sessionId: rec.id,
    count: rec.chunks.length,
    format: plan.format,
    strategy: plan.strategy,
    note: warning ? (plan.note ? plan.note + '；' + warning : warning) : plan.note,
    drm: rec.drm
  };
  sessions.delete(rec.id);
  stopPollingIfIdle();
  push(win, { type: 'capture-done', ...result });
  return result;
}

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(findFfmpeg(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (_) { resolve(false); return; }
    let err = '';
    let settled = false;
    let timer = null;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    // 可选超时：不传则 ffmpeg 挂起时 Promise 永不 resolve、调用它的 IPC 跟着挂死。
    // 只给转封装这类秒级~分钟级的 -c copy 操作传；区域录屏的 libx264 编码
    // 可能合法地跑很久，由用户取消，不设超时。
    if (timeoutMs) {
      timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch (_) { /* ignore */ }
        finish(false);
      }, timeoutMs);
    }
    child.stderr.on('data', (b) => { err += String(b).slice(0, 2000); });
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

// ---------- CDP 区域录屏 ----------

async function startRecording(event, payload) {
  const p = payload || {};
  const guest = await resolveGuest(p.guestId);
  if (!guest) return { ok: false, error: '找不到当前网页' };
  if (recorder) return { ok: false, error: '已有录屏进行中' };

  const region = p.region || { x: 0, y: 0, width: 800, height: 450 };
  if (!core.isValidRegion(region)) return { ok: false, error: '选区太小' };

  const tmpDir = path.join(os.tmpdir(), 'mb-record-' + Date.now().toString(36));
  fs.mkdirSync(tmpDir, { recursive: true });

  recorder = {
    guest,
    debugger: guest.debugger,
    attached: false,
    tmpDir,
    frames: [],
    region,
    dpr: Number(p.deviceScaleFactor) || 1,
    title: p.title || 'recording',
    win: BrowserWindow.fromWebContents(event.sender),
    lastTs: 0
  };

  try {
    recorder.debugger.attach('1.3');
    recorder.attached = true;
    recorder.onMessage = (_e, method, params) => {
      if (method !== 'Page.screencastFrame' || !recorder) return;
      try {
        const idx = recorder.frames.length;
        const file = path.join(recorder.tmpDir, 'f-' + String(idx).padStart(6, '0') + '.jpg');
        fs.writeFileSync(file, Buffer.from(params.data, 'base64'));
        const ts = params.metadata && params.metadata.timestamp ? params.metadata.timestamp * 1000 : Date.now();
        recorder.frames.push({ file, ts, meta: params.metadata || {} });
        try { recorder.debugger.sendCommand('Page.screencastFrameAck', { sessionId: params.sessionId }); } catch (_) {}
        push(recorder.win, { type: 'record-progress', frames: recorder.frames.length });
      } catch (_) {}
    };
    recorder.debugger.on('message', recorder.onMessage);
    await recorder.debugger.sendCommand('Page.enable');
    await recorder.debugger.sendCommand('Page.startScreencast', {
      format: 'jpeg', quality: 80, everyNthFrame: 1, maxWidth: 1280, maxHeight: 720
    });
    return { ok: true };
  } catch (e) {
    cleanupRecorder();
    return { ok: false, error: '启动录屏失败：' + (e && e.message) };
  }
}

function cleanupRecorder() {
  if (!recorder) return;
  try {
    if (recorder.attached) {
      recorder.debugger.sendCommand('Page.stopScreencast').catch(() => {});
      recorder.debugger.detach();
    }
  } catch (_) {}
  if (recorder.onMessage) {
    try { recorder.debugger.removeListener('message', recorder.onMessage); } catch (_) {}
  }
  recorder = null;
}

/** 停止录屏，用ffmpeg把帧序列+选区裁剪合成为MP4（按时间戳保持时长）。 */
async function stopRecording(event, payload) {
  if (!recorder) return { ok: false, error: '没有进行中的录屏' };
  const rec = recorder;
  const frames = rec.frames.slice();
  cleanupRecorder();

  if (!frames.length) {
    try { fs.rmSync(rec.tmpDir, { recursive: true, force: true }); } catch (_) {}
    return { ok: false, error: '没有捕获到任何画面帧' };
  }

  // 以首帧元数据里的 deviceWidth/Height 为帧实际尺寸。
  // screencast 帧已被 CDP 按 maxWidth/maxHeight 缩放，所以用户选区（CSS 像素）
  // 到帧像素的换算系数 = 帧宽 / 页面 CSS 视口宽（而非 dpr）。
  // regionToCrop 的 deviceScaleFactor 参数正好用来承载这个「帧/CSS」比例。
  const meta = frames[0].meta || {};
  const frameW = Number(meta.deviceWidth) || 1280;
  const frameH = Number(meta.deviceHeight) || 720;
  let cssViewportW = 0;
  try {
    cssViewportW = await rec.guest.executeJavaScript('window.innerWidth || 0', true);
  } catch (_) {}
  const frameToCss = cssViewportW > 0 ? frameW / cssViewportW : 1;
  const crop = core.regionToCrop(rec.region, frameToCss, { width: frameW, height: frameH });

  // 生成 concat 列表：每帧带真实时长，避免可变帧率导致音画/时长错位
  const listFile = path.join(rec.tmpDir, 'list.txt');
  let list = '';
  for (let i = 0; i < frames.length; i++) {
    const cur = frames[i].ts;
    const nxt = i + 1 < frames.length ? frames[i + 1].ts : cur + 100;
    const dur = Math.max(20, Math.min(2000, nxt - cur)) / 1000;
    // escapeConcatPath：反斜杠转正斜杠 + 单引号按 shell 风格转义（tmpdir 路径
    // 可能含撇号，如用户名 O'Brien；不转义则 concat 清单行被截断、合成必失败）
    list += "file '" + escapeConcatPath(frames[i].file) + "'\n";
    list += 'duration ' + dur.toFixed(3) + '\n';
  }
  list += "file '" + escapeConcatPath(frames[frames.length - 1].file) + "'\n";
  try { fs.writeFileSync(listFile, list, 'utf8'); } catch (e) {
    // 失败也要清临时帧目录：其它出口（无帧/ffmpeg 跑完）都清，唯独这条提前
    // return 会把整批 JPG 永久留在 os.tmpdir()/mb-record-* 下。
    try { fs.rmSync(rec.tmpDir, { recursive: true, force: true }); } catch (_) {}
    return { ok: false, error: '生成帧列表失败：' + (e && e.message) };
  }

  const dir = downloadDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const outName = String(rec.title || 'recording').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'recording';
  const savePath = uniquePath(dir, outName + '-录屏.mp4');

  const args = [
    '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
    '-vf', 'crop=' + crop.crop,
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', savePath
  ];
  const ok = await runFfmpeg(args);
  // 临时帧目录清理（失败也清，不保留垃圾）
  try { fs.rmSync(rec.tmpDir, { recursive: true, force: true }); } catch (_) {}

  if (!ok) return { ok: false, error: 'ffmpeg 合成录屏失败（请确认已安装 ffmpeg）' };
  const result = {
    ok: true, savePath, frames: frames.length,
    crop: crop.crop, width: crop.width, height: crop.height
  };
  push(rec.win, { type: 'record-done', ...result });
  return result;
}

// ---------- 带音频的区域录屏（desktopCapturer + MediaRecorder） ----------

/**
 * 提供给 renderer 的桌面采集源。
 * desktopCapturer 必须在主进程调用（renderer 隔离且无 Node 能力）。
 * thumbnailSize 设为 0 避免无谓的缩略图编码开销（只用 id / name）。
 */
async function recordSources() {
  try {
    const list = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: 0, height: 0 },
      fetchWindowIcons: false
    });
    return (list || []).map((s) => ({
      id: s.id,
      name: s.name || '',
      windowId: s.windowId || 0,
      type: s.windowId ? 'window' : 'screen'
    }));
  } catch (e) {
    return [];
  }
}

/**
 * 保存 renderer 用 MediaRecorder 录制的 blob。
 * 产物是 webm（vp9/vp8 + opus），浏览器可直接播放；不强制转 MP4，
 * 因为 webm→mp4 必须重编码编解码器，耗时长且无损不了。
 */
async function saveRecording(event, payload) {
  const p = payload || {};
  try {
    const raw = p.buffer;
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
    if (!buf.length) return { ok: false, error: '录屏数据为空' };

    const dir = downloadDir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    const base = String(p.title || 'recording')
      .replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 80) || 'recording';
    const ext = /mp4/i.test(String(p.mime || '')) ? '.mp4' : '.webm';
    const savePath = uniquePath(dir, base + '-录屏' + ext);
    fs.writeFileSync(savePath, buf);

    const result = {
      ok: true,
      savePath,
      bytes: buf.length,
      hasAudio: !!p.hasAudio,
      width: Number(p.width) || 0,
      height: Number(p.height) || 0,
      mime: p.mime || 'video/webm'
    };
    push(BrowserWindow.fromWebContents(event.sender),
      Object.assign({ type: 'record-done' }, result));
    return result;
  } catch (e) {
    return { ok: false, error: '保存录屏失败：' + ((e && e.message) || e) };
  }
}

// ---------- IPC ----------

function setupVideoFallback() {
  ipcMain.handle('mb-fallback-capture-start', (event, payload) => startCapture(event, payload));
  ipcMain.handle('mb-fallback-capture-status', () => captureStatus());
  ipcMain.handle('mb-fallback-capture-finish', (event, payload) => finishCapture(event, payload));
  ipcMain.handle('mb-fallback-capture-cancel', () => cancelCapture());
  ipcMain.handle('mb-fallback-record-start', (event, payload) => startRecording(event, payload));
  ipcMain.handle('mb-fallback-record-stop', (event, payload) => stopRecording(event, payload));
  ipcMain.handle('mb-fallback-record-cancel', () => { cleanupRecorder(); return { ok: true }; });
  // 带音频方案：采集源 + 保存（renderer 侧 MediaRecorder 产出 webm）
  ipcMain.handle('mb-fallback-record-sources', () => recordSources());
  ipcMain.handle('mb-fallback-record-save', (event, payload) => saveRecording(event, payload));

  // 窗口关闭时清理
  app.on('before-quit', () => {
    cancelCapture();
    cleanupRecorder();
  });
}

module.exports = {
  setupVideoFallback,
  // 导出纯函数便于诊断脚本直接驱动
  _internal: { findFfmpeg, resolveGuest, runFfmpeg, recordSources }
};
