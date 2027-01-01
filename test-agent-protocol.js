'use strict';

/**
 * agent-protocol.js 的纯逻辑单测（无 Electron / 无网络 / 无磁盘）。
 * 运行：node test-agent-protocol.js
 */

const assert = require('node:assert/strict');
const P = require('./agent-protocol.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    console.error('  FAIL ' + name);
    console.error('       ' + ((e && e.stack) || String(e)));
    process.exitCode = 1;
  }
}

console.log('[agent-protocol] 开始单测');

test('SSE 分帧：跨 chunk、CRLF、[DONE]', () => {
  const a = P.splitSSE('', 'data: {"choices":[{"delta":{"content":"你"}}]}\r\n\r\nda');
  assert.equal(a.events.length, 1);
  assert.equal(a.rest, 'da');
  const b = P.splitSSE(a.rest, 'ta: [DONE]\n\n');
  assert.equal(b.events.length, 1);
  assert.equal(P.eventToDelta(b.events[0]).done, true);
  assert.equal(P.eventToDelta(a.events[0]).content, '你');
});

test('SSE 分帧：多行 data 合并、注释行忽略', () => {
  const r = P.splitSSE('', ': ping\ndata: {"a":1}\ndata: {"a":2}\n\n');
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].data, '{"a":1}\n{"a":2}');
});

test('eventToDelta：忽略非法 JSON 与非 choices 用法', () => {
  assert.equal(P.eventToDelta({ data: 'not json' }), null);
  assert.equal(P.eventToDelta({ data: '{}' }).content, '');
  assert.equal(P.eventToDelta({ data: '{"usage":{"total_tokens":8}}' }).usage.total_tokens, 8);
});

test('tool_calls 分片累积与还原', () => {
  let acc = {};
  acc = P.accumulateToolCalls(acc, [{ index: 0, id: 'call_1', function: { name: 'open_', arguments: '{"ur' } }]);
  acc = P.accumulateToolCalls(acc, [{ index: 0, function: { name: 'open_tab', arguments: 'l":"https://a.com"}' } }]);
  const list = P.finalizeToolCalls(acc);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'call_1');
  assert.equal(list[0].function.name, 'open_tab');
  assert.deepEqual(JSON.parse(list[0].function.arguments), { url: 'https://a.com' });
});

test('parseToolArguments：open_tab 拒绝 javascript: 与非法 JSON', () => {
  assert.equal(P.parseToolArguments('open_tab', '{"url":"javascript:alert(1)"}').ok, false);
  assert.equal(P.parseToolArguments('open_tab', '{"url":"https://example.com"}').ok, true);
  assert.equal(P.parseToolArguments('open_tab', '{oops').ok, false);
  assert.equal(P.parseToolArguments('delete_file', '{}').ok, false);
});

test('parseToolArguments：search_library 校验关键词与长度截断', () => {
  assert.equal(P.parseToolArguments('search_library', '{"query":""}').ok, false);
  assert.equal(P.parseToolArguments('search_library', '{"query":"   "}').ok, false);
  const r = P.parseToolArguments('search_library', '{"query":"量子纠缠"}');
  assert.equal(r.ok, true);
  assert.equal(r.args.query, '量子纠缠');
  const long = P.parseToolArguments('search_library', JSON.stringify({ query: 'x'.repeat(500) }));
  assert.equal(long.ok, true);
  assert.equal(long.args.query.length, 100, '超长关键词截断到 100');
  // 工具注册完整性：定义、风险等级（safe）、描述齐备
  const def = P.TOOL_DEFINITIONS.find((t) => t && t.function && t.function.name === 'search_library');
  assert.ok(def, 'search_library 应注册在 TOOL_DEFINITIONS');
  assert.equal(P.TOOL_RISK.search_library, 'safe');
});

test('parseToolArguments：open_tab 支持本地 PDF / 文件路径与 #page / page 参数', () => {
  const encodedPath = encodeURIComponent('D:\\books\\C++ Primer.pdf');
  // mb-view 阅读器地址 + #page
  let r = P.parseToolArguments('open_tab', JSON.stringify({
    url: 'mb-view://pdf/' + encodedPath + '#page=450'
  }));
  assert.equal(r.ok, true);
  assert.equal(r.args.localPath, 'D:\\books\\C++ Primer.pdf');
  assert.equal(r.args.page, 450);
  // file:// 链接 + page 参数
  r = P.parseToolArguments('open_tab', JSON.stringify({
    url: 'file:///D:/books/C++%20Primer.pdf', page: 12
  }));
  assert.equal(r.ok, true);
  assert.equal(r.args.page, 12);
  assert.ok(/C\+\+ Primer\.pdf$/.test(r.args.localPath));
  // Windows 绝对路径（带或不带 #page）
  r = P.parseToolArguments('open_tab', JSON.stringify({
    url: 'D:\\books\\C++ Primer.pdf#page=7'
  }));
  assert.equal(r.ok, true);
  assert.equal(r.args.localPath, 'D:\\books\\C++ Primer.pdf');
  assert.equal(r.args.page, 7);
  // 非 PDF 不接受页码
  assert.equal(P.parseToolArguments('open_tab', JSON.stringify({
    url: 'D:\\notes\\readme.md', page: 2
  })).ok, false);
  // 危险协议仍然拒绝
  assert.equal(P.parseToolArguments('open_tab', JSON.stringify({
    url: 'mb-view://pdf/__data__/D%3A%2Fbooks%2Fa.pdf'
  })).ok, false);
  assert.equal(P.parseToolArguments('open_tab', JSON.stringify({
    url: 'D:\\books\\a.pdf', page: 0
  })).ok, false);
});

test('parseToolArguments：save_text_clip 净化来源 URL 并限长', () => {
  const r = P.parseToolArguments('save_text_clip', '{"text":" 内容 ","url":"file:///C:/x","title":"T"}');
  assert.equal(r.ok, true);
  assert.equal(r.args.text, '内容');
  assert.equal(r.args.url, '');
  assert.equal(r.args.title, 'T');
  assert.equal(P.parseToolArguments('save_text_clip', '{"text":""}').ok, false);
});

test('parseToolArguments：search_web 关键词校验', () => {
  assert.equal(P.parseToolArguments('search_web', '{"query":" 天气 "}').args.query, '天气');
  assert.equal(P.parseToolArguments('search_web', '{"query":""}').ok, false);
});

