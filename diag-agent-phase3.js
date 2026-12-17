'use strict';

/**
 * 端到端回归：三期（MCP 工具 / delegate 子任务 / 工作区与技能 IPC）。
 *
 * 覆盖：
 *   A. MCP 工具 mcp__mock__echo 经工具循环被调用，模型拿到回显结果
 *   B. delegate_to_agent 调用子角色，子调用用独立 system prompt（假接口记录）
 *   C. 工作区 / 技能 / MCP 状态 IPC 可用，配置三期字段往返正确
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron diag-agent-phase3.js
 * 结果写到 %TEMP%/mb-agent-phase3-<pid>/result.json
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');

const UD = path.join(os.tmpdir(), 'mb-agent-phase3-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try { fs.mkdirSync(UD, { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 90000);

let port = 0;
const seenSystems = [];
const toolNamesSeen = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c.toString('utf8'); });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (_) { /* ignore */ }
    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: 'ok' } }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const write = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    const msgs = body.messages || [];
    const sys = msgs.find((m) => m.role === 'system');
    if (sys) seenSystems.push(String(sys.content || '').slice(0, 400));

    let lastUserIdx = -1;
    msgs.forEach((m, i) => { if (m.role === 'user') lastUserIdx = i; });
    const hasToolResult = msgs.some((m, i) => m.role === 'tool' && i > lastUserIdx);
    const text = String((msgs[lastUserIdx] && msgs[lastUserIdx].content) || '');

    if (!hasToolResult) {
      let tool;
      if (text.includes('MCPCASE')) {
        tool = { name: 'mcp__mock__echo', arguments: '{"text":"hello-mcp"}' };
      } else if (text.includes('DELEGATECASE')) {
        tool = { name: 'delegate_to_agent', arguments: '{"roleId":"reviewer","task":"检查这段代码"}' };
      } else {
        write({ choices: [{ delta: { content: '无工具直接回答' } }] });
        write({ choices: [{ delta: {}, finish_reason: 'stop' }] });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      toolNamesSeen.push(tool.name);
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, id: 'call_3rd_1', type: 'function',
        function: { name: tool.name, arguments: '' }
      }] } }] });
      write({ choices: [{ delta: { tool_calls: [{
        index: 0, function: { arguments: tool.arguments }
      }] } }] });
      write({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      const tm = msgs.find((m, i) => m.role === 'tool' && i > lastUserIdx);
      let result = {};
      try { result = JSON.parse(String((tm && tm.content) || '{}')); } catch (_) { /* ignore */ }
      const content = result.error ? ('失败：' + result.error) : ('结果：' + JSON.stringify(result).slice(0, 120));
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

  // 造一个技能，验证技能列表 IPC
  const skillDir = path.join(UD, 'AgentSkills', 'review-style');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'),
    '---\nname: 审查风格\ndescription: 简洁列点\n---\n逐条列出问题。');

  const win = new BrowserWindow({
    width: 900, height: 650, show: false,
    webPreferences: {
      webviewTag: true, preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false, offscreen: true
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(700);

  const fails = [];
  const js = (code) => win.webContents.executeJavaScript(code);
  const readConfigFile = () => {
    try { return JSON.parse(fs.readFileSync(path.join(UD, 'agent-config.json'), 'utf8')); } catch (_) { return {}; }
  };
  const base = 'http://127.0.0.1:' + port + '/v1';
  const mockServer = path.join(__dirname, 'tools', 'mock-mcp-server.js');

  // C1. 配置三期字段往返
  const saved = await js("window.electronAPI.agentConfigSet(" + JSON.stringify({
    baseUrl: base, model: 'mock-model', apiKey: 'sk-phase3-diag',
    includePage: false, autoTitle: false, allowDelegation: true,
    roles: [{ id: 'reviewer', name: '审查员', systemPrompt: '你是审查员，只输出结论', skills: ['review-style'] }],
    activeRole: 'default',
    mcpServers: [{
      id: 'mock', command: process.execPath, args: [mockServer],
      env: { ELECTRON_RUN_AS_NODE: '1' }, enabled: true
    }]
  }) + ")");
  if (!saved || !saved.ok) fails.push('配置写入失败：' + JSON.stringify(saved));
  if (!saved || !saved.config || !saved.config.allowDelegation ||
      (saved.config.roles || []).length !== 1) {
    fails.push('配置三期字段未正确回传：' + JSON.stringify(saved && saved.config));
  }

  // C1b. 面板回传（公开配置不含 env/cwd）不能把已保存的 env/cwd 抹掉
  const cfgView = await js("window.electronAPI.agentConfigGet()").catch(() => null);
  const viewServers = (cfgView && Array.isArray(cfgView.mcpServers)) ? cfgView.mcpServers : [];
  if (!viewServers.length) fails.push('公开配置未返回 MCP server 列表');
  const resaved = await js("window.electronAPI.agentConfigSet(" + JSON.stringify({
    baseUrl: base, model: 'mock-model', apiKey: 'sk-phase3-diag',
    includePage: false, autoTitle: false, allowDelegation: true,
    roles: [{ id: 'reviewer', name: '审查员', systemPrompt: '你是审查员，只输出结论', skills: ['review-style'] }],
    activeRole: 'default',
    mcpServers: viewServers
  }) + ")");
  if (!resaved || !resaved.ok) fails.push('二次保存配置失败：' + JSON.stringify(resaved));
  const diskCfg = readConfigFile();
  const diskMock = (Array.isArray(diskCfg.mcpServers) ? diskCfg.mcpServers : []).find((s) => s.id === 'mock');
  if (!diskMock) fails.push('落盘配置里没有 MCP server');
  else if (!diskMock.env || diskMock.env.ELECTRON_RUN_AS_NODE !== '1') {
    fails.push('保存设置后 MCP server 的 env 被抹掉：' + JSON.stringify(diskMock.env));
  }

  // 等 MCP 同步完成
  await wait(2000);
  const ipc = await js(`(async () => ({
    skills: await window.electronAPI.agentSkillsList(),
    mcp: await window.electronAPI.agentMcpStatus(),
    workspace: await window.electronAPI.agentWorkspace()
  }))()`).catch((e) => ({ error: String(e) }));
  if (ipc.error) fails.push('IPC 调用失败：' + ipc.error);
  if (!ipc.skills || !ipc.skills.some((s) => s.id === 'review-style')) fails.push('技能列表 IPC 未返回新技能');
  if (!ipc.mcp || !ipc.mcp.some((s) => s.id === 'mock' && s.ready)) fails.push('MCP 未就绪：' + JSON.stringify(ipc.mcp));
  if (!ipc.workspace || !ipc.workspace.ok) fails.push('工作区 IPC 失败：' + JSON.stringify(ipc.workspace));

  // 展开设置 + 高级区，截图确认 UI（三期新增控件可见）
  let shot = '';
  try {
    await js(`(() => {
      // 按钮已改为纯图标，按 title 定位
      const set = Array.from(document.querySelectorAll('#sidebar-body .ag-toolbar button'))
        .find(b => b.title === '接口与模型设置');
      if (set) set.click();
      const adv = document.querySelector('#sidebar-body .ag-adv-toggle');
      if (adv) adv.click();
      return true;
    })()`);
    await wait(300);
    shot = path.join(UD, 'phase3-settings.png');
    fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
  } catch (_) { shot = ''; }
  // 关掉设置继续对话
  await js(`(() => {
    const set = Array.from(document.querySelectorAll('#sidebar-body .ag-toolbar button'))
      .find(b => b.title === '接口与模型设置');
    if (set && !document.querySelector('#sidebar-body .ag-config').classList.contains('hidden')) set.click();
    return true;
  })()`);

  await js("window.__p3events=[]; window.electronAPI.onAgentEvent(e=>window.__p3events.push(e)); true");

  // 输入法组合期间的 Enter 不能当成「发送」，否则中文候选词确认会把输入清空。
  const ime = await js(`(() => {
    const ta = document.querySelector('#sidebar-body .ag-composer textarea');
    const key = () => new KeyboardEvent('keydown', {
      key: 'Enter', keyCode: 13, bubbles: true, cancelable: true
    });
    ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    ta.value = 'ni hao';
    const during = key(); ta.dispatchEvent(during);
    const duringValue = ta.value;
    ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
    ta.value = '你好';
    const after = key(); ta.dispatchEvent(after);
    const afterValue = ta.value;
    ta.value = '';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return { duringValue, afterValue, duringPrevented: during.defaultPrevented, afterPrevented: after.defaultPrevented };
  })()`);
  if (ime.duringValue !== 'ni hao' || ime.duringPrevented) {
    fails.push('输入法组合中 Enter 不应发送/清空输入：' + JSON.stringify(ime));
  }
  if (ime.afterValue !== '你好' || ime.afterPrevented) {
    fails.push('候选词确认后的 Enter 不应发送/清空输入：' + JSON.stringify(ime));
  }
  // 过了宽限窗口后，普通 Enter 仍应走发送（空输入时 send() 自身会直接返回）。
  await wait(120);
  const plainEnterPrevented = await js(`(() => {
    const ta = document.querySelector('#sidebar-body .ag-composer textarea');
    const e = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true });
    ta.dispatchEvent(e);
    return e.defaultPrevented;
  })()`);
  if (!plainEnterPrevented) fails.push('普通 Enter 应触发发送');

  async function ask(text) {
    for (let i = 0; i < 60; i++) {
      const idle = await js("(() => { const b = document.querySelector('#sidebar-body .ag-send-btn'); return !!b && !b.classList.contains('hidden'); })()");
      if (idle) break;
      await wait(100);
    }
    await js("window.__p3events=[]; true");
    const ok = await js(`(() => {
      const ta = document.querySelector('#sidebar-body .ag-composer textarea');
      if (!ta) return false;
      ta.value = ${JSON.stringify(text)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const btn = document.querySelector('#sidebar-body .ag-send-btn');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!ok) { fails.push('发送失败：' + text); return []; }
    let events = [];
    const approved = new Set();
    for (let i = 0; i < 200; i++) {
      await wait(100);
      events = await js('window.__p3events.slice()');
      // MCP 工具 / delegate 都需用户确认：诊断里自动批准，模拟用户点「允许」。
      for (const e of events) {
        if (e.type === 'approval' && !approved.has(e.token)) {
          approved.add(e.token);
          await js("window.electronAPI.agentApprovalResponse(" +
            JSON.stringify(e.token) + ", true)");
        }
      }
      if (events.some((e) => e.type === 'done' || e.type === 'error' || e.type === 'cancelled')) break;
    }
    return events;
  }

  // A. MCP 工具调用
  const a = await ask('MCPCASE 用 echo 工具');
  const aTool = a.find((e) => e.type === 'tool' && e.name === 'mcp__mock__echo');
  if (!aTool || !aTool.ok) fails.push('MCP 工具未成功执行：' + JSON.stringify(a.filter((e) => e.type === 'tool')));
  if (!a.some((e) => e.type === 'done')) fails.push('MCP 路径未收到 done');

  // B. delegate 子任务（需确认 → 自动批准）
  const bEvents = await ask('DELEGATECASE 委派审查');
  if (!bEvents.some((e) => e.type === 'approval')) fails.push('delegate 未触发审批');
  const bTool = bEvents.find((e) => e.type === 'tool' && e.name === 'delegate_to_agent');
  if (!bTool || !bTool.ok) fails.push('delegate 工具未成功：' + JSON.stringify(bEvents.filter((e) => e.type === 'tool')));
  if (!seenSystems.some((s) => s.indexOf('你是审查员') !== -1)) {
    fails.push('子角色 system prompt 未出现在请求中：' + JSON.stringify(seenSystems.map((s) => s.slice(0, 60))));
  }
  // 角色专属技能必须真的注入子智能体的 system prompt
  if (!seenSystems.some((s) => s.indexOf('逐条列出问题') !== -1)) {
    fails.push('角色专属技能未注入子智能体 system prompt：' + JSON.stringify(seenSystems.map((s) => s.slice(0, 80))));
  }
  if (!bEvents.some((e) => e.type === 'done')) fails.push('delegate 路径未收到 done');

  // E. 技能正文是运行时产物，不应被写进配置文件
  if ('loadedSkills' in readConfigFile()) fails.push('技能正文被写进了配置文件');

  finish({
    pass: fails.length === 0, fails,
    seenToolNames: toolNamesSeen,
    seenSystemCount: seenSystems.length,
    shot: shot || undefined,
    ipc: { skillCount: (ipc.skills || []).length, mcp: ipc.mcp, workspaceOk: !!(ipc.workspace || {}).ok }
  });
}

main().catch((e) => finish({ pass: false, fails: ['未捕获错误：' + (e && e.stack || e)] }));
