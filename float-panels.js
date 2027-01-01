/**
 * 浮层面板统一调度（宿主窗口）。
 *
 * 背景：右侧浮层面板既有 index.html 里的静态面板（历史 / 下载 / 设置 / 已保存页面 /
 * 文档库 / 文字收藏），也有 preload 注入的 UI 脚本动态创建的面板（知识库 / 笔记 /
 * 单词本 / 功能面板）。之前每个面板各自挂「document 点击外部关闭」、各自处理 Esc，
 * 互不感知：两个面板能同时叠在右上角，关闭时机也不一致（知识库、笔记点外部不关，
 * 单词本没有 Esc，功能面板只认自己的按钮）。
 *
 * 这里提供一份共享注册表，统一负责三件事：
 *   1. 互斥：open(id) 打开一个时关闭其它所有已打开的面板；
 *   2. 外部点击关闭：唯一一份 document mousedown / click 捕获监听，点击落在面板
 *      和它的触发按钮之外时收起；
 *   3. Esc 关闭：关闭最近打开（最上层）的那个面板。
 *
 * 接入方式（面板显示后调用 open 通知调度器收起其它面板）：
 *   window.mbFloatPanels.register('mb-kb-panel', {
 *     close: hidePanel,                                  // 必填：真正把面板收起来
 *     getPanel: () => document.getElementById(PANEL_ID), // 可选，缺省按注册 id 取元素
 *     getTriggers: () => [btn],                          // 可选：这些元素算「内部」，点它们不触发外部关闭
 *     isOpen: () => ...                                  // 可选，缺省看面板元素是否带 hidden 类
 *   });
 *
 * 该脚本在 index.html 里排在 renderer.js 之前同步加载（保证 renderer 启动时就能注册
 * 静态面板）；没有 index.html 的页面（诊断用的临时 HTML）由 preload.js 最先注入。
 * 另导出 createCoordinator 供 Node 单测构造假 document，本模块本身不依赖 Electron。
 */
(function (global) {
  'use strict';

  function createCoordinator(doc) {
    const entries = new Map(); // id -> { id, spec }
    const order = [];          // 最近一次 open 的顺序，末尾为最上层

    function panelOf(entry) {
      const spec = entry.spec;
      let el = null;
      try {
        if (typeof spec.getPanel === 'function') el = spec.getPanel();
        else if (spec.panel) el = spec.panel;
        else if (doc && typeof doc.getElementById === 'function') el = doc.getElementById(entry.id);
      } catch (_) {
        el = null;
      }
      return el || null;
    }

    function triggersOf(entry) {
      const spec = entry.spec;
      let raw = null;
      try {
        if (typeof spec.getTriggers === 'function') raw = spec.getTriggers();
        else if (typeof spec.trigger === 'function') raw = spec.trigger();
        else if (spec.getTriggers) raw = spec.getTriggers;
        else if (spec.trigger) raw = spec.trigger;
      } catch (_) {
        raw = null;
      }
      if (!raw) return [];
      if (Array.isArray(raw)) return raw.filter(Boolean);
      // 允许类数组（NodeList / HTMLCollection）
      if (typeof raw === 'object' && typeof raw.length === 'number') {
        return Array.prototype.slice.call(raw).filter(Boolean);
      }
      return [raw];
    }

    function isOpen(id) {
      const entry = entries.get(id);
      if (!entry) return false;
      const spec = entry.spec;
      if (typeof spec.isOpen === 'function') {
        try {
          return !!spec.isOpen();
        } catch (_) {
          return false;
        }
      }
      const el = panelOf(entry);
      if (!el) return false;
      if (el.classList && typeof el.classList.contains === 'function') {
        return !el.classList.contains('hidden');
      }
      return el.hidden !== true;
    }

    function dropOrder(id) {
      for (let i = order.length - 1; i >= 0; i--) {
        if (order[i] === id) order.splice(i, 1);
      }
    }

    function close(id) {
      const entry = entries.get(id);
      dropOrder(id);
      if (!entry) return false;
      if (!isOpen(id)) return false;
      try {
        entry.spec.close();
      } catch (_) {
        /* 单个面板关闭失败不影响其它面板 */
      }
      return true;
    }

    function closeAll(exceptId) {
      const ids = Array.from(entries.keys());
      for (let i = 0; i < ids.length; i++) {
        if (ids[i] !== exceptId) close(ids[i]);
      }
      if (!exceptId) order.length = 0;
    }

    function open(id) {
      if (!entries.has(id)) return false;
      const ids = Array.from(entries.keys());
      for (let i = 0; i < ids.length; i++) {
        if (ids[i] !== id) close(ids[i]);
      }
      dropOrder(id);
      order.push(id);
      return true;
    }

    function targetInside(node, target) {
      if (!node || !target) return false;
      if (node === target) return true;
      if (typeof node.contains === 'function') {
        try {
          return !!node.contains(target);
        } catch (_) {
          return false;
        }
      }
      return false;
    }

    function isInsideEntry(entry, target) {
      if (targetInside(panelOf(entry), target)) return true;
      const trs = triggersOf(entry);
      for (let i = 0; i < trs.length; i++) {
        if (targetInside(trs[i], target)) return true;
      }
      return false;
    }

    function onPointer(e) {
      if (!e || !e.target) return;
      // 只处理左键：右键 mousedown 不应顺手把面板收掉
      if (typeof e.button === 'number' && e.button !== 0) return;
      const ids = Array.from(entries.keys());
      for (let i = 0; i < ids.length; i++) {
        if (!isOpen(ids[i])) continue;
        const entry = entries.get(ids[i]);
        if (!entry) continue;
        if (isInsideEntry(entry, e.target)) continue;
        close(ids[i]);
      }
    }

    function topOpenId() {
      for (let i = order.length - 1; i >= 0; i--) {
        if (isOpen(order[i])) return order[i];
      }
      let found = null;
      entries.forEach(function (_entry, id) {
        if (!found && isOpen(id)) found = id;
      });
      return found;
    }

    function onKeyDown(e) {
      if (!e || e.key !== 'Escape') return;
      const id = topOpenId();
      if (id) close(id);
    }

    function register(id, spec) {
      if (!id || !spec || typeof spec.close !== 'function') return false;
      const key = String(id);
      entries.set(key, { id: key, spec: spec });
      return true;
    }

    function unregister(id) {
      const key = String(id);
      dropOrder(key);
      return entries.delete(key);
    }

    function openIds() {
      const out = [];
      entries.forEach(function (_entry, id) {
        if (isOpen(id)) out.push(id);
      });
      return out;
    }

    if (doc && typeof doc.addEventListener === 'function') {
      // 捕获阶段监听：先于面板内部/触发按钮自己的事件处理执行，点外部立即收起。
      // mousedown 与 click 都挂：真实鼠标两者都会触发（mousedown 更早，视觉不滞后），
      // 诊断里可能只派发其中一个，兼容两种模拟。close 是幂等的，重复触发无副作用。
      doc.addEventListener('mousedown', onPointer, true);
      doc.addEventListener('click', onPointer, true);
      doc.addEventListener('keydown', onKeyDown);
    }

    return {
      register: register,
      unregister: unregister,
      open: open,
      close: close,
      closeAll: closeAll,
      isOpen: isOpen,
      openIds: openIds
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createCoordinator: createCoordinator };
  }
  if (global && !global.mbFloatPanels) {
    global.mbFloatPanels = createCoordinator(global.document);
  }
})(typeof window !== 'undefined' ? window : globalThis);