test('parseToolArguments：kb_search / kb_read 参数校验与限幅', () => {
  let r = P.parseToolArguments('kb_search', '{"query":" 马六甲 ","tag":"#地缘","type":"highlight","limit":99}');
  assert.equal(r.ok, true);
  assert.equal(r.args.query, '马六甲');
  assert.equal(r.args.tag, '地缘');
  assert.equal(r.args.type, 'highlight');
  assert.equal(r.args.limit, 20);
  // 不传 query 允许（列出最近条目）；非法 type 回落 all
  r = P.parseToolArguments('kb_search', '{"type":"nonsense"}');
  assert.equal(r.ok, true);
  assert.equal(r.args.query, '');
  assert.equal(r.args.type, 'all');
  assert.equal(r.args.limit, 8);
  assert.equal(P.parseToolArguments('kb_read', '{"id":" clip:a.json "}').args.id, 'clip:a.json');
  assert.equal(P.parseToolArguments('kb_read', '{}').ok, false);
  assert.equal(P.parseToolArguments('kb_read', '{"id":"  "}').ok, false);
  // 工具注册 + 只读免确认
  assert.ok(P.TOOL_DEFINITIONS.some((t) => t.function.name === 'kb_search'));
  assert.ok(P.TOOL_DEFINITIONS.some((t) => t.function.name === 'kb_read'));
  assert.equal(P.ALLOWED_TOOLS.has('kb_search'), true);
  assert.equal(P.toolNeedsApproval('kb_search'), false);
  assert.equal(P.toolNeedsApproval('kb_read'), false);
  assert.equal(P.describeToolAction('kb_search', { query: '马六甲', tag: '地缘' }).title, '检索个人知识库');
  assert.equal(P.describeToolAction('kb_read', { id: 'clip:a.json' }).title, '读取知识库条目');
});

