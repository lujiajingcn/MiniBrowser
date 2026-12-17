'use strict';
/**
 * 回归诊断：web-net-tap 旁路记录（网页端「请求到底有没有出网」的证据层）。
 *
 * 用本地服务伪造一个正常返回的聊天 POST 和一个永不响应的聊天 POST，
 * 断言日志里：before 齐全、正常请求有 response-start/done（状态码 200）、
 * 挂起请求只有 before、旁路不改写响应（页面拿到的还是 200）。
 * 结果写入 %TEMP%\mb-diag-web-net-tap.json
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { installWebNetTap } = require('./web-net-tap');

const UD = path.join(os.tmpdir(), 'mb-diag-web-net-tap-' + process.pid);
const OUT = path.join(os.tmpdir(), 'mb-diag-web-net-tap.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 必须早于 ready：默认 userData 与正在运行的正式版是同一目录，
// 共用 profile 会让诊断进程卡在 Chromium 的缓存/单例锁上（无输出、不退出）。
app.setPath('userData', UD);

function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 200);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 90000);

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>tap-test</title></head>
<body>
  <script>
    async function run() {
      var out = {};
      try {
        var r = await fetch('/api/v2/chat?biz_id=ai_qwen&chat_client=h5', { method: 'POST', body: 'ok' });
        out.normalStatus = r.status;
      } catch (e) { out.normalErr = String(e && e.message || e); }
      try { fetch('/api/v2/chat/hang?biz_id=ai_qwen', { method: 'POST', body: 'stuck' }); } catch (e) {}
      window.__result = out;
    }
    run();
  <\/script>
</body></html>`;

async function main() {
  console.log('step: main 开始');
  const fails = [];
  const check = (name, ok, detail) => {
    if (!ok) fails.push(name + (detail ? '：' + String(detail).slice(0, 200) : ''));
  };

  const server = http.createServer((req, res) => {
    if (req.url.indexOf('/api/v2/chat/hang') >= 0) return; // 永不响应
    if (req.url.indexOf('/api/v2/chat') >= 0) {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":1}');
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;

  const dir = path.join(UD, 'logs');
  console.log('step: server 就绪', base);
  const tap = installWebNetTap({
    session: require('electron').session.defaultSession,
    fs, path, dir,
    filterUrls: ['<all_urls>'],
    isTarget: (u) => String(u || '').indexOf('127.0.0.1') >= 0
  });
  check('tap 安装成功', !!(tap && tap.ok === true && tap.file), JSON.stringify(tap));

  console.log('step: tap 已装', tap && tap.ok, tap && tap.file);
  const win = new BrowserWindow({ width: 600, height: 400, show: false });
  console.log('step: 窗口已建');
  await win.loadURL(base + '/page.html');
  console.log('step: 页面已加载');
  await wait(2000);
  const pageRes = await win.webContents.executeJavaScript('window.__result || {}', true);
  check('旁路不改写响应：页面拿到 200', pageRes && pageRes.normalStatus === 200, JSON.stringify(pageRes));

  console.log('step: 页面结果', JSON.stringify(pageRes));
  server.close();

  let lines = [];
  try {
    lines = fs.readFileSync(tap.file, 'utf8').split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch (e) { return { bad: l }; }
    });
  } catch (e) { /* 读不到就是 0 条 */ }
  const recOf = (phase, frag) => lines.find((r) => r.phase === phase && String(r.url || '').indexOf(frag) >= 0);
  const normalBefore = recOf('before', '/api/v2/chat?');
  const normalStart = recOf('response-start', '/api/v2/chat?');
  const normalDone = recOf('done', '/api/v2/chat?');
  const hangBefore = recOf('before', '/api/v2/chat/hang');
  const hangStart = recOf('response-start', '/api/v2/chat/hang');

  check('before：正常与挂起请求各一条（带 POST 体长度）',
    !!(normalBefore && normalBefore.bodyLen === 2 && hangBefore && hangBefore.bodyLen === 5),
    JSON.stringify({ normalBefore, hangBefore }));
  check('response-start：正常请求记录到状态码 200',
    !!(normalStart && normalStart.status === 200), JSON.stringify(normalStart));
  check('done：正常请求记录到完成', !!normalDone, JSON.stringify(normalDone));
  check('挂起请求只有 before，没有 response-start / done',
    !!(hangBefore && !hangStart && !recOf('done', '/api/v2/chat/hang')),
    JSON.stringify({ hangBefore, hangStart }));
  check('URL 完整保留（含签名所在的 query）',
    !!(normalBefore && /biz_id=ai_qwen&chat_client=h5/.test(normalBefore.url)), JSON.stringify(normalBefore));
  check('非 POST 的页面请求不被记录', !lines.some((r) => String(r.url || '').indexOf('page.html') >= 0),
    JSON.stringify(lines.map((r) => r.url)));

  finish({ ok: fails.length === 0, fails, lines: lines.length });
}

app.whenReady().then(() => main()).catch((e) => finish({ error: String((e && e.stack) || e), fails: ['fatal'] }));
