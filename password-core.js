(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PasswordCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 密码库条目的纯逻辑（不依赖 Electron，可在 Node 中单测）。
   *
   * 只做归一化、去重与按 origin 匹配；加密与落盘在 password-store.js。
   * 匹配刻意用「协议 + 主机 + 端口」精确匹配，不做子域通配：
   * 把 a.example.com 的凭据自动填到 b.example.com 是典型的凭据泄漏路径。
   */

  function originOf(url) {
    try {
      const u = new URL(String(url || ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return u.protocol + '//' + u.host;
    } catch (_) {
      return '';
    }
  }

  function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const url = String(raw.url || '').trim();
    const origin = originOf(url) || String(raw.origin || '').trim();
    if (!origin || !/^https?:\/\//i.test(origin)) return null;
    const username = String(raw.username || '').trim();
    if (!username) return null;
    const password = String(raw.password || '');
    if (!password) return null;
    const updatedAt = Number(raw.updatedAt);
    return {
      id: String(raw.id || '').trim() || (origin + '|' + username),
      origin: origin,
      url: url || origin,
      username: username.slice(0, 200),
      password: password,
      note: String(raw.note || '').slice(0, 200),
      updatedAt: updatedAt > 0 ? updatedAt : Date.now()
    };
  }

  function normalizeVault(raw) {
    const out = [];
    const seen = new Set();
    (Array.isArray(raw) ? raw : []).forEach(function (r) {
      const entry = normalizeEntry(r);
      if (!entry || seen.has(entry.id)) return;
      seen.add(entry.id);
      out.push(entry);
    });
    out.sort(function (a, b) {
      if (a.origin !== b.origin) return a.origin < b.origin ? -1 : 1;
      return a.username < b.username ? -1 : (a.username > b.username ? 1 : 0);
    });
    return out;
  }

  function upsert(vault, raw) {
    const list = Array.isArray(vault) ? vault.slice() : [];
    const entry = normalizeEntry(raw);
    if (!entry) return { ok: false, vault: list, error: '缺少站点、用户名或密码' };
    const idx = list.findIndex(function (x) { return x.id === entry.id; });
    let created = true;
    if (idx >= 0) {
      created = false;
      entry.updatedAt = Date.now();
      list[idx] = entry;
    } else {
      list.push(entry);
    }
    return { ok: true, vault: normalizeVault(list), entry: entry, created: created };
  }

  function remove(vault, id) {
    const list = Array.isArray(vault) ? vault.slice() : [];
    const idx = list.findIndex(function (x) { return x.id === String(id); });
    if (idx < 0) return { ok: false, vault: list };
    list.splice(idx, 1);
    return { ok: true, vault: list };
  }

  function findForUrl(vault, url) {
    const origin = originOf(url);
    if (!origin) return [];
    return (Array.isArray(vault) ? vault : []).filter(function (x) { return x.origin === origin; });
  }

  function mask(pw) {
    const n = Math.min(12, Math.max(6, String(pw || '').length));
    return new Array(n + 1).join('•');
  }

  return {
    originOf: originOf,
    normalizeEntry: normalizeEntry,
    normalizeVault: normalizeVault,
    upsert: upsert,
    remove: remove,
    findForUrl: findForUrl,
    mask: mask
  };
});