test('kb_read 分块参数校验与知识库引用链接渲染', () => {
  let r = P.parseToolArguments('kb_read', '{"id":"clip:a.json","chunk":"2"}');
  assert.equal(r.ok, true);
  assert.equal(r.args.chunk, 2);
  assert.equal(P.parseToolArguments('kb_read', '{"id":"clip:a.json"}').args.chunk, undefined);
  assert.equal(P.parseToolArguments('kb_read', '{"id":"clip:a.json","chunk":0}').ok, false);
  assert.equal(P.parseToolArguments('kb_read', '{"id":"clip:a.json","chunk":"x"}').ok, false);
  assert.match(P.describeToolAction('kb_read', { id: 'clip:a.json', chunk: 3 }).detail, /第 3 块/);

  const html = P.renderMarkdownSafe('见 [新加坡](mb-kb://entry/clip%3A20260101.json) 与 [危险](javascript:alert(1))');
  assert.ok(html.includes('class="mb-kb-ref"'), html);
  assert.ok(html.includes('mb-kb://entry/clip%3A20260101.json'));
  assert.ok(!/href="javascript:/i.test(html));
  assert.ok(P.SYSTEM_PROMPT.includes('mb-kb://entry/'));
});

test('工具风险分级：只读工具免确认，副作用工具需确认', () => {
  assert.equal(P.toolNeedsApproval('read_current_page'), false);
  assert.equal(P.toolNeedsApproval('search_web'), false);
  assert.equal(P.toolNeedsApproval('open_tab'), true);
  assert.equal(P.toolNeedsApproval('save_text_clip'), true);
  // 未知工具必须 fail-closed
  assert.equal(P.toolNeedsApproval('delete_file'), true);
});

test('审批复用键：仅 write_file 按规范化路径复用，其它工具每次确认', () => {
  assert.equal(P.reusableApprovalKey('open_tab', { url: 'https://a.com' }), '');
  assert.equal(P.reusableApprovalKey('save_text_clip', { text: 'x' }), '');
  assert.equal(P.reusableApprovalKey('write_file', { path: 'zhihu/answer-maoge.json', content: 'a' }),
    'write_file:zhihu/answer-maoge.json');
  assert.equal(P.reusableApprovalKey('write_file', { path: '.\\zhihu\\answer-maoge.json', content: 'b' }),
    'write_file:zhihu/answer-maoge.json');
  assert.equal(P.reusableApprovalKey('write_file', { path: 'zhihu//answer-maoge.json', content: 'c' }),
    'write_file:zhihu/answer-maoge.json');
  assert.notEqual(P.reusableApprovalKey('write_file', { path: 'a.json', content: 'a' }),
    P.reusableApprovalKey('write_file', { path: 'b.json', content: 'b' }));
  assert.equal(P.reusableApprovalKey('write_file', { path: '', content: 'a' }), '');
});

test('审批请求构造与回传校验：token 匹配、布尔值、展示摘要', () => {
  const req = P.makeApprovalRequest('req-1', 'call-1', 'open_tab', { url: 'https://example.com/a' });
  assert.equal(req.type, 'approval');
  assert.equal(req.requestId, 'req-1');
  assert.equal(req.callId, 'call-1');
  assert.ok(/^appr-\d+-\w+$/.test(req.token));
  assert.equal(req.detail, 'https://example.com/a');
  assert.equal(req.timeoutMs, P.TOOL_APPROVAL_TIMEOUT_MS);

  assert.deepEqual(P.validateApprovalResponse({ token: req.token, approved: true }, req.token),
    { ok: true, approved: true });
  assert.equal(P.validateApprovalResponse({ token: 'other', approved: true }, req.token).ok, false);
  assert.equal(P.validateApprovalResponse({ token: req.token, approved: 'yes' }, req.token).ok, false);
  assert.equal(P.validateApprovalResponse(null, req.token).ok, false);

  const clip = P.makeApprovalRequest('r', 'c', 'save_text_clip', { title: '笔记', text: '一二三', url: 'javascript:x' });
  assert.ok(clip.detail.includes('3 字'));
  assert.ok(clip.detail.includes('笔记'));
});

test('validateConfigPatch：autoTitle 开关与默认配置', () => {
  assert.equal(P.DEFAULT_CONFIG.autoTitle, true);
  const off = P.validateConfigPatch({ autoTitle: false }, P.DEFAULT_CONFIG);
  assert.equal(off.config.autoTitle, false);
  const on = P.validateConfigPatch({ autoTitle: true }, { autoTitle: false });
  assert.equal(on.config.autoTitle, true);
  // 未携带该字段时保留原值
  const keep = P.validateConfigPatch({ model: 'x' }, { autoTitle: false });
  assert.equal(keep.config.autoTitle, false);
});

test('validateConfigPatch：baseUrl、模型、密钥哨兵', () => {
  const bad = P.validateConfigPatch({ baseUrl: 'file:///C:/x' }, P.DEFAULT_CONFIG);
  assert.equal(bad.ok, false);
  const kept = P.validateConfigPatch({ model: 'gpt-4o-mini' }, { apiKey: 'sk-abcdefghijkl' });
  assert.equal(kept.config.apiKey, 'sk-abcdefghijkl');
  const cleared = P.validateConfigPatch({ apiKey: '' }, { apiKey: 'sk-abcdefghijkl' });
  assert.equal(cleared.config.apiKey, '');
  assert.equal(P.validateConfigPatch({ temperature: 9 }, null).ok, false);
  assert.equal(P.maskApiKey('sk-abcdefghijkl'), 'sk-****ijkl');
});

test('formatContextBlock：截断与可选正文', () => {
  const s = P.formatContextBlock({ url: 'https://a.com', selection: 'x'.repeat(30000) }, { pageText: '正文' });
  assert.ok(s.includes('https://a.com'));
  assert.ok(s.includes('正文'));
  assert.ok(s.length < 35000);
  assert.equal(P.formatContextBlock(null), '');
});

test('cleanAskAnchor：问答锚点归一化与页码上下文', () => {
  assert.equal(P.cleanAskAnchor(null), null);
  assert.equal(P.cleanAskAnchor({ start: 5, end: 3 }), null);
  assert.equal(P.cleanAskAnchor({ start: 'x', end: 3 }), null);
  const a = P.cleanAskAnchor({
    docKey: 'file:///C:/book.pdf', docTitle: 'C++ Primer', page: 373.9,
    start: 10.8, end: 20, prefix: '前', suffix: '后', scrollY: 100.7, heading: 'h', text: '原文'
  });
  assert.equal(a.docKey, 'file:///C:/book.pdf');
  assert.equal(a.docTitle, 'C++ Primer');
  assert.equal(a.page, 373);
  assert.equal(a.start, 10);
  assert.equal(a.end, 20);
  assert.equal(a.scrollY, 100);
  assert.equal(a.text, '原文');
  const block = P.formatContextBlock({ url: 'mb-view://pdf/x', selection: '选中', anchor: { page: 12 } });
  assert.ok(block.includes('选中文字位置：文档第 12 页'));
  assert.ok(!P.formatContextBlock({ url: 'x', anchor: { page: 0 } }).includes('选中文字位置'));
});

test('collectQaMarkers：按提问收集带锚点的问答标记（文档常驻高亮用）', () => {
  const sessions = [
    {
      id: 'sess-1798179994563-0ef30e', title: 'C++ Primer 笔记',
      messages: [
        { role: 'user', content: '第一章讲了什么？', displayText: '第一章 引用', at: 100,
          anchor: { start: 290, end: 328, text: '引用是别名', prefix: '前', suffix: '后', page: 7 } },
        { role: 'assistant', content: '回答', at: 200 },
        // 无锚点 / 非法锚点 / 非 user 消息都不产生标记
        { role: 'user', content: '没有原点的问题', displayText: '普通问题', at: 300 },
        { role: 'user', content: '坏锚点', displayText: '坏的', at: 400, anchor: { start: 9, end: 3, text: 'x' } },
        { role: 'tool', name: 'read_file', content: 'x', anchor: { start: 1, end: 2, text: 'y' }, at: 500 }
      ]
    },
    {
      id: 'sess-1798179994563-6f7a1b', title: '其他书',
      messages: [
        { role: 'user', content: '第二问', displayText: '第二问  换行\t问题', at: 150,
          anchor: { start: 5, end: 9, text: '第二段', page: 2.9 } }
      ]
    },
    { id: 'sess-1798179994563-aaaaaa', title: '坏会话', messages: null }
  ];
  const ms = P.collectQaMarkers(sessions);
  assert.equal(ms.length, 2, '只收带合法锚点的 user 消息');
  // 按 at 升序（旧 → 新）
  assert.equal(ms[0].key, 'sess-1798179994563-0ef30e:0');
  assert.equal(ms[0].sessionId, 'sess-1798179994563-0ef30e');
  assert.equal(ms[0].index, 0);
  assert.equal(ms[0].question, '第一章 引用');
  assert.equal(ms[0].anchor.page, 7);
  assert.equal(ms[0].anchor.start, 290);
  assert.equal(ms[0].sessionTitle, 'C++ Primer 笔记');
  assert.equal(ms[1].key, 'sess-1798179994563-6f7a1b:0');
  assert.equal(ms[1].question, '第二问 换行 问题');
  assert.equal(ms[1].anchor.page, 2);
  // limit 生效
  assert.equal(P.collectQaMarkers(sessions, { limit: 1 }).length, 1);
  assert.deepEqual(P.collectQaMarkers(null), []);
});

test('renderMarkdownSafe：丢原始 HTML、禁 javascript: 链接', () => {
  const html = P.renderMarkdownSafe('# 标题\n\n<script>alert(1)</script>\n\n[x](javascript:alert(2))\n\n[y](https://a.com)');
  assert.ok(html.includes('<h1>标题</h1>'));
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
});

test('三期：文件 / delegate / MCP 工具参数校验与风险分级', () => {
  const w = P.parseToolArguments('write_file', '{"path":"a.txt","content":"hi"}');
  assert.equal(w.ok, true);
  assert.equal(w.args.content, 'hi');
  assert.equal(P.parseToolArguments('read_file', '{"path":"../x"}').ok, true); // 路径校验在 resolveWorkspacePath
  assert.equal(P.parseToolArguments('write_file', '{"path":"a","content":""}').ok, false);
  const d = P.parseToolArguments('delegate_to_agent', '{"roleId":"reviewer","task":"检查代码"}');
  assert.equal(d.ok, true);
  const m = P.parseToolArguments('mcp__fs__read_file', '{"path":"x"}');
  assert.equal(m.ok, true);
  assert.equal(m.mcp.serverId, 'fs');
  assert.equal(P.toolNeedsApproval('read_file'), false);
  assert.equal(P.toolNeedsApproval('write_file'), true);
  assert.equal(P.toolNeedsApproval('delegate_to_agent'), true);
  assert.equal(P.toolNeedsApproval('mcp__fs__read_file'), true); // 未知风险 fail-closed
  assert.ok(P.describeToolAction('write_file', { path: 'a.txt', content: 'abc' }).title.includes('写入'));
});

test('三期：配置新字段校验（角色 / 技能 / MCP / 工作区）', () => {
  const base = P.DEFAULT_CONFIG;
  assert.equal(P.validateConfigPatch({ activeRole: 'nope', roles: [] }, base).ok, false);
  const roles = [{ id: 'reviewer', name: '审查员', systemPrompt: '审查代码' }];
  const r = P.validateConfigPatch({ roles, activeRole: 'reviewer', enabledSkills: ['style'] }, base);
  assert.equal(r.ok, true);
  assert.equal(r.config.activeRole, 'reviewer');
  const srv = P.validateConfigPatch({ mcpServers: [{ id: 'fs', command: 'node', args: ['s.js'] }] }, base);
  assert.equal(srv.ok, true);
  assert.equal(srv.config.mcpServers[0].id, 'fs');
  assert.equal(P.validateConfigPatch({ mcpServers: [{ id: '../bad', command: 'node' }] }, base).ok, false);
  assert.equal(P.validateConfigPatch({ enabledSkills: ['a/b'] }, base).ok, false);
  assert.equal(P.validateConfigPatch({ workspaceRoot: 'C:/tmp/ws' }, base).config.workspaceRoot.length > 0, true);
});

test('三期：allToolDefinitions / buildSystemPrompt', () => {
  const defs = P.allToolDefinitions([{ serverId: 'fs', tools: [{ name: 'read', description: '读', inputSchema: { type: 'object' } }] }]);
  assert.ok(defs.some((d) => d.function.name === 'mcp__fs__read'));
  assert.ok(defs.some((d) => d.function.name === 'read_file'));
  const cfg = {
    roles: [{ id: 'r', name: '角色R', systemPrompt: '角色指令', skills: ['s1'] }],
    activeRole: 'r',
    enabledSkills: ['s2'],
    loadedSkills: [{ id: 's1', name: '技能一', body: '技能指令一' }, { id: 's2', name: '技能二', body: '技能指令二' }]
  };
  const prompt = P.buildSystemPrompt(cfg);
  assert.ok(prompt.includes('角色指令'));
  // 技能改为索引式注入：只出现名称/ID 与加载提示，不注入正文
  assert.ok(prompt.includes('技能一'));
  assert.ok(prompt.includes('load_skill'));
  assert.ok(!prompt.includes('技能指令一'));
  assert.ok(!prompt.includes('技能指令二'));
  assert.equal(P.buildSystemPrompt(null).includes('网页助手'), true);
});

test('system prompt：任务执行汇报与选项规范', () => {
  const p = P.buildSystemPrompt(null);
  assert.ok(p.includes('任务执行与汇报规范'));
  assert.ok(p.includes('主动、及时汇报进度'));
  assert.ok(p.includes('不要等用户追问'));
  assert.ok(p.includes('编号列出 2~4 个具体选项'));
  assert.ok(p.includes('我的建议'));
  assert.ok(p.includes('不可逆'));
  // 角色覆盖 system prompt 时，这段基础规范仍在（base + role 拼接）
  const withRole = P.buildSystemPrompt({
    roles: [{ id: 'r', name: 'R', systemPrompt: '角色自有指令' }], activeRole: 'r'
  });
  assert.ok(withRole.includes('任务执行与汇报规范'));
});

test('网页端：extractWebToolCalls 解析工具调用块', () => {
  const t1 = '好的，我先读页面。' + '\n' + '```minibrowser_tool' + '\n' + '{"name":"read_current_page","arguments":{}}' + '\n' + '```';
  const calls = P.extractWebToolCalls(t1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'read_current_page');
  assert.deepEqual(calls[0].args, {});

  const t2 = '```minibrowser_tool' + '\n' + '{"name":"search_web","arguments":{"query":"天气"}}' + '\n' + '```';
  assert.equal(P.extractWebToolCalls(t2)[0].args.query, '天气');

  // 参数写成字符串也要能吃下
  const t3 = '```minibrowser_tool' + '\n' + '{"name":"search_web","arguments":"{\\"query\\":\\"x\\"}"}' + '\n' + '```';
  assert.equal(P.extractWebToolCalls(t3)[0].args.query, 'x');

  // 普通回答里没有工具块 → 不产出调用
  assert.equal(P.extractWebToolCalls('这是普通回答').length, 0);
  assert.equal(P.extractWebToolCalls('```js' + '\n' + 'const a = 1;' + '\n' + '```').length, 0);
  // 块里不是合法 JSON → 忽略
  assert.equal(P.extractWebToolCalls('```minibrowser_tool' + '\n' + 'not json' + '\n' + '```').length, 0);
});

test('网页端：未知工具名的块不算调用（模型复述提示词时不误触发）', () => {
  const echoed = '复述提示词：' + '\n```minibrowser_tool' + '\n{"name": "工具名", "arguments": {}}' + '\n```';
  assert.equal(P.extractWebToolCalls(echoed).length, 0);
  const bogus = '```minibrowser_tool' + '\n{"name":"rm_rf","arguments":{}}' + '\n```';
  assert.equal(P.extractWebToolCalls(bogus).length, 0);
  const real = '```minibrowser_tool' + '\n{"name":"read_current_page","arguments":{}}' + '\n```';
  assert.equal(P.extractWebToolCalls(real).length, 1);
});

test('网页端：提示词本身不能被解析成工具调用（模型复述提示词时不误触发）', () => {
  // 提示词里的示例块如果写真工具名，模型复述提示词时会被白名单认成真调用，
  // 凭空多跑一次工具。示例必须用占位符。
  const p = P.buildWebToolPrompt(P.TOOL_DEFINITIONS);
  assert.equal(P.extractWebToolCalls(p).length, 0);
});

test('网页端：buildWebToolPrompt 带上工具清单与协议', () => {
  const p = P.buildWebToolPrompt(P.TOOL_DEFINITIONS);
  assert.ok(p.includes('minibrowser_tool'));
  assert.ok(p.includes('read_current_page'));
  assert.ok(p.includes('search_web'));
  assert.ok(p.includes('save_text_clip'));
  assert.ok(p.includes('[工具结果]'));
  // 千问实测会反问「需要我…吗」而不动手，提示词必须明确禁止反问。
  assert.ok(p.includes('不要反问用户'));
  // 用户已要求保存时，不能只输出总结再追问是否保存。
  assert.ok(p.includes('不要先给内容再追问是否保存'));
});

test('网页端：formatWebToolResults 拼出可回传的结果文本', () => {
  const s = P.formatWebToolResults([
    { name: 'read_current_page', ok: true, content: { url: 'https://x.test', pageText: '正文' } },
    { name: 'open_tab', ok: false, content: { error: '用户已拒绝执行该工具' } }
  ]);
  assert.ok(s.includes('[工具结果]'));
  assert.ok(s.includes('read_current_page'));
  assert.ok(s.includes('成功'));
  assert.ok(s.includes('失败'));
  assert.ok(s.includes('用户已拒绝执行该工具'));
});

test('网页端：网页已渲染的代码块（语言标签 + 复制/下载按钮）也能解析出工具调用', () => {
  // 网页的 markdown 渲染器把围栏吃掉了，DOM 里只剩这些
  const rendered = 'minibrowser_tool' + '\n\n' + '复制' + '\n\n' + '下载' + '\n\n'
    + '{"name": "read_current_page", "arguments": {"neighbors": 0}}';
  const calls = P.extractWebToolCalls(rendered);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'read_current_page');
  assert.equal(calls[0].args.neighbors, 0);
});

