'use strict';
/**
 * 回归：智能体一次提问不应该炸出一堆标签页。
 *
 * 模拟模型的行为：先对同一个地址连开两次（open_tab），再连续搜索两次（search_web）。
 * 期望：
 *   1) 同一个地址只开一个标签（第二次切过去，不新开）；
 *   2) 反复搜索只占一个「工作标签页」；
 *   3) 一轮提问结束后工作标签页被回收，最终只多出目标页这一个标签。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron diag-agent-tabs.js
 * 结果写到 %TEMP%/mb-agent-tabs-<pid>/result.json
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');

const UD = path.join(os.tmpdir(), 'mb-agent-tabs-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 60000);

const TEST_KEY = 'sk-diag-agent-tabs';
const TARGET = 'https://example.com/diag-target';
let port = 0;

function toolCall(index, id, name, args) {
  return {
    choices: [{
      delta: {
        tool_calls: [{
          index, id, type: 'function',
          function: { name, arguments: JSON.stringify(args) }
        }]
      }
    }]
  };
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c.toString('utf8'); });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (_) { /* ignore */ }
    const toolCount = (body.messages || []).filter((m) => m.role === 'tool').length;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const write = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    if (toolCount === 0) {
      // 第一轮：同一个地址连开两次
      write(toolCall(0, 'call_open_1', 'open_tab', { url: TARGET }));
      write(toolCall(1, 'call_open_2', 'open_tab', { url: TARGET }));
      write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else if (toolCount <= 2) {
      // 第二轮：连续搜索两次
      write(toolCall(0, 'call_search_1', 'search_web', { query: '皇城根下刀笔吏' }));
      write(toolCall(1, 'call_search_2', 'search_web', { query: '皇城根下刀笔吏 主页' }));
      write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      write({ choices: [{ delta: { content: '已完成' } }] });
      write({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function main() {
  fs.mkdirSync(UD, { recursive: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  app.setPath('userData', UD);
  setupAgent();
  await app.whenReady();

  const win = new BrowserWindow({
    width: 1280, height: 820, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      offscreen: true
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1200);

  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const base = 'http://127.0.0.1:' + port + '/v1';

  await js('window.electronAPI.agentConfigSet(' + JSON.stringify({
    baseUrl: base, model: 'mock-model', apiKey: TEST_KEY, includePage: false
  }) + ')');

  const before = await js('document.querySelectorAll("#tab-bar .tab").length');
  await js("window.__agentEvents=[]; window.electronAPI.onAgentEvent(e=>window.__agentEvents.push(e)); true");
  // 从智能体面板发送（和真实用户一致）：面板会负责收尾（回收搜索工作标签页）。
  await js(`(() => {
    const ta = document.querySelector('#sidebar-body .ag-composer textarea');
    ta.value = '点进皇城根下刀笔吏的主页';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const btn = Array.from(document.querySelectorAll('#sidebar-body .ag-composer-actions button'))
      .find((b) => b.textContent.trim() === '发送');
    if (!btn) throw new Error('找不到发送按钮');
    btn.click();
    return true;
  })()`);

  let events = [];
  const approved = new Set();
  for (let i = 0; i < 120; i++) {
    await wait(200);
    events = await js('window.__agentEvents.slice()');
    // open_tab 现在需要用户确认；诊断里自动点「允许」，search_web 是只读工具无需确认。
    for (const e of events) {
      if (e.type === 'approval' && !approved.has(e.token)) {
        approved.add(e.token);
        await js("window.electronAPI.agentApprovalResponse(" +
          JSON.stringify(e.token) + ", true)");
      }
    }
    if (events.some((e) => e.type === 'done' || e.type === 'error')) break;
  }
  await wait(1200); // 等面板收掉工作标签页

  const after = await js(`(() => {
    const els = Array.from(document.querySelectorAll('#tab-bar .tab'));
    return {
      count: els.length,
      urls: (typeof tabs !== 'undefined') ? tabs.map((t) => t.url) : els.map((e) => e.textContent),
      active: (typeof tabs !== 'undefined') ? (tabs.find((t) => t.id === activeTabId) || {}).url : null
    };
  })()`);

  const fails = [];
  const exp = (c, m) => { if (!c) fails.push(m); };
  const types = events.map((e) => e.type);
  exp(types.includes('done'), '未收到 done 事件：' + types.join(','));

  const targetTabs = (after.urls || []).filter((u) => String(u).indexOf('example.com/diag-target') >= 0);
  exp(targetTabs.length === 1, '同一地址应只开一个标签，实际 ' + targetTabs.length + ' 个：' + JSON.stringify(after.urls));
  const searchTabs = (after.urls || []).filter((u) => /bing\.com\/search/.test(String(u)));
  exp(searchTabs.length === 0, '提问结束后应回收搜索工作标签页，实际仍有 ' + searchTabs.length + ' 个');
  exp(after.count === before + 1, '本次提问应只新增 1 个标签页，实际新增 ' + (after.count - before) + ' 个：' + JSON.stringify(after.urls));

  finish({ pass: fails.length === 0, fails, types, before, after });
}

main().catch((e) => finish({ pass: false, fails: [(e && e.stack) || String(e)] }));
