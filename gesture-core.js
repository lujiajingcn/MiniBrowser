(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GestureCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 鼠标手势识别（纯逻辑，可在 Node 中单测）。
   *
   * 输入是「按住右键拖动」过程中采样到的屏幕坐标点序列，
   * 输出是一串方向字符（如 'L'、'UL'、'DR'），再按绑定表映射成动作。
   * 坐标系与浏览器一致：x 向右为正，y 向下为正。
   */

  const DEFAULT_BINDINGS = {
    L: 'back',
    R: 'forward',
    U: 'newTab',
    D: 'closeTab',
    UL: 'reload',
    UR: 'nextTab',
    DL: 'prevTab',
    DR: 'lastTab'
  };

  const DIAGONAL_RATIO = 0.4142; // tan(22.5°)，超过即认为是斜向

  /** 由位移判断方向；位移过小返回空串。 */
  function directionOf(dx, dy) {
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    const max = Math.max(ax, ay);
    if (!(max > 0)) return '';
    const diagonal = Math.min(ax, ay) / max > DIAGONAL_RATIO;
    if (diagonal) {
      if (dx < 0 && dy < 0) return 'UL';
      if (dx > 0 && dy < 0) return 'UR';
      if (dx < 0 && dy > 0) return 'DL';
      return 'DR';
    }
    if (ax >= ay) return dx < 0 ? 'L' : 'R';
    return dy < 0 ? 'U' : 'D';
  }

  /**
   * 把点序列折算成方向串。
   * 每累计移动 stepPx 像素记一次方向；连续同向只记一次（画直线不会变成 'LLL'）。
   */
  function toDirections(points, stepPx) {
    const step = Number(stepPx) > 0 ? Number(stepPx) : 40;
    const pts = Array.isArray(points) ? points : [];
    let out = '';
    let anchor = null;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      if (!anchor) { anchor = p; continue; }
      const dx = p.x - anchor.x;
      const dy = p.y - anchor.y;
      if (Math.sqrt(dx * dx + dy * dy) < step) continue;
      const d = directionOf(dx, dy);
      if (d && out.charAt(out.length - 1) !== d) out += d;
      anchor = p;
    }
    return out;
  }

  function pathLength(points) {
    const pts = Array.isArray(points) ? points : [];
    let len = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      len += Math.sqrt(dx * dx + dy * dy);
    }
    return len;
  }

  /** 方向串映射成动作名；没有绑定返回空串。 */
  function matchAction(directions, bindings) {
    const key = String(directions || '');
    if (!key) return '';
    const map = bindings || DEFAULT_BINDINGS;
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : '';
  }

  return {
    DEFAULT_BINDINGS: DEFAULT_BINDINGS,
    directionOf: directionOf,
    toDirections: toDirections,
    pathLength: pathLength,
    matchAction: matchAction
  };
});