test('网页端：裸 JSON（围栏和语言标签都丢了）也能解析出工具调用', () => {
  const bare = '{"name": "read_current_page", "arguments": {"neighbors": 0}}';
  const calls = P.extractWebToolCalls(bare);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'read_current_page');
  assert.equal(calls[0].args.neighbors, 0);
  // 围栏形态和裸 JSON 指向同一段文本时只算一次
  const both = 'minibrowser_tool' + '\n' + '```minibrowser_tool' + '\n'
    + '{"name": "read_current_page", "arguments": {}}' + '\n```';
  assert.equal(P.extractWebToolCalls(both).length, 1);
});

test('网页端：工具块被截断（没有收尾围栏）仍能解析', () => {
  const cut = '```minibrowser_tool' + '\n' + '{"name": "read_current_page", "arguments": {}}';
  const calls = P.extractWebToolCalls(cut);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'read_current_page');
});

test('网页端：渲染形态里的非白名单工具名同样不触发', () => {
  const rendered = 'minibrowser_tool' + '\n\n' + '复制' + '\n\n' + '{"name": "rm_rf", "arguments": {}}';
  assert.equal(P.extractWebToolCalls(rendered).length, 0);
});

test('文档控制：control_document 参数校验与风险分级', () => {
  // 工具已注册（API 与网页端共用 TOOL_DEFINITIONS）
  assert.ok(P.TOOL_DEFINITIONS.some((d) => d.function.name === 'control_document'));
  assert.ok(P.buildSystemPrompt(null).includes('control_document'));

  // 合法用例
  const g = P.parseToolArguments('control_document', '{"action":"goto_page","page":777}');
  assert.equal(g.ok, true);
  assert.equal(g.args.page, 777);
  assert.equal(P.parseToolArguments('control_document', '{"action":"next_page"}').ok, true);
  assert.equal(P.parseToolArguments('control_document', '{"action":"last_page"}').ok, true);
  const z = P.parseToolArguments('control_document', '{"action":"zoom","percent":150}');
  assert.equal(z.ok, true);
  assert.equal(z.args.percent, 150);
  const f = P.parseToolArguments('control_document', '{"action":"find","text":" StrVec "}');
  assert.equal(f.ok, true);
  assert.equal(f.args.text, 'StrVec');
  const s = P.parseToolArguments('control_document', '{"action":"switch_tab","query":"知乎"}');
  assert.equal(s.ok, true);
  assert.equal(s.args.query, '知乎');
  const o = P.parseToolArguments('control_document', '{"action":"open_file","path":"D:\\\\books\\\\C++Primer.pdf"}');
  assert.equal(o.ok, true);
  assert.equal(o.args.path, 'D:\\books\\C++Primer.pdf');

  // 非法用例
  assert.equal(P.parseToolArguments('control_document', '{"action":"format_disk"}').ok, false);
  assert.equal(P.parseToolArguments('control_document', '{}').ok, false);
  assert.equal(P.parseToolArguments('control_document', '{"action":"goto_page","page":"abc"}').ok, false);
  assert.equal(P.parseToolArguments('control_document', '{"action":"find","text":""}').ok, false);
  assert.equal(P.parseToolArguments('control_document', '{"action":"switch_tab"}').ok, false);
  assert.equal(P.parseToolArguments('control_document', '{"action":"open_file","path":"books/x.pdf"}').ok, false);
  assert.equal(P.parseToolArguments('control_document', '{"action":"open_file","path":"D:\\\\books\\\\..\\\\x.pdf"}').ok, false);
  assert.equal(P.parseToolArguments('control_document', '{"action":"open_file","path":""}').ok, false);

  // 越界收敛而非报错：页码 1~1e6，缩放 30~300
  assert.equal(P.parseToolArguments('control_document', '{"action":"goto_page","page":-5}').args.page, 1);
  assert.equal(P.parseToolArguments('control_document', '{"action":"goto_page","page":99999999}').args.page, 1000000);
  assert.equal(P.parseToolArguments('control_document', '{"action":"zoom","percent":1000}').args.percent, 300);
  assert.equal(P.parseToolArguments('control_document', '{"action":"zoom","percent":5}').args.percent, 30);

  // 直接执行（用户要求不打断）；未知工具仍 fail-closed
  assert.equal(P.toolNeedsApproval('control_document'), false);
  assert.equal(P.toolNeedsApproval('delete_file'), true);
});

