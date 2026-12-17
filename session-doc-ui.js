'use strict';

/**
 * 会话-文档归属 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 作用：agent-panel.js 的历史会话列表是全局的，本脚本零侵入地给每条会话
 * 补一个「文档归属」小徽标（📖 书名），让「某书笔记」在列表里可辨识。
 * 不改 agent-panel.js（该文件有他人 WIP），只用 DOM 观察追加只读标签。
 *
 * 会话切换本身由 agent-core.js 在 startChat 时按当前文档 docKey 自动完成：
 * 用户对着文档 A 提问 → 自动用 A 的会话 → 返回的 sessionId 被 agent-panel 采纳。
 */
(function () {
  if (window.__mbSessionDocUI) return;
  window.__mbSessionDocUI = true;

  const API = window.electronAPI;
  if (!API || !API.agentSessionsList) return;

  const STYLE_ID = 'mb-session-doc-ui-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      '.ag-history-item .mb-doc-badge{display:inline-block;max-width:120px;overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap;vertical-align:middle;margin-left:6px;padding:0 5px;',
      'border-radius:4px;background:rgba(9,105,218,.12);color:#0969da;font-size:10px;line-height:16px}'
    ].join('');
    (document.head || document.documentElement).appendChild(st);
  }
  injectStyle();

  let docMap = new Map(); // sessionId -> docTitle
  let refreshTimer = 0;

  async function refreshMap() {
    try {
      const list = await API.agentSessionsList();
      const m = new Map();
      if (Array.isArray(list)) {
        for (const s of list) {
          if (s && s.docKey && s.docTitle) m.set(s.id, s.docTitle);
        }
      }
      docMap = m;
      decorate();
    } catch (_) { /* 单次失败不影响后续 */ }
  }

  function decorate() {
    if (!docMap.size) return;
    const items = document.querySelectorAll('.ag-history-item[data-id]');
    for (const item of items) {
      const id = item.getAttribute('data-id');
      const title = docMap.get(id);
      if (!title) continue;
      if (item.querySelector('.mb-doc-badge')) continue;
      const meta = item.querySelector('.ag-history-item-meta') || item.querySelector('.ag-history-main');
      if (!meta) continue;
      const badge = document.createElement('span');
      badge.className = 'mb-doc-badge';
      badge.textContent = '📖 ' + title;
      badge.title = '本文档的专属笔记会话';
      meta.appendChild(badge);
    }
  }

  // agent-panel 每次 renderSessions 都会清空重建列表，用 MutationObserver 兜住。
  try {
    const mo = new MutationObserver(() => {
      decorate();
      // 列表结构变化时节流刷新映射（新建会话后归属会变化）
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refreshMap, 400);
    });
    const target = document.querySelector('.ag-history-list') || document.body;
    mo.observe(target, { childList: true, subtree: true });
  } catch (_) { /* ignore */ }

  refreshMap();

  window.mbSessionDocUI = {
    refresh: refreshMap,
    getMap: () => new Map(docMap)
  };
})();
