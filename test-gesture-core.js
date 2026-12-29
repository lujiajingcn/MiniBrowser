'use strict';

const assert = require('node:assert/strict');
const core = require('./gesture-core.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    failed++;
    console.error('  FAIL ' + name + ' — ' + (e && e.message));
  }
}

test('directionOf：四个正方向', function () {
  assert.equal(core.directionOf(-100, 0), 'L');
  assert.equal(core.directionOf(100, 0), 'R');
  assert.equal(core.directionOf(0, -100), 'U');
  assert.equal(core.directionOf(0, 100), 'D');
});

test('directionOf：四个斜向与边界', function () {
  assert.equal(core.directionOf(-100, -100), 'UL');
  assert.equal(core.directionOf(100, -100), 'UR');
  assert.equal(core.directionOf(-100, 100), 'DL');
  assert.equal(core.directionOf(100, 100), 'DR');
  // 明显偏水平：仍算水平
  assert.equal(core.directionOf(-100, -20), 'L');
  assert.equal(core.directionOf(0, 0), '');
});

test('toDirections：连续同向只记一次', function () {
  const pts = [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }, { x: 150, y: 0 }];
  assert.equal(core.toDirections(pts, 40), 'R');
});

test('toDirections：折线得到方向串，步长内的小抖动被忽略', function () {
  const pts = [
    { x: 0, y: 0 }, { x: 60, y: 0 },
    { x: 60, y: 5 }, { x: 60, y: 60 },
    { x: 55, y: 60 }
  ];
  assert.equal(core.toDirections(pts, 40), 'RD');
  // 末尾 55px 的真实左移要算进去（步长 40）
  assert.equal(core.toDirections([
    { x: 0, y: 0 }, { x: 60, y: 0 }, { x: 60, y: 60 }, { x: 5, y: 60 }
  ], 40), 'RDL');
});

test('toDirections：非法点被跳过，空输入返回空串', function () {
  assert.equal(core.toDirections([], 40), '');
  assert.equal(core.toDirections([null, { x: NaN, y: 1 }], 40), '');
  assert.equal(core.toDirections([{ x: 0, y: 0 }, { x: 10, y: 0 }], 40), '');
});

test('pathLength：累计折线长度', function () {
  const len = core.pathLength([{ x: 0, y: 0 }, { x: 3, y: 4 }, { x: 3, y: 14 }]);
  assert.equal(Math.round(len), 15);
});

test('matchAction：默认绑定与未知手势', function () {
  assert.equal(core.matchAction('L'), 'back');
  assert.equal(core.matchAction('R'), 'forward');
  assert.equal(core.matchAction('UL'), 'reload');
  assert.equal(core.matchAction('LRUD'), '');
  assert.equal(core.matchAction(''), '');
  assert.equal(core.matchAction('L', { L: 'custom' }), 'custom');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
