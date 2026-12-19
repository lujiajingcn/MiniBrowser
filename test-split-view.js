'use strict';

const assert = require('node:assert/strict');
const core = require('./split-view-core.js');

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
function close(a, b, eps) { return Math.abs(a - b) <= (eps == null ? 1e-6 : eps); }
function sum(arr) { return arr.reduce(function (a, b) { return a + b; }, 0); }

test('equalWeights：n 列均分，和为 1', function () {
  const w = core.equalWeights(3);
  assert.deepEqual(w, [1 / 3, 1 / 3, 1 / 3]);
  assert.ok(close(sum(w), 1));
  assert.deepEqual(core.equalWeights(0), []);
});

test('availableWidthFor：扣除分隔线占用', function () {
  assert.equal(core.availableWidthFor(1000, 3, 8), 984);
  assert.equal(core.availableWidthFor(1000, 1, 8), 1000);
  assert.equal(core.availableWidthFor(0, 3, 8), 0);
});

test('normalizeWeights：非法/全零权重退化为均分', function () {
  assert.deepEqual(core.normalizeWeights([2, 2]), [0.5, 0.5]);
  const w = core.normalizeWeights([0, 0, 0]);
  assert.ok(w.every(function (x) { return close(x, 1 / 3); }));
  assert.deepEqual(core.normalizeWeights([]), []);
});

test('resizePair：向右拖 120px，只改变相邻两列，总和不变', function () {
  const w0 = core.equalWeights(3);
  const avail = 984;
  const w1 = core.resizePair(w0, 0, 120, avail, 160);
  assert.ok(close(sum(w1), 1));
  assert.ok(close(w1[0] * avail, w0[0] * avail + 120, 1e-6));
  assert.ok(close(w1[1] * avail, w0[1] * avail - 120, 1e-6));
  assert.ok(close(w1[2], w0[2]));
});

test('resizePair：拖到最左/最右时在最小宽度处夹紧', function () {
  const w0 = core.equalWeights(3);
  const avail = 984;
  // 相邻两列初始各 328px，总宽 656px；一侧压到下限 160px 时另一侧应为 496px。
  const right = core.resizePair(w0, 1, 9999, avail, 160);
  assert.ok(close(right[2] * avail, 160, 1e-6));
  assert.ok(close(right[1] * avail, 656 - 160, 1e-6));
  const left = core.resizePair(w0, 1, -9999, avail, 160);
  assert.ok(close(left[1] * avail, 160, 1e-6));
  assert.ok(close(left[2] * avail, 656 - 160, 1e-6));
  assert.ok(close(left[0], w0[0]));
});

test('resizePair：极窄容器下最小宽度自动退化为均分，不会产生负/NaN', function () {
  const w0 = core.equalWeights(4);
  const avail = 400; // 每列均分仅 100px，小于设定下限 160
  const w1 = core.resizePair(w0, 0, 500, avail, 160);
  assert.ok(w1.every(function (x) { return Number.isFinite(x) && x > 0; }));
  assert.ok(close(sum(w1), 1));
  assert.ok(close(w1[0] * avail, 100, 1e-6));
  assert.ok(close(w1[1] * avail, 100, 1e-6));
});

test('resizePair：无效索引/宽度原样返回', function () {
  const w0 = [0.5, 0.5];
  assert.deepEqual(core.resizePair(w0, 1, 20, 500, 100), w0);
  assert.deepEqual(core.resizePair(w0, -1, 20, 500, 100), w0);
  assert.deepEqual(core.resizePair(w0, 0, 20, 0, 100), w0);
});

test('addPaneWeight：新增列保持原有比例，总和为 1', function () {
  let w = core.equalWeights(2);
  w = core.addPaneWeight(w);
  assert.ok(close(sum(w), 1));
  assert.ok(w.every(function (x) { return close(x, 1 / 3); }));
  let uneven = core.normalizeWeights([0.6, 0.4]);
  uneven = core.addPaneWeight(uneven);
  assert.ok(close(uneven[0] / uneven[1], 0.6 / 0.4));
  assert.ok(close(uneven[2], 1 / 3));
  assert.ok(close(sum(uneven), 1));
  const first = core.addPaneWeight([]);
  assert.deepEqual(first, [1]);
});

test('removePaneWeight：移除后重新归一化；删空返回空数组', function () {
  const w1 = core.removePaneWeight([0.5, 0.3, 0.2], 0);
  assert.ok(close(w1[0], 0.6));
  assert.ok(close(w1[1], 0.4));
  assert.ok(close(sum(w1), 1));
  assert.deepEqual(core.removePaneWeight([1], 0), []);
  assert.deepEqual(core.removePaneWeight([0.5, 0.5], 9), [0.5, 0.5]);
});

test('clampWeights：窗口缩窄后把低于下限的列抬到下限，其余列吸收差额', function () {
  const avail = 900;
  const clamped = core.clampWeights([0.05, 0.35, 0.6], avail, 160);
  assert.ok(close(sum(clamped), 1));
  assert.ok(clamped.every(function (w) { return w * avail >= 160 - 1e-6; }));
  assert.ok(close(clamped[1] / clamped[2], 0.35 / 0.6, 1e-6));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
