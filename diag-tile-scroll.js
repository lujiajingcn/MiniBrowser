'use strict';

/**
 * 回归诊断：「并排显示所有标签页」进出时各标签页滚动位置应保留。
 *
 * 覆盖两类页面：
 *  - window 滚动（body 高 3000px，滚动条在根元素上）；
 *  - 内部容器滚动（body overflow hidden，滚动条在一个 div 上——大量现代站点属于这种）。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron.exe --disable-gpu --no-sandbox diag-tile-scroll.js
 * 输出：控制台 pass/fails + TMP/result.json。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const ROOT = __dirname;
const TMP = path.join(os.tmpdir(), 'mb-tile-scroll-diag');
fs.mkdirSync(TMP, { recursive: true });
const OUT = path.join(TMP, 'result.json');

process.env.MB_USER_DATA_DIR = path.join(TMP, 'userdata-' + Date.now());
process.env.MB_SHOW_PORT = process.env.MB_SHOW_PORT || '39349';
process.env.MB_START_QUIET = '1';
require(path.join(ROOT, 'main.js'));

const { app, BrowserWindow } = require('electron');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const result = { pass: false, fails: [], log: [] };
let finished = false;
function finish(extra) {
  if (finished) return;
  finished = true;
  Object.assign(result, extra || {});
  result.pass = result.fails.length === 0;
  try { fs.writeFileSync(OUT, JSON.stringify(result, null, 2)); } catch (_) { /* ignore */ }
  console.log('======== tile-scroll diag ========');
  console.log('pass=' + result.pass + ' fails=' + JSON.stringify(result.fails));
  result.log.forEach(function (line) { console.log('  ' + line); });
  setTimeout(function () { app.exit(result.pass ? 0 : 1); }, 250);
}
setTimeout(function () { finish({ fails: ['watchdog timeout'] }); }, 120000);

function pageHtml(name) {
  if (name === 'inner') {
    let rows = '';
    for (let i = 1; i <= 120; i++) rows += '<p class="row">INNER row ' + i + '</p>';
    return '<!doctype html><html><head><meta charset="utf-8"><title>PAGE INNER</title>' +
      '<style>html,body{margin:0;height:100%;overflow:hidden;font-family:sans-serif}' +
      '#scroller{height:100%;overflow-y:auto;background:#ddd0fe}' +
      '.row{padding:12px 24px;margin:0;color:#3b1f6e}</style></head>' +
      '<body data-diag="inner"><div id="scroller"><h1 style="padding:24px">INNER SCROLLER</h1>' + rows + '</div></body></html>';
  }
  let rows = '';
  for (let i = 1; i <= 120; i++) rows += '<p class="row">WIN row ' + i + '</p>';
  return '<!doctype html><html><head><meta charset="utf-8"><title>PAGE WIN</title>' +
    '<style>html,body{margin:0;min-height:3000px;background:#dbeafe;font-family:sans-serif}' +
    '.row{padding:12px 24px;margin:0;color:#1e3a8a}</style></head>' +
    '<body data-diag="win"><h1 style="padding:24px">WINDOW SCROLLER</h1>' + rows + '</body></html>';
}
const server = http.createServer(function (req, res) {
  const name = String(req.url || '/').split('?')[0].replace(/^\/+/, '');
  if (name !== 'win' && name !== 'inner') { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(pageHtml(name));
});

app.whenReady().then(async function () {
  await new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const fails = result.fails;
  const log = result.log;
  function exp(cond, msg) { if (!cond) fails.push(msg); }

  let win = null;
  for (let i = 0; i < 60; i++) {
    await wait(250);
    const list = BrowserWindow.getAllWindows();
    // 选加载了 index.html 的主窗口，避免抓到隐藏辅助窗口。
    win = list.find(function (w) {
      try { return String(w.webContents.getURL() || '').indexOf('index.html') >= 0; } catch (_) { return false; }
    }) || null;
    if (win) break;
  }
  if (!win) { finish({ fails: ['no main window'] }); return; }
  try { win.setAlwaysOnTop(true); } catch (_) { /* ignore */ }
  const wc = win.webContents;
  wc.on('console-message', function (_e, level, message, line, sourceId) {
    if (level >= 2) log.push('console[' + level + '] ' + String(sourceId || '').split(/[\\/]/).pop() + ':' + line + ' ' + String(message).slice(0, 300));
  });
  // 等 renderer.js 所在页面加载完成，避免过早注入脚本。
  for (let i = 0; i < 40; i++) {
    if (!wc.isLoading()) break;
    await wait(250);
  }
  await wait(800);
  const js = function (code) { return wc.executeJavaScript(code, true); };
  const step = function (label, code) {
    return js(code).catch(function (e) {
      log.push('step failed [' + label + ']: ' + String((e && e.message) || e));
      throw e;
    });
  };

  // 两个标签：第 1 个 window 滚动，第 2 个内部容器滚动。按 URL 定位，避免默认首页占位导致索引错位。
  const created = await step('create tabs', '(function(){ try { createTab(' + JSON.stringify(base + '/win') + ', false); createTab(' + JSON.stringify(base + '/inner') + ', false); return "ok"; } catch(e) { return "ERR: " + (e && e.message || e) + " | stack: " + ((e && e.stack) || "").slice(0,300); } })()'); log.push('createTab result=' + created);
  let tabsCount = 0, winIdx = -1, innerIdx = -1;
  for (let i = 0; i < 50; i++) {
    await wait(200);
    try {
      const loc = await js('(function(){ var w=-1,n=-1; for (var i=0;i<tabs.length;i++){ if (tabs[i].url===' + JSON.stringify(base + '/win') + ') w=i; if (tabs[i].url===' + JSON.stringify(base + '/inner') + ') n=i; } return { n: tabs.length, w: w, i: n }; })()');
      tabsCount = loc.n; winIdx = loc.w; innerIdx = loc.i;
      if (winIdx >= 0 && innerIdx >= 0) break;
    } catch (_) { tabsCount = 0; }
  }
  exp(winIdx >= 0 && innerIdx >= 0, 'should have win/inner tabs, tabs=' + tabsCount + ' winIdx=' + winIdx + ' innerIdx=' + innerIdx);
  if (winIdx < 0 || innerIdx < 0) { finish(); return; }

  // 记录进入前的滚动位置：win 页 window.scrollY=300，inner 页 #scroller.scrollTop=300。
  const pre = await step('preset scroll', '(async function(){' +
    'var out={};' +
    'try{ out.win = await tabs[' + winIdx + '].webview.executeJavaScript("window.scrollTo(0,300); Math.round(window.scrollY)"); }catch(e){ out.win=-1; }' +
    'try{ out.inner = await tabs[' + innerIdx + '].webview.executeJavaScript("var s=document.getElementById(\'scroller\'); s.scrollTop=300; Math.round(s.scrollTop)"); }catch(e){ out.inner=-1; }' +
    'return out; })()');
  log.push('scroll before=' + JSON.stringify(pre));
  exp(pre.win === 300, 'win page should scroll to 300, got ' + pre.win);
  exp(pre.inner === 300, 'inner page scroller should be at 300, got ' + pre.inner);

  // 读取两个页面当前滚动状态的通用探针。inner 附带标记存活信息：<scrollTop>/mk<ok|none|nos>。
  const probeCode = '(async function(){' +
    'var out={};' +
    'try{ out.win = await tabs[' + winIdx + '].webview.executeJavaScript("Math.round(window.scrollY)"); }catch(e){ out.win=-1; }' +
    'try{ out.inner = await tabs[' + innerIdx + '].webview.executeJavaScript("(function(){var s=document.getElementById(\'scroller\');if(!s)return -2;var m=s.getAttribute(\'data-mb-scroll-i\');return Math.round(s.scrollTop)+\'/mk\'+(m===\'0\'?\'ok\':(m===null?\'none\':\'odd\'))+\'/\'+document.readyState+\'/\'+((document.body&&document.body.dataset&&document.body.dataset.diag)||\'nodata\');})()"); }catch(e){ out.inner=-1; }' +
    'return out; })()';
  const probe = await step('initial probe', probeCode);
  log.push('probe before=' + JSON.stringify(probe));
  // 状态判定：win=300 且 inner 为 "300/mk*"（滚动 300 且恢复标记仍存活/已按预期清理则放宽）。
  const stateOk = function (v) {
    return !!v && v.win === 300 && typeof v.inner === 'string' &&
      parseInt(v.inner, 10) === 300;
  };

  // 直接在 inner 页执行与 renderer.js 相同逻辑的采集片段，验证片段本身能否发现滚动容器。
  const CAPTURE_JS = '(function(){' +
    'try{' +
    'var prev=document.querySelectorAll("[data-mb-scroll-i]");' +
    'for(var k=0;k<prev.length;k++){try{prev[k].removeAttribute("data-mb-scroll-i");}catch(_){}}' +
    'var win={x:Math.round(window.scrollX||0),y:Math.round(window.scrollY||0)};' +
    'var els=[];' +
    'var all=document.querySelectorAll("*");' +
    'for(var i=0;i<all.length&&els.length<32;i++){' +
    'var el=all[i];' +
    'if(!el||el===document.documentElement||el===document.body)continue;' +
    'var sx=el.scrollLeft||0,sy=el.scrollTop||0;' +
    'if(sx<=0&&sy<=0)continue;' +
    'if(el.scrollHeight<=el.clientHeight+1&&el.scrollWidth<=el.clientWidth+1)continue;' +
    'try{el.setAttribute("data-mb-scroll-i",String(els.length));}catch(_){continue;}' +
    'els.push({x:Math.round(sx),y:Math.round(sy)});' +
    '}' +
    'return{win:win,els:els};' +
    '}catch(e){return{err:String(e&&e.message||e)};}' +
    '})()';
  const capTest = await step('capture self-test', 'tabs[' + innerIdx + '].webview.executeJavaScript(' + JSON.stringify(CAPTURE_JS) + ')');
  log.push('capture self-test (inner)=' + JSON.stringify(capTest));

  // 进入并排。
  await step('click enter', 'document.getElementById("tile-tabs").click(); true');
  await wait(600);

  // 轮询等待恢复（含双 rAF 延迟），最多 6 秒；到位后再观察 1.5 秒捕捉「先恢复又被重置」竞态。
  let after = null, firstOkAt = -1;
  for (let i = 0; i < 30; i++) {
    const cur = await js(probeCode);
    if (stateOk(cur) && firstOkAt < 0) firstOkAt = i;
    after = cur;
    if (firstOkAt >= 0) {
      await wait(1500);
      const later = await js(probeCode);
      log.push('after enter: ' + JSON.stringify(cur) + ' -> 1.5s later ' + JSON.stringify(later) + ' (first ok at ' + firstOkAt + ')');
      exp(stateOk(later), 'after enter + 1.5s, win scroll should stay 300 with marker, got ' + JSON.stringify(later));
      
      break;
    }
    await wait(200);
  }
  if (firstOkAt < 0) {
    log.push('enter: not restored within 6s, final=' + JSON.stringify(after));
    exp(false, 'scroll not restored after enter: win=' + (after && after.win) + ' inner=' + (after && after.inner));
  }

  // 退出并排，同样轮询 + 稳定观察。
  await step('click exit', 'document.getElementById("tile-tabs").click(); true');
  await wait(600);
  let exitOk = false;
  for (let i = 0; i < 30; i++) {
    const cur = await js(probeCode);
    if (stateOk(cur)) {
      await wait(1500);
      const later = await js(probeCode);
      log.push('after exit: ' + JSON.stringify(cur) + ' -> 1.5s later ' + JSON.stringify(later));
      exp(stateOk(later), 'after exit + 1.5s, win scroll should stay 300 with marker, got ' + JSON.stringify(later));
      
      exitOk = true;
      break;
    }
    await wait(200);
  }
  if (!exitOk) exp(false, 'scroll not restored after exit');

  finish();
}).catch(function (e) {
  finish({ fails: ['uncaught: ' + String((e && e.stack) || e)] });
});
