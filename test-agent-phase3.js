'use strict';

/**
 * 三期纯逻辑单测（文件系统沙箱 / 技能包 / MCP 协议），无 Electron / 无网络 / 无子进程。
 * 运行：node test-agent-phase3.js
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const FS = require('./agent-fs-core.js');
const SKILL = require('./agent-skill-core.js');
const MCP = require('./agent-mcp.js');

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

console.log('[agent-phase3] 开始单测');

// ---------- 文件系统沙箱 ----------
const ROOT = path.resolve('C:/tmp/mb-workspace');

test('resolveWorkspacePath：正常相对路径', () => {
  const r = FS.resolveWorkspacePath(ROOT, 'notes/a.txt');
  assert.equal(r.ok, true);
  assert.equal(r.path, path.join(ROOT, 'notes/a.txt'));
  assert.equal(r.rel, path.join('notes', 'a.txt'));
});

test('resolveWorkspacePath：拒绝绝对路径与盘符', () => {
  assert.equal(FS.resolveWorkspacePath(ROOT, '/etc/passwd').ok, false);
  assert.equal(FS.resolveWorkspacePath(ROOT, 'C:/Windows/win.ini').ok, false);
  assert.equal(FS.resolveWorkspacePath(ROOT, '\\\\server\\share').ok, false);
});

test('resolveWorkspacePath：拒绝 .. 逃逸与 NUL', () => {
  assert.equal(FS.resolveWorkspacePath(ROOT, '../secret.txt').ok, false);
  assert.equal(FS.resolveWorkspacePath(ROOT, 'a/../../b').ok, false);
  assert.equal(FS.resolveWorkspacePath(ROOT, 'a\0b').ok, false);
  assert.equal(FS.resolveWorkspacePath(ROOT, '   ').ok, false);
});

test('resolveWorkspacePath：空根目录拒绝', () => {
  assert.equal(FS.resolveWorkspacePath('', 'a.txt').ok, false);
});

test('sanitizeRead：拒绝二进制与超限', () => {
  assert.equal(FS.sanitizeRead(Buffer.from('hello'), 'a.txt').text, 'hello');
  assert.equal(FS.sanitizeRead(Buffer.from([1, 0, 2]), 'a.bin').ok, false);
  assert.equal(FS.sanitizeRead(Buffer.alloc(FS.MAX_READ_BYTES + 1), 'a.txt').ok, false);
});

test('sanitizeWrite：空内容 / NUL / 超限', () => {
  assert.equal(FS.sanitizeWrite('').ok, false);
  assert.equal(FS.sanitizeWrite('a\0b').ok, false);
  assert.equal(FS.sanitizeWrite('x'.repeat(FS.MAX_WRITE_CHARS + 1)).ok, false);
  assert.equal(FS.sanitizeWrite('ok').text, 'ok');
});

test('parseFileToolArguments：路径与内容解析', () => {
  const r = FS.parseFileToolArguments('write_file', '{"path":"a.txt","content":"hi"}');
  assert.equal(r.ok, true);
  assert.equal(r.args.path, 'a.txt');
  assert.equal(r.args.content, 'hi');
  assert.equal(FS.parseFileToolArguments('read_file', 'not json').ok, false);
  assert.equal(FS.parseFileToolArguments('delete_file', '{}').ok, false);
});

// ---------- 技能包 ----------
test('parseSkillMarkdown：frontmatter + 正文', () => {
  const p = SKILL.parseSkillMarkdown('---\nname: 代码审查\ndescription: 审查改动\n---\n逐行检查 diff。');
  assert.equal(p.meta.name, '代码审查');
  assert.equal(p.meta.description, '审查改动');
  assert.equal(p.body, '逐行检查 diff。');
});

test('parseSkillMarkdown：无 frontmatter 时整篇当正文', () => {
  const p = SKILL.parseSkillMarkdown('# 技能\n\n正文内容');
  assert.deepEqual(p.meta, {});
  assert.ok(p.body.indexOf('正文内容') !== -1);
});

test('validSkillId：拒绝路径穿越与分隔符', () => {
  assert.equal(SKILL.validSkillId('code-review'), true);
  assert.equal(SKILL.validSkillId('../evil'), false);
  assert.equal(SKILL.validSkillId('a/b'), false);
  assert.equal(SKILL.validSkillId('.hidden'), false);
});

test('normalizeSkill：校验 id 与空正文', () => {
  assert.equal(SKILL.normalizeSkill('a/b', 'body').ok, false);
  assert.equal(SKILL.normalizeSkill('ok-skill', '   ').ok, false);
  const n = SKILL.normalizeSkill('ok-skill', '---\nname: 测试\n---\n正文');
  assert.equal(n.ok, true);
  assert.equal(n.skill.name, '测试');
});

test('buildSkillsPrompt：只列索引（渐进披露），正文由 load_skill 按需加载', () => {
  const a = SKILL.buildSkillsPrompt([{ id: 'a', name: '甲', description: '测试用', body: '指令甲' }]);
  assert.ok(a.indexOf('a') !== -1);
  assert.ok(a.indexOf('甲') !== -1);
  assert.ok(a.indexOf('load_skill') !== -1);
  assert.ok(a.indexOf('指令甲') === -1, '不应把技能正文整段注入 system prompt');
  assert.equal(SKILL.buildSkillsPrompt([]), '');
});

test('normalizeRole：过滤非法技能 id', () => {
  const r = SKILL.normalizeRole({ id: 'reviewer', name: '审查员', systemPrompt: '你是审查员', skills: ['a', '../x'] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.role.skills, ['a']);
  assert.equal(SKILL.normalizeRole({ id: 'bad/id', systemPrompt: 'x' }).ok, false);
});

// ---------- MCP 协议 ----------
test('encodeRequest / encodeNotification', () => {
  assert.equal(MCP.encodeRequest(1, 'initialize', {}).trim(), '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
  assert.equal(MCP.encodeNotification('notifications/initialized').trim(), '{"jsonrpc":"2.0","method":"notifications/initialized"}');
});

test('splitMessages：跨 chunk 分帧 + 忽略非 JSON 行', () => {
  const a = MCP.splitMessages('', '{"jsonrpc":"2.0","id":1,"result":{}}\n{"jsonrpc":"2.0","id":2,"res');
  assert.equal(a.messages.length, 1);
  const b = MCP.splitMessages(a.rest, 'ult":{}}\nlog line\n');
  assert.equal(b.messages.length, 1);
  assert.equal(b.rest, '');
});

test('matchResponse / unwrapResult：错误响应', () => {
  assert.equal(MCP.matchResponse({ jsonrpc: '2.0', id: 3, result: {} }, 3), true);
  assert.equal(MCP.matchResponse({ jsonrpc: '2.0', id: 4, result: {} }, 3), false);
  assert.equal(MCP.unwrapResult({ error: { code: -1, message: 'boom' } }).ok, false);
  assert.equal(MCP.unwrapResult({ result: { ok: 1 } }).result.ok, 1);
});

test('工具名映射与解析', () => {
  assert.equal(MCP.validServerId('fs-server'), true);
  assert.equal(MCP.validServerId('../evil'), false);
  const full = MCP.mcpToolName('fs', 'read_file');
  assert.equal(full, 'mcp__fs__read_file');
  assert.deepEqual(MCP.parseMcpToolName(full), { serverId: 'fs', toolName: 'read_file' });
  assert.equal(MCP.parseMcpToolName('read_current_page'), null);
  assert.equal(MCP.parseMcpToolName('mcp__bad/id__tool'), null); // 非法 server id
  assert.equal(MCP.parseMcpToolName('mcp__bad'), null);          // 缺分隔符
});

test('toToolDefinitions：透传 inputSchema', () => {
  const defs = MCP.toToolDefinitions('fs', [
    { name: 'read', description: '读取', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'bad/name with space' }
  ]);
  assert.equal(defs.length, 2); // 名字只做长度校验，特殊字符由 server 侧约定
  assert.equal(defs[0].function.name, 'mcp__fs__read');
  assert.deepEqual(defs[0].function.parameters.properties.path, { type: 'string' });
});

test('contentToText：text 片段与错误', () => {
  assert.equal(MCP.contentToText({ content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] }), 'A\nB');
  assert.ok(MCP.contentToText({ isError: true, content: [{ type: 'text', text: '失败' }] }).indexOf('失败') !== -1);
});

test('normalizeServerConfig：命令/env 白名单', () => {
  const r = MCP.normalizeServerConfig({ id: 'fs', command: 'node', args: ['server.js'], env: { GOOD: '1', 'bad-key': 'x' } });
  assert.equal(r.ok, true);
  assert.equal(r.config.command, 'node');
  assert.equal(Object.keys(r.config.env).length, 1);
  assert.equal(MCP.normalizeServerConfig({ id: '../x', command: 'node' }).ok, false);
  assert.equal(MCP.normalizeServerConfig({ id: 'fs', command: '' }).ok, false);
});

test('mergeMcpServers：面板回传不丢 env/cwd，显式写了才覆盖', () => {
  const stored = [{
    id: 'fs', command: 'node', args: ['server.js'],
    env: { MCP_TOKEN: 'secret' }, cwd: 'C:\\work', enabled: true
  }];
  // 渲染层拿到的公开配置不含 env/cwd
  const publicView = stored.map((s) => ({ id: s.id, command: s.command, args: s.args, enabled: s.enabled }));
  const merged = MCP.mergeMcpServers(publicView, stored);
  assert.equal(merged[0].env.MCP_TOKEN, 'secret');
  assert.equal(merged[0].cwd, 'C:\\work');
  // 面板里显式写了就以面板为准（可用来清空）
  const cleared = MCP.mergeMcpServers(
    [{ id: 'fs', command: 'node', args: ['server.js'], env: {}, cwd: '' }], stored);
  assert.deepEqual(cleared[0].env, {});
  assert.equal(cleared[0].cwd, '');
  // 没有对应旧配置的 server 原样保留
  const fresh = MCP.mergeMcpServers([{ id: 'new', command: 'node', args: [] }], stored);
  assert.equal(fresh[0].id, 'new');
});

test('collectSkillIds：全局启用项 ∪ 角色声明的技能', () => {
  const ids = SKILL.collectSkillIds({
    enabledSkills: ['global-a'],
    roles: [{ id: 'r', skills: ['role-a'] }, { id: 'r2', skills: ['role-a', 'global-a'] }]
  });
  assert.deepEqual(ids.sort(), ['global-a', 'role-a']);
  assert.deepEqual(SKILL.collectSkillIds({}).length, 0);
});

console.log('[agent-phase3] 全部通过：' + passed + ' 项');
