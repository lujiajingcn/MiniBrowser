'use strict';

/**
 * 端到端回归：用本地假的 OpenAI 兼容接口验证智能体链路。
 *
 * 覆盖：配置写入/脱敏读取 → SSE 流式回答 → 工具调用循环 → 会话落盘 → 最终 done 事件。
 * 用法：env -u ELECTRON_RUN_AS_NODE electron diag-agent.js
 * 结果写到 %TEMP%/mb-agent-<pid>/result.json
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');

const UD = path.join(os.tmpdir(), 'mb-agent-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 60000);

let port = 0;
const TEST_KEY = 'sk-unsaved-key-for-diag';
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c.toString('utf8'); });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (_) { /* ignore */ }
    // 非流式最小请求 = 测试连接：要求 key 随表单值传入，不落盘。
    if (body.stream === false) {
      if (req.headers.authorization !== 'Bearer ' + TEST_KEY) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Authentication Fails' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'ok' } }] }));
      return;
    }
    const hasToolResult = (body.messages || []).some((m) => m.role === 'tool');
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const write = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    if (!hasToolResult) {
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, id: 'call_mock_1', type: 'function',
        function: { name: 'read_current_page', arguments: '' }
      }] } }] });
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, function: { arguments: '{}' }
      }] } }] });
      write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      write({ choices: [{ delta: { content: '已' } }] });
      write({ choices: [{ delta: { content: '读取页面' } }] });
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
    width: 1000, height: 700, show: false,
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
  await wait(800);

  const fails = [];
  const js = (code) => win.webContents.executeJavaScript(code);
  const base = 'http://127.0.0.1:' + port + '/v1';
  const localPage = pathToFileURL(path.join(__dirname, 'tools', 'test-plaintext.html')).href;

  await js("createTab(" + JSON.stringify(localPage) + "); true");
  await wait(1200);

  // 场景：填了 key 但没点保存就直接「测试连接」——必须成功，且不能落盘配置文件。
  const configPath = path.join(UD, 'agent-config.json');
  const tested = await js("window.electronAPI.agentTest(" + JSON.stringify({
    baseUrl: base, model: 'mock-model', apiKey: TEST_KEY
  }) + ")");
  if (!tested || !tested.ok) fails.push('未保存 key 的测试连接失败：' + JSON.stringify(tested));
  if (fs.existsSync(configPath)) fails.push('测试连接不应把表单配置写入磁盘');

  const saved = await js("window.electronAPI.agentConfigSet(" + JSON.stringify({
    baseUrl: base, model: 'mock-model', apiKey: 'sk-secret-for-diag', includePage: true
  }) + ")");
  if (!saved || !saved.ok) fails.push('配置写入失败：' + JSON.stringify(saved));

  const pub = await js('window.electronAPI.agentConfigGet()');
  if (!pub || !pub.hasKey) fails.push('配置读取应显示已配置密钥');
  if (JSON.stringify(pub).includes('sk-secret-for-diag')) fails.push('密钥明文泄漏到渲染层');

  await js("window.__agentEvents=[]; window.electronAPI.onAgentEvent(e=>window.__agentEvents.push(e)); true");
  const sent = await js("window.electronAPI.agentChat({requestId:'diag-agent-1',text:'总结这个页面',context:{url:'https://example.com',title:'诊断页'}})");
  if (!sent || !sent.ok) fails.push('发起对话失败：' + JSON.stringify(sent));

  let events = [];
  for (let i = 0; i < 100; i++) {
    await wait(200);
    events = await js('window.__agentEvents.slice()');
    if (events.some((e) => e.type === 'done' || e.type === 'error')) break;
  }
  const types = events.map((e) => e.type);
  if (!types.includes('tool')) fails.push('未收到工具调用事件：' + types.join(','));
  if (!types.includes('done')) fails.push('未收到 done 事件：' + types.join(','));
  const done = events.find((e) => e.type === 'done');
  if (done && done.text !== '已读取页面') fails.push('最终回答不符：' + done.text);
  const tool = events.find((e) => e.type === 'tool');
  if (tool && tool.name !== 'read_current_page') fails.push('工具名不符：' + tool.name);

  const sessions = await js('window.electronAPI.agentSessionsList()');
  if (!Array.isArray(sessions) || sessions.length < 1) fails.push('会话未落盘');
  else if (!sessions[0].title || sessions[0].title === '新对话') fails.push('会话标题未生成');
  // API Key 模式产生的对话，来源必须标记为 apikey，且历史列表要渲染对应徽标。
  if (!sessions || !sessions[0] || sessions[0].source !== 'apikey') {
    fails.push('API Key 会话来源标记错误：' + JSON.stringify(sessions && sessions[0] && sessions[0].source));
  }
  const apiSourceBadge = await js("(function(){const b=document.querySelector('.ag-history-item .ag-history-source');" +
    "return b ? { text: b.textContent.trim(), web: b.classList.contains('web')," +
    "  apikey: b.classList.contains('apikey') } : null;})()");
  if (!apiSourceBadge || apiSourceBadge.apikey !== true || apiSourceBadge.text !== 'API Key' || apiSourceBadge.web) {
    fails.push('历史列表未显示 API Key 来源徽标：' + JSON.stringify(apiSourceBadge));
  }

  const sessionFile = path.join(UD, 'AgentSessions', (sessions && sessions[0] && sessions[0].id || '') + '.json');
  let onDisk = '';
  try { onDisk = fs.readFileSync(sessionFile, 'utf8'); } catch (_) { /* ignore */ }
  if (!onDisk.includes('已读取页面')) fails.push('会话文件不含模型回答');
  if (!onDisk.includes('https://example.com')) fails.push('会话文件不含页面上下文');

  // 场景：进入多选模式后把历史对话全部删除，批量操作条（全选/置顶/删除/完成）必须隐藏。
  await js("window.confirm = () => true; true");
  await js("document.querySelector('.ag-history-more').click(); true");
  await wait(200);
  await js("document.querySelector('.ag-session-menu-item[data-act=multiselect]').click(); true");
  await wait(200);
  const barShown = await js("!document.querySelector('.ag-batch-bar').classList.contains('hidden')");
  if (!barShown) fails.push('多选模式下批量操作条未显示');

  await js("document.querySelector('.ag-batch-btn[data-act=delete]').click(); true");
  let barHidden = false;
  for (let i = 0; i < 40; i++) {
    await wait(150);
    barHidden = await js("document.querySelector('.ag-batch-bar').classList.contains('hidden')");
    if (barHidden) break;
  }
  if (!barHidden) fails.push('删除全部历史对话后批量操作条未隐藏');
  const emptyText = await js("(document.querySelector('.ag-history-empty') || {}).textContent || ''");
  if (emptyText !== '暂无历史对话') fails.push('历史对话列表未显示空态：' + emptyText);
  const rest = await js('window.electronAPI.agentSessionsList()');
  if (!Array.isArray(rest) || rest.length) fails.push('会话未清空：' + JSON.stringify(rest));

  finish({ pass: fails.length === 0, fails, types, finalText: done && done.text, sessionId: done && done.sessionId });
}

main().catch((e) => finish({ pass: false, fails: [(e && e.stack) || String(e)] }));
