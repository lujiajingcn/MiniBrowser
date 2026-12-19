(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SplitViewCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 并排视图的宽度计算（纯逻辑，不依赖 DOM / Electron，可被 Node 单测直接 require）。
   * 每列宽度用「权重」表示，权重之和恒为 1；实际像素宽度 = 可用宽度 × 权重。
   * 可用宽度 = 容器宽度 - 分隔线总宽；这样窗口缩放时只要权重不变，各列按比例自动伸缩。
   */

  function equalWeights(count) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (!n) return [];
    return new Array(n).fill(1 / n);
  }

  function normalizeWeights(weights) {
    if (!Array.isArray(weights) || !weights.length) return [];
    const clean = weights.map(function (w) {
      const n = Number(w);
      return Number.isFinite(n) && n > 0 ? n : 0;
    });
    const sum = clean.reduce(function (a, b) { return a + b; }, 0);
    if (!(sum > 0)) return equalWeights(weights.length);
    return clean.map(function (w) { return w / sum; });
  }

  function availableWidthFor(totalWidth, count, dividerWidth) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    const total = Number(totalWidth);
    const div = Math.max(0, Number(dividerWidth) || 0);
    if (!(total > 0) || !n) return 0;
    return Math.max(0, total - Math.max(0, n - 1) * div);
  }

  /** 新增一列：原有列按比例缩小，腾出 1/(n+1) 给新列，保持各列相对比例。 */
  function addPaneWeight(weights) {
    const old = normalizeWeights(weights);
    const n = old.length;
    const next = old.map(function (w) { return w * (n / (n + 1)); });
    next.push(1 / (n + 1));
    return next;
  }

  /** 移除一列：删掉对应权重后把剩余权重重新归一化。 */
  function removePaneWeight(weights, index) {
    const clean = Array.isArray(weights) ? weights.slice() : [];
    const i = Math.floor(Number(index));
    if (Number.isFinite(i) && i >= 0 && i < clean.length) clean.splice(i, 1);
    return normalizeWeights(clean);
  }

  /**
   * 拖动第 dividerIndex 条分隔线（左列 dividerIndex / 右列 dividerIndex+1）：
   * 只在相邻两列之间转移宽度，两列总宽不变，其它列不动；两侧均不得小于最小宽度。
   * 当窗口极窄、按列均分都不到 minPaneWidth 时，下限自动退化为均分宽度，避免无解。
   */
  function resizePair(weights, dividerIndex, deltaPx, availableWidth, minPaneWidth) {
    const out = normalizeWeights(weights);
    const n = out.length;
    const idx = Math.floor(Number(dividerIndex));
    const avail = Number(availableWidth);
    if (n < 2 || !Number.isFinite(idx) || idx < 0 || idx >= n - 1 || !(avail > 0)) return out;

    const wantedMin = Number(minPaneWidth) > 0 ? Number(minPaneWidth) : 120;
    const minPx = Math.min(wantedMin, avail / n);
    const pair = out[idx] + out[idx + 1];
    const pairPx = pair * avail;
    let lo = minPx;
    let hi = pairPx - minPx;
    if (hi < lo) lo = hi = pairPx / 2;

    const delta = Number.isFinite(Number(deltaPx)) ? Number(deltaPx) : 0;
    const leftPx = Math.min(hi, Math.max(lo, out[idx] * avail + delta));
    out[idx] = leftPx / avail;
    out[idx + 1] = (pairPx - leftPx) / avail;
    return normalizeWeights(out);
  }

  /**
   * 容器尺寸变化后把每列钳制到最小宽度以上，超出部分按比例从其它列扣除。
   * 用于窗口从大变小（例如退出最大化）时，避免之前被拖窄的列被压成一条缝。
   */
  function clampWeights(weights, availableWidth, minPaneWidth) {
    const n = Array.isArray(weights) ? weights.length : 0;
    if (!n) return [];
    const avail = Number(availableWidth);
    if (!(avail > 0)) return normalizeWeights(weights);
    const wantedMin = Number(minPaneWidth) > 0 ? Number(minPaneWidth) : 120;
    const minPx = Math.min(wantedMin, avail / n);

    let px = normalizeWeights(weights).map(function (w) { return w * avail; });
    for (let iter = 0; iter < n; iter++) {
      let deficit = 0;
      const free = [];
      for (let i = 0; i < n; i++) {
        if (px[i] < minPx - 1e-6) {
          deficit += minPx - px[i];
          px[i] = minPx;
        } else if (px[i] > minPx + 1e-6) {
          free.push(i);
        }
      }
      if (deficit <= 1e-6) break;
      const freeSum = free.reduce(function (a, i) { return a + px[i]; }, 0);
      if (!(freeSum > 0)) break;
      for (let k = 0; k < free.length; k++) {
        const i = free[k];
        px[i] -= deficit * (px[i] / freeSum);
      }
    }
    return normalizeWeights(px);
  }

  return {
    equalWeights: equalWeights,
    normalizeWeights: normalizeWeights,
    availableWidthFor: availableWidthFor,
    addPaneWeight: addPaneWeight,
    removePaneWeight: removePaneWeight,
    resizePair: resizePair,
    clampWeights: clampWeights
  };
});
