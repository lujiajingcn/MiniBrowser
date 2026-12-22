'use strict';

/**
 * 端到端回归：危险工具的「用户确认」流程。
 *
 * 覆盖三条路径：
 *   A. 允许 open_tab → 工具执行，收到 ok=true 的 tool 事件
 *   B. 拒绝 save_text_clip → 工具不执行，模型收到「用户已拒绝」
 *   C. 等待确认期间点停止 → 审批立即取消，收到 cancelled 且无 tool 事件
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron diag-agent-approval.js
 * 结果写到 %TEMP%/mb-agent-approval-<pid>/result.json
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');

const UD = path.join(os.tmpdir(), 'mb-agent-approval-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try { fs.mkdirSync(UD, { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 90000);

let port = 0;
let shotPath = '';
const seenTexts = [];
const sentStates = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c.toString('utf8'); });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (_) { /* ignore */ }
    if (body.stream === false) {
      // 标题总结等非流式请求：直接返回，避免干扰审批流程。
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'ok' } }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const write = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    const msgs = body.messages || [];
    let lastUserIdx = -1;
    msgs.forEach((m, i) => { if (m.role === 'user') lastUserIdx = i; });
    // 只看本轮最后一条 user 之后的 tool 结果：多轮会话里历史 tool 消息不应干扰。
    const toolResults = msgs.filter((m, i) => m.role === 'tool' && i > lastUserIdx);
    const hasToolResult = toolResults.length > 0;
    const lastUser = lastUserIdx >= 0 ? msgs[lastUserIdx] : null;
    const text = String((lastUser && lastUser.content) || '');
    if (!hasToolResult) seenTexts.push(text.slice(0, 120));
    if (text.includes('MULTICASE') && toolResults.length === 1) {
      // 同一任务第二轮再发起一个有副作用的工具调用：统一授权后应自动放行。
      const tool = { name: 'save_text_clip', arguments: '{"text":"连续执行文字","title":"统一授权测试"}' };
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, id: 'call_approval_2', type: 'function',
        function: { name: tool.name, arguments: '' }
      }] } }] });
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, function: { arguments: tool.arguments }
      }] } }] });
      write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else if (!hasToolResult) {
      let tool;
      if (text.includes('OPENCASE')) {
        tool = { name: 'open_tab', arguments: '{"url":"https://example.com/"}' };
      } else if (text.includes('SAVECASE')) {
        tool = { name: 'save_text_clip', arguments: '{"text":"诊断文字","title":"审批测试"}' };
      } else if (text.includes('CANCELCASE')) {
        tool = { name: 'open_tab', arguments: '{"url":"https://example.org/"}' };
      } else if (text.includes('MULTICASE')) {
        tool = { name: 'open_tab', arguments: '{"url":"https://example.net/"}' };
      } else {
        tool = { name: 'read_current_page', arguments: '{}' };
      }
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, id: 'call_approval_1', type: 'function',
        function: { name: tool.name, arguments: '' }
      }] } }] });
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, function: { arguments: tool.arguments }
      }] } }] });
      write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      const toolMsg = toolResults[toolResults.length - 1];
      let content;
      try {
        const r = JSON.parse(String((toolMsg && toolMsg.content) || '{}'));
        content = r.error ? ('未执行：' + r.error) : '已执行工具';
      } catch (_) { content = '已完成'; }
      write({ choices: [{ delta: { content } }] });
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
    width: 900, height: 650, show: false,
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

  await js("createTab('https://example.com'); true");
  await wait(600);

  const saved = await js("window.electronAPI.agentConfigSet(" + JSON.stringify({
    baseUrl: base, model: 'mock-model', apiKey: 'sk-approval-diag', includePage: false, autoTitle: false
  }) + ")");
  if (!saved || !saved.ok) fails.push('配置写入失败：' + JSON.stringify(saved));

  await js("window.__apprEvents=[]; window.electronAPI.onAgentEvent(e=>window.__apprEvents.push(e)); true");

  async function ask(text, decision) {
    // 等上一轮的 sendBtn 恢复可见（finishStream 已执行），否则 send() 会因 streamingId 残留直接返回。
    for (let i = 0; i < 60; i++) {
      const idle = await js("(() => { const b = document.querySelector('#sidebar-body .ag-send-btn'); return !!b && !b.classList.contains('hidden'); })()");
      if (idle) break;
      await wait(100);
    }
    await js("window.__apprEvents=[]; true");
    // 走面板的发送按钮（和真实用户一致），这样面板才会画出确认卡片。
    const sentViaUi = await js(`(() => {
      const ta = document.querySelector('#sidebar-body .ag-composer textarea');
      if (!ta) return false;
      ta.value = ${JSON.stringify(text)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const btn = document.querySelector('#sidebar-body .ag-send-btn');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!sentViaUi) { fails.push('找不到发送按钮：' + text); return { id: '', events: [] }; }
    const uiState = await js(`(() => {
      const ta = document.querySelector('#sidebar-body .ag-composer textarea');
      const btns = Array.from(document.querySelectorAll('#sidebar-body .ag-composer-actions button'))
        .map(b => (b.classList.contains('ag-send-btn') ? '发送' : '停止') + (b.classList.contains('hidden') ? '(hidden)' : ''));
      return { value: ta && ta.value, disabled: ta && ta.disabled, btns };
    })()`);
    sentStates.push({ text, uiState });
    let id = '';
    let approval = null;
    for (let i = 0; i < 120; i++) {
      await wait(100);
      const events = await js('window.__apprEvents.slice()');
      approval = events.find((e) => e.type === 'approval');
      if (approval) break;
      if (events.some((e) => e.type === 'done' || e.type === 'error' || e.type === 'cancelled')) break;
    }
    if (!approval) { fails.push('未收到审批事件：' + text); return { id: '', events: await js('window.__apprEvents.slice()') }; }
    id = approval.requestId; // 走 UI 发送时 requestId 由面板生成，从审批事件取。
    if (decision === 'allow' && !shotPath) {
      try {
        shotPath = path.join(UD, 'approval-card.png');
        const png = await win.webContents.capturePage();
        fs.writeFileSync(shotPath, png.toPNG());
      } catch (_) { shotPath = ''; }
    }
    if (decision === 'stop') {
      await js("window.electronAPI.agentStop(" + JSON.stringify(id) + ")");
    } else {
      // 像真实用户一样点卡片上的按钮：只有走点击，卡片才会进入
      // 「已允许，正在执行…」的中间态，才能验证它之后会不会被收尾。
      // 以前这里直接调 IPC，卡片停在「已允许」没人发现。
      const idx = decision === 'allow' ? 0 : 1;
      const clicked = await js("(() => {\n" +
        "  const cards = Array.from(document.querySelectorAll('#sidebar-body .ag-approval'));\n" +
        "  const card = cards[cards.length - 1];\n" +
        "  if (!card) return false;\n" +
        "  const btn = card.querySelectorAll('.ag-approval-actions button')[" + idx + "];\n" +
        "  if (!btn) return false;\n" +
        "  btn.click();\n" +
        "  return true;\n" +
        "})()");
      if (!clicked) {
        await js("window.electronAPI.agentApprovalResponse(" +
          JSON.stringify(approval.token) + ", " + (decision === 'allow' ? 'true' : 'false') + ")");
      }
    }
    let events = [];
    for (let i = 0; i < 120; i++) {
      await wait(100);
      events = await js('window.__apprEvents.slice()');
      if (events.some((e) => e.type === 'done' || e.type === 'error' || e.type === 'cancelled')) break;
    }
    // 卡片最终文案：done 之后 finishStream 还要等 Markdown 渲染，轮询几次再读。
    let cardText = '';
    for (let i = 0; i < 30; i++) {
      cardText = await js("(() => {\n" +
        "  const cards = Array.from(document.querySelectorAll('#sidebar-body .ag-approval'));\n" +
        "  const card = cards[cards.length - 1];\n" +
        "  if (!card) return '';\n" +
        "  const a = card.querySelector('.ag-approval-actions');\n" +
        "  return a ? (a.textContent || '') : '';\n" +
        "})()");
      if (cardText && !cardText.includes('正在执行') && cardText !== '允许拒绝') break;
      await wait(100);
    }
    return { id, approval, events, cardText };
  }

  // A. 允许：工具应执行
  const a = await ask('OPENCASE 打开示例网址', 'allow');
  const aTypes = a.events.map((e) => e.type);
  const aTool = a.events.find((e) => e.type === 'tool');
  const aResult = a.events.find((e) => e.type === 'approval-result');
  if (!aResult || !aResult.approved) fails.push('允许路径：未收到批准回执');
  if (!aTool || !aTool.ok) fails.push('允许路径：工具应执行成功 → ' + aTypes.join(','));
  if (!aTypes.includes('done')) fails.push('允许路径：未收到 done');
  if (a.cardText !== '已执行') fails.push('允许路径：卡片应停在「已执行」，实际「' + a.cardText + '」');

  // B. 拒绝：工具不应执行，且模型收到拒绝说明
  const b = await ask('SAVECASE 保存这段文字', 'deny');
  const bTypes = b.events.map((e) => e.type);
  const bTool = b.events.find((e) => e.type === 'tool');
  const bResult = b.events.find((e) => e.type === 'approval-result');
  if (bResult && bResult.approved) fails.push('拒绝路径：回执不应为批准');
  if (!bTool || bTool.ok) fails.push('拒绝路径：工具不应执行 → ' + bTypes.join(','));
  if (bTool && !String(bTool.detail).includes('拒绝')) fails.push('拒绝路径：detail 应说明已拒绝 → ' + bTool.detail);
  if (!bTypes.includes('done')) fails.push('拒绝路径：未收到 done');
  if (b.cardText !== '已拒绝') fails.push('拒绝路径：卡片应停在「已拒绝」，实际「' + b.cardText + '」');

  // C. 停止：审批应立即取消，不执行工具
  const c = await ask('CANCELCASE 打开另一个网址', 'stop');
  const cTypes = c.events.map((e) => e.type);
  const cTool = c.events.find((e) => e.type === 'tool');
  const cResult = c.events.find((e) => e.type === 'approval-result');
  if (cResult && cResult.approved) fails.push('取消路径：回执不应为批准');
  if (cTool) fails.push('取消路径：不应执行工具 → ' + cTypes.join(','));
  if (!cTypes.includes('cancelled')) fails.push('取消路径：未收到 cancelled → ' + cTypes.join(','));
  // 取消路径的卡片可能先被 approval-result 收成「已取消」，也可能先被
  // finishStream 收成「本轮已结束，未执行」——两种都算收尾，唯独不能停在可点击/执行中。
  if (!c.cardText || c.cardText.includes('正在执行') || c.cardText === '允许拒绝') {
    fails.push('取消路径：卡片未收尾，实际「' + c.cardText + '」');
  }

  // D. 统一授权：同一任务里第一次确认点「允许」后，后续副作用工具不再弹确认。
  const d = await ask('MULTICASE 连续执行两个工具', 'allow');
  const dTypes = d.events.map((e) => e.type);
  const dApprovals = d.events.filter((e) => e.type === 'approval');
  const dTools = d.events.filter((e) => e.type === 'tool');
  if (dApprovals.length !== 1) fails.push('统一授权：整个任务应只确认一次，实际 ' + dApprovals.length + ' 次 → ' + dTypes.join(','));
  if (dTools.length !== 2) fails.push('统一授权：两个工具都应执行，实际 ' + dTools.length + ' 个 → ' + dTypes.join(','));
  if (dTools.some((t) => !t.ok)) fails.push('统一授权：后续工具未成功执行 → ' + JSON.stringify(dTools.map((t) => ({ name: t.name, ok: t.ok, detail: t.detail }))));
  if (!dTypes.includes('done')) fails.push('统一授权：未收到 done → ' + dTypes.join(','));
  if (d.cardText !== '已执行') fails.push('统一授权：卡片应停在「已执行」，实际「' + d.cardText + '」');
  // 另起一个新任务时仍需重新确认一次（授权只覆盖当前任务，不跨任务永久放行）。
  const e = await ask('SAVECASE 新任务应重新确认', 'deny');
  const eApprovals = e.events.filter((ev) => ev.type === 'approval');
  if (eApprovals.length !== 1) fails.push('新任务应重新确认：实际 ' + eApprovals.length + ' 次 → ' + e.events.map((ev) => ev.type).join(','));

  finish({
    pass: fails.length === 0,
    fails,
    allowTypes: aTypes,
    denyTypes: bTypes,
    cancelTypes: cTypes,
    multiTypes: dTypes,
    denyDetail: bTool && bTool.detail,
    cardTexts: { allow: a.cardText, deny: b.cardText, cancel: c.cardText, multi: d.cardText },
    seenTexts,
    sentStates,
    shot: shotPath || undefined
  });
}

main().catch((e) => finish({ pass: false, fails: [(e && e.stack) || String(e)] }));
