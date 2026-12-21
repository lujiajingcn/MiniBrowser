'use strict';

/**
 * agent-capture.js 的纯逻辑单测（无 Electron / 无窗口 / 无磁盘写入）。
 * 运行：node test-agent-capture.js
 */

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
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

console.log('[agent-capture] 开始单测');

test('截图文件名：minibrowser-YYYYMMDD-HHmmss.png', () => {
  assert.equal(CAPTURE.shotName(new Date(2026, 11, 21, 15, 4, 33)), 'minibrowser-20261221-150433.png');
  assert.match(CAPTURE.shotName(new Date()), /^minibrowser-\d{8}-\d{6}\.png$/);
});

test('截图目录固定在工作区下的 screenshots', () => {
  assert.equal(CAPTURE.shotDir('C:\\ws'), path.join('C:\\ws', 'screenshots'));
});

test('返回工作区相对路径（产物面板按展示路径匹配条目）', () => {
  const root = path.join(os.tmpdir(), 'mb-ws');
  const file = path.join(root, 'screenshots', 'a.png');
  assert.equal(CAPTURE.relativeShotPath(root, file), 'screenshots/a.png');
});

test('工作区为空或文件在工作区外时回退绝对路径', () => {
  const root = path.join(os.tmpdir(), 'mb-ws');
  const file = path.join(root, 'screenshots', 'a.png');
  assert.equal(CAPTURE.relativeShotPath('', file), path.resolve(file));
  const outside = path.join(os.tmpdir(), 'mb-other', 'b.png');
  assert.equal(CAPTURE.relativeShotPath(root, outside), path.resolve(outside));
});

test('同名文件自动加后缀，不互相覆盖', () => {
  const dir = path.join(os.tmpdir(), 'mb-ws-unique-' + process.pid);
  require('node:fs').mkdirSync(dir, { recursive: true });
  const a = CAPTURE.uniqueFilePath(dir, 'shot.png');
  require('node:fs').writeFileSync(a, 'x');
  const b = CAPTURE.uniqueFilePath(dir, 'shot.png');
  assert.notEqual(a, b);
  // 后缀编号与 downloads.js 的 uniquePath 同口径：首个重名是 (2)（(1) 留给无后缀名）。
  assert.match(path.basename(b), /^shot \(2\)\.png$/);
  require('node:fs').rmSync(dir, { recursive: true, force: true });
});

if (!process.exitCode) {
  console.log('[agent-capture] 全部通过：' + passed + ' 项');
}
