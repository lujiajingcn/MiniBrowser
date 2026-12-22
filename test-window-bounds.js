'use strict';

/**
 * 窗口拖动边界约束的单测（纯逻辑，无需 Electron）。
 *
 * 关键行为：窗口比屏幕窄时，**必须完全限制在屏幕内**。
 * 这直接关系到「按住 Alt 拖动时窗口不断变大」——
 * 窗口大部分跑出屏幕后，鼠标与窗口边缘错位，
 * 鼠标会落到 Chromium 为 frame:false 窗口保留的不可见 resize 边框上。
 */

const { computePositionLimits, clampPosition, computeSidebarAdjustedBounds } = require('./window-bounds');

let pass = 0;
const fails = [];
function ok(cond, msg) {
  if (cond) pass++;
  else fails.push(msg);
}

// ---------- 场景 1：窗口比屏幕小（常见情况） ----------
{
  const area = { x: 0, y: 0, width: 2560, height: 1392 };
  const bounds = { width: 1000, height: 820 };
  const L = computePositionLimits(area, bounds);

  ok(L.minX === 0, '1: 窗口比屏幕窄时 minX 应为 0，实际 ' + L.minX);
  ok(L.maxX === 1560, '1: 窗口比屏幕窄时 maxX 应为 2560-1000=1560，实际 ' + L.maxX);
  ok(L.minY === 0, '1: 窗口比屏幕矮时 minY 应为 0，实际 ' + L.minY);
  ok(L.maxY === 572, '1: 窗口比屏幕矮时 maxY 应为 1392-820=572，实际 ' + L.maxY);

  // 关键回归：旧实现下窗口可以移到 x=2480，右边缘超出屏幕 920px
  const far = clampPosition(L, 99999, 99999);
  ok(far.x === 1560, '1: 拖到极右应被夹到 1560，实际 ' + far.x);
  ok(far.x + bounds.width <= area.width,
    '1: 窗口右边缘不应超出屏幕（实际 ' + (far.x + bounds.width) + ' > ' + area.width + '）');
  ok(far.y === 572, '1: 拖到极下应被夹到 572，实际 ' + far.y);
  ok(far.y + bounds.height <= area.height,
    '1: 窗口下边缘不应超出屏幕（实际 ' + (far.y + bounds.height) + ' > ' + area.height + '）');

  const left = clampPosition(L, -99999, -99999);
  ok(left.x === 0, '1: 拖到极左应被夹到 0，实际 ' + left.x);
  ok(left.y === 0, '1: 拖到极上应被夹到 0，实际 ' + left.y);

  // 中间位置不应被改动
  const mid = clampPosition(L, 500, 300);
  ok(mid.x === 500 && mid.y === 300, '1: 中间位置不应被夹动，实际 ' + JSON.stringify(mid));
}

// ---------- 场景 2：非零原点的第二块显示器 ----------
{
  const area = { x: 1920, y: 0, width: 1280, height: 1024 };
  const bounds = { width: 800, height: 600 };
  const L = computePositionLimits(area, bounds);
  ok(L.minX === 1920, '2: 第二屏 minX 应为 1920，实际 ' + L.minX);
  ok(L.maxX === 2400, '2: 第二屏 maxX 应为 1920+1280-800=2400，实际 ' + L.maxX);

  const far = clampPosition(L, 5000, 5000);
  ok(far.x === 2400, '2: 拖到极右应被夹到 2400，实际 ' + far.x);
  ok(far.x + bounds.width <= area.x + area.width,
    '2: 窗口右边缘不应超出第二屏，实际 ' + (far.x + bounds.width));
}

