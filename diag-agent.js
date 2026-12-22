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
      // 调用工具前先输出一段说明文字：验证「文字 → 工具调用 → 后续文字」按顺序显示。
      write({ choices: [{ delta: { content: '先看一下当前页面。' } }] });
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
  // 通过面板输入框和发送按钮发起，才能真正走渲染层的流式事件处理并检查显示顺序。
  await js("(function(){" +
    "const ta=document.querySelector('.ag-composer textarea');" +
    "ta.value='总结这个页面';" +
    "ta.dispatchEvent(new Event('input',{bubbles:true}));" +
    "document.querySelector('.ag-send-btn').click();" +
    "return true;})()");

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

  // 执行过程必须按发生顺序排列：用户提问 → 工具调用行 → 最终回答气泡。
  // 旧实现把回答气泡固定在最上面，工具行全堆在下面，done 时还会覆盖掉过程文字。
  const timeline = await js("(function(){" +
    "return Array.from(document.querySelectorAll('.ag-messages > *')).map(function(n){" +
    "  if (n.classList.contains('ag-msg')) return n.classList.contains('user') ? 'user' : 'assistant';" +
    "  if (n.classList.contains('ag-tool-item') || n.classList.contains('ag-note') || n.classList.contains('ag-artifact-row')) return 'tool';" +
    "  if (n.classList.contains('ag-approval')) return 'approval';" +
    "  return n.className;" +
    "});})()");
  const userAt = timeline.indexOf('user');
  const toolAt = timeline.indexOf('tool');
  const answerAt = timeline.lastIndexOf('assistant');
  if (!(userAt >= 0 && toolAt > userAt && answerAt > toolAt)) {
    fails.push('执行过程未按顺序显示：' + JSON.stringify(timeline));
  }
  // 完整时序应是：用户 → 工具前的说明文字 → 工具调用 → 最终回答。
  if (timeline.join(',') !== 'user,assistant,tool,assistant') {
    fails.push('执行过程分段顺序不符：' + JSON.stringify(timeline));
  }
  // 工具调用信息默认可折叠：摘要在外，点击展开完整信息，再点收起。
  const toolFold = await js("(function(){" +
    "const item=document.querySelector('.ag-messages > .ag-tool-item');" +
    "if(!item) return {found:false};" +
    "const head=item.querySelector('.ag-tool-head');" +
    "const detail=item.querySelector('.ag-tool-detail');" +
    "if(!head || !detail) return {found:false};" +
    "const before=detail.classList.contains('hidden');" +
    "head.click();" +
    "const after=!detail.classList.contains('hidden') && head.getAttribute('aria-expanded')==='true';" +
    "const text=detail.textContent;" +
    "head.click();" +
    "const collapsed=detail.classList.contains('hidden') && head.getAttribute('aria-expanded')==='false';" +
    "return {found:true,before:before,after:after,collapsed:collapsed,text:text};})()");
  if (!toolFold.found) fails.push('未渲染可折叠工具卡片');
  else {
    if (!toolFold.before || !toolFold.after || !toolFold.collapsed) {
      fails.push('工具卡片折叠/展开状态不符：' + JSON.stringify(toolFold));
    }
    if (String(toolFold.text || '').indexOf('read_current_page') < 0 ||
        String(toolFold.text || '').indexOf('执行结果') < 0) {
      fails.push('工具卡片展开详情缺少调用/结果信息：' + String(toolFold.text || '').slice(0, 200));
    }
  }
  // 从历史对话重新加载后，过程顺序也必须保持一致。
  await js("document.querySelector('.ag-history-item').click(); true");
  await wait(600);
  const historyTimeline = await js("(function(){" +
    "return Array.from(document.querySelectorAll('.ag-messages > *')).map(function(n){" +
    "  if (n.classList.contains('ag-msg')) return n.classList.contains('user') ? 'user' : 'assistant';" +
    "  if (n.classList.contains('ag-tool-item') || n.classList.contains('ag-note') || n.classList.contains('ag-artifact-row')) return 'tool';" +
    "  return n.className;" +
    "});})()");
  if (historyTimeline.join(',') !== 'user,assistant,tool,assistant') {
    fails.push('历史对话过程顺序不符：' + JSON.stringify(historyTimeline));
  }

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
  // 通过面板发送时上下文取自当前标签页（本地测试页），不再是直接传入的示例地址。
  if (!onDisk.includes(localPage) && !onDisk.includes('https://example.com')) {
    fails.push('会话文件不含页面上下文');
  }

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