test('web_interact：在工具清单/风险分级（无限制模式自动执行）', () => {
  assert.equal(P.ALLOWED_TOOLS.has('web_interact'), true);
  assert.equal(P.toolNeedsApproval('web_interact'), false); // 不弹确认
  assert.ok(P.TOOL_DEFINITIONS.some((t) => t.function.name === 'web_interact'));
});

test('web_interact：click 参数校验', () => {
  const ok = P.parseToolArguments('web_interact', '{"action":"click","selector":"#delete","reason":"删失效转发"}');
  assert.equal(ok.ok, true);
  assert.equal(ok.args.selector, '#delete');
  assert.equal(ok.args.reason, '删失效转发');
  assert.equal(P.parseToolArguments('web_interact', '{"action":"click"}').ok, false);
  assert.equal(P.parseToolArguments('web_interact', '{"action":"click","selector":"   "}').ok, false);
  assert.equal(P.parseToolArguments('web_interact', '{"action":"click","selector":"' + 'x'.repeat(301) + '"}').ok, false);
  assert.equal(P.parseToolArguments('web_interact', '{"action":"watch"}').ok, false);
});

test('web_interact：js 完全放开（无黑名单）', () => {
  for (const code of [
    'document.title',
    'fetch("/api").then(r=>r.text())',
    'new XMLHttpRequest()',
    'localStorage.setItem("a","b")',
    'document.cookie',
    'eval("1+1")',
    'new Function("return 1")',
    'location.href="http://x"',
    'import("x")',
    '(async()=>{await new Promise(r=>setTimeout(r,10));return 1})()'
  ]) {
    assert.equal(P.parseToolArguments('web_interact', JSON.stringify({ action: 'js', code })).ok, true, code);
  }
  assert.equal(P.parseToolArguments('web_interact', '{"action":"js","code":""}').ok, false);
  // 长度上限放宽到 10000，超过仍拒
  assert.equal(P.parseToolArguments('web_interact', JSON.stringify({ action: 'js', code: 'x'.repeat(10000) })).ok, true);
  assert.equal(P.parseToolArguments('web_interact', JSON.stringify({ action: 'js', code: 'x'.repeat(10001) })).ok, false);
});

