'use strict';

/**
 * 单词本 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 职责：
 *  - 在工具栏注入「单词本」入口按钮，弹出面板列出收藏的单词
 *  - 展示单词、音标、释义，以及收藏时记录的来源文档 / 位置（标题 / 页码 / 字符偏移 / 上下文）
 *  - 支持关键词过滤、删除单条、在文件管理器中打开 WordBook 目录
 *  - 「定位」：把单词在原文中的位置回传给当前文档的 guest（mb-wordbook-jump），
 *    滚动并短暂高亮；若来源文档尚未打开，尝试在应用内新标签打开后再定位
 *
 * 约束（与 annotations-ui / knowledge-base-ui 同一约定）：
 *  - 无 Node 能力，只经 window.electronAPI 访问 IPC
 *  - 样式与 DOM 全内联创建，不改 index.html / styles.css / renderer.js
 *  - 所有来自文档/词库的文本都用 textContent 写入，不拼 innerHTML
 */
(function () {
  if (window.__mbWordbookUI) return;
  window.__mbWordbookUI = true;

  const API = window.electronAPI;
  if (!API || !API.wordbookList) return; // 老环境/诊断窗口没有桥接，静默退出

  const BTN_ID = 'mb-wordbook-btn';
  const PANEL_ID = 'mb-wordbook-panel';
  const STYLE_ID = 'mb-wordbook-ui-style';

  const LD = window.MbLocalDocUI || {
    docKeyOf: (url) => {
      try {
        const u = new URL(String(url || ''));
        u.hash = '';
        return u.href;
      } catch (_) {
        return String(url || '').split('#')[0];
      }
    }
  };

  let items = [];
  let query = '';
  let loadSeq = 0;
  let statusTimer = 0;

  function $(sel) { return document.querySelector(sel); }

  // ---------------- 样式 ----------------
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-wordbook-panel{position:absolute;right:12px;top:120px;width:440px;max-width:calc(100vw - 24px);max-height:72vh;',
      'background:#fff;border:1px solid #d0d7de;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.2);',
      'display:flex;flex-direction:column;overflow:hidden;z-index:19;color:#1f2328;',
      'font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;-webkit-app-region:no-drag}',
      '#mb-wordbook-panel.hidden{display:none}',
      '#mb-wordbook-panel *{box-sizing:border-box}',
      '#mb-wordbook-panel header{display:flex;align-items:center;gap:6px;padding:9px 12px;border-bottom:1px solid #eaeef2;font-weight:600;flex-shrink:0}',
      '#mb-wordbook-panel header .wb-title{flex:1;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mb-wordbook-panel header button{border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:5px;padding:3px 8px;cursor:pointer;font-size:12px;font-weight:400;white-space:nowrap}',
      '#mb-wordbook-panel header button:hover{background:#eef1f4}',
      '#mb-wordbook-panel .wb-search{padding:8px 12px;border-bottom:1px solid #eaeef2;flex-shrink:0}',
      '#mb-wordbook-panel .wb-search input{width:100%;border:1px solid #d0d7de;border-radius:6px;padding:5px 8px;font-size:12px;outline:none}',
      '#mb-wordbook-panel .wb-search input:focus{border-color:#0969da;box-shadow:0 0 0 2px rgba(9,105,218,.15)}',
      '#mb-wordbook-panel .wb-stats{padding:4px 12px;color:#57606a;font-size:12px;border-bottom:1px solid #eaeef2;flex-shrink:0}',
      '#mb-wordbook-panel .wb-body{overflow:auto;flex:1;min-height:60px}',
      '#mb-wordbook-panel .wb-empty{padding:22px 14px;color:#57606a;font-size:12px;text-align:center;line-height:1.7}',
      '#mb-wordbook-panel .wb-item{padding:9px 12px;border-bottom:1px solid #eaeef2}',
      '#mb-wordbook-panel .wb-item:last-child{border-bottom:0}',
      '#mb-wordbook-panel .wb-head{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap}',
      '#mb-wordbook-panel .wb-word{font-size:15px;font-weight:650;color:#0969da}',
      '#mb-wordbook-panel .wb-ph{color:#57606a;font-size:12px}',
      '#mb-wordbook-panel .wb-act{margin-left:auto;display:flex;gap:4px}',
      '#mb-wordbook-panel .wb-act button{border:1px solid #d0d7de;background:#f6f8fa;border-radius:5px;padding:2px 7px;cursor:pointer;font-size:11px;color:#24292f}',
      '#mb-wordbook-panel .wb-act button:hover{background:#eaeef2}',
      '#mb-wordbook-panel .wb-act button.wb-del{color:#cf222e}',
      '#mb-wordbook-panel .wb-def{margin-top:3px;color:#24292f;font-size:12px;white-space:pre-wrap;word-break:break-word;max-height:54px;overflow:hidden}',
      '#mb-wordbook-panel .wb-meta{margin-top:4px;color:#57606a;font-size:11px;word-break:break-word}',
      '#mb-wordbook-panel .wb-ctx{margin-top:3px;color:#8c959f;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#mb-wordbook-panel .wb-status{padding:4px 12px;color:#0969da;font-size:12px;min-height:22px;border-top:1px solid #eaeef2;flex-shrink:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
    ].join('');
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  // ---------------- 工具栏入口 ----------------
  function createButton() {
    if (document.getElementById(BTN_ID)) return;
    const anchor = document.getElementById('mb-kb-btn') || document.getElementById('text-clips');
    if (!anchor || !anchor.parentNode) return;
    const btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.type = 'button';
    // 入口收进工具栏「更多工具」菜单（按钮仍在 DOM 中，面板定位只依赖 .toolbar）
    btn.className = 'tb-more-item';
    btn.title = '单词本（收藏的单词与原文位置）';
    btn.setAttribute('aria-label', '单词本');
    // 打开的书 + 书签带：与文字收藏的双页书、知识库的三节点网络区分
    btn.innerHTML =
      '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H10a2 2 0 0 1 2 2v13a2 2 0 0 0-2-2H5.5A1.5 1.5 0 0 1 4 15.5z"/>' +
      '<path d="M20 5.5A1.5 1.5 0 0 0 18.5 4H14a2 2 0 0 0-2 2v13a2 2 0 0 1 2-2h4.5a1.5 1.5 0 0 0 1.5-1.5z"/>' +
      '<path d="M7 8h2.2M7 11h2.2"/>' +
      '</svg>';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePanel();
    });
    anchor.parentNode.insertBefore(btn, anchor.nextSibling);
  }

  // ---------------- 面板 ----------------
  function buildPanel() {
    injectStyle();
    if (document.getElementById(PANEL_ID)) return;
    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'hidden';
    panel.innerHTML = [
      '<header>',
      '<span class="wb-title">单词本</span>',
      '<button type="button" data-act="refresh" title="重新读取单词本">刷新</button>',
      '<button type="button" data-act="dir" title="打开单词本目录">目录</button>',
      '<button type="button" data-act="close" title="关闭">×</button>',
      '</header>',
      '<div class="wb-search"><input type="search" id="mb-wordbook-search" placeholder="过滤单词、释义、来源文档…" autocomplete="off"></div>',
      '<div class="wb-stats" id="mb-wordbook-stats"></div>',
      '<div class="wb-body" id="mb-wordbook-body"></div>',
      '<div class="wb-status" id="mb-wordbook-status"></div>'
    ].join('');
    document.body.appendChild(panel);
    panel.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!btn || !panel.contains(btn)) return;
      const act = btn.getAttribute('data-act') || '';
      if (act === 'close') { hidePanel(); return; }
      if (act === 'refresh') { loadList(); return; }
      if (act === 'dir') { if (API.wordbookReveal) API.wordbookReveal(); return; }
      if (act === 'jump') { jumpToItem(btn.getAttribute('data-id') || ''); return; }
      if (act === 'del') { deleteItem(btn.getAttribute('data-id') || ''); return; }
    });
    const search = panel.querySelector('#mb-wordbook-search');
    search.addEventListener('input', () => {
      query = search.value || '';
      renderList();
    });
  }

  function positionPanel() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const toolbar = document.querySelector('.toolbar');
    let top = 120;
    if (toolbar) {
      try {
        const r = toolbar.getBoundingClientRect();
        if (r.height > 0) top = Math.round(r.bottom + 4);
      } catch (_) { /* ignore */ }
    }
    panel.style.top = top + 'px';
  }

  function showPanel() {
    buildPanel();
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    if (window.mbFloatPanels) window.mbFloatPanels.open(PANEL_ID);
    panel.classList.remove('hidden');
    positionPanel();
    loadList();
    const search = panel.querySelector('#mb-wordbook-search');
    if (search) { try { search.focus(); search.select(); } catch (_) { /* ignore */ } }
  }

  function hidePanel() {
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.classList.add('hidden');
  }

  function togglePanel() {
    const panel = document.getElementById(PANEL_ID);
    if (panel && !panel.classList.contains('hidden')) hidePanel();
    else showPanel();
  }

  function setStatus(msg, sticky) {
    const el = document.getElementById('mb-wordbook-status');
    if (el) el.textContent = String(msg || '');
    clearTimeout(statusTimer);
    if (msg && !sticky) {
      statusTimer = setTimeout(() => {
        const cur = document.getElementById('mb-wordbook-status');
        if (cur) cur.textContent = '';
      }, 3500);
    }
  }

  // ---------------- 数据 ----------------
  async function loadList() {
    const seq = ++loadSeq;
    try {
      const res = await API.wordbookList();
      if (seq !== loadSeq) return;
      if (!res || !res.ok) {
        items = [];
        renderList();
        setStatus('读取单词本失败：' + ((res && res.error) || '未知错误'));
        return;
      }
      items = Array.isArray(res.items) ? res.items : [];
      renderList();
    } catch (e) {
      if (seq !== loadSeq) return;
      items = [];
      renderList();
      setStatus('读取单词本失败：' + ((e && e.message) || String(e)));
    }
  }

  async function deleteItem(id) {
    if (!id) return;
    const it = items.find((x) => x && x.id === id);
    const label = it ? it.word : '';
    let ok = true;
    try { ok = window.confirm('从单词本删除「' + label + '」？'); } catch (_) { ok = true; }
    if (!ok) return;
    try {
      const res = await API.wordbookDelete(id);
      if (res && res.ok) {
        setStatus(res.removed ? '已删除' : '记录不存在');
        loadList();
      } else {
        setStatus('删除失败：' + ((res && res.error) || '未知错误'));
      }
    } catch (e) {
      setStatus('删除失败：' + ((e && e.message) || String(e)));
    }
  }

  function formatTime(iso) {
    const d = new Date(String(iso || ''));
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function locationText(it) {
    const a = (it && it.anchor) || {};
    const parts = [];
    if (it && it.docTitle) parts.push(it.docTitle);
    if (a.heading) parts.push('§ ' + a.heading);
    if (Number(a.page) > 0) parts.push('第 ' + Number(a.page) + ' 页');
    if (Number.isFinite(a.start) || Number.isFinite(a.end)) {
      parts.push('字符 ' + (Number(a.start) || 0) + '-' + (Number(a.end) || 0));
    }
    const t = formatTime(it && it.createdAt);
    if (t) parts.push(t);
    return parts.join(' · ');
  }

  function contextText(it) {
    const a = (it && it.anchor) || {};
    const pre = String(a.prefix || '');
    const suf = String(a.suffix || '');
    if (!pre && !suf) return '';
    return '…' + pre.slice(-40) + '【' + (it.word || '') + '】' + suf.slice(0, 40) + '…';
  }

  function renderList() {
    const bodyEl = document.getElementById('mb-wordbook-body');
    const statsEl = document.getElementById('mb-wordbook-stats');
    if (!bodyEl) return;
    const q = String(query || '').trim().toLowerCase();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const list = terms.length
      ? items.filter((it) => {
        const hay = [
          it.word, it.phonetic, it.translation, it.docTitle,
          it.anchor && it.anchor.heading, it.anchor && it.anchor.prefix,
          it.anchor && it.anchor.suffix
        ].join(' ').toLowerCase();
        return terms.every((t) => hay.indexOf(t) >= 0);
      })
      : items;
    if (statsEl) {
      statsEl.textContent = terms.length
        ? ('匹配 ' + list.length + ' / 共 ' + items.length + ' 个单词')
        : ('共 ' + items.length + ' 个单词');
    }
    bodyEl.textContent = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'wb-empty';
      empty.textContent = items.length
        ? '没有匹配的单词。'
        : '单词本还是空的。\n在本地文档里打开点读或划词查词卡片，点击「收藏单词」即可收藏并记录原文位置。';
      bodyEl.appendChild(empty);
      return;
    }
    for (const it of list) {
      const row = document.createElement('div');
      row.className = 'wb-item';
      const head = document.createElement('div');
      head.className = 'wb-head';
      const word = document.createElement('span');
      word.className = 'wb-word';
      word.textContent = it.word || '';
      head.appendChild(word);
      if (it.phonetic) {
        const ph = document.createElement('span');
        ph.className = 'wb-ph';
        ph.textContent = '/' + it.phonetic + '/';
        head.appendChild(ph);
      }
      const act = document.createElement('span');
      act.className = 'wb-act';
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.setAttribute('data-act', 'jump');
      jump.setAttribute('data-id', it.id || '');
      jump.textContent = '定位';
      jump.title = '跳转到单词在原文中的位置';
      act.appendChild(jump);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'wb-del';
      del.setAttribute('data-act', 'del');
      del.setAttribute('data-id', it.id || '');
      del.textContent = '删除';
      act.appendChild(del);
      head.appendChild(act);
      row.appendChild(head);

      if (it.translation) {
        const def = document.createElement('div');
        def.className = 'wb-def';
        def.textContent = it.translation;
        row.appendChild(def);
      }
      const meta = document.createElement('div');
      meta.className = 'wb-meta';
      meta.textContent = locationText(it);
      row.appendChild(meta);
      const ctx = contextText(it);
      if (ctx) {
        const ctxEl = document.createElement('div');
        ctxEl.className = 'wb-ctx';
        ctxEl.textContent = ctx;
        ctxEl.title = ctx;
        row.appendChild(ctxEl);
      }
      bodyEl.appendChild(row);
    }
  }

  // ---------------- 定位 ----------------
  function docKeyOfWebview(wv) {
    let url = '';
    try { url = String(wv.getURL() || ''); } catch (_) { return ''; }
    try {
      if (LD && typeof LD.docKeyOf === 'function') return String(LD.docKeyOf(url) || '');
    } catch (_) { /* ignore */ }
    return String(url || '').split('#')[0];
  }

  function findWebviewByDocKey(docKey) {
    if (!docKey) return null;
    const all = document.querySelectorAll('webview');
    for (const wv of all) {
      if (!wv || wv.tagName !== 'WEBVIEW') continue;
      try {
        if (wv.classList && wv.classList.contains('agent-hidden-webview')) continue;
      } catch (_) { /* ignore */ }
      if (docKeyOfWebview(wv) === docKey) return wv;
    }
    return null;
  }

  function sendJump(wv, it) {
    if (!wv || !it) return false;
    try {
      wv.send('mb-wordbook-jump', {
        id: it.id || '',
        word: it.word || '',
        anchor: it.anchor || null
      });
      return true;
    } catch (_) { return false; }
  }

  function jumpToItem(id) {
    const it = items.find((x) => x && x.id === id);
    if (!it) return;
    const key = String(it.docKey || '');
    if (!key) {
      setStatus('这条收藏没有记录来源位置');
      return;
    }
    const wv = findWebviewByDocKey(key);
    if (wv) {
      if (sendJump(wv, it)) setStatus('已定位到原文位置');
      else setStatus('当前文档不支持定位');
      return;
    }
    // 来源文档未打开：尝试在应用内新标签打开，等 webview 出现后自动定位
    const host = window.mbAgentHost;
    if (host && typeof host.openTab === 'function' && /^(https?:|file:|mb-view:\/\/pdf\/)/i.test(key)) {
      let opened = null;
      try { opened = host.openTab(key); } catch (_) { opened = null; }
      if (opened) {
        setStatus('正在打开来源文档并定位…', true);
        const deadline = Date.now() + 12000;
        let sent = false;
        const timer = setInterval(() => {
          const w = findWebviewByDocKey(key);
          if (w && !sent) {
            sent = true;
            clearInterval(timer);
            // 等文档加载完成再发跳转，避免文本层还没建好
            const doSend = () => {
              if (sendJump(w, it)) setStatus('已定位到原文位置');
              else setStatus('打开成功，但定位失败');
            };
            try {
              w.addEventListener('did-finish-load', () => setTimeout(doSend, 500), { once: true });
            } catch (_) { /* ignore */ }
            setTimeout(doSend, 1800);
          } else if (Date.now() > deadline) {
            clearInterval(timer);
            setStatus('文档已打开，请待加载完成后再次点击「定位」');
          }
        }, 400);
        return;
      }
    }
    setStatus('请先在应用内打开来源文档，再点击「定位」');
  }

  // ---------------- 启动 ----------------
  injectStyle();
  createButton();
  // 工具栏由 renderer 启动时构建，可能晚于本脚本注入
  try {
    const mo = new MutationObserver(() => createButton());
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (_) { /* ignore */ }

  // 面板的互斥、外部点击关闭、Esc 关闭统一交给 float-panels.js 调度
  if (window.mbFloatPanels) {
    window.mbFloatPanels.register(PANEL_ID, {
      close: hidePanel,
      getPanel: () => document.getElementById(PANEL_ID),
      getTriggers: () => {
        const btn = document.getElementById(BTN_ID);
        return btn ? [btn] : [];
      }
    });
  }

  // guest 定位回执：失败时给出提示
  function onGuestMessage(wv, e) {
    if (!e || e.channel !== 'mb-wordbook-jumped') return;
    const p = (e.args && e.args[0]) || {};
    if (!p.ok) setStatus('定位失败：文档可能已改动，已尝试近似位置');
  }
  const boundWvs = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
  function bindAll() {
    const all = document.querySelectorAll('webview');
    for (const wv of all) {
      if (!wv || wv.tagName !== 'WEBVIEW') continue;
      if (boundWvs && boundWvs.has(wv)) continue;
      if (boundWvs) boundWvs.add(wv);
      try { wv.addEventListener('ipc-message', (e) => onGuestMessage(wv, e)); } catch (_) { /* ignore */ }
    }
  }
  bindAll();
  try {
    const mo = new MutationObserver(bindAll);
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (_) { /* ignore */ }

  window.mbWordbookUI = {
    show: showPanel,
    hide: hidePanel,
    toggle: togglePanel,
    refresh: loadList,
    getItems: () => items.slice()
  };
})();
