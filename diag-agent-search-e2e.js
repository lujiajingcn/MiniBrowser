'use strict';
/**
 * 端到端回归：智能体的 search_web 必须能真的搜到目标内容。
 *
 * 走的是完整真实链路，没有一处 mock：
 *   主进程 agent-core.js → IPC(mb-agent-search-request) → 渲染层 agent-panel.js
 *   → 隐藏 webview 打开搜索页 → agent-search.js 的抽取脚本 → 结构化结果
 *   → IPC 回传 → 主进程排成 searchText → 作为工具结果回到模型
 *
 * 做法：起一个假模型服务，让它第一轮就返回 search_web 工具调用。
 * 第二轮请求里会带上工具结果，直接断言其中有没有搜到预期内容。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-agent-search-e2e.js
 * 结果写到 %TEMP%/mb-agent-search-e2e-<pid>/result.json
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');

const UD = path.join(os.tmpdir(), 'mb-agent-search-e2e-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const QUERY = '李沧森林公园的噪音问题的投诉和抱怨';
// 期望命中的关键词（来自百度对这条查询的真实结果）
const EXPECT = ['李沧', '噪音'];

function finish(o) {
  try {
    fs.mkdirSync(UD, { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(o, null, 2));
  } catch (_) { /* ignore */ }
  console.log('\n结果文件：' + OUT);
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ pass: false, fails: ['watchdog 超时'] }), 150000);

const TEST_KEY = 'sk-diag-agent-search-e2e';

// 在智能体面板里输入并发送（与真实用户操作一致）。用数组拼，避免多行字符串转义。
const SET_QUERY = [
  '(() => {',
  '  const ta = document.querySelector("#sidebar-body .ag-composer textarea");',
  '  if (!ta) throw new Error("找不到智能体输入框");',
  '  ta.value = "帮我找一找网上对李沧森林公园的噪音问题的投诉和抱怨";',
  '  ta.dispatchEvent(new Event("input", { bubbles: true }));',
  '  const btn = document.querySelector("#sidebar-body .ag-send-btn");',
  '  if (!btn) throw new Error("找不到发送按钮");',
  '  btn.click();',
  '  return true;',
  '})()'
].join('\n');
let port = 0;
const requests = [];   // 记录每一轮模型请求，便于取回工具结果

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
    requests.push(body);
    const toolCount = (body.messages || []).filter((m) => m.role === 'tool').length;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const write = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    if (toolCount === 0) {
      // 第一轮：直接要求搜索
      write(toolCall(0, 'call_search', 'search_web', { query: QUERY }));
      write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      // 第二轮：把工具结果当正文回给「模型」，并让它复述
      const toolMsg = (body.messages || []).filter((m) => m.role === 'tool').pop();
      write({ choices: [{ delta: { content: '已收到搜索结果' } }] });
      write({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      void toolMsg;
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
      sandbox: false
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1500);

  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const base = 'http://127.0.0.1:' + port + '/v1';

  await js('window.electronAPI.agentConfigSet(' + JSON.stringify({
    baseUrl: base, model: 'mock-model', apiKey: TEST_KEY, includePage: false
  }) + ')');

  await js('window.__agentEvents=[]; window.electronAPI.onAgentEvent(e=>window.__agentEvents.push(e)); true');
  await js(SET_QUERY);

  let events = [];
  for (let i = 0; i < 300; i++) {
    await wait(200);
    events = await js('window.__agentEvents.slice()');
    if (events.some((e) => e.type === 'done' || e.type === 'error')) break;
  }
  await wait(800);

  // 从第二轮模型请求里取回工具结果
  let toolText = '';
  for (const req of requests) {
    const msgs = req.messages || [];
    for (const m of msgs) {
      if (m.role === 'tool') toolText = String(m.content || '');
    }
  }

  const fails = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  exp(events.some((e) => e.type === 'done'), '未收到 done 事件');
  exp(!!toolText, '模型请求里没有工具结果');
  exp(toolText.indexOf('"results"') >= 0, '工具结果缺少结构化 results 字段');
  exp(toolText.indexOf('bing.com/search') < 0, '工具结果里仍带着旧的必应 URL');
  exp(toolText.indexOf('searchError') < 0, '搜索返回了 searchError：' + toolText.slice(0, 400));
  for (const k of EXPECT) {
    exp(toolText.indexOf(k) >= 0, '搜索结果里没有「' + k + '」');
  }
  let count = 0;
  try {
    const parsed = JSON.parse(toolText);
    count = (parsed.results || []).length;
  } catch (_) { /* ignore */ }
  exp(count >= 3, '解析到的结果条数偏少：' + count);

  console.log('工具结果摘要：');
  console.log(toolText.slice(0, 900));

  finish({
    pass: fails.length === 0,
    fails: fails,
    resultCount: count,
    toolText: toolText.slice(0, 4000),
    eventTypes: events.map((e) => e.type)
  });
}

main().catch((e) => finish({ pass: false, fails: [(e && e.stack) || String(e)] }));
