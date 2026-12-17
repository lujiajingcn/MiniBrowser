'use strict';

/**
 * 执行产物面板（宿主渲染进程，独立注入，不改 agent-panel.js / styles.css）。
 *
 * 在窗口最右侧停靠一栏产物面板：对话窗口与网页区保持可见，列表按会话分组，
 * 点击文件查看文本预览，并可交给系统程序打开或在文件管理器中定位。入口按钮放进智能体工具栏。
 */

(function () {
  if (window.__mbAgentArtifactsUI) return;
  window.__mbAgentArtifactsUI = true;

  const API = window.electronAPI;
  if (!API || !API.agentArtifactsList) return;

  const STYLE_ID = 'mb-artifact-style';
  const DRAWER_ID = 'mb-artifact-drawer';
  const BUTTON_ID = 'mb-artifact-toggle';
  let items = [];
  let current = null;

  function h(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      // 产物面板停靠在窗口最右侧，作为 body 的 flex 子项：左侧对话窗口和中间网页区保持可见，
      // 面板只挤压网页区宽度，不再用 absolute 覆盖整个侧边栏。
      '#' + DRAWER_ID + '{flex:0 1 clamp(300px,26vw,380px);width:clamp(300px,26vw,380px);',
      'height:100%;display:flex;flex-direction:column;min-width:0;',
      'background:var(--sidebar-bg);color:var(--fg-app);',
      'border-left:1px solid var(--surface-border)}',
      '#' + DRAWER_ID + '.hidden{display:none}',
      '#mb-artifact-head{display:flex;align-items:center;gap:4px;flex:0 0 auto;height:38px;padding:0 6px 0 8px;',
      'border-bottom:1px solid var(--surface-border);user-select:none}',
      '#mb-artifact-title{font-size:13px;font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mb-artifact-icon{border:0;background:transparent;color:var(--fg-app);width:26px;height:26px;',
      'border-radius:5px;cursor:pointer;font-size:15px;line-height:26px;text-align:center;padding:0}',
      '.mb-artifact-icon:hover{background:var(--hover-bg)}',
      '.mb-artifact-icon:disabled{opacity:.45;cursor:default}',
      '#mb-artifact-list,#mb-artifact-detail{flex:1;min-height:0;overflow:auto;padding:8px;box-sizing:border-box}',
      '#mb-artifact-detail.hidden{display:none}',
      '#mb-artifact-detail{display:flex;flex-direction:column;gap:8px}',
      '#mb-artifact-empty{padding:18px 8px;text-align:center;color:var(--fg-muted);font-size:12px;line-height:1.6}',
      '.mb-artifact-group{margin:6px 2px 4px;font-size:11px;color:var(--fg-muted);',
      'font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mb-artifact-item{display:block;width:100%;text-align:left;border:1px solid transparent;',
      'background:transparent;color:var(--fg-app);border-radius:6px;padding:7px 8px;cursor:pointer}',
      '.mb-artifact-item:hover{background:var(--hover-bg);border-color:var(--surface-border)}',
      '.mb-artifact-name{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mb-artifact-meta{font-size:11px;color:var(--fg-muted);margin-top:2px;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mb-artifact-detail-name{font-size:13px;font-weight:600;word-break:break-all}',
      '#mb-artifact-detail-meta{font-size:11px;color:var(--fg-muted);word-break:break-all}',
      '#mb-artifact-content{flex:1;min-height:120px;overflow:auto;white-space:pre-wrap;word-break:break-word;',
      'font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,"Microsoft YaHei",monospace;',
      'background:var(--hover-bg);border:1px solid var(--surface-border);border-radius:6px;padding:8px;margin:0}',
      '.mb-artifact-actions{display:flex;gap:6px;flex:0 0 auto}',
      '.mb-artifact-actions button{flex:1;border:1px solid var(--surface-border);background:transparent;',
      'color:var(--fg-app);border-radius:6px;padding:5px 6px;cursor:pointer;font-size:12px}',
      '.mb-artifact-actions button:hover{background:var(--hover-bg)}'
    ].join('\n');
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function ensureDrawer() {
    let drawer = document.getElementById(DRAWER_ID);
    if (drawer) return drawer;
    injectStyle();
    // 挂到 body 末尾：排在 app-main 之后，自然成为窗口最右侧的一栏；
    // 不依赖 #sidebar 存在，收窄窗口时随 flex 一起收缩。
    if (!document.body) return null;

    drawer = h('aside', 'hidden');
    drawer.id = DRAWER_ID;
    drawer.setAttribute('aria-label', '执行产物');

    const head = h('div');
    head.id = 'mb-artifact-head';
    const back = h('button', 'mb-artifact-icon', '←');
    back.id = 'mb-artifact-back';
    back.title = '返回产物列表';
    back.className = 'mb-artifact-icon hidden';
    const title = h('span', '', '执行产物');
    title.id = 'mb-artifact-title';
    const refresh = h('button', 'mb-artifact-icon', '↻');
    refresh.id = 'mb-artifact-refresh';
    refresh.title = '刷新产物列表';
    const close = h('button', 'mb-artifact-icon', '×');
    close.id = 'mb-artifact-close';
    close.title = '关闭产物面板';
    head.append(back, title, refresh, close);

    const list = h('div');
    list.id = 'mb-artifact-list';
    const detail = h('div', 'hidden');
    detail.id = 'mb-artifact-detail';
    const detailName = h('div', '', '');
    detailName.id = 'mb-artifact-detail-name';
    const detailMeta = h('div', '', '');
    detailMeta.id = 'mb-artifact-detail-meta';
    const content = h('pre', '', '');
    content.id = 'mb-artifact-content';
    const actions = h('div', 'mb-artifact-actions');
    for (const [act, label] of [['open', '打开'], ['reveal', '定位文件']]) {
      const b = h('button', '', label);
      b.type = 'button';
      b.dataset.act = act;
      actions.appendChild(b);
    }
    detail.append(detailName, detailMeta, content, actions);

    drawer.append(head, list, detail);
    document.body.appendChild(drawer);

    close.addEventListener('click', closeDrawer);
    refresh.addEventListener('click', () => { loadList().catch(() => {}); });
    back.addEventListener('click', showList);
    list.addEventListener('click', onListClick);
    actions.addEventListener('click', onActionClick);
    return drawer;
  }

  function ensureButton() {
    const toolbar = document.querySelector('.ag-toolbar');
    if (!toolbar || document.getElementById(BUTTON_ID)) return;
    const btn = h('button', 'ag-btn');
    btn.id = BUTTON_ID;
    btn.type = 'button';
    btn.title = '执行产物';
    btn.setAttribute('aria-label', '执行产物');
    btn.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false">' +
      '<use href="#i-artifacts"></use></svg>';
    btn.addEventListener('click', openDrawer);
    toolbar.appendChild(btn);
  }

  function el(id) { return document.getElementById(id); }

  function showList() {
    const list = el('mb-artifact-list');
    const detail = el('mb-artifact-detail');
    const back = el('mb-artifact-back');
    if (list) list.classList.remove('hidden');
    if (detail) detail.classList.add('hidden');
    if (back) back.classList.add('hidden');
    const title = el('mb-artifact-title');
    if (title) title.textContent = '执行产物';
    current = null;
  }

  function openDrawer() {
    injectStyle();
    ensureButton();
    const drawer = ensureDrawer();
    if (!drawer) return;
    drawer.classList.remove('hidden');
    showList();
    loadList().catch(() => {});
  }

  function closeDrawer() {
    const drawer = el(DRAWER_ID);
    if (drawer) drawer.classList.add('hidden');
  }

  function fmtSize(n) {
    const v = Math.max(0, Number(n) || 0);
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    return (v / 1024 / 1024).toFixed(1) + ' MB';
  }

  function renderList() {
    const list = el('mb-artifact-list');
    if (!list) return;
    list.textContent = '';
    if (!items.length) {
      list.appendChild(h('div', '', '暂无执行产物'));
      const tip = h('div', '', '任务中调用 write_file 等工具生成的文件会显示在这里。');
      tip.id = 'mb-artifact-empty';
      list.appendChild(tip);
      return;
    }
    let lastSession = '';
    for (const item of items) {
      if (item.sessionTitle && item.sessionTitle !== lastSession) {
        lastSession = item.sessionTitle;
        list.appendChild(h('div', 'mb-artifact-group', lastSession));
      }
      const btn = h('button', 'mb-artifact-item');
      btn.type = 'button';
      btn.dataset.path = item.path || '';
      const name = h('div', 'mb-artifact-name', item.name || item.displayPath || '未命名产物');
      const meta = h('div', 'mb-artifact-meta',
        (item.tool || 'tool') + ' · ' + fmtSize(item.size) + ' · ' + fmtTime(item.at || item.mtime));
      const pathLine = h('div', 'mb-artifact-meta', item.displayPath || '');
      btn.append(name, meta, pathLine);
      list.appendChild(btn);
    }
  }

  function fmtTime(ts) {
    const t = Number(ts) || 0;
    if (!t) return '';
    const d = new Date(t);
    const pad = (v) => String(v).padStart(2, '0');
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  async function loadList() {
    const list = el('mb-artifact-list');
    if (list) {
      list.textContent = '';
      list.appendChild(h('div', '', '正在扫描执行产物…'));
    }
    const r = await API.agentArtifactsList();
    items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    renderList();
    return items;
  }

  function showDetail(r) {
    const list = el('mb-artifact-list');
    const detail = el('mb-artifact-detail');
    const back = el('mb-artifact-back');
    const title = el('mb-artifact-title');
    const content = el('mb-artifact-content');
    if (list) list.classList.add('hidden');
    if (detail) detail.classList.remove('hidden');
    if (back) back.classList.remove('hidden');
    if (title) title.textContent = '产物详情';
    if (!content) return;
    if (!r || !r.ok) {
      content.textContent = (r && r.error) || '读取失败';
      return;
    }
    content.textContent = r.binary
      ? '二进制文件，无法在侧边栏预览。可点击底部「打开」交给系统程序查看。'
      : (r.text || '') + (r.truncated ? '\n\n… 内容过长，仅显示前 ' + (r.text || '').length + ' 字。' : '');
  }

  function onListClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('.mb-artifact-item') : null;
    if (!btn) return;
    const p = btn.getAttribute('data-path');
    current = items.find((x) => x.path === p) || null;
    const detail = el('mb-artifact-detail');
    const name = el('mb-artifact-detail-name');
    const meta = el('mb-artifact-detail-meta');
    if (detail) detail.classList.remove('hidden');
    if (name) name.textContent = (current && current.name) || '产物详情';
    if (meta) meta.textContent = current
      ? (current.sessionTitle + ' · ' + current.tool + ' · ' + fmtSize(current.size))
      : '';
    const content = el('mb-artifact-content');
    if (content) content.textContent = '正在读取…';
    Promise.resolve(API.agentArtifactsRead({ path: p }))
      .then(showDetail)
      .catch((err) => showDetail({ ok: false, error: String(err && err.message || err) }));
  }

  async function onActionClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-act]') : null;
    if (!btn || !current) return;
    const act = btn.getAttribute('data-act');
    const call = act === 'open' ? API.agentArtifactsOpen : API.agentArtifactsReveal;
    if (!call) return;
    try {
      const r = await call({ path: current.path });
      if (r && r.ok) return;
      const content = el('mb-artifact-content');
      if (content && r && r.error) content.textContent = r.error;
    } catch (err) {
      const content = el('mb-artifact-content');
      if (content) content.textContent = String(err && err.message || err);
    }
  }

  function boot() {
    injectStyle();
    ensureButton();
    const drawer = ensureDrawer();
    if (drawer) drawer.classList.add('hidden');
  }

  boot();

  try {
    const mo = new MutationObserver(() => { ensureButton(); });
    mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
  } catch (_) { /* ignore */ }

  window.mbAgentArtifactsUI = {
    open: openDrawer,
    close: closeDrawer,
    refresh: loadList,
    getItems: () => items.slice(),
    isOpen: () => {
      const d = el(DRAWER_ID);
      return !!d && !d.classList.contains('hidden');
    }
  };
})();
