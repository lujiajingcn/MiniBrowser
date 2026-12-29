(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TabGroupsCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 标签分组的纯逻辑（不依赖 DOM / Electron，可在 Node 中单测）。
   *
   * 分组只记录「标签 id 属于哪个分组」，不改变标签本身的顺序：
   * 渲染层按分组把标签条分段显示，分组内顺序仍取 tabs 数组顺序。
   */

  const COLORS = ['blue', 'cyan', 'green', 'yellow', 'orange', 'purple', 'red'];

  function toIdSet(validTabIds) {
    if (validTabIds instanceof Set) return validTabIds;
    const set = new Set();
    (Array.isArray(validTabIds) ? validTabIds : []).forEach(function (t) {
      const n = Number(t);
      if (Number.isFinite(n)) set.add(n);
    });
    return set;
  }

  /** 清洗持久化数据：丢掉不存在的标签、重复分组与非法字段。 */
  function normalize(raw, validTabIds) {
    const valid = toIdSet(validTabIds);
    const out = [];
    const seenTabs = new Set();
    (Array.isArray(raw) ? raw : []).forEach(function (g) {
      if (!g || typeof g !== 'object') return;
      const id = String(g.id || '').trim();
      if (!id) return;
      if (out.some(function (x) { return x.id === id; })) return;
      const tabIds = [];
      (Array.isArray(g.tabIds) ? g.tabIds : []).forEach(function (t) {
        const tid = Number(t);
        if (!Number.isFinite(tid) || !valid.has(tid) || seenTabs.has(tid)) return;
        seenTabs.add(tid);
        tabIds.push(tid);
      });
      out.push({
        id: id,
        name: String(g.name || '未命名分组').slice(0, 40),
        color: COLORS.indexOf(g.color) >= 0 ? g.color : 'blue',
        collapsed: !!g.collapsed,
        tabIds: tabIds
      });
    });
    return out;
  }

  function nextId(groups) {
    let max = 0;
    (groups || []).forEach(function (g) {
      const m = /^g(\d+)$/.exec(String(g && g.id || ''));
      if (m) max = Math.max(max, Number(m[1]));
    });
    return 'g' + (max + 1);
  }

  function groupOf(groups, tabId) {
    const tid = Number(tabId);
    for (let i = 0; i < (groups || []).length; i++) {
      if (groups[i].tabIds.indexOf(tid) >= 0) return groups[i];
    }
    return null;
  }

  function createGroup(groups, opts) {
    const o = opts || {};
    const list = Array.isArray(groups) ? groups : [];
    const group = {
      id: o.id ? String(o.id) : nextId(list),
      name: String(o.name || '新分组').slice(0, 40),
      color: COLORS.indexOf(o.color) >= 0 ? o.color : 'blue',
      collapsed: false,
      tabIds: []
    };
    list.push(group);
    return { groups: list, group: group };
  }

  /** 把标签放进分组（一个标签只能属于一个分组，先移出原分组）。 */
  function addTab(groups, groupId, tabId) {
    const tid = Number(tabId);
    const g = (groups || []).find(function (x) { return x.id === String(groupId); });
    if (!g || !Number.isFinite(tid)) return { ok: false, groups: groups };
    removeTab(groups, tid);
    g.tabIds.push(tid);
    return { ok: true, groups: groups, group: g };
  }

  function removeTab(groups, tabId) {
    const tid = Number(tabId);
    let changed = false;
    (groups || []).forEach(function (g) {
      const idx = g.tabIds.indexOf(tid);
      if (idx >= 0) { g.tabIds.splice(idx, 1); changed = true; }
    });
    return { ok: changed, groups: groups };
  }

  function removeGroup(groups, groupId) {
    const list = Array.isArray(groups) ? groups : [];
    const idx = list.findIndex(function (x) { return x.id === String(groupId); });
    if (idx < 0) return { ok: false, groups: list };
    list.splice(idx, 1);
    return { ok: true, groups: list };
  }

  function renameGroup(groups, groupId, name) {
    const g = (groups || []).find(function (x) { return x.id === String(groupId); });
    if (!g) return { ok: false, groups: groups };
    g.name = String(name || '未命名分组').slice(0, 40);
    return { ok: true, groups: groups, group: g };
  }

  function setCollapsed(groups, groupId, collapsed) {
    const g = (groups || []).find(function (x) { return x.id === String(groupId); });
    if (!g) return { ok: false, groups: groups };
    g.collapsed = !!collapsed;
    return { ok: true, groups: groups, group: g };
  }

  function setColor(groups, groupId, color) {
    const g = (groups || []).find(function (x) { return x.id === String(groupId); });
    if (!g || COLORS.indexOf(color) < 0) return { ok: false, groups: groups };
    g.color = color;
    return { ok: true, groups: groups, group: g };
  }

  /** 丢掉空分组（标签关完后分组自动消失，避免界面上堆空壳）。 */
  function dropEmpty(groups) {
    const list = Array.isArray(groups) ? groups : [];
    const kept = list.filter(function (g) { return g.tabIds.length > 0; });
    return { groups: kept, removed: list.length - kept.length };
  }

  return {
    COLORS: COLORS,
    normalize: normalize,
    nextId: nextId,
    groupOf: groupOf,
    createGroup: createGroup,
    addTab: addTab,
    removeTab: removeTab,
    removeGroup: removeGroup,
    renameGroup: renameGroup,
    setCollapsed: setCollapsed,
    setColor: setColor,
    dropEmpty: dropEmpty
  };
});
