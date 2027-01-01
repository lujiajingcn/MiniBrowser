'use strict';

/**
 * 浮层面板统一调度的纯逻辑单测（Node，不依赖 Electron）。
 * 用最小假 DOM 覆盖：注册校验、互斥、外部点击、触发按钮豁免、Esc 关最上层、closeAll。
 */

const assert = require('node:assert/strict');
const { createCoordinator } = require('./float-panels.js');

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

function makeEl(id) {
  const classes = new Set();
  const el = {
    id: id,
    hidden: false,
    children: [],
    classList: {
      add: function (c) { classes.add(c); },
      remove: function (c) { classes.delete(c); },
      contains: function (c) { return classes.has(c); }
    },
    contains: function (t) {
      if (t === el) return true;
      for (let i = 0; i < el.children.length; i++) {
        const c = el.children[i];
        if (c === t || (c.contains && c.contains(t))) return true;
      }
      return false;
    }
  };
  return el;
}

function makeDoc() {
  const byId = new Map();
  const listeners = {};
  return {
    addEl: function (id) {
      const el = makeEl(id);
      byId.set(id, el);
      return el;
    },
    getElementById: function (id) { return byId.get(id) || null; },
    addEventListener: function (type, fn, capture) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push({ fn: fn, capture: !!capture });
    },
    dispatch: function (type, evt) {
      (listeners[type] || []).forEach(function (l) { l.fn(evt); });
    }
  };
}

function setup() {
  const doc = makeDoc();
  const co = createCoordinator(doc);
  const panels = {};
  const triggers = {};
  ['kb', 'notes', 'wordbook', 'feat'].forEach(function (id) {
    const panel = doc.addEl(id + '-panel');
    panel.classList.add('hidden');
    panels[id] = panel;
    triggers[id] = doc.addEl(id + '-btn');
    co.register(id + '-panel', {
      close: function () { panel.classList.add('hidden'); },
      getTriggers: function () { return [triggers[id]]; }
    });
  });
  function show(id) {
    co.open(id + '-panel');
    panels[id].classList.remove('hidden');
  }
  return { doc: doc, co: co, panels: panels, triggers: triggers, show: show };
}

test('register：缺 close 或空 id 拒绝注册', function () {
  const doc = makeDoc();
  const co = createCoordinator(doc);
  assert.equal(co.register('', { close: function () {} }), false);
  assert.equal(co.register('x-panel', {}), false);
  assert.equal(co.register('x-panel', { close: 'nope' }), false);
  assert.equal(co.register('x-panel', { close: function () {} }), true);
});

test('open：打开一个面板时关闭其它已打开面板（互斥）', function () {
  const s = setup();
  s.show('kb');
  assert.equal(s.co.isOpen('kb-panel'), true);
  s.show('notes');
  assert.equal(s.co.isOpen('notes-panel'), true);
  assert.equal(s.co.isOpen('kb-panel'), false);
  s.show('wordbook');
  assert.equal(s.co.isOpen('wordbook-panel'), true);
  assert.equal(s.co.isOpen('notes-panel'), false);
  assert.deepEqual(s.co.openIds(), ['wordbook-panel']);
});

test('外部点击（mousedown）：outside 关闭，面板内与触发按钮内不关闭', function () {
  const s = setup();
  s.show('kb');
  s.doc.dispatch('mousedown', { target: s.panels.kb, button: 0 });
  assert.equal(s.co.isOpen('kb-panel'), true, '点面板内部不应关闭');
  s.doc.dispatch('mousedown', { target: s.triggers.kb, button: 0 });
  assert.equal(s.co.isOpen('kb-panel'), true, '点触发按钮不应先被关掉（交给按钮自己 toggle）');
  // 触发按钮内的图标子节点也算触发按钮范围
  const icon = makeEl('icon');
  s.triggers.kb.children.push(icon);
  s.doc.dispatch('mousedown', { target: icon, button: 0 });
  assert.equal(s.co.isOpen('kb-panel'), true, '触发按钮的子节点同样豁免');
  // 落在面板与触发按钮之外
  const outside = makeEl('toolbar');
  s.doc.dispatch('mousedown', { target: outside, button: 0 });
  assert.equal(s.co.isOpen('kb-panel'), false, '点外部应关闭');
});

test('外部点击（仅 click 事件）：同样能关闭（兼容只派发 click 的模拟）', function () {
  const s = setup();
  s.show('notes');
  s.doc.dispatch('click', { target: makeEl('body'), button: 0 });
  assert.equal(s.co.isOpen('notes-panel'), false);
  // 右键 mousedown 不应误关
  s.show('notes');
  s.doc.dispatch('mousedown', { target: makeEl('body'), button: 2 });
  assert.equal(s.co.isOpen('notes-panel'), true);
});

test('Esc：只关闭最近打开（最上层）的面板', function () {
  const s = setup();
  s.show('kb');
  s.show('notes');
  // 模拟非互斥地同时显示两个（验证 Esc 只关最上层）
  s.panels.kb.classList.remove('hidden');
  assert.equal(s.co.isOpen('kb-panel'), true);
  s.doc.dispatch('keydown', { key: 'Escape' });
  assert.equal(s.co.isOpen('notes-panel'), false, '先关最上层（notes）');
  assert.equal(s.co.isOpen('kb-panel'), true, '下层保持打开');
  s.doc.dispatch('keydown', { key: 'Escape' });
  assert.equal(s.co.isOpen('kb-panel'), false);
  s.doc.dispatch('keydown', { key: 'Escape' }); // 无面板打开时不应抛错
});

test('closeAll(exceptId)：保留指定面板，其余全部收起', function () {
  const s = setup();
  s.show('kb');
  s.panels.notes.classList.remove('hidden'); // 绕过互斥同时打开
  s.co.closeAll('kb-panel');
  assert.equal(s.co.isOpen('kb-panel'), true);
  assert.equal(s.co.isOpen('notes-panel'), false);
  s.co.closeAll();
  assert.equal(s.co.isOpen('kb-panel'), false);
});

test('动态面板：getPanel 延迟创建、缺省按 id 查找', function () {
  const doc = makeDoc();
  const co = createCoordinator(doc);
  let panel = null;
  co.register('late-panel', {
    close: function () { panel.classList.add('hidden'); },
    getPanel: function () { return panel; }
  });
  assert.equal(co.isOpen('late-panel'), false, '面板尚未创建时视为关闭');
  panel = doc.addEl('late-panel');
  panel.classList.add('hidden');
  co.register('by-id-panel', { close: function () { const p = doc.getElementById('by-id-panel'); p.classList.add('hidden'); } });
  const idEl = doc.addEl('by-id-panel');
  idEl.classList.remove('hidden');
  assert.equal(co.isOpen('by-id-panel'), true, '缺省 getPanel 按注册 id 查 DOM');
  co.closeAll();
  assert.equal(co.isOpen('by-id-panel'), false);
});

test('unregister：注销后不再被调度', function () {
  const s = setup();
  s.show('kb');
  assert.equal(s.co.unregister('kb-panel'), true);
  s.doc.dispatch('mousedown', { target: makeEl('body'), button: 0 });
  assert.equal(s.panels.kb.classList.contains('hidden'), false, '注销后不再受外部点击调度');
  assert.equal(s.co.isOpen('kb-panel'), false, '未注册即视为不可见');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
