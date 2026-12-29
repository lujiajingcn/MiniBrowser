(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ReadingListCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 稍后读队列的纯逻辑（不依赖 Electron，可在 Node 中单测）。
   * 队列按「未读在前、按加入时间倒序」排序，同一 URL 只保留一条。
   */

  const MAX_ITEMS = 500;
  const MAX_TITLE = 300;
  const MAX_EXCERPT = 500;

  function normalizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const url = String(raw.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return null;
    const addedAt = Number(raw.addedAt);
    return {
      id: String(raw.id || '').trim() || url,
      url: url,
      title: String(raw.title || url).slice(0, MAX_TITLE),
      excerpt: String(raw.excerpt || '').slice(0, MAX_EXCERPT),
      addedAt: addedAt > 0 ? addedAt : Date.now(),
      read: !!raw.read
    };
  }

  function sortList(list) {
    list.sort(function (a, b) {
      if (a.read !== b.read) return a.read ? 1 : -1;
      return b.addedAt - a.addedAt;
    });
    return list;
  }

  function normalizeList(raw) {
    const out = [];
    const seen = new Set();
    (Array.isArray(raw) ? raw : []).forEach(function (r) {
      const item = normalizeItem(r);
      if (!item || seen.has(item.url)) return;
      seen.add(item.url);
      out.push(item);
    });
    return sortList(out).slice(0, MAX_ITEMS);
  }

  function addItem(list, raw) {
    const list2 = Array.isArray(list) ? list.slice() : [];
    const item = normalizeItem(raw);
    if (!item) return { ok: false, list: list2, error: '无效的网址' };
    const idx = list2.findIndex(function (x) { return x.url === item.url; });
    let existed = false;
    if (idx >= 0) {
      existed = true;
      item.addedAt = list2[idx].addedAt;
      item.read = list2[idx].read;
      item.id = list2[idx].id;
      list2.splice(idx, 1);
    }
    list2.push(item);
    return { ok: true, list: sortList(list2).slice(0, MAX_ITEMS), item: item, existed: existed };
  }

  function removeItem(list, id) {
    const list2 = Array.isArray(list) ? list.slice() : [];
    const idx = list2.findIndex(function (x) { return x.id === String(id) || x.url === String(id); });
    if (idx < 0) return { ok: false, list: list2 };
    list2.splice(idx, 1);
    return { ok: true, list: list2, removed: idx };
  }

  function setRead(list, id, read) {
    const list2 = Array.isArray(list) ? list.slice() : [];
    const item = list2.find(function (x) { return x.id === String(id) || x.url === String(id); });
    if (!item) return { ok: false, list: list2 };
    item.read = !!read;
    return { ok: true, list: sortList(list2), item: item };
  }

  function clearRead(list) {
    const list2 = Array.isArray(list) ? list.slice() : [];
    const kept = list2.filter(function (x) { return !x.read; });
    return { ok: true, list: kept, removed: list2.length - kept.length };
  }

  return {
    MAX_ITEMS: MAX_ITEMS,
    normalizeItem: normalizeItem,
    normalizeList: normalizeList,
    addItem: addItem,
    removeItem: removeItem,
    setRead: setRead,
    clearRead: clearRead
  };
});
