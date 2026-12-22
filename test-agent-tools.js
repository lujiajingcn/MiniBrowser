'use strict';

/**
 * P0/P1 新增本地工具纯 Node 单测（无 Electron）：
 *  - read_file 分段读取（offset/limit）
 *  - edit_file 精确替换（唯一匹配 / 重复拒绝 / replace_all / 未找到）
 *  - grep_workspace 字面/正则/目录遍历/隐藏目录跳过
 *  - read_image 图片校验
 *  - savePngBuffer 截图落盘
 * 运行：node test-agent-tools.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TOOLS = require('./agent-tools-core.js');
const CAPTURE = require('./agent-capture.js');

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-agent-tools-'));

console.log('[agent-tools] 开始单测');

test('read_file：分段读取 offset/limit 与总行数', () => {
  fs.writeFileSync(path.join(root, 'lines.txt'), 'L1\nL2\nL3\nL4\nL5', 'utf8');
  const all = TOOLS.readFile(root, 'lines.txt');
  assert.equal(all.ok, true);
  assert.equal(all.text, 'L1\nL2\nL3\nL4\nL5');
  const part = TOOLS.readFile(root, 'lines.txt', { offset: 2, limit: 2 });
  assert.equal(part.ok, true);
  assert.equal(part.text, 'L2\nL3');
  assert.equal(part.offset, 2);
  assert.equal(part.lines, 2);
  assert.equal(part.totalLines, 5);
  assert.equal(part.truncated, true);
  const tail = TOOLS.readFile(root, 'lines.txt', { offset: 5 });
  assert.equal(tail.text, 'L5');
  assert.equal(tail.truncated, false);
});

test('edit_file：唯一匹配替换、重复拒绝、replace_all', () => {
  fs.writeFileSync(path.join(root, 'edit.txt'), 'alpha beta alpha\ngamma', 'utf8');
  const dup = TOOLS.editFile(root, 'edit.txt', 'alpha', 'X', false);
  assert.equal(dup.ok, false);
  assert.ok(/出现 2 次/.test(dup.error));
  const one = TOOLS.editFile(root, 'edit.txt', 'alpha beta alpha', 'X', false);
  assert.equal(one.ok, true);
  assert.equal(one.replaced, 1);
  assert.equal(fs.readFileSync(path.join(root, 'edit.txt'), 'utf8'), 'X\ngamma');
  fs.writeFileSync(path.join(root, 'edit2.txt'), 'a a a', 'utf8');
  const all = TOOLS.editFile(root, 'edit2.txt', 'a', 'b', true);
  assert.equal(all.ok, true);
  assert.equal(all.replaced, 3);
  assert.equal(fs.readFileSync(path.join(root, 'edit2.txt'), 'utf8'), 'b b b');
  const miss = TOOLS.editFile(root, 'edit2.txt', 'zzz', 'y', false);
  assert.equal(miss.ok, false);
  const outside = TOOLS.editFile(root, '../outside.txt', 'a', 'b', false);
  assert.equal(outside.ok, false);
});

test('grep_workspace：字面/正则/限制/跳过隐藏目录', () => {
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sub', 'a.md'), 'hello world\nsecond line\n', 'utf8');
  fs.writeFileSync(path.join(root, 'sub', 'b.md'), 'HELLO again\n', 'utf8');
  fs.mkdirSync(path.join(root, '.hidden'), { recursive: true });
  fs.writeFileSync(path.join(root, '.hidden', 'c.md'), 'hello hidden\n', 'utf8');
  const r = TOOLS.grepWorkspace(root, { query: 'hello' });
  assert.equal(r.ok, true);
  assert.equal(r.matches.length, 2);
  assert.ok(r.matches.some((m) => m.path === 'sub/a.md' && m.line === 1));
  assert.ok(r.matches.some((m) => m.path === 'sub/b.md'));
  assert.ok(!r.matches.some((m) => m.path.indexOf('.hidden') >= 0));
  const re = TOOLS.grepWorkspace(root, { query: 'w(or)ld', regex: true });
  assert.equal(re.ok, true);
  assert.equal(re.matches.length, 1);
  const limited = TOOLS.grepWorkspace(root, { query: 'hello', limit: 1 });
  assert.equal(limited.matches.length, 1);
  assert.equal(limited.truncated, true);
  assert.equal(TOOLS.grepWorkspace(root, { query: 'x', regex: true, path: '../' }).ok, false);
});

test('read_image：格式与大小校验', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  fs.writeFileSync(path.join(root, 'shot.png'), png);
  const r = TOOLS.readImage(root, 'shot.png');
  assert.equal(r.ok, true);
  assert.equal(r.mime, 'image/png');
  assert.equal(r.base64, png.toString('base64'));
  fs.writeFileSync(path.join(root, 'a.txt'), 'not image');
  assert.equal(TOOLS.readImage(root, 'a.txt').ok, false);
  assert.equal(TOOLS.readImage(root, '../x.png').ok, false);
});

test('savePngBuffer：截图落盘到 screenshots 并去重', () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const a = CAPTURE.savePngBuffer(root, png, { name: 'shot.png' });
  assert.equal(a.ok, true);
  assert.ok(/screenshots\/shot\.png$/.test(a.path));
  assert.ok(fs.existsSync(a.file));
  const b = CAPTURE.savePngBuffer(root, png, { name: 'shot.png' });
  assert.equal(b.ok, true);
  assert.ok(/shot \(\d+\)\.png$/.test(b.path));
  assert.equal(CAPTURE.savePngBuffer(root, Buffer.alloc(0)).ok, false);
});

try {
  fs.rmSync(root, { recursive: true, force: true });
} catch (_) { /* ignore */ }

if (!process.exitCode) {
  console.log('[agent-tools] 全部通过：' + passed + ' 项');
}
