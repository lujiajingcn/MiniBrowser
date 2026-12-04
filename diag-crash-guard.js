'use strict';
/**
 * 回归诊断：验证「微博登录点击后程序闪退」的修复。
 *
 * 两层防线：
 *  1. crash-guard 分类：Electron 内部 frame 竞态只记录不退出；真异常仍退出。
 *  2. setWindowOpenHandler 转发保护：window.open 时 frame 正在销毁也不冒泡异常。
 *
 * 用法（无需 Electron）：
 *   node diag-crash-guard.js
 */
const assert = require('node:assert');
const { isBenignElectronRace, installCrashLogging } = require('./crash-guard');

const RACE = 'Render frame was disposed before WebFrameMain could be accessed';
const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log('  OK  ' + name);
  } catch (e) {
    results.push({ name, ok: false, error: String(e && e.message || e) });
    console.log('  FAIL ' + name + ': ' + (e && e.message || e));
  }
}

console.log('=== 1. isBenignElectronRace 分类 ===');
check('命中：裸消息', () => {
  assert.strictEqual(isBenignElectronRace(new Error(RACE)), true);
});
check('命中：Electron 带前缀的封装', () => {
  assert.strictEqual(isBenignElectronRace(new Error('Error sending from webFrameMain: ' + RACE)), true);
});
check('命中：大小写不敏感', () => {
  assert.strictEqual(isBenignElectronRace(RACE.toLowerCase()), true);
});
check('放行：普通启动异常仍算致命', () => {
  assert.strictEqual(isBenignElectronRace(new Error('Cannot read properties of undefined')), false);
});
check('放行：真实业务错误不算良性', () => {
  assert.strictEqual(isBenignElectronRace(new Error('ENOENT: no such file')), false);
});
check('空值安全', () => {
  assert.strictEqual(isBenignElectronRace(null), false);
  assert.strictEqual(isBenignElectronRace(undefined), false);
});

console.log('=== 2. installCrashLogging 退出策略（注入假 exit） ===');
// process 上已有 handler 不影响：这里直接调用注入 exit 的实例，
// 手动 emit 一个 uncaughtException 观察假 exit 是否被调用。
let exited = [];
installCrashLogging({ exit: (code) => exited.push(code) });

check('良性竞态不触发 exit', () => {
  exited = [];
  process.emit('uncaughtException', new Error(RACE));
  assert.strictEqual(exited.length, 0, '良性竞态不应退出，实际 exit 调用：' + JSON.stringify(exited));
});
check('真异常仍触发 exit(1)', () => {
  exited = [];
  process.emit('uncaughtException', new Error('fatal startup error'));
  assert.deepStrictEqual(exited, [1]);
});

console.log('=== 3. main.js 源码防护检查 ===');
const fs = require('node:fs');
const path = require('node:path');
const mainSrc = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
check('main.js 已改用 crash-guard 模块', () => {
  assert.match(mainSrc, /require\('\.\/crash-guard'\)\.installCrashLogging\(\)/);
});
check('setWindowOpenHandler 有 try/catch 保护', () => {
  const start = mainSrc.indexOf('contents.setWindowOpenHandler');
  assert.ok(start >= 0, '未找到 setWindowOpenHandler');
  const seg = mainSrc.slice(start, start + 1400);
  assert.ok(/try\s*\{/.test(seg), '弹窗转发未包 try');
  assert.ok(/catch\s*\(/.test(seg), '弹窗转发未捕获异常');
});
check('转发失败仍返回 deny（不弹原生窗口）', () => {
  const start = mainSrc.indexOf('contents.setWindowOpenHandler');
  const seg = mainSrc.slice(start, start + 1400);
  assert.ok(/\{\s*action:\s*'deny'\s*\}/.test(seg), '未保留 deny');
});

const failed = results.filter((r) => !r.ok);
console.log('\n=== 汇总 ===');
console.log('通过 ' + (results.length - failed.length) + '/' + results.length);
if (failed.length) {
  failed.forEach((f) => console.error('  X ' + f.name + ': ' + f.error));
  process.exitCode = 1;
} else {
  console.log('RESULT: ALL PASS');
}