test('web_interact：域名匹配纯函数仅作兼容保留（主流程不再门控）', () => {
  // 函数仍在导出里，但 executeTool / 渲染层都不再调用它；断言其自身逻辑不回归。
  assert.equal(P.isWebInteractHostAllowed('https://weibo.com/u/1', ['weibo.com'], true), true);
  assert.equal(P.isWebInteractHostAllowed('https://m.weibo.com/u/1', ['*.weibo.com'], true), true);
  assert.equal(P.isWebInteractHostAllowed('https://weibo.com/u/1', ['*.weibo.com'], true), false);
  assert.equal(P.isWebInteractHostAllowed('https://weibo.com/u/1', ['weibo.com'], false), false);
});

test('web_interact：旧配置字段兼容（不再门控）', () => {
  const r = P.validateConfigPatch({
    webInteractEnabled: true,
    webInteractDomains: ['Weibo.com', '*.weibo.com', 'weibo.com']
  }, {});
  assert.equal(r.ok, true);
  assert.deepEqual(r.config.webInteractDomains, ['weibo.com', '*.weibo.com']);
  for (const bad of ['bad/path', 'https://weibo.com', '*.weibo.com:8080', '*weibo.com', '-bad.com']) {
    assert.equal(P.validateConfigPatch({ webInteractDomains: [bad] }, {}).ok, false, bad);
  }
});

