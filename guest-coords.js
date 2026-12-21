'use strict';

/**
 * guest（webview）坐标 → 宿主坐标 的换算（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 【为什么需要它】
 * guest 上报的鼠标坐标是**页面 CSS 像素**（e.clientX / e.clientY）。
 * 宿主用 webview.setZoomLevel() 放大页面后（PDF 阅读器的「适应宽度」也走这条路，
 * 见 pdf-viewer.js 的说明），guest 的 1 CSS px 在宿主上要占 zoom 倍的像素 ——
 * 直接把 guest 坐标加到 webview 的屏幕位置上，所有浮层（标注工具栏、词典卡、
 * 右键菜单、视频菜单、点读卡）都会整体偏到左上角，缩放越大偏得越离谱。
 *
 * 【换算关系】
 *   guest 设备像素 = guest CSS px × guestDpr（guestDpr 含系统缩放 + 页面缩放）
 *   宿主 CSS px    = 设备像素 ÷ hostDpr（系统缩放在两边抵消）
 *   ⇒ 宿主 CSS px  = guest CSS px × (guestDpr ÷ hostDpr)
 *
 * guestDpr 由 guest 随坐标一起上报（window.devicePixelRatio），
 * hostDpr 由宿主自己读（window.devicePixelRatio）。
 *
 * 【为什么不靠「webview 宽度 ÷ guest 布局视口宽度」推】
 * 那个式子会被 guest 的滚动条宽度污染（布局视口宽度不含滚动条），
 * 在 100% 缩放时也会平白引入几像素偏差。
 *
 * 【为什么不用 visualViewport.scale】
 * 实测：桌面端 setZoomLevel 不改变 visualViewport.scale（一直是 1），
 * 它只反映捏合缩放，用在这里会永远按 1 算。
 *
 * 约束：无 Node 能力，纯计算。
 */
(function () {
  if (window.__mbGuestCoords) return;
  window.__mbGuestCoords = true;

  function hostDpr() {
    try {
      const d = Number(window.devicePixelRatio);
      return d > 0 ? d : 1;
    } catch (_) {
      return 1;
    }
  }

  /** guest CSS px → 宿主 CSS px 的倍数。缺 dpr（老 guest）时按 1 处理。 */
  function scale(guestDpr) {
    const g = Number(guestDpr);
    if (!isFinite(g) || g <= 0) return 1;
    const h = hostDpr();
    if (!h || h <= 0) return 1;
    return g / h;
  }

  /** guest 里的一个点 → 宿主窗口坐标（宿主 CSS px）。 */
  function toHost(wv, x, y, guestDpr) {
    let rect = { left: 0, top: 0 };
    try {
      if (wv && typeof wv.getBoundingClientRect === 'function') {
        rect = wv.getBoundingClientRect() || rect;
      }
    } catch (_) { /* 页面尚未就绪时按原点算 */ }
    const f = scale(guestDpr);
    return {
      x: (rect.left || 0) + (Number(x) || 0) * f,
      y: (rect.top || 0) + (Number(y) || 0) * f
    };
  }

  window.MbGuestCoords = { scale, toHost, hostDpr };
})();
