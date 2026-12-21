'use strict';

/**
 * 执行产物面板（宿主渲染进程，独立注入，不改 agent-panel.js / styles.css）。
 *
 * 产物详情栏嵌在智能体侧边栏里（对话界面右侧的第二列）：
 * 打开时对话仍然可见，侧边栏不够宽会自动加宽，关闭后恢复原宽度。
 * 列表按会话分组，点击文件查看文本预览，并可交给系统程序打开或在文件管理器中定位。
 * 入口有两处：智能体工具栏按钮，以及对话里生成的产物文件名（showArtifact）。
 */

(function () {
  if (window.__mbAgentArtifactsUI) return;
  window.__mbAgentArtifactsUI = true;

  const API = window.electronAPI;
  if (!API || !API.agentArtifactsList) return;

  const STYLE_ID = 'mb-artifact-style';
  const DRAWER_ID = 'mb-artifact-drawer';
  const BUTTON_ID = 'mb-artifact-toggle';
  // 面板默认宽度 / 可拖范围 + 对话最小宽度：侧边栏不够宽时按需要自动加宽。
  const PANEL_DEFAULT_W = 320;
  const PANEL_MIN_W = 240;
  const PANEL_MAX_W = 560;
  const CHAT_MIN_W = 280;
  const PANEL_WIDTH_KEY = 'mb_artifact_width';
  // 详情模式下：上方列表 / 下方详情的高度分配。
  const LIST_DEFAULT_H = 160;
  const LIST_MIN_H = 80;
  const DETAIL_MIN_H = 120;
  const LIST_HEIGHT_KEY = 'mb_artifact_list_h';
  let listH = LIST_DEFAULT_H;
  try {
    const saved = parseInt(localStorage.getItem(LIST_HEIGHT_KEY), 10);
    if (Number.isFinite(saved)) listH = Math.max(LIST_MIN_H, saved);
  } catch (_) { /* 隐私模式下 localStorage 不可用，用默认值 */ }
  let panelW = PANEL_DEFAULT_W;
  try {
    const saved = parseInt(localStorage.getItem(PANEL_WIDTH_KEY), 10);
    if (Number.isFinite(saved)) {
      panelW = Math.max(PANEL_MIN_W, Math.min(PANEL_MAX_W, saved));
    }
  } catch (_) { /* 隐私模式下 localStorage 不可用，用默认值 */ }
  let items = [];
  let current = null;
  // 为面板临时加宽侧边栏时记录原宽度；关闭时仅在用户没手动改过宽度的情况下恢复。
  let autoWidth = 0;
  let prevWidth = 0;
  // 分割线拖动状态
  let splitDragging = false;
  let splitStartX = 0;
  let splitStartW = 0;
  // 列表 / 详情横向分割线的拖动状态
  let vSplitDragging = false;
  let vSplitStartY = 0;
  let vSplitStartH = 0;

  function h(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      // 产物详情栏是侧边栏内部的第二列（对话在左、详情在右）：
      // 不再覆盖对话，也不再是窗口级的独立面板。宽度由分割线拖动、存在 CSS 变量里。
      '#' + DRAWER_ID + '{position:relative;flex:0 0 var(--mb-artifact-width,' + PANEL_DEFAULT_W + 'px);',
      'width:var(--mb-artifact-width,' + PANEL_DEFAULT_W + 'px);',
      'height:100%;display:flex;flex-direction:column;min-width:0;min-height:0;',
      'background:var(--sidebar-bg);color:var(--fg-app);',
      'border-left:1px solid var(--surface-border)}',
      // 对话与产物栏之间的分割线：样式与交互对齐「智能体 / 浏览器」之间的侧边栏手柄
      '.mb-artifact-resizer{position:absolute;left:-4px;top:0;bottom:0;width:8px;z-index:3;',
      'cursor:col-resize;display:flex;align-items:center;justify-content:center;',
      '-webkit-app-region:no-drag;background:transparent}',
      '.mb-artifact-resizer:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}',
      '.mb-artifact-resizer-grip{width:10px;height:44px;border-radius:4px;',
      'background:var(--surface-bg);border:1px solid var(--surface-border);',
      'display:flex;align-items:center;justify-content:center;color:var(--fg-secondary);',
      'opacity:.55;transition:opacity .12s ease;pointer-events:none}',
      '.mb-artifact-resizer:hover .mb-artifact-resizer-grip,',
      '.mb-artifact-resizer.dragging .mb-artifact-resizer-grip{opacity:1}',
      '.mb-artifact-resizer-grip .icon{width:12px;height:12px;display:block;',
      'fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}',
      // 图片产物（应用窗口截图）内嵌显示：宽度自适应详情栏，不撑破布局。',
      '.mb-artifact-image{max-width:100%;height:auto;display:block;border-radius:6px;',
      'border:1px solid var(--surface-border);background:#fff}',
      // 「列表 / 详情」之间的横向分割线：始终存在，同一套手柄，图标转 90°。
      '#mb-artifact-vsplitter{flex:0 0 auto;height:9px;display:flex;',
      'align-items:center;justify-content:center;cursor:row-resize;-webkit-app-region:no-drag}',
      '#mb-artifact-vsplitter:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}',
      '#mb-artifact-vsplitter .mb-artifact-resizer-grip{width:44px;height:10px}',
      '#mb-artifact-vsplitter .mb-artifact-resizer-grip .icon{transform:rotate(90deg)}',
      '#mb-artifact-vsplitter:hover .mb-artifact-resizer-grip,',
      '#mb-artifact-vsplitter.dragging .mb-artifact-resizer-grip{opacity:1}',
      // 只有「列表 + 详情」这一种状态：列表固定高度（可拖），详情吃掉剩余高度。
      '#' + DRAWER_ID + ' #mb-artifact-list{flex:0 0 var(--mb-artifact-list-h,' + LIST_DEFAULT_H + 'px)}',
      // 拖到网页区域时也要能持续收到鼠标事件（复用侧边栏拖拽遮罩）
      'body.mb-artifact-resizing .sidebar-drag-shield{display:block;cursor:col-resize}',
      'body.mb-artifact-resizing-v .sidebar-drag-shield{display:block;cursor:row-resize}',
      '#' + DRAWER_ID + '.hidden{display:none}',
      '#mb-artifact-head{display:flex;align-items:center;gap:4px;flex:0 0 auto;height:38px;padding:0 6px 0 8px;',
      'border-bottom:1px solid var(--surface-border);user-select:none}',
      '#mb-artifact-title{font-size:13px;font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mb-artifact-icon{border:0;background:transparent;color:var(--fg-app);width:26px;height:26px;',
      'border-radius:5px;cursor:pointer;font-size:15px;line-height:26px;text-align:center;padding:0}',
      '.mb-artifact-icon:hover{background:var(--hover-bg)}',
      '.mb-artifact-icon:disabled{opacity:.45;cursor:default}',
      // 工具栏入口按钮的「已打开」状态
      '#' + BUTTON_ID + '[aria-pressed="true"]{background:var(--hover-bg-strong);color:var(--accent)}',
      '#mb-artifact-list,#mb-artifact-detail{flex:1;min-height:0;overflow:auto;padding:8px;box-sizing:border-box}',
      '#mb-artifact-detail{display:flex;flex-direction:column;gap:8px}',
      '#mb-artifact-empty{padding:18px 8px;text-align:center;color:var(--fg-muted);font-size:12px;line-height:1.6}',
      '.mb-artifact-group{margin:6px 2px 4px;font-size:11px;color:var(--fg-muted);',
      'font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mb-artifact-item{display:block;width:100%;text-align:left;border:1px solid transparent;',
      'background:transparent;color:var(--fg-app);border-radius:6px;padding:7px 8px;cursor:pointer}',
      '.mb-artifact-item:hover{background:var(--hover-bg);border-color:var(--surface-border)}',
      '.mb-artifact-item.active{background:var(--hover-bg);border-color:var(--accent)}',
      '.mb-artifact-name{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mb-artifact-meta{font-size:11px;color:var(--fg-muted);margin-top:2px;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mb-artifact-detail-name{font-size:13px;font-weight:600;word-break:break-all}',
      '#mb-artifact-detail-meta{font-size:11px;color:var(--fg-muted);word-break:break-all}',
      '#mb-artifact-content{flex:1;min-height:120px;overflow:auto;white-space:pre-wrap;word-break:break-word;',
      'font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,"Microsoft YaHei",monospace;',
      'background:var(--hover-bg);border:1px solid var(--surface-border);border-radius:6px;padding:8px;margin:0}',
      '#mb-artifact-content.placeholder{background:transparent;border-style:dashed;color:var(--fg-muted);',
      'font-size:12px;line-height:1.6;display:flex;align-items:center;justify-content:center;text-align:center}',
      '.mb-artifact-actions{display:flex;gap:6px;flex:0 0 auto}',
      '.mb-artifact-actions button{flex:1;border:1px solid var(--surface-border);background:transparent;',
      'color:var(--fg-app);border-radius:6px;padding:5px 6px;cursor:pointer;font-size:12px}',
      '.mb-artifact-actions button:hover{background:var(--hover-bg)}',
      '.mb-artifact-actions button:disabled{opacity:.45;cursor:default;background:transparent}',
      // 打开面板时侧边栏要一次性让到足够宽：关掉这段过渡，避免动画过程中
      // 对话栏先被压扁再弹开。关闭时仍按侧边栏原有过渡平滑收回。
      'body.sidebar-no-anim .sidebar,body.sidebar-no-anim .sidebar-resizer{transition:none}'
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
    // 挂在侧边栏的列容器里（对话右侧）。诊断宿主没有这层容器时回退到 #sidebar / body。
    const host = document.getElementById('sidebar-columns')
      || document.getElementById('sidebar') || document.body;
    if (!host) return null;

    drawer = h('aside', 'hidden');
    drawer.id = DRAWER_ID;
    drawer.setAttribute('aria-label', '执行产物');

    const head = h('div');
    head.id = 'mb-artifact-head';
    const title = h('span', '', '产物详情');
    title.id = 'mb-artifact-title';
    const refresh = h('button', 'mb-artifact-icon', '↻');
    refresh.id = 'mb-artifact-refresh';
    refresh.title = '刷新产物列表';
    const close = h('button', 'mb-artifact-icon', '×');
    close.id = 'mb-artifact-close';
    close.title = '关闭产物面板';
    head.append(title, refresh, close);

    const list = h('div');
    list.id = 'mb-artifact-list';
    const detail = h('div');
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

    // 左边缘的分割线：外观与「智能体 / 浏览器」之间的侧边栏手柄一致，
    // 拖动调整对话 / 产物栏宽度，双击恢复默认宽度。
    const splitter = h('div', 'mb-artifact-resizer');
    splitter.title = '拖动调整对话与产物栏宽度（双击恢复默认）';
    splitter.setAttribute('role', 'separator');
    splitter.setAttribute('aria-orientation', 'vertical');
    splitter.setAttribute('aria-label', '调整对话与产物栏宽度');
    splitter.setAttribute('aria-valuemin', String(PANEL_MIN_W));
    splitter.setAttribute('aria-valuemax', String(PANEL_MAX_W));
    splitter.setAttribute('aria-valuenow', String(panelW));
    splitter.tabIndex = 0;
    const grip = h('span', 'mb-artifact-resizer-grip');
    grip.setAttribute('aria-hidden', 'true');
    grip.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false">' +
      '<use href="#i-sidebar-resize"></use></svg>';
    splitter.appendChild(grip);
    splitter.addEventListener('mousedown', onSplitterDown);
    splitter.addEventListener('dblclick', () => applyPanelWidth(PANEL_DEFAULT_W, true));
    splitter.addEventListener('keydown', onSplitterKey);

    // 详情模式下，列表与详情之间的横向分割线（同一套手柄样式，图标旋转 90°）。
    const vsplitter = h('div');
    vsplitter.id = 'mb-artifact-vsplitter';
    vsplitter.title = '拖动调整产物列表与详情高度（双击恢复默认）';
    vsplitter.setAttribute('role', 'separator');
    vsplitter.setAttribute('aria-orientation', 'horizontal');
    vsplitter.setAttribute('aria-label', '调整产物列表与详情高度');
    vsplitter.setAttribute('aria-valuemin', String(LIST_MIN_H));
    vsplitter.setAttribute('aria-valuenow', String(listH));
    vsplitter.tabIndex = 0;
    const vgrip = h('span', 'mb-artifact-resizer-grip');
    vgrip.setAttribute('aria-hidden', 'true');
    vgrip.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false">' +
      '<use href="#i-sidebar-resize"></use></svg>';
    vsplitter.appendChild(vgrip);
    vsplitter.addEventListener('mousedown', onVSplitterDown);
    vsplitter.addEventListener('dblclick', () => applyListHeight(LIST_DEFAULT_H, true));
    vsplitter.addEventListener('keydown', onVSplitterKey);

    drawer.append(splitter, head, list, vsplitter, detail);
    host.appendChild(drawer);
    drawer.style.setProperty('--mb-artifact-width', clampPanelWidth(panelW) + 'px');
    drawer.style.setProperty('--mb-artifact-list-h', clampListHeight(listH) + 'px');

    close.addEventListener('click', closeDrawer);
    refresh.addEventListener('click', () => { loadList().catch(() => {}); });
    list.addEventListener('click', onListClick);
    actions.addEventListener('click', onActionClick);
    window.addEventListener('mousemove', onSplitterMove);
    window.addEventListener('mousemove', onVSplitterMove);
    window.addEventListener('mouseup', onSplitterUp);
    window.addEventListener('mouseup', onVSplitterUp);
    // 拖拽收尾兜底：分割线拖动期间用全窗透明遮罩 #sidebar-drag-shield 接住鼠标事件
    // （body.mb-artifact-resizing / -v）。若松开鼠标时指针已移出窗口或窗口失焦，
    // mouseup 会丢失，body 上的类名永久残留 → 遮罩盖住整个窗口（含智能体对话输入框），
    // 表现为「点不进、输不了」。与侧边栏调宽手柄一致，补 blur / mouseleave / 遮罩自身
    // mouseup / 页面隐藏 兜底。
    const endSplitDrags = () => { onSplitterUp(); onVSplitterUp(); };
    window.addEventListener('blur', endSplitDrags);
    window.addEventListener('mouseleave', endSplitDrags);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) endSplitDrags();
    });
    const shield = document.getElementById('sidebar-drag-shield');
    if (shield) shield.addEventListener('mouseup', endSplitDrags);
    window.addEventListener('resize', () => {
      const d = el(DRAWER_ID);
      if (!d || d.classList.contains('hidden')) return;
      applyPanelWidth(panelW, false);
      applyListHeight(listH, false);
    });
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
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = '<svg class="icon" aria-hidden="true" focusable="false">' +
      '<use href="#i-artifacts"></use></svg>';
    // 同一个入口开 / 关：面板已打开时再点就收起，不用非得去点右上角的 ×。
    btn.addEventListener('click', () => {
      if (isDrawerOpen()) closeDrawer();
      else openDrawer();
    });
    toolbar.appendChild(btn);
  }

  function isDrawerOpen() {
    const drawer = el(DRAWER_ID);
    return !!drawer && !drawer.classList.contains('hidden');
  }

  /** 工具栏按钮跟随面板开合状态：aria-pressed + 提示文案。 */
  function syncTogglePressed() {
    const btn = el(BUTTON_ID);
    if (!btn) return;
    const open = isDrawerOpen();
    btn.setAttribute('aria-pressed', open ? 'true' : 'false');
    btn.title = open ? '收起执行产物' : '执行产物';
    btn.setAttribute('aria-label', btn.title);
  }

  function el(id) { return document.getElementById(id); }

  /** 详情区占位：面板只有「列表 + 详情」一种状态，未选中时下方给提示。 */
  function resetDetail() {
    current = null;
    const name = el('mb-artifact-detail-name');
    if (name) name.textContent = '产物详情';
    const meta = el('mb-artifact-detail-meta');
    if (meta) meta.textContent = '';
    const content = el('mb-artifact-content');
    if (content) {
      content.classList.add('placeholder');
      content.textContent = items.length
        ? '在上方列表中选择产物查看详情。'
        : '暂无产物。任务中调用 write_file 等工具生成的文件会显示在这里。';
    }
    const title = el('mb-artifact-title');
    if (title) title.textContent = '产物详情';
    setActionsEnabled(false);
  }

  function setActionsEnabled(on) {
    const drawer = el(DRAWER_ID);
    if (!drawer) return;
    drawer.querySelectorAll('.mb-artifact-actions button').forEach((b) => { b.disabled = !on; });
  }

  // ---------- 侧边栏宽度：打开面板时保证「对话 + 详情」两栏都放得下 ----------
  function sidebarWidth() {
    const api = window.mbSidebar;
    if (api && typeof api.width === 'function') return api.width();
    const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width'));
    return Number.isFinite(v) ? v : 260;
  }

  function applySidebarWidth(w) {
    const api = window.mbSidebar;
    if (api && typeof api.setWidth === 'function') { api.setWidth(w, false); return; }
    document.documentElement.style.setProperty('--sidebar-width', Math.round(w) + 'px');
  }

  // ---------- 分割线：在侧边栏内部调整对话 / 产物栏宽度 ----------
  /** 面板最大宽度受侧边栏当前宽度限制，保证对话至少留 200px 可读宽度。 */
  function clampPanelWidth(w) {
    const maxBySidebar = Math.max(PANEL_MIN_W, sidebarWidth() - 200);
    const max = Math.max(PANEL_MIN_W, Math.min(PANEL_MAX_W, maxBySidebar));
    return Math.max(PANEL_MIN_W, Math.min(max, Math.round(w)));
  }

  function applyPanelWidth(w, persist) {
    panelW = clampPanelWidth(w);
    const drawer = el(DRAWER_ID);
    if (drawer) {
      drawer.style.setProperty('--mb-artifact-width', panelW + 'px');
      const splitter = drawer.querySelector('.mb-artifact-resizer');
      if (splitter) splitter.setAttribute('aria-valuenow', String(panelW));
    }
    if (persist) {
      try { localStorage.setItem(PANEL_WIDTH_KEY, String(panelW)); } catch (_) { /* ignore */ }
    }
  }

  function onSplitterDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    splitDragging = true;
    splitStartX = e.clientX;
    splitStartW = panelW;
    e.currentTarget.classList.add('dragging');
    document.body.classList.add('mb-artifact-resizing');
  }

  function onSplitterMove(e) {
    if (!splitDragging) return;
    e.preventDefault();
    // 分割线往右 → 对话变宽、产物栏变窄
    applyPanelWidth(splitStartW - (e.clientX - splitStartX), false);
  }

  function onSplitterUp() {
    if (!splitDragging) return;
    splitDragging = false;
    document.body.classList.remove('mb-artifact-resizing');
    const splitter = document.querySelector('#' + DRAWER_ID + ' .mb-artifact-resizer');
    if (splitter) splitter.classList.remove('dragging');
    applyPanelWidth(panelW, true);
  }

  function onSplitterKey(e) {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === 'ArrowLeft') { applyPanelWidth(panelW + step, true); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { applyPanelWidth(panelW - step, true); e.preventDefault(); }
    else if (e.key === 'Home' || e.key === 'Enter') { applyPanelWidth(PANEL_DEFAULT_W, true); e.preventDefault(); }
  }

  // ---------- 列表 / 详情之间的横向分割线 ----------
  /** 列表高度上限：面板高度去掉标题栏、分割线和详情最小高度。 */
  function clampListHeight(hd) {
    const drawer = el(DRAWER_ID);
    const total = drawer ? drawer.getBoundingClientRect().height : 0;
    const max = total
      ? Math.max(LIST_MIN_H, total - 38 - 9 - DETAIL_MIN_H)
      : 400;
    return Math.max(LIST_MIN_H, Math.min(Math.round(max), Math.round(hd)));
  }

  function applyListHeight(hd, persist) {
    listH = clampListHeight(hd);
    const drawer = el(DRAWER_ID);
    if (drawer) {
      drawer.style.setProperty('--mb-artifact-list-h', listH + 'px');
      const vs = drawer.querySelector('#mb-artifact-vsplitter');
      if (vs) vs.setAttribute('aria-valuenow', String(listH));
    }
    if (persist) {
      try { localStorage.setItem(LIST_HEIGHT_KEY, String(listH)); } catch (_) { /* ignore */ }
    }
  }

  function onVSplitterDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    vSplitDragging = true;
    vSplitStartY = e.clientY;
    vSplitStartH = listH;
    e.currentTarget.classList.add('dragging');
    document.body.classList.add('mb-artifact-resizing-v');
  }

  function onVSplitterMove(e) {
    if (!vSplitDragging) return;
    e.preventDefault();
    // 分割线往下 → 列表变高、详情变矮
    applyListHeight(vSplitStartH + (e.clientY - vSplitStartY), false);
  }

  function onVSplitterUp() {
    if (!vSplitDragging) return;
    vSplitDragging = false;
    document.body.classList.remove('mb-artifact-resizing-v');
    const vs = document.querySelector('#mb-artifact-vsplitter');
    if (vs) vs.classList.remove('dragging');
    applyListHeight(listH, true);
  }

  function onVSplitterKey(e) {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === 'ArrowUp') { applyListHeight(listH - step, true); e.preventDefault(); }
    else if (e.key === 'ArrowDown') { applyListHeight(listH + step, true); e.preventDefault(); }
    else if (e.key === 'Home' || e.key === 'Enter') { applyListHeight(LIST_DEFAULT_H, true); e.preventDefault(); }
  }

  /** 打开前确保侧边栏展开、宽度至少能同时容纳对话和详情栏。 */
  function ensureSidebarRoom() {
    if (document.body.classList.contains('sidebar-collapsed')) {
      const toggle = document.getElementById('sidebar-toggle');
      if (toggle) toggle.click();
    }
    // 上限与 renderer.js 的 maxSidebarWidth 一致（窗口宽度的 3/4）。
    const need = Math.min(Math.round(window.innerWidth * 0.75), panelW + CHAT_MIN_W);
    const cur = sidebarWidth();
    if (cur >= need) return;
    if (!prevWidth) prevWidth = cur;
    autoWidth = need;
    // 一次性把宽度让到位，避免过渡动画期间对话栏先被压扁再弹开。
    document.body.classList.add('sidebar-no-anim');
    applySidebarWidth(need);
    setTimeout(() => document.body.classList.remove('sidebar-no-anim'), 220);
  }

  /** 关闭时恢复到打开前的宽度；用户期间手动拖过宽度就不再覆盖用户选择。 */
  function releaseSidebarRoom() {
    if (!autoWidth) return;
    const same = Math.abs(sidebarWidth() - autoWidth) <= 2;
    const target = prevWidth;
    autoWidth = 0;
    prevWidth = 0;
    if (same && target) applySidebarWidth(target);
  }

  function openDrawer() {
    injectStyle();
    ensureButton();
    const drawer = ensureDrawer();
    if (!drawer) return;
    drawer.classList.remove('hidden');
    ensureSidebarRoom();
    applyPanelWidth(panelW, false);
    applyListHeight(listH, false);
    resetDetail();
    syncTogglePressed();
    loadList().then(() => {
      // 清单刷新后补一次占位文案（空列表 / 有产物两种提示）。
      if (!current) resetDetail();
    }).catch(() => {});
  }

  function closeDrawer() {
    const drawer = el(DRAWER_ID);
    if (drawer) drawer.classList.add('hidden');
    releaseSidebarRoom();
    syncTogglePressed();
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
    // 刷新后保持选中高亮；选中的产物被删掉时回到占位状态。
    if (current) {
      if (items.some((x) => x.path === current.path)) markActive(current.path);
      else resetDetail();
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
    const content = el('mb-artifact-content');
    // 面板始终是「列表 + 详情」上下两段，读取完成后只更新下方内容。
    if (content) content.classList.remove('placeholder');
    setActionsEnabled(!!current);
    if (!content) return;
    if (!r || !r.ok) {
      content.textContent = (r && r.error) || '读取失败';
      return;
    }
    if (r.image && r.image.dataUrl) {
      // 图片产物（应用窗口截图）：在详情里内嵌显示。
      content.textContent = '';
      const img = document.createElement('img');
      img.className = 'mb-artifact-image';
      img.alt = r.name || '产物图片';
      img.src = r.image.dataUrl;
      content.appendChild(img);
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
    openItem(items.find((x) => x.path === p) || null);
  }

  function markActive(path) {
    const drawer = el(DRAWER_ID);
    if (!drawer) return;
    drawer.querySelectorAll('.mb-artifact-item').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-path') === path);
    });
  }

  /** 打开某条产物的详情（列表点选与对话里的产物入口共用这条路径）。 */
  function openItem(item) {
    if (!item) return;
    current = item;
    markActive(item.path);
    const name = el('mb-artifact-detail-name');
    const meta = el('mb-artifact-detail-meta');
    const content = el('mb-artifact-content');
    if (content) content.classList.remove('placeholder');
    if (name) name.textContent = item.name || '产物详情';
    if (meta) meta.textContent = [item.sessionTitle, item.tool, fmtSize(item.size)]
      .filter(Boolean).join(' · ');
    if (content) content.textContent = '正在读取…';
    Promise.resolve(API.agentArtifactsRead({ path: item.path }))
      .then(showDetail)
      .catch((err) => showDetail({ ok: false, error: String(err && err.message || err) }));
  }

  function normPath(p) {
    return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  }

  function baseName(p) {
    const s = String(p || '').replace(/\\/g, '/');
    return s.slice(s.lastIndexOf('/') + 1) || s;
  }

  /** 在最近一次清单里按路径定位条目：绝对路径 → 展示路径 → 文件名兜底。 */
  function findItemByPath(rawPath) {
    const want = normPath(rawPath);
    if (!want) return null;
    return items.find((x) => normPath(x.path) === want)
      || items.find((x) => normPath(x.displayPath) === want)
      || items.find((x) => normPath(x.name) === baseName(want))
      || null;
  }

  /**
   * 从对话里的产物入口跳到面板详情。
   * rawPath 可能是工作区相对路径，也可能是绝对路径；先按绝对路径匹配，
   * 再按展示路径（相对工作区）匹配，最后才用文件名兜底（同名取最新一条）。
   */
  async function showArtifact(rawPath) {
    const drawer = ensureDrawer();
    if (!drawer) return;
    drawer.classList.remove('hidden');
    ensureSidebarRoom();
    applyPanelWidth(panelW, false);
    applyListHeight(listH, false);
    resetDetail();
    syncTogglePressed();
    const content = el('mb-artifact-content');
    if (content) {
      content.classList.remove('placeholder');
      content.textContent = '正在读取…';
    }
    await loadList();
    let item = findItemByPath(rawPath);
    if (!item) {
      // 刚生成的产物可能还在落盘路上（网页端工具结果在工具回合结束后才写入会话）：
      // 短暂等待后重新扫描一次，避免用户点了立即报「未找到」。
      await new Promise((r) => setTimeout(r, 300));
      await loadList();
      item = findItemByPath(rawPath);
    }
    if (item) { openItem(item); return; }
    // 文件已被删除或不在当前工作区：在详情区给出可读提示，而不是静默失败。
    current = null;
    markActive('');
    const nameEl = el('mb-artifact-detail-name');
    if (nameEl) nameEl.textContent = baseName(rawPath) || '产物详情';
    const metaEl = el('mb-artifact-detail-meta');
    if (metaEl) metaEl.textContent = '';
    showDetail({ ok: false, error: '未找到该产物：' + String(rawPath || '') + '\n可能已被删除，或不在当前工作区。' });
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
    syncTogglePressed();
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
    /** 打开面板并定位到指定产物（对话里的产物入口调用）。 */
    showArtifact,
    getItems: () => items.slice(),
    isOpen: () => {
      const d = el(DRAWER_ID);
      return !!d && !d.classList.contains('hidden');
    }
  };
})();
