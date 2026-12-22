'use strict';

/**
 * 三期集成诊断（纯 Node，无 Electron）：MCP stdio 子进程 + 文件工具 + 技能加载。
 * 运行：node test-agent-phase3-integration.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { McpClient } = require('./agent-mcp-client.js');
const TOOLS = require('./agent-tools-core.js');
const M = require('./agent-mcp.js');

const UD = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-phase3-'));
let passed = 0;
const fails = [];
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log('  ok  ' + name); })
    .catch((e) => { fails.push(name + '：' + ((e && e.message) || String(e))); console.error('  FAIL ' + name + ' → ' + e.message); });
}

console.log('[agent-phase3-integration] 开始');

async function main() {
  // ---------- 文件工具 ----------
  const ws = path.join(UD, 'workspace');
  await test('ensureWorkspace + write/read/list', () => {
    const e = TOOLS.ensureWorkspace(ws);
    assert.equal(e.ok, true);
    const w = TOOLS.writeFile(ws, 'notes/hello.txt', '你好，世界');
    assert.equal(w.ok, true);
    const r = TOOLS.readFile(ws, 'notes/hello.txt');
    assert.equal(r.ok, true);
    assert.equal(r.text, '你好，世界');
    const l = TOOLS.listDir(ws, 'notes');
    assert.equal(l.ok, true);
    assert.ok(l.entries.some((x) => x.name === 'hello.txt' && x.type === 'file'));
  });

  await test('write_file 越权与 .. 逃逸被拒', () => {
    assert.equal(TOOLS.writeFile(ws, '../outside.txt', 'x').ok, false);
    assert.equal(TOOLS.writeFile(ws, 'C:/Windows/x.txt', 'x').ok, false);
    assert.equal(TOOLS.readFile(ws, '/etc/passwd').ok, false);
  });

  await test('read_file 拒绝二进制与不存在文件', () => {
    fs.writeFileSync(path.join(ws, 'bin.dat'), Buffer.from([1, 0, 2]));
    assert.equal(TOOLS.readFile(ws, 'bin.dat').ok, false);
    assert.equal(TOOLS.readFile(ws, 'nope.txt').ok, false);
  });

  // ---------- 技能 ----------
  await test('技能加载：只加载启用项', () => {
    const skillsDir = path.join(UD, 'AgentSkills');
    fs.mkdirSync(path.join(skillsDir, 'skill-a'), { recursive: true });
    fs.mkdirSync(path.join(skillsDir, 'skill-b'), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, 'skill-a', 'SKILL.md'),
      '---\nname: 技能甲\ndescription: 测试\n---\n按甲方式工作。');
    fs.writeFileSync(path.join(skillsDir, 'skill-b', 'SKILL.md'), '按乙方式工作。');
    const loaded = TOOLS.loadSkills(UD, ['skill-a']);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].name, '技能甲');
    assert.ok(loaded[0].body.indexOf('按甲方式工作') !== -1);
    const list = TOOLS.listSkillSummaries(UD);
    assert.equal(list.length, 2);
    assert.ok(list.some((s) => s.id === 'skill-b'));
  });

  // ---------- MCP stdio ----------
  const client = new McpClient(() => {});
  await test('MCP：启动 / tools/list', async () => {
    const r = await client.start({
      id: 'mock', command: process.execPath,
      args: [path.join(__dirname, 'tools', 'mock-mcp-server.js')]
    });
    assert.equal(r.ok, true, r.error);
    const names = r.tools.map((t) => t.name);
    assert.deepEqual(names.sort(), ['add', 'echo']);
    // 分页拉取的注解应保留（readOnlyHint 供权限层判定只读工具）
    const echo = r.tools.find((t) => t.name === 'echo');
    assert.ok(echo.annotations && echo.annotations.readOnlyHint === true);
    const dyn = client.dynamicTools();
    assert.ok(dyn[0].tools.some((t) => t.name === 'echo' && t.annotations && t.annotations.readOnlyHint === true));
  });

  await test('MCP：进程退出后调用工具会自动重连', async () => {
    const entry = client.servers.get('mock');
    assert.ok(entry && entry.ready);
    entry.proc.kill();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const r = await client.callTool('mock', 'echo', { text: '重连成功' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.text, '重连成功');
  });

  await test('MCP：tools/call echo 与 add', async () => {
    const echo = await client.callTool('mock', 'echo', { text: 'MCP 正常' });
    assert.equal(echo.ok, true);
    assert.equal(echo.text, 'MCP 正常');
    const add = await client.callTool('mock', 'add', { a: 2, b: 3 });
    assert.equal(add.text, '5');
  });

  await test('MCP：工具名映射 + 动态工具定义', () => {
    const dyn = client.dynamicTools();
    assert.equal(dyn.length, 1);
    assert.equal(dyn[0].serverId, 'mock');
    const full = M.mcpToolName('mock', 'echo');
    assert.equal(full, 'mcp__mock__echo');
    assert.ok(M.parseMcpToolName(full));
  });

  await test('MCP：同 id 改了启动配置必须重启进程（否则改动不生效）', async () => {
    const c2 = new McpClient(() => {});
    const server = path.join(__dirname, 'tools', 'mock-mcp-server.js');
    const r1 = await c2.start({ id: 'x', command: process.execPath, args: [server] });
    assert.equal(r1.ok, true, r1.error);
    const pid1 = c2.servers.get('x').proc.pid;
    // 配置没变：复用原进程，不重复拉起
    await c2.start({ id: 'x', command: process.execPath, args: [server] });
    assert.equal(c2.servers.get('x').proc.pid, pid1);
    // 配置变了：必须换成新进程
    const r2 = await c2.start({ id: 'x', command: process.execPath, args: [server, '--CHANGED'] });
    assert.equal(r2.ok, true, r2.error);
    const pid2 = c2.servers.get('x').proc.pid;
    assert.notEqual(pid2, pid1);
    assert.deepEqual(c2.servers.get('x').cfg.args, [server, '--CHANGED']);
    c2.shutdown();
  });

  client.shutdown();

  fs.rmSync(UD, { recursive: true, force: true });
  const result = { pass: fails.length === 0, passed, fails };
  console.log('[agent-phase3-integration] ' + (result.pass ? '全部通过' : '存在失败') + '：' + passed + ' 项');
  if (fails.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error('[agent-phase3-integration] 未捕获错误：' + (e && e.stack || e));
  process.exitCode = 1;
});
