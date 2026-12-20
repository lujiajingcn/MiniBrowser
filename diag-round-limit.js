/**
 * 工具轮次上限 + 收尾汇报的端到端诊断（Electron）。
 *
 * 起一个本地 mock OpenAI 服务：前 25 次请求返回 tool_calls（noop 工具），
 * 第 26 次返回纯文本总结。驱动 runAgentLoop，验证：
 *  1. 恰好请求 26 次（25 轮工具 + 1 次收尾）；
 *  2. 第 26 次请求体不含 tools 字段（noTools 生效，不会又调工具）；
 *  3. 第 26 次最后一条消息含「禁止再调用任何工具」收尾指令；
 *  4. 返回文本是模型总结，而非硬编码 fallback；
 *  5. session.messages 末尾是 assistant 总结。
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE node_modules/electron/dist/electron.exe diag-round-limit.js
 */
'use strict';
const http = require('http');
const { app } = require('electron');

const SUMMARY = '已采集 100 条，其中失效转发 3 条。当前卡在批量删除前的确认。\n' +
  '1. 继续删这 3 条 — 不可逆（推荐先删最近 1 条验证）；\n' +
  '2. 只导出清单 — 无风险；\n请回复序号。';
const FALLBACK_RE = /轮上限，已停止/;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}
function sse(obj) {
  return 'data: ' + JSON.stringify(obj) + '\n\ndata: [DONE]\n\n';
}
function toolCallChunk(id, name, args) {
  return {
    id: 'chunk-' + id, object: 'chat.completion.chunk', created: 0, model: 'mock',
    choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{
      index: 0, id, type: 'function', function: { name, arguments: args }
    }] }, finish_reason: 'tool_calls' }]
  };
}
function textChunk(text) {
  return {
    id: 'chunk-text', object: 'chat.completion.chunk', created: 0, model: 'mock',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }]
  };
}

app.whenReady().then(async () => {
  const C = require('./agent-core.js');
  const P = require('./agent-protocol.js');
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(body); } catch (_) { /* ignore */ }
      requests.push(payload);
      const n = requests.length;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (n <= P.MAX_TOOL_ROUNDS) {
        // 前 25 轮：返回一个不存在的工具，executeTool 直接回「未实现的工具」，无副作用。
        res.end(sse(toolCallChunk('call-' + n, '__diag_noop__', '{}')));
      } else {
        // 第 26 次：收尾总结（模型应只输出文本）。
        res.end(sse(textChunk(SUMMARY)));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const cfg = {
    baseUrl: 'http://127.0.0.1:' + port,
    apiKey: '',
    model: 'mock',
    temperature: 0,
    maxTokens: 512,
    includePage: false,
    allowDelegation: false,
    loadedSkills: []
  };
  const session = {
    id: 'diag-round-limit',
    messages: [{ role: 'user', content: '采集最近 100 条失效转发', at: Date.now() }]
  };
  const ctrl = { win: { webContents: { isDestroyed: () => true } }, aborted: false, req: null, timer: null };

  try {
    const finalText = await C.runAgentLoop(cfg, session, ctrl, 'diag-round-limit');

    console.log('\n=== diag-round-limit 结果 ===');
    check('请求次数 = 轮次上限 + 1', requests.length === P.MAX_TOOL_ROUNDS + 1,
      '实际 ' + requests.length);
    const last = requests[requests.length - 1] || {};
    check('收尾请求不带 tools 字段', !('tools' in last),
      'tools=' + JSON.stringify(last.tools || null));
    const lastUser = (last.messages || []).filter((m) => m.role === 'user').pop();
    check('收尾指令含「禁止再调用任何工具」',
      !!lastUser && /禁止再调用任何工具/.test(lastUser.content || ''),
      lastUser ? String(lastUser.content).slice(-120) : '(无 user 消息)');
    check('返回文本是模型总结，非硬编码 fallback',
      finalText === SUMMARY && !FALLBACK_RE.test(finalText),
      String(finalText).slice(0, 120));
    const tail = (session.messages || []).slice(-1)[0];
    check('session 末尾是 assistant 总结',
      !!tail && tail.role === 'assistant' && tail.content === SUMMARY,
      tail ? tail.role + ':' + String(tail.content).slice(0, 80) : '(空)');

    console.log('\nDIAG_ROUND_LIMIT ' + (fail === 0 ? 'ALL PASS' : 'FAILED') +
      ' (' + pass + ' pass, ' + fail + ' fail)');
  } catch (e) {
    console.error('诊断异常：', e && e.stack || e);
    process.exitCode = 1;
  } finally {
    server.close();
    app.quit();
  }
});