// ---------- 场景 3：窗口比屏幕大（装不下） ----------
{
  const area = { x: 0, y: 0, width: 1280, height: 720 };
  const bounds = { width: 2000, height: 1000 };
  const L = computePositionLimits(area, bounds);
  // 装不下时限制的是「中心点」：至少一半在屏内，
  // 不能退回「只留 80px 可见」—— 那会造成 resize 的正反馈（窗口越拖越大）。
  ok(L.minX === -1000, '3: 装不下时 minX 应为中心贴左(0-2000/2)，实际 ' + L.minX);
  ok(L.maxX === 280, '3: 装不下时 maxX 应为中心贴右(1280-2000/2)，实际 ' + L.maxX);
  ok(L.minY === -500, '3: 装不下时 minY 应为中心贴上，实际 ' + L.minY);
  ok(L.maxY === 220, '3: 装不下时 maxY 应=center贴下，实际 ' + L.maxY);

  const far = clampPosition(L, 99999, 99999);
  ok(far.x === 280, '3: 装不下时仍应夹到 280，实际 ' + far.x);
  // 关键回归：窗口中心必须在屏幕内，且至少一半可见
  const center = far.x + bounds.width / 2;
  ok(center >= area.x && center <= area.x + area.width,
    '3: 装不下时窗口中心应落在屏幕内，实际 center=' + center);
  ok(far.x + bounds.width / 2 > area.x,
    '3: 装不下时窗口应有至少一半在屏内，实际 x=' + far.x);
}

// ---------- 场景 4：恰好等于屏幕尺寸 ----------
{
  const area = { x: 0, y: 0, width: 1000, height: 700 };
  const bounds = { width: 1000, height: 700 };
  const L = computePositionLimits(area, bounds);
  ok(L.minX === 0 && L.maxX === 0, '4: 窗口等于屏幕时 x 应固定为 0，实际 ' + JSON.stringify(L));
  ok(L.minY === 0 && L.maxY === 0, '4: 窗口等于屏幕时 y 应固定为 0，实际 ' + JSON.stringify(L));
}

// ---------- 场景 5：切换侧边栏时调整窗口 bounds ----------
{
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  // 展开侧边栏：窗口加宽 delta，右边缘与 y/高度不变，网页区大小不变
  const b = { x: 400, y: 100, width: 900, height: 700 };
  const grow = computeSidebarAdjustedBounds(b, 260, area, 320);
  ok(grow.width === 1160, '5: 展开应加宽 260，实际 ' + grow.width);
  ok(grow.x === 140, '5: 展开应左移 260 保持右边缘，实际 ' + grow.x);
  ok(grow.x + grow.width === b.x + b.width, '5: 展开后右边缘应不变');
  ok(grow.y === b.y && grow.height === b.height, '5: 展开不应改变 y/高度');

  // 收起侧边栏：窗口收窄 delta，右边缘不变
  const shrink = computeSidebarAdjustedBounds(grow, -260, area, 320);
  ok(shrink.width === 900 && shrink.x === 400, '5: 收起应还原，实际 ' + JSON.stringify(shrink));

  // 贴近左边缘展开：窗口不能跑出屏幕左侧，右边缘可向右扩展
  const leftEdge = { x: 0, y: 0, width: 900, height: 700 };
  const g2 = computeSidebarAdjustedBounds(leftEdge, 260, area, 320);
  ok(g2.x === 0, '5: 贴左边缘展开时 x 不应为负，实际 ' + g2.x);
  ok(g2.width === 1160, '5: 贴左边缘展开仍应加宽 260，实际 ' + g2.width);

  // 窗口已占满工作区：无法再加宽，宽度封顶为工作区宽度
  const full = { x: 0, y: 0, width: 1920, height: 1040 };
  const g3 = computeSidebarAdjustedBounds(full, 260, area, 320);
  ok(g3.width === 1920 && g3.x === 0, '5: 已占满工作区时宽度应封顶，实际 ' + JSON.stringify(g3));

  // 收起触发最小宽度：不低于 minWidth，右边缘仍保持不动
  const narrow = { x: 600, y: 0, width: 400, height: 600 };
  const s2 = computeSidebarAdjustedBounds(narrow, -260, area, 320);
  ok(s2.width === 320, '5: 收起不应低于最小宽度 320，实际 ' + s2.width);
  ok(s2.x + s2.width === narrow.x + narrow.width, '5: 触底时右边缘仍应不变');

  // delta 为 0 时原样返回
  const same = computeSidebarAdjustedBounds(b, 0, area, 320);
  ok(same.x === b.x && same.width === b.width, '5: delta=0 应原样返回');
}

console.log('\n==== 窗口拖动边界约束 单测 ====');
console.log('  通过 ' + pass + ' 项');
if (fails.length) {
  console.error('\n失败 ' + fails.length + ' 项：');
  fails.forEach((f) => console.error('  X ' + f));
  process.exitCode = 1;
} else {
  console.log('\n全部通过：窗口比屏幕小时完全限制在屏幕内，不再有窗口跑出屏幕导致 resize 的风险。');
}
