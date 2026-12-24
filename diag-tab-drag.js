'use strict';

/**
 * 诊断：标签页拖放排序（renderer.js initTabDragReorder）。
 *
 * 【覆盖】
 *   A 右移：把第 1 个（活动）标签拖到第 3 个之后 → tabs[]、DOM、localStorage 三者
 *     顺序一致，活动标签不变，activeIndex 合法
 *   B 左移：把末尾标签拖到最前 → 同上
 *   C 阈值内（2px）不算拖拽：顺序不变、无残留，且随后补发的 click 正常激活
 *   D 真实拖拽（落回原标签）后 mouseup 附带触发的 click 被抑制：不激活、不关闭
 *   E Esc 取消：拖拽进行中按 Escape → 顺序不变、无残留、遮罩收起，
 *     Esc 之后的 mouseup 不再提交
 *
 * 拖拽用合成 MouseEvent 驱动（mousedown 在标签元素、mousemove/mouseup 在 window）：
 * 实现刻意用 mouse 事件而非 pointer/HTML5 DnD，合成事件/sendInputEvent 均可注入。
 *
 * 用法：npm run diag:tab-drag
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');

// 独立 userData：createTab/closeTab/拖拽重排都会写 mb_tabs，不能覆盖真实会话。
const os = require('node:os');
app.setPath('userData', path.join(os.tmpdir(), 'minibrowser-diag-tab-drag-' + process.pid));

const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 页面内工具：注入合成拖拽函数 __mbSimDrag(fromEl, toX, toY, steps)
const SETUP_SNIPPET = `
  (() => {
    window.__mbTabEls = () => Array.from(document.querySelectorAll('#tab-bar .tab'))
      .filter((el) => !el.classList.contains('new'));
    window.__mbSimDrag = (fromEl, toX, toY, steps) => {
      const fire = (target, type, x, y) => target.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: x, clientY: y,
      }));
      const r = fromEl.getBoundingClientRect();
      const x0 = r.left + r.width / 2;
      const y0 = r.top + r.height / 2;
      fire(fromEl, 'mousedown', x0, y0);
      // 第一步先越过 5px 阈值，让拖拽真正开始
      fire(window, 'mousemove', x0 + 8, y0);
      const started = !!document.querySelector('.tab-drag-ghost');
      for (let i = 1; i <= steps; i++) {
        fire(window, 'mousemove', x0 + (toX - x0) * i / steps, y0 + (toY - y0) * i / steps);
      }
      fire(window, 'mouseup', toX, toY);
      return started;
    };
    window.__mbState = () => {
      const domOrder = window.__mbTabEls().map((el) => el.id.replace('tab-', ''));
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem('mb_tabs') || 'null'); } catch (_) {}
      return {
        arrayOrder: tabs.map((t) => String(t.id)),
        domOrder,
        active: String(activeTabId),
        count: tabs.length,
        savedUrls: saved ? saved.tabs.map((t) => t.url) : null,
        savedActiveIndex: saved ? saved.activeIndex : null,
        ghost: !!document.querySelector('.tab-drag-ghost'),
        indicator: !!document.querySelector('.tab-drop-indicator'),
        bodyDragging: document.body.classList.contains('tab-dragging'),
        tabDragging: !!document.querySelector('.tab.tab-dragging'),
        shieldVisible: getComputedStyle(document.getElementById('tab-drag-shield')).display !== 'none',
      };
    };
    return true;
  })();
`;

app.whenReady().then(async () => {
  const fails = [];
  const log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  const win = new BrowserWindow({
    width: 1000, height: 700, show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: false,
    },
  });
  const wc = win.webContents;
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(2200);

  // ---------- 准备：收敛到 1 个标签，再开 3 个，共 4 个 URL 互不相同的标签 ----------
  const prep = JSON.parse(await wc.executeJavaScript(`
    (() => {
      if (!tabs.length) createTab('about:blank#t1');
      while (tabs.length > 1) closeTab(tabs[tabs.length - 1].id);
      setActiveTab(tabs[0].id);
      createTab('about:blank#t2', false);
      createTab('about:blank#t3', false);
      createTab('about:blank#t4', false);
      const first = document.querySelector('#tab-bar .tab');
      return JSON.stringify({
        count: tabs.length,
        active: String(activeTabId),
        firstTabW: first ? first.getBoundingClientRect().width : 0,
        urls: tabs.map((t) => t.url),
      });
    })();
  `));
  log.push(['准备', JSON.stringify(prep)]);
  exp(prep.count === 4, '前置：应有 4 个标签，实际 ' + prep.count);
  exp(prep.firstTabW > 0, '前置：标签按钮应有布局宽度（窗口需完成布局）');
  exp(new Set(prep.urls).size === 4, '前置：4 个标签 URL 应互不相同，便于校验持久化顺序');
  await wc.executeJavaScript(SETUP_SNIPPET);

  const state = async () => JSON.parse(await wc.executeJavaScript(`JSON.stringify(window.__mbState())`));
  const noResidue = (s, tag) => {
    exp(!s.ghost && !s.indicator && !s.bodyDragging && !s.tabDragging && !s.shieldVisible,
      tag + '：不应有拖拽残留（ghost/指示线/遮罩/半透明）');
    exp(s.arrayOrder.join(',') === s.domOrder.join(','), tag + '：tabs[] 与 DOM 顺序应一致');
  };

  // ---------- A：把第 1 个（活动）标签拖到第 3 个之后 ----------
  const a = JSON.parse(await wc.executeJavaScript(`
    (() => {
      const els = window.__mbTabEls();
      const before = { array: tabs.map((t) => String(t.id)), active: String(activeTabId) };
      // 落点取第 4 个标签左缘内侧 1/4 处：必在第 3 个中点之后、第 4 个中点之前 → 插到第 3 个之后
      const r4 = els[3].getBoundingClientRect();
      const started = window.__mbSimDrag(els[0], r4.left + r4.width / 4, r4.top + r4.height / 2, 6);
      const after = tabs.map((t) => String(t.id));
      // 持久化核对：mb_tabs 里的 url 序列应与新 tabs[] 顺序一致（4 个 URL 互不相同）
      const saved = JSON.parse(localStorage.getItem('mb_tabs'));
      const expectUrls = after.map((id) => tabs.find((t) => String(t.id) === id).url);
      return JSON.stringify({
        started, before, after,
        activeAfter: String(activeTabId),
        savedActiveIndex: saved.activeIndex,
        urlsMatch: JSON.stringify(saved.tabs.map((t) => t.url)) === JSON.stringify(expectUrls),
      });
    })();
  `));
  log.push(['A 右移', JSON.stringify({ started: a.started, before: a.before.array, after: a.after })]);
  exp(a.started === true, 'A：越过阈值后应进入拖拽（出现 ghost）');
  const expectA = [a.before.array[1], a.before.array[2], a.before.array[0], a.before.array[3]];
  exp(a.after.join(',') === expectA.join(','),
    'A：顺序应为 ' + expectA.join(',') + '，实际 ' + a.after.join(','));
  exp(a.activeAfter === a.before.active, 'A：拖拽不应改变活动标签');
  const sA = await state();
  exp(sA.savedActiveIndex === sA.arrayOrder.indexOf(sA.active), 'A：持久化的 activeIndex 应指向活动标签');
  exp(a.urlsMatch === true, 'A：localStorage 顺序应与 tabs[] 一致');
  noResidue(sA, 'A');

  // ---------- B：把末尾标签拖到最前 ----------
  const b = JSON.parse(await wc.executeJavaScript(`
    (() => {
      const els = window.__mbTabEls();
      const last = els[els.length - 1];
      const before = { array: tabs.map((t) => String(t.id)), active: String(activeTabId) };
      // 落点取第 1 个标签左缘内侧 1/4 处：在所有中点之前 → 插到最前
      const r1 = els[0].getBoundingClientRect();
      const started = window.__mbSimDrag(last, r1.left + r1.width / 4, r1.top + r1.height / 2, 6);
      return JSON.stringify({
        started, before,
        after: tabs.map((t) => String(t.id)),
        activeAfter: String(activeTabId),
      });
    })();
  `));
  log.push(['B 左移', JSON.stringify({ started: b.started, before: b.before.array, after: b.after })]);
  exp(b.started === true, 'B：越过阈值后应进入拖拽');
  const lastId = b.before.array[b.before.array.length - 1];
  const expectB = [lastId].concat(b.before.array.filter((id) => id !== lastId));
  exp(b.after.join(',') === expectB.join(','),
    'B：顺序应为 ' + expectB.join(',') + '，实际 ' + b.after.join(','));
  exp(b.activeAfter === b.before.active, 'B：拖拽不应改变活动标签');
  const sB = await state();
  noResidue(sB, 'B');

  // ---------- C：阈值内移动（2px）不算拖拽，click 不被抑制 ----------
  const c = JSON.parse(await wc.executeJavaScript(`
    (() => {
      const els = window.__mbTabEls();
      const target = els.find((el) => !el.classList.contains('active'));
      const targetId = target.id.replace('tab-', '');
      const before = { array: tabs.map((t) => String(t.id)), active: String(activeTabId) };
      const r = target.getBoundingClientRect();
      const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
      const fire = (t2, type, x, y) => t2.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: x, clientY: y,
      }));
      fire(target, 'mousedown', x0, y0);
      fire(window, 'mousemove', x0 + 2, y0); // 2px < 5px 阈值
      const dragStarted = !!document.querySelector('.tab-drag-ghost');
      fire(window, 'mouseup', x0 + 2, y0);
      // 真实浏览器里 mouseup 后会附带 click；合成事件不会，手动补发验证未被抑制
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return JSON.stringify({
        dragStarted, targetId, before,
        after: tabs.map((t) => String(t.id)),
        activeAfter: String(activeTabId),
      });
    })();
  `));
  log.push(['C 阈值内', JSON.stringify({ dragStarted: c.dragStarted, targetId: c.targetId, activeAfter: c.activeAfter })]);
  exp(c.dragStarted === false, 'C：移动 2px 不应进入拖拽');
  exp(c.after.join(',') === c.before.array.join(','), 'C：顺序不应变化');
  exp(c.activeAfter === c.targetId, 'C：阈值内的 click 不应被抑制，应正常激活被点标签');
  const sC = await state();
  noResidue(sC, 'C');

  // ---------- D：真实拖拽 10px 落回原标签，附带 click 应被抑制 ----------
  const d = JSON.parse(await wc.executeJavaScript(`
    (() => {
      const els = window.__mbTabEls();
      const target = els.find((el) => !el.classList.contains('active'));
      const targetId = target.id.replace('tab-', '');
      const before = { array: tabs.map((t) => String(t.id)), active: String(activeTabId) };
      const r = target.getBoundingClientRect();
      // 落回同一标签内部（+10px 仍在原标签范围）：重排应为空操作，但 click 必须被抑制
      const started = window.__mbSimDrag(target, r.left + 10, r.top + r.height / 2, 3);
      // mouseup 后浏览器会补发 click（落在同一标签上）；合成环境手动补发验证抑制
      document.getElementById('tab-' + targetId).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return JSON.stringify({
        started, targetId, before,
        after: tabs.map((t) => String(t.id)),
        activeAfter: String(activeTabId),
        countAfter: tabs.length,
      });
    })();
  `));
  log.push(['D click 抑制', JSON.stringify({ started: d.started, activeAfter: d.activeAfter, beforeActive: d.before.active })]);
  exp(d.started === true, 'D：移动 10px 应进入拖拽');
  exp(d.activeAfter === d.before.active, 'D：拖拽后补发的 click 应被抑制，活动标签不变');
  exp(d.countAfter === d.before.array.length, 'D：不应有关闭发生');
  exp(d.after.join(',') === d.before.array.join(','), 'D：落回原位顺序不应变化');
  const sD = await state();
  noResidue(sD, 'D');

  // ---------- E：拖拽进行中按 Esc 取消 ----------
  const e = JSON.parse(await wc.executeJavaScript(`
    (() => {
      const els = window.__mbTabEls();
      const target = els[0];
      const before = { array: tabs.map((t) => String(t.id)), active: String(activeTabId) };
      const r = target.getBoundingClientRect();
      const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
      const fire = (t2, type, x, y) => t2.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: x, clientY: y,
      }));
      fire(target, 'mousedown', x0, y0);
      fire(window, 'mousemove', x0 + 30, y0);
      const dragStarted = !!document.querySelector('.tab-drag-ghost');
      const indicatorShown = !!document.querySelector('.tab-drop-indicator');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      fire(window, 'mouseup', x0 + 200, y0); // Esc 之后的 mouseup 不应再提交
      return JSON.stringify({
        dragStarted, indicatorShown, before,
        after: tabs.map((t) => String(t.id)),
        activeAfter: String(activeTabId),
      });
    })();
  `));
  log.push(['E Esc 取消', JSON.stringify({ dragStarted: e.dragStarted, indicatorShown: e.indicatorShown })]);
  exp(e.dragStarted === true && e.indicatorShown === true, 'E：Esc 前应已进入拖拽并显示指示线');
  exp(e.after.join(',') === e.before.array.join(','), 'E：Esc 取消后顺序不应变化');
  exp(e.activeAfter === e.before.active, 'E：Esc 取消不应改变活动标签');
  const sE = await state();
  noResidue(sE, 'E');

  console.log('\n======== 标签页拖放排序 验证 ========');
  log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(16, ' ') + v));
  console.log('====================================');
  if (fails.length) {
    console.error('\n失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('\n全部通过：拖拽重排正确，顺序持久化，活动标签不变，阈值内不触发，click 被抑制，Esc 可取消。');
  }
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });