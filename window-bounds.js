'use strict';

/**
 * 窗口拖动的边界约束计算（纯逻辑，不依赖 electron，可直接 Node 单测）。
 *
 * 单独成文件的原因：window-drag.js 顶层 require('electron')，
 * 在纯 Node 环境下拿到的是路径字符串而非模块对象，解构会抛错，
 * 导致约束逻辑无法被单元测试覆盖。
 */

/**
 * 计算窗口在屏幕内允许的位置范围。
 *
 * @param {{x:number,y:number,width:number,height:number}} area 显示器工作区
 * @param {{width:number,height:number}} bounds 当前窗口尺寸
 * @returns {{minX:number,maxX:number,minY:number,maxY:number}} 允许的位置范围
 */
function computePositionLimits(area, bounds) {
  // 至少保留80px宽、40px 高可见
  const visibleW = Math.min(80, bounds.width);
  const visibleH = Math.min(40, bounds.height);

  // 【窗口比屏幕窄/矮时：完全限制在屏幕内】
  // 原实现一律用「保留 visibleW 可见」推导边界，于是
  //   maxX = area.x + area.width - visibleW
  // 在屏幕宽 2560、窗口宽 1000 时，窗口可以移到 x = 2480，
  // 此时窗口右边缘在 3480 —— **超出屏幕 920px**，只剩左边 80px 可见。
  //
  // 窗口大部分在屏幕外时，鼠标与窗口边缘严重错位，
  // 鼠标很容易落到 Chromium 为 frame:false 窗口保留的
  // **不可见 resize 边框**上 —— 拖动于是变成 resize，
  // 表现为「按住 Alt 拖动过程中，窗口不断变大」。
  //
  // 【窗口比屏幕大时：限制的是窗口「中心」而不是「可见宽度」】
  // 旧实现在装不下时退回「保留 visibleW 可见」，那意味着窗口可以
  // 一直往右挪到只剩 80px 在屏内 —— 鼠标同样会滑到窗口之外，
  // 于是 resize 发生 → 窗口更宽 → 更装不下 → 更能出屏 → **正反馈**，
  // 表现为窗口「缓缓变大」且停不下来。
  // 所以这里改为：窗口比屏幕大时，保证它的**中心**落在屏幕内，
  // 这样至少有一半在屏内，鼠标不会轻易滑出窗口。
  const fitsHorizontally = bounds.width <= area.width;
  const fitsVertically = bounds.height <= area.height;

  const minX = fitsHorizontally
    ? area.x
    : area.x - bounds.width / 2;
  const maxX = fitsHorizontally
    ? area.x + area.width - bounds.width
    : area.x + area.width - bounds.width / 2;
  const minY = fitsVertically
    ? area.y
    : area.y - bounds.height / 2;
  const maxY = fitsVertically
    ? area.y + area.height - bounds.height
    : area.y + area.height - bounds.height / 2;

  return { minX, maxX, minY, maxY };
}

/** 把目标位置夹到允许范围内。 */
function clampPosition(limits, targetX, targetY) {
  return {
    x: Math.round(
      Math.min(Math.max(targetX, limits.minX), Math.max(limits.minX, limits.maxX))
    ),
    y: Math.round(
      Math.min(Math.max(targetY, limits.minY), Math.max(limits.minY, limits.maxY))
    ),
  };
}

/**
 * 切换侧边栏时调整窗口 bounds，尽量让网页区宽度保持不变。
 *
 * 布局关系：窗口宽度 = 侧边栏宽度 + 网页区宽度。展开侧边栏会让网页区变窄，
 * 因此展开时把窗口同步加宽 delta、收起时同步收窄 delta，并保持**右边缘不动**
 * （x 反向平移），这样网页区的位置与大小都不变。
 *
 * 约束（「尽量」的边界）：
 *   - 窗口最大不超过当前显示器工作区宽度；装不下时只加宽到工作区宽度；
 *   - 窗口最小不低于 minWidth；收起时若触底，右边缘仍然保持不动；
 *   - 位置按 computePositionLimits 约束在工作区内；高度与 y 不变。
 *
 * @param {{x:number,y:number,width:number,height:number}} bounds 当前窗口 bounds
 * @param {number} delta 侧边栏可见宽度变化量（展开为正、收起为负）
 * @param {{x:number,y:number,width:number,height:number}} workArea 显示器工作区
 * @param {number} minWidth 窗口最小宽度
 * @returns {{x:number,y:number,width:number,height:number}} 调整后的 bounds
 */
function computeSidebarAdjustedBounds(bounds, delta, workArea, minWidth) {
  const d = Number(delta);
  if (!Number.isFinite(d) || d === 0) {
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }
  const minW = Math.min(Math.max(1, Number(minWidth) || 0), bounds.width);
  // 已比工作区宽时不再继续加宽（maxW 至少保留原宽度，避免反向把窗口压小）
  const maxW = Math.max(bounds.width, workArea.width);
  const width = Math.round(Math.min(Math.max(bounds.width + d, minW), maxW));
  const wantX = bounds.x + bounds.width - width;
  const limits = computePositionLimits(workArea, { width, height: bounds.height });
  const x = Math.round(
    Math.min(Math.max(wantX, limits.minX), Math.max(limits.minX, limits.maxX))
  );
  return { x, y: bounds.y, width, height: bounds.height };
}

module.exports = { computePositionLimits, clampPosition, computeSidebarAdjustedBounds };