test('web_interact：动作描述含动作与理由', () => {
  const d = P.describeToolAction('web_interact', {
    action: 'click', selector: '#delete', reason: '删除原博已失效的转发'
  });
  assert.match(d.title, /网页交互/);
  assert.match(d.detail, /#delete/);
  assert.match(d.detail, /删除原博已失效的转发/);
});

test('工具轮次上限与收尾汇报指令', () => {
  // 批量任务需要几十轮，5 轮会在模型汇报进度前就被硬停。
  assert.equal(P.MAX_TOOL_ROUNDS, 25);
  assert.ok(P.MAX_TOOL_ROUNDS >= 20, '轮次上限应足够批量任务');
  // 网页模式提示同步引用上限。
  assert.match(P.buildWebToolPrompt([]), /最多连续调用 25 轮/);
  // 收尾指令：禁用工具、要进度、要列选项。
  const wrap = P.buildRoundLimitWrapPrompt();
  assert.match(wrap, /25 轮/);
  assert.match(wrap, /禁止再调用任何工具/);
  assert.match(wrap, /已完成什么/);
  assert.match(wrap, /当前卡在哪一步/);
  assert.match(wrap, /列出 2~4 个/);
  // 传入非法值回退到默认上限。
  assert.match(P.buildRoundLimitWrapPrompt(0), /25 轮/);
  assert.match(P.buildRoundLimitWrapPrompt(7), /7 轮/);
});
test('应用窗口截图：capture_window 已注册、需确认、备注可校验', () => {
  assert.ok(P.TOOL_DEFINITIONS.some((d) => d.function.name === 'capture_window'));
  assert.ok(P.buildSystemPrompt(null).includes('capture_window'));
  // 截图会落盘 → 与 write_file 同口径需用户确认。
  assert.equal(P.toolNeedsApproval('capture_window'), true);
  const r = P.parseToolArguments('capture_window', '{"note":" 看看界面  "}');
  assert.equal(r.ok, true);
  assert.equal(r.args.note, '看看界面');
  assert.deepEqual(P.parseToolArguments('capture_window', '{}').args, {});
  // 备注超长要截断，不报错。
  assert.equal(P.parseToolArguments('capture_window', JSON.stringify({ note: 'x'.repeat(500) })).args.note.length, 100);
  assert.ok(P.describeToolAction('capture_window', {}).title.includes('截取'));
});
test('本地文件上传：upload_file 参数校验与风险分级', () => {
  assert.ok(P.TOOL_DEFINITIONS.some((d) => d.function.name === 'upload_file'));
  assert.ok(P.buildSystemPrompt(null).includes('upload_file'));
  // 会把本地文件交给网页 → 落盘/外发类副作用，需用户确认
  assert.equal(P.toolNeedsApproval('upload_file'), true);
  const ok = P.parseToolArguments('upload_file', '{"selector":"input[type=file]","path":"C:/tmp/a.png"}');
  assert.equal(ok.ok, true);
  assert.equal(ok.args.selector, 'input[type=file]');
  assert.equal(ok.args.path, 'C:/tmp/a.png');
  // 缺参数 / 相对路径 / 空 selector / selector 超长都要拒绝
  assert.equal(P.parseToolArguments('upload_file', '{"selector":"#pick"}').ok, false);
  assert.equal(P.parseToolArguments('upload_file', '{"path":"C:/tmp/a.png"}').ok, false);
  assert.equal(P.parseToolArguments('upload_file', '{"selector":"#pick","path":"a.png"}').ok, false);
  assert.equal(P.parseToolArguments('upload_file', '{"selector":"","path":"C:/tmp/a.png"}').ok, false);
  assert.equal(P.parseToolArguments('upload_file', JSON.stringify({ selector: 'x'.repeat(400), path: 'C:/tmp/a.png' })).ok, false);
  assert.ok(P.describeToolAction('upload_file', { selector: '#pick', path: 'C:/tmp/a.png' }).title.includes('上传'));
});
test('剪贴板粘贴图片：paste_image 参数校验与风险分级', () => {
  assert.ok(P.TOOL_DEFINITIONS.some((d) => d.function.name === 'paste_image'));
  assert.ok(P.buildSystemPrompt(null).includes('paste_image'));
  // 会把本地图片交给网页（微博等站点会随即上传）→ 需确认
  assert.equal(P.toolNeedsApproval('paste_image'), true);
  const r = P.parseToolArguments('paste_image', '{"path":"C:/tmp/a.png","selector":"textarea"}');
  assert.equal(r.ok, true);
  assert.equal(r.args.path, 'C:/tmp/a.png');
  assert.equal(r.args.selector, 'textarea');
  // selector 可选；相对路径与空路径要拒绝
  assert.deepEqual(P.parseToolArguments('paste_image', '{"path":"C:/tmp/a.png"}').args, { path: 'C:/tmp/a.png' });
  assert.equal(P.parseToolArguments('paste_image', '{"path":"a.png"}').ok, false);
  assert.equal(P.parseToolArguments('paste_image', '{}').ok, false);
  assert.ok(P.describeToolAction('paste_image', { path: 'C:/tmp/a.png' }).title.includes('粘贴'));
});
test('上传成功判读：工具描述与提示词都带上 previewReady / previews 规则', () => {
  const upDef = P.TOOL_DEFINITIONS.find((d) => d.function.name === 'upload_file');
  assert.ok(upDef && upDef.function.description.includes('previews'));
  assert.ok(upDef && upDef.function.description.includes('previewReady'));
  const pasteDef = P.TOOL_DEFINITIONS.find((d) => d.function.name === 'paste_image');
  assert.ok(pasteDef && pasteDef.function.description.includes('previewReady'));
  const p = P.buildSystemPrompt(null);
  assert.ok(p.includes('previewReady'));
  // 明确告诉模型别把 CDN 缩略图误判成信息流图片。
  assert.ok(p.includes('信息流图片'));
});
test('用户明确授权直接执行时视为已确认，不再重复询问', () => {
  const p = P.buildSystemPrompt(null);
  assert.ok(p.includes('直接发送，不用等我确认'));
  assert.ok(p.includes('视为已确认'));
  // 网页端提示词也要带这条规则。
  assert.ok(P.buildWebToolPrompt(P.TOOL_DEFINITIONS).includes('不再重复询问'));
});
test('P0：新工具注册、校验与风险分级', () => {
  const names = P.TOOL_DEFINITIONS.map((d) => d.function.name);
  ['view_image', 'screenshot_tab', 'screenshot_element', 'list_tabs', 'read_tab', 'dom_snapshot',
    'network_log', 'todo_write', 'load_skill', 'edit_file', 'grep_workspace'].forEach((n) => {
    assert.ok(names.includes(n), '缺少工具：' + n);
  });
  assert.equal(P.toolNeedsApproval('view_image'), false);
  assert.equal(P.toolNeedsApproval('list_tabs'), false);
  assert.equal(P.toolNeedsApproval('dom_snapshot'), false);
  assert.equal(P.toolNeedsApproval('todo_write'), false);
  assert.equal(P.toolNeedsApproval('load_skill'), false);
  assert.equal(P.toolNeedsApproval('screenshot_tab'), true);
  assert.equal(P.toolNeedsApproval('screenshot_element'), true);
  assert.equal(P.toolNeedsApproval('edit_file'), true);
  // view_image / 截图 / todo / load_skill / edit / grep / read_tab 参数校验
  assert.equal(P.parseToolArguments('view_image', '{"path":"screenshots/a.png"}').ok, true);
  assert.equal(P.parseToolArguments('screenshot_element', '{"selector":"#main"}').ok, true);
  assert.equal(P.parseToolArguments('screenshot_element', '{}').ok, false);
  assert.equal(P.parseToolArguments('read_tab', '{"tabId":3}').args.tabId, 3);
  assert.equal(P.parseToolArguments('read_tab', '{"tabId":"x"}').ok, false);
  assert.equal(P.parseToolArguments('dom_snapshot', '{"limit":5}').args.limit, 20);
  assert.equal(P.parseToolArguments('network_log', '{"filter":"api","limit":500}').args.limit, 100);
  assert.equal(P.parseToolArguments('load_skill', '{"id":"a/b"}').ok, false);
  assert.equal(P.parseToolArguments('load_skill', '{"id":"style-guide"}').ok, true);
  const ed = P.parseToolArguments('edit_file', '{"path":"a.txt","old_string":"x","new_string":"y"}');
  assert.equal(ed.ok, true);
  assert.equal(P.parseToolArguments('edit_file', '{"path":"a.txt","old_string":"","new_string":"y"}').ok, false);
  assert.equal(P.parseToolArguments('grep_workspace', '{"query":"hello","regex":true}').args.regex, true);
  assert.equal(P.parseToolArguments('grep_workspace', '{"query":""}').ok, false);
  assert.equal(P.parseToolArguments('read_file', '{"path":"a.txt","offset":2,"limit":10}').args.offset, 2);
  assert.equal(P.parseToolArguments('read_file', '{"path":"a.txt","offset":0}').ok, false);
  assert.ok(P.describeToolAction('edit_file', { path: 'a', old_string: 'x', new_string: 'y' }).title.includes('编辑'));
});

test('P0：web_interact 新动作参数校验', () => {
  const t = P.parseToolArguments('web_interact', '{"action":"type","selector":"#q","text":"hello"}');
  assert.equal(t.ok, true);
  assert.equal(t.args.text, 'hello');
  assert.equal(P.parseToolArguments('web_interact', '{"action":"focus"}').ok, false);
  assert.equal(P.parseToolArguments('web_interact', '{"action":"select","selector":"#s"}').ok, false);
  const s = P.parseToolArguments('web_interact', '{"action":"select","selector":"#s","label":"北京"}');
  assert.equal(s.ok, true);
  assert.equal(s.args.label, '北京');
  const w = P.parseToolArguments('web_interact', '{"action":"wait_for_selector","selector":".ok","timeoutMs":99999}');
  assert.equal(w.args.timeoutMs, 30000);
  const k = P.parseToolArguments('web_interact', '{"action":"press_key","key":"Enter"}');
  assert.equal(k.ok, true);
  assert.equal(P.parseToolArguments('web_interact', '{"action":"press_key"}').ok, false);
  assert.equal(P.parseToolArguments('web_interact', '{"action":"hover","selector":"#x"}').ok, true);
  assert.equal(P.parseToolArguments('web_interact', '{"action":"fill","selector":"#x","text":"abc"}').ok, true);
});

test('P0：配置新字段校验（权限/视觉/预算/白名单模式）', () => {
  const base = P.DEFAULT_CONFIG;
  assert.equal(P.validateConfigPatch({ permissionMode: 'auto' }, base).config.permissionMode, 'auto');
  assert.equal(P.validateConfigPatch({ permissionMode: 'root' }, base).ok, false);
  assert.equal(P.validateConfigPatch({ allowedTools: ['write_file', 'mcp__fs__read'] }, base).ok, true);
  assert.equal(P.validateConfigPatch({ allowedTools: ['bad tool'] }, base).ok, false);
  assert.equal(P.validateConfigPatch({ vision: 'on' }, base).config.vision, 'on');
  assert.equal(P.validateConfigPatch({ vision: 'maybe' }, base).ok, false);
  assert.equal(P.validateConfigPatch({ contextBudgetTokens: 8000 }, base).config.contextBudgetTokens, 8000);
  assert.equal(P.validateConfigPatch({ contextBudgetTokens: 100 }, base).ok, false);
  assert.equal(P.validateConfigPatch({ webInteractMode: 'allowlist' }, base).config.webInteractMode, 'allowlist');
  assert.equal(P.validateConfigPatch({ webInteractMode: 'x' }, base).ok, false);
});

test('个人知识库隐私开关：关闭后不下发 kb 工具并从提示词移除', () => {
  const base = P.DEFAULT_CONFIG;
  assert.equal(base.knowledgeBaseEnabled, true);
  assert.equal(P.validateConfigPatch({ knowledgeBaseEnabled: false }, base).config.knowledgeBaseEnabled, false);
  assert.equal(P.validateConfigPatch({ knowledgeBaseEnabled: true }, base).config.knowledgeBaseEnabled, true);
  const defs = P.allToolDefinitions([]);
  const openTools = P.filterToolsForConfig(defs, { knowledgeBaseEnabled: true });
  assert.ok(openTools.some((t) => t.function.name === 'kb_search'));
  assert.ok(openTools.some((t) => t.function.name === 'kb_read'));
  const closedTools = P.filterToolsForConfig(defs, { knowledgeBaseEnabled: false });
  assert.ok(!closedTools.some((t) => t.function.name === 'kb_search' || t.function.name === 'kb_read'));
  assert.ok(closedTools.some((t) => t.function.name === 'read_current_page'));
  assert.ok(!P.buildSystemPrompt({ knowledgeBaseEnabled: false }).includes('【个人知识库】'));
  assert.ok(P.buildSystemPrompt({ knowledgeBaseEnabled: true }).includes('【个人知识库】'));
  assert.ok(!P.buildWebToolPrompt(closedTools).includes('kb_search'));
  assert.ok(P.buildWebToolPrompt(openTools).includes('kb_search'));
});

test('P0/P1：权限决策（模式/始终允许/任务授权/只读注解）', () => {
  assert.equal(P.approvalDecision('read_file', {}, {}), 'allow');
  assert.equal(P.approvalDecision('write_file', { path: 'a' }, { permissionMode: 'ask' }), 'ask');
  assert.equal(P.approvalDecision('write_file', { path: 'a' }, { permissionMode: 'auto' }), 'allow');
  assert.equal(P.approvalDecision('write_file', { path: 'a' }, { permissionMode: 'readonly' }), 'deny');
  assert.equal(P.approvalDecision('write_file', { path: 'a' }, { permissionMode: 'ask', allowedTools: ['write_file'] }), 'allow');
  assert.equal(P.approvalDecision('write_file', { path: 'a' }, { permissionMode: 'ask', taskApproved: true }), 'allow');
  assert.equal(P.approvalDecision('write_file', { path: 'a' }, { permissionMode: 'ask', approvedKeys: ['write_file:a'] }), 'allow');
  assert.equal(P.approvalDecision('mcp__fs__read', {}, { mcpReadOnly: true }), 'allow');
  assert.equal(P.approvalDecision('mcp__fs__write', {}, { mcpReadOnly: false }), 'ask');
  // 只读模式对只读工具仍放行，但 web_interact（可改页面状态）要拒绝
  assert.equal(P.approvalDecision('read_file', {}, { permissionMode: 'readonly' }), 'allow');
  assert.equal(P.approvalDecision('web_interact', { action: 'js' }, { permissionMode: 'readonly' }), 'deny');
  assert.equal(P.approvalDecision('web_interact', { action: 'js' }, { permissionMode: 'ask' }), 'allow');
});

test('P0：视觉开关与模型判断', () => {
  assert.equal(P.modelSupportsVision('deepseek-chat'), false);
  assert.equal(P.modelSupportsVision('deepseek-reasoner'), false);
  assert.equal(P.modelSupportsVision('gpt-4o-mini'), true);
  assert.equal(P.modelSupportsVision('qwen2.5-vl-72b'), true);
  assert.equal(P.visionEnabled({ vision: 'off', model: 'gpt-4o' }), false);
  assert.equal(P.visionEnabled({ vision: 'on', model: 'deepseek-chat' }), true);
  assert.equal(P.visionEnabled({ vision: 'auto', model: 'deepseek-chat' }), false);
  assert.equal(P.visionEnabled({ vision: 'auto', model: 'gpt-4o' }), true);
});

test('P0：token 估算、上下文裁剪与结果截断', () => {
  assert.ok(P.estimateTokens('你好世界') >= 3);
  assert.ok(P.estimateTokens('a'.repeat(350)) >= 90);
  const est = P.estimateMessagesTokens([
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c', function: { name: 'x', arguments: '{}' } }] }
  ]);
  assert.ok(est > 8);
  const big = { ok: true, text: 'x'.repeat(50000), note: 'ok' };
  const capped = P.capToolResultForModel(big, 2000);
  assert.equal(capped.truncated, true);
  assert.ok(capped.text.length <= 2000);
  assert.ok(capped.text.indexOf('truncated') !== -1);
  const small = P.capToolResultForModel({ ok: true, text: 'hi' }, 2000);
  assert.equal(small.truncated, false);
  assert.equal(small.text, '{"ok":true,"text":"hi"}');
});

test('P1：待办归一化', () => {
  const r = P.normalizeTodos([{ content: ' 第一步 ', status: 'in_progress' }, { content: '第二步', status: 'weird' }]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.todos[0], { content: '第一步', status: 'in_progress' });
  assert.equal(r.todos[1].status, 'pending');
  assert.equal(P.normalizeTodos([{ content: '' }]).ok, false);
  assert.equal(P.normalizeTodos(Array.from({ length: 21 }, () => ({ content: 'x', status: 'pending' }))).ok, false);
  assert.equal(P.parseToolArguments('todo_write', JSON.stringify({ todos: [{ content: 'a', status: 'pending' }] })).ok, true);
});

test('P1：重试判定与退避', () => {
  assert.equal(P.isRetryableHttpStatus(429), true);
  assert.equal(P.isRetryableHttpStatus(500), true);
  assert.equal(P.isRetryableHttpStatus(503), true);
  assert.equal(P.isRetryableHttpStatus(400), false);
  assert.equal(P.isRetryableHttpStatus(401), false);
  assert.ok(P.retryDelayMs(0) >= 600);
  assert.equal(P.retryDelayMs(0, 2), 2000);
  assert.ok(P.retryDelayMs(10) <= 15000);
});

test('P0：推理内容解析与上下文不可信标记', () => {
  const d = P.eventToDelta({ data: JSON.stringify({ choices: [{ delta: { reasoning_content: '想一想' } }] }) });
  assert.equal(d.reasoning, '想一想');
  assert.equal(P.eventToDelta({ data: JSON.stringify({ choices: [{ delta: { content: '答' } }] }) }).reasoning, '');
  const block = P.formatContextBlock({ url: 'https://a.com', selection: '选中', linkText: '链接正文' }, { pageText: '页面正文' });
  assert.ok(block.includes('<untrusted_web_content>'));
  assert.ok(block.includes('不可信外部内容'));
  const sp = P.buildSystemPrompt(null);
  assert.ok(sp.includes('安全边界'));
  assert.ok(sp.includes('todo_write'));
  assert.ok(sp.includes('load_skill'));
  assert.ok(sp.includes('dom_snapshot'));
  assert.ok(sp.includes('screenshot_tab'));
});

if (!process.exitCode) {
  console.log('[agent-protocol] 全部通过：' + passed + ' 项');
}
