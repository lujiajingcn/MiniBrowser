'use strict';

const assert = require('node:assert/strict');
const core = require('./tab-groups-core.js');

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

test('normalize：丢弃不存在的标签与非法字段', function () {
  const groups = core.normalize([
    { id: 'g1', name: '工作', color: 'green', tabIds: [1, 2, 99] },
    { id: 'g1', name: '重复', tabIds: [3] },
    { id: '', name: '空 id', tabIds: [1] },
    null
  ], [1, 2, 3]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '工作');
  assert.equal(groups[0].color, 'green');
  assert.deepEqual(groups[0].tabIds, [1, 2]);
});

test('normalize：同一标签不会出现在两个分组里；非法颜色回落 blue', function () {
  const groups = core.normalize([
    { id: 'g1', tabIds: [1, 2] },
    { id: 'g2', tabIds: [2, 3], color: 'not-a-color' }
  ], [1, 2, 3]);
  assert.deepEqual(groups[0].tabIds, [1, 2]);
  assert.deepEqual(groups[1].tabIds, [3]);
  assert.equal(groups[1].color, 'blue');
});

test('createGroup / nextId：自增且不与已有冲突', function () {
  const groups = [];
  const a = core.createGroup(groups, { name: 'A' });
  assert.equal(a.group.id, 'g1');
  const b = core.createGroup(groups, { name: 'B', color: 'red' });
  assert.equal(b.group.id, 'g2');
  assert.equal(b.group.color, 'red');
  assert.equal(groups.length, 2);
});

test('addTab：标签换组时先移出原分组', function () {
  const groups = core.normalize([
    { id: 'g1', tabIds: [1, 2] },
    { id: 'g2', tabIds: [] }
  ], [1, 2]);
  const r = core.addTab(groups, 'g2', 1);
  assert.equal(r.ok, true);
  assert.deepEqual(groups[0].tabIds, [2]);
  assert.deepEqual(groups[1].tabIds, [1]);
  assert.equal(core.groupOf(groups, 1).id, 'g2');
});

test('addTab：分组不存在或标签 id 非法时返回失败', function () {
  const groups = core.normalize([{ id: 'g1', tabIds: [] }], [1]);
  assert.equal(core.addTab(groups, 'gX', 1).ok, false);
  assert.equal(core.addTab(groups, 'g1', 'abc').ok, false);
});

test('removeTab / removeGroup / renameGroup / setCollapsed / setColor', function () {
  const groups = core.normalize([{ id: 'g1', name: '旧', tabIds: [1, 2] }], [1, 2]);
  assert.equal(core.removeTab(groups, 1).ok, true);
  assert.deepEqual(groups[0].tabIds, [2]);
  assert.equal(core.renameGroup(groups, 'g1', '新名字').group.name, '新名字');
  assert.equal(core.setCollapsed(groups, 'g1', true).group.collapsed, true);
  assert.equal(core.setColor(groups, 'g1', 'purple').group.color, 'purple');
  assert.equal(core.setColor(groups, 'g1', 'nope').ok, false);
  assert.equal(core.removeGroup(groups, 'g1').ok, true);
  assert.equal(groups.length, 0);
});

test('dropEmpty：清掉空分组并报告数量', function () {
  const groups = core.normalize([
    { id: 'g1', tabIds: [1] },
    { id: 'g2', tabIds: [] }
  ], [1]);
  const r = core.dropEmpty(groups);
  assert.equal(r.groups.length, 1);
  assert.equal(r.removed, 1);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
