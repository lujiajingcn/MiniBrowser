'use strict';

/**
 * 端到端验证「DASH 分轨下载 + mux」。
 *
 * 本地生成一个真实的 DASH 站点（ffmpeg dash muxer 产出 MPD + fMP4 分片）：
 *   - 2 条视频 Representation（640x360 / 1920x1080）+ 1 条音频 Representation
 *   - /manifest.mpd 与 init-*.m4s / seg-*.m4s 由本地 HTTP 服务提供
 *
 * 然后用**生产模块**（video-download.js）验证：
 *   ① 加密（DRM）清单被明确拒绝，不产生垃圾文件
 *   ② 指定 1080p Representation → 只请求该档分片 + 音频分片，产物含视频(1080p)与音频两条流
 *   ③ 指定 360p Representation → 产物是 360p（证明选流不是「碰运气拿最高档」）
 *   ④ 暂停 → 恢复：两条轨道各自保留分段与断点，最终仍合成出完整成品
 *   ⑤ 临时轨道文件（.track-v / .track-a）与分段（.part-N）在完成后被清理
 *
 * 用法：electron --disable-gpu --no-sandbox diag-video-dash.js
 * 退出码 0 = 全链路通过。
 */
const { app, BrowserWindow, session, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const TMP = path.join(__dirname, '.tmp-dash');
const OUT_DIR = path.join(TMP, 'out');
const DASH_DIR = path.join(TMP, 'dash');
const FFMPEG = process.env.MB_FFMPEG || 'D:\\ffmpeg\\ffmpeg.exe';
const FFPROBE = FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
const WEBVIEW_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.234 Electron/31.7.7 Safari/537.36';

// 必须在 require 任何会读 userData 的模块之前改路径，避免污染真实用户配置
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(DASH_DIR, { recursive: true });
app.setPath('userData', path.join(TMP, 'userData'));
fs.mkdirSync(path.join(TMP, 'userData'), { recursive: true });
fs.writeFileSync(
  path.join(TMP, 'userData', 'settings.json'),
  JSON.stringify({ downloadDir: OUT_DIR, askWhereToSave: false }, null, 2),
  'utf8'
);
process.env.MB_FFMPEG = FFMPEG;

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

function runAsync(bin, args, cwd) {
  return new Promise((resolve) => {
    const c = spawn(bin, args, { windowsHide: true, cwd: cwd || undefined });
    let out = '';
    let err = '';
    c.stdout.on('data', (b) => (out += b.toString()));
    c.stderr.on('data', (b) => (err += b.toString()));
    c.on('error', (e) => resolve({ code: -1, out, err: String(e && e.message) }));
    c.on('close', (code) => resolve({ code, out, err }));
  });
}

/** 生成 DASH 素材：两条视频 Representation（各 6 秒、每 2 秒一个关键帧）+ 一条音频。 */
async function makeFixture() {
  const v360 = path.join(TMP, 'v360.mp4');
  const v1080 = path.join(TMP, 'v1080.mp4');
  const aud = path.join(TMP, 'aud.m4a');

  let r = await runAsync(FFMPEG, ['-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=6',
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '400k', '-g', '25',
    '-force_key_frames', 'expr:gte(t,n_forced*2)', '-an', v360]);
  if (r.code !== 0) throw new Error('生成 360p 失败：' + r.err.slice(-400));

  r = await runAsync(FFMPEG, ['-y', '-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=25:duration=6',
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2000k', '-g', '25',
    '-force_key_frames', 'expr:gte(t,n_forced*2)', '-an', v1080]);
  if (r.code !== 0) throw new Error('生成 1080p 失败：' + r.err.slice(-400));

  r = await runAsync(FFMPEG, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-c:a', 'aac', '-b:a', '128k', '-vn', aud]);
  if (r.code !== 0) throw new Error('生成音频失败：' + r.err.slice(-400));

  // dash muxer 的分片名是相对路径，会写到**进程 cwd**，所以 cwd 必须设成 DASH_DIR
  r = await runAsync(FFMPEG, ['-y', '-i', v360, '-i', v1080, '-i', aud,
    '-map', '0:v', '-map', '1:v', '-map', '2:a', '-c', 'copy',
    '-f', 'dash', '-seg_duration', '2', '-use_template', '1', '-use_timeline', '1',
    '-init_seg_name', 'init-$RepresentationID$.m4s',
    '-media_seg_name', 'seg-$RepresentationID$-$Number$.m4s',
    'manifest.mpd'], DASH_DIR);
  if (r.code !== 0) throw new Error('生成 MPD 失败：' + r.err.slice(-600));
  if (!fs.existsSync(path.join(DASH_DIR, 'manifest.mpd'))) throw new Error('MPD 未生成');
}

const reqLog = [];
let base = '';
let slow = false; // 慢速模式：让下载足够慢，才能在中间暂停

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
      reqLog.push(rel);
      const file = path.join(DASH_DIR, rel);
      if (!file.startsWith(DASH_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404);
        res.end('nope');
        return;
      }
      const type = /\.mpd$/i.test(file)
        ? 'application/dash+xml'
        : /\.m4s$/i.test(file)
          ? 'video/iso.segment'
          : 'video/mp4';
      const size = fs.statSync(file).size;
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': size });
      if (!slow) {
        fs.createReadStream(file).pipe(res);
        return;
      }
      // 慢速：8KB 一块、每块 80ms
      const fd = fs.openSync(file, 'r');
      const chunk = 8 * 1024;
      let off = 0;
      const pump = () => {
        if (off >= size) {
          fs.closeSync(fd);
          res.end();
          return;
        }
        const len = Math.min(chunk, size - off);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, off);
        off += len;
        res.write(buf);
        setTimeout(pump, 80);
      };
      pump();
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function probe(file) {
  const r = spawnSync(FFPROBE, ['-v', 'error', '-show_entries',
    'stream=codec_type,codec_name,width,height:format=duration', '-of', 'json', file],
  { encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (r.status !== 0) return { streams: [], duration: 0, error: (r.stderr || '').slice(-300) };
  try {
    const j = JSON.parse(r.stdout || '{}');
    return {
      streams: j.streams || [],
      duration: parseFloat((j.format && j.format.duration) || '0') || 0
    };
  } catch (e) {
    return { streams: [], duration: 0, error: String(e && e.message) };
  }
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

/** 等某个任务结束（done 事件），返回该任务的事件列表。 */
async function waitDone(events, id, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 120000);
  while (Date.now() < deadline) {
    const done = events.find((e) => e && e.id === id && e.type === 'done');
    if (done) return done;
    await sleep(300);
  }
  return null;
}

async function main() {
  console.log('[0] 生成 DASH 素材（2 档视频 + 音频）');
  await makeFixture();
  const server = await startServer();
  base = 'http://127.0.0.1:' + server.address().port;
  const mpd = base + '/manifest.mpd';

  await app.whenReady();
  const { setupVideoDownloads } = require('./video-download');
  setupVideoDownloads();
  // 诊断必须直连本机，否则 ffmpeg 会把请求丢给系统代理
  await session.defaultSession.setProxy({ mode: 'direct' });

  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true } });
  const events = [];
  const origSend = win.webContents.send.bind(win.webContents);
  win.webContents.send = (ch, payload) => {
    if (ch === 'mb-download') events.push(payload);
    return origSend(ch, payload);
  };
  const sender = { sender: win.webContents };

  console.log('[1] 加密（DRM）清单必须被拒绝');
  {
    const r = await startVideoDownload(sender, {
      url: mpd,
      kind: 'dash',
      title: 'encrypted',
      dashEncrypted: true,
      referer: base + '/',
      pageUrl: base + '/',
      ua: WEBVIEW_UA
    });
    ok('返回明确错误', r && r.ok === false && /加密/.test(r.error || ''), JSON.stringify(r));
    await sleep(600);
    ok('没有产生任何文件', fs.readdirSync(OUT_DIR).length === 0, fs.readdirSync(OUT_DIR).join(','));
  }

  console.log('[2] 指定 1080p Representation：分轨下载 + mux');
  {
    const before = reqLog.length;
    const r = await startVideoDownload(sender, {
      url: mpd,
      kind: 'dash',
      title: 'dash1080',
      quality: '1080p',
      referer: base + '/',
      pageUrl: base + '/',
      ua: WEBVIEW_UA,
      dash: { videoRepId: '1', videoHeight: 1080 }
    });
    ok('任务已启动', r && r.ok, JSON.stringify(r));
    const done = await waitDone(events, r.id);
    ok('任务完成', done && done.state === 'completed', JSON.stringify(done));
    const file = done && done.savePath;
    ok('产物是合法 MP4', !!file && fs.existsSync(file) && isMp4(file), String(file));
    const p = probe(file || '');
    const v = p.streams.find((s) => s.codec_type === 'video');
    const a = p.streams.find((s) => s.codec_type === 'audio');
    ok('成品含视频流', !!v, JSON.stringify(p));
    ok('视频是所选的 1080p（不是碰运气拿到的档位）', v && v.height === 1080, JSON.stringify(v));
    ok('成品含音频流（证明音视频分轨后已 mux）', !!a, JSON.stringify(p.streams));
    ok('时长接近源（6 秒）', p.duration > 5 && p.duration < 7.5, String(p.duration));

    const after = reqLog.slice(before);
    // 注意：ffprobe 枚举 MPD 流时**必须**读每条 Representation 的首个分片（dash demuxer
    // 靠它拿流参数），所以「完全没碰 360p」不成立；能证明选流精确的是「后续分片只下了所选档」。
    ok('探测阶段读了各档首片（枚举流所必需）', after.includes('init-0.m4s') && after.includes('seg-0-1.m4s'), after.join(','));
    ok('下载了 1080p 档的全部分片',
      ['seg-1-1.m4s', 'seg-1-2.m4s', 'seg-1-3.m4s'].every((f) => after.includes(f)), after.join(','));
    ok('下载了音频档的全部分片',
      ['seg-2-1.m4s', 'seg-2-2.m4s', 'seg-2-3.m4s', 'seg-2-4.m4s'].every((f) => after.includes(f)), after.join(','));
    ok('没有下载 360p 档的后续分片（选流精确）',
      !after.some((x) => /^seg-0-[2-9]\.m4s$/.test(x)), after.join(','));
    const leftovers = fs.readdirSync(OUT_DIR).filter((f) => /\.track-|\.part-/.test(f));
    ok('临时轨道与分段文件已清理', leftovers.length === 0, leftovers.join(','));
  }

  console.log('[3] 指定 360p Representation：证明选流精确');
  {
    const r = await startVideoDownload(sender, {
      url: mpd,
      kind: 'dash',
      title: 'dash360',
      quality: '360p',
      referer: base + '/',
      pageUrl: base + '/',
      ua: WEBVIEW_UA,
      dash: { videoRepId: '0', videoHeight: 360 }
    });
    const done = await waitDone(events, r.id);
    ok('任务完成', done && done.state === 'completed', JSON.stringify(done));
    const p = probe((done && done.savePath) || '');
    const v = p.streams.find((s) => s.codec_type === 'video');
    ok('视频是所选的 360p', v && v.height === 360, JSON.stringify(v));
    ok('同样带音频', !!p.streams.find((s) => s.codec_type === 'audio'), JSON.stringify(p.streams));
  }

  console.log('[4] 暂停 → 恢复（慢速服务，两条轨道各自续传）');
  {
    slow = true;
    const r = await startVideoDownload(sender, {
      url: mpd,
      kind: 'dash',
      title: 'dashpause',
      quality: '360p',
      referer: base + '/',
      pageUrl: base + '/',
      ua: WEBVIEW_UA,
      dash: { videoRepId: '0', videoHeight: 360 }
    });
    ok('任务已启动', r && r.ok, JSON.stringify(r));
    // 等它真的开始下（出现进度事件）再暂停
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !events.some((e) => e.id === r.id && e.type === 'updated' && e.pct > 0)) {
      await sleep(100);
    }
    ipcMain.emit('mb-video-action', sender, { id: r.id, action: 'pause' });
    await sleep(2500);
    const paused = events.filter((e) => e.id === r.id && e.state === 'paused').pop();
    ok('进入暂停态', !!paused, JSON.stringify(events.filter((e) => e.id === r.id).slice(-3)));
    ok('暂停时没有 done 事件（任务未结束）', !events.some((e) => e.id === r.id && e.type === 'done'));

    ipcMain.emit('mb-video-action', sender, { id: r.id, action: 'resume' });
    const done = await waitDone(events, r.id, 180000);
    ok('恢复后完成', done && done.state === 'completed', JSON.stringify(done));
    const p = probe((done && done.savePath) || '');
    const v = p.streams.find((s) => s.codec_type === 'video');
    ok('暂停恢复后仍有视频流', !!v, JSON.stringify(p));
    ok('暂停恢复后仍有音频流', !!p.streams.find((s) => s.codec_type === 'audio'), JSON.stringify(p.streams));
    ok('时长仍接近源（续传没有丢内容）', p.duration > 5 && p.duration < 7.5, String(p.duration));
    const leftovers = fs.readdirSync(OUT_DIR).filter((f) => /\.track-|\.part-/.test(f));
    ok('分段与临时轨道已清理', leftovers.length === 0, leftovers.join(','));
    slow = false;
  }

  try {
    server.close();
  } catch (_) {
    /* ignore */
  }
  console.log('\n==== RESULT: ' + pass + ' passed, ' + fail + ' failed ====');
  if (fail === 0) {
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch (_) {
      /* ignore */
    }
  }
  setTimeout(() => app.exit(fail === 0 ? 0 : 1), 300);
}

const watchdog = setTimeout(() => {
  console.log('\n==== RESULT: FAILED（超时） ====');
  app.exit(3);
}, 420000);

main()
  .catch((e) => {
    console.error('诊断异常：', e);
    clearTimeout(watchdog);
    app.exit(2);
  })
  .finally(() => clearTimeout(watchdog));
