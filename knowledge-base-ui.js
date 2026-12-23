'use strict';

/**
 * 个人知识库 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 职责：
 *  - 在工具栏「文字收藏」旁注入知识库入口按钮
 *  - 弹出面板：关键词搜索、来源/类型过滤、标签过滤
 *  - 条目详情：全文查看、打开来源、复制正文、编辑标签与个人笔记
 *
 * 约束（与 annotations-ui.js 同一约定）：
 *  - 无 Node 能力，只能通过 window.electronAPI（contextBridge）访问 IPC
 *  - 样式与 DOM 全内联创建，不改 index.html / styles.css / renderer.js
 *  - 所有来自网页/文件的文本都用 textContent 写入，绝不拼 innerHTML
 */
(function () {
  if (window.__mbKnowledgeBaseUI) return;
  window.__mbKnowledgeBaseUI = true;

  const API = window.electronAPI;
  if (!API || !API.kbList) return; // 老环境/诊断窗口没有桥接，静默退出

  const STYLE_ID = 'mb-kb-ui-style';
  const PANEL_ID = 'mb-kb-panel';
  const BTN_ID = 'mb-kb-btn';

  let entries = [];
  let tags = [];
  let counts = { clip: 0, annotation: 0 };
  let totalCount = 0;
  let state = { query: '', type: 'all', tag: '' };
  let currentEntry = null;
  let searchTimer = 0;
  let loadSeq = 0;

  function $(sel) { return document.querySelector(sel); }

  // ---------------- 样式 ----------------
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-kb-panel{position:absolute;right:12px;top:120px;width:470px;max-width:calc(100vw - 24px);max-height:72vh;background:#fff;border:1px solid #d0d7de;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.2);display:flex;flex-direction:column;overflow:hidden;z-index:19;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328;-webkit-app-region:no-drag}',
      '#mb-kb-panel.hidden{display:none}',
      '#mb-kb-panel *{box-sizing:border-box}',
      '#mb-kb-panel header{display:flex;align-items:center;gap:6px;padding:9px 12px;border-bottom:1px solid #eaeef2;font-weight:600;flex-shrink:0}',
      '#mb-kb-panel header .kb-title{flex:1;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mb-kb-panel header button{border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:5px;padding:3px 8px;cursor:pointer;font-size:12px;font-weight:400}',
      '#mb-kb-panel header button:hover{background:#eef1f4}',
      '.kb-filters{display:flex;gap:6px;padding:8px 12px 4px;flex-shrink:0}',
      '.kb-filters input[type="search"]{flex:1;min-width:0;border:1px solid #d0d7de;border-radius:6px;padding:6px 9px;font:inherit;outline:none;background:#fff;color:#1f2328}',
      '.kb-filters input[type="search"]:focus{border-color:#0969da}',
      '.kb-filters select{border:1px solid #d0d7de;border-radius:6px;padding:5px 6px;font:inherit;background:#fff;color:#1f2328;outline:none}',
      '.kb-tagbar{display:flex;flex-wrap:wrap;gap:5px;padding:4px 12px 7px;max-height:66px;overflow:auto;flex-shrink:0}',
      '.kb-tagbar .kb-tag-chip{border:1px solid #d0d7de;background:#f6f8fa;color:#57606a;border-radius:10px;padding:1px 8px;font-size:11px;cursor:pointer;white-space:nowrap}',
      '.kb-tagbar .kb-tag-chip:hover{border-color:#0969da;color:#0969da}',
      '.kb-tagbar .kb-tag-chip.active{background:#0969da;border-color:#0969da;color:#fff}',
      '.kb-tagbar .kb-tag-none{color:#8b949e;font-size:11px;padding:1px 0}',
      '.kb-stats{padding:0 12px 6px;font-size:11px;color:#8b949e;flex-shrink:0}',
      '.kb-body{flex:1;min-height:0;overflow:auto;border-top:1px solid #eaeef2}',
      '.kb-list{padding:6px}',
      '.kb-item{border:1px solid #eaeef2;border-radius:8px;padding:8px 9px;margin-bottom:6px;cursor:pointer;background:#fff}',
      '.kb-item:hover{border-color:#0969da;background:#f6faff}',
      '.kb-item .meta{display:flex;align-items:center;gap:6px;font-size:11px;color:#57606a;margin-bottom:3px}',
      '.kb-item .badge{border-radius:4px;padding:1px 6px;font-size:10px;font-weight:600;background:#dbeafe;color:#0a4f9c;white-space:nowrap}',
      '.kb-item .badge.clip{background:#dcfce7;color:#166534}',
      '.kb-item .badge.highlight{background:#fff3b0;color:#7a5b00}',
      '.kb-item .badge.underline{background:#ffe3e3;color:#a40e26}',
      '.kb-item .badge.comment{background:#dbeafe;color:#0a4f9c}',
      '.kb-item .badge.bookmark{background:#ede9fe;color:#5b21b6}',
      '.kb-item .time{margin-left:auto;white-space:nowrap}',
      '.kb-item .title{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-bottom:2px}',
      '.kb-item .snippet{font-size:12px;color:#57606a;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}',
      '.kb-item .item-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}',
      '.kb-item .item-tag{font-size:10px;background:#eef1f4;color:#57606a;border-radius:4px;padding:0 5px}',
      '.kb-item .note-mark{font-size:10px;color:#9a6700}',
      '.kb-empty{color:#8b949e;text-align:center;padding:30px 12px;font-size:12px}',
      '.kb-detail{display:flex;flex-direction:column;height:100%}',
      '.kb-detail-head{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid #eaeef2;flex-shrink:0}',
      '.kb-detail-head button{border:0;background:#f6f8fa;color:#24292f;font-size:12px;padding:3px 8px;border-radius:5px;cursor:pointer;white-space:nowrap}',
      '.kb-detail-head button:hover{background:#eef1f4}',
      '.kb-detail-title{flex:1;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.kb-detail-meta{padding:5px 12px;font-size:11px;color:#8b949e;border-bottom:1px solid #eaeef2;display:flex;flex-wrap:wrap;gap:8px;align-items:center;flex-shrink:0}',
      '.kb-detail-meta button{border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:5px;padding:1px 7px;font-size:11px;cursor:pointer}',
      '.kb-detail-text{padding:10px 12px;font-size:13px;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;border-bottom:1px solid #eaeef2}',
      '.kb-edit{padding:9px 12px;display:flex;flex-direction:column;gap:7px}',
      '.kb-edit label{font-size:11px;color:#57606a}',
      '.kb-edit-tags{display:flex;flex-wrap:wrap;gap:5px;align-items:center}',
      '.kb-edit-tag{display:inline-flex;align-items:center;gap:3px;background:#eef1f4;color:#24292f;border-radius:4px;padding:1px 4px 1px 6px;font-size:11px}',
      '.kb-edit-tag button{border:0;background:transparent;color:#cf222e;cursor:pointer;font-size:12px;line-height:1;padding:0 2px}',
      '.kb-edit-tags input{flex:1;min-width:120px;border:1px solid #d0d7de;border-radius:5px;padding:3px 7px;font:inherit;font-size:12px;background:#fff;color:#1f2328;outline:none}',
      '.kb-edit-tags input:focus{border-color:#0969da}',
      '.kb-edit-tags button.kb-tag-add{border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:5px;padding:3px 8px;font-size:12px;cursor:pointer}',
      '.kb-edit textarea{width:100%;min-height:64px;resize:vertical;border:1px solid #d0d7de;border-radius:6px;padding:6px 8px;font:inherit;font-size:12px;background:#fff;color:#1f2328;outline:none}',
      '.kb-edit textarea:focus{border-color:#0969da}',
      '.kb-edit-foot{display:flex;align-items:center;gap:8px}',
      '.kb-edit-foot button.primary{border:1px solid #0969da;background:#0969da;color:#fff;border-radius:6px;padding:4px 12px;font-size:12px;cursor:pointer}',
      '.kb-edit-status{font-size:11px;color:#8b949e}',
      '@media(prefers-color-scheme:dark){',
      '#mb-kb-panel{background:#161b22;border-color:#30363d;color:#e6edf3}',
      '#mb-kb-panel header,.kb-body,.kb-detail-head,.kb-detail-meta,.kb-detail-text{border-color:#30363d}',
      '#mb-kb-panel header button,.kb-detail-head button,.kb-detail-meta button{background:#21262d;border-color:#30363d;color:#e6edf3}',
      '.kb-filters input[type="search"],.kb-filters select,.kb-edit-tags input,.kb-edit textarea{background:#0d1117;border-color:#30363d;color:#e6edf3}',
      '.kb-tagbar .kb-tag-chip{background:#21262d;border-color:#30363d;color:#9da7b3}',
      '.kb-item{background:#161b22;border-color:#30363d}',
      '.kb-item:hover{background:#1c2430}',
      '.kb-item .snippet,.kb-item .meta,.kb-edit label,.kb-edit-status{color:#8b949e}',
      '.kb-item .title{color:#e6edf3}',
      '.kb-item .item-tag,.kb-edit-tag{background:#21262d;color:#c9d1d9}',
      '}'
    ].join('\n');
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------------- DOM ----------------
  function createButton() {
    if (document.getElementById(BTN_ID)) return;
    const anchor = document.getElementById('text-clips');
    if (!anchor || !anchor.parentNode) return;
    const btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.title = '个人知识库（收藏与标注的统一检索）';
    btn.setAttribute('aria-label', '个人知识库');
    btn.innerHTML =
      '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z"/>' +
      '<path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H19v-5"/>' +
      '<path d="M8 7.5h7M8 11h7"/>' +
      '</svg>';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePanel();
    });
    anchor.parentNode.insertBefore(btn, anchor.nextSibling);
  }

  function buildPanel() {
    injectStyle();
    if (document.getElementById(PANEL_ID)) return;
    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'hidden';
    panel.innerHTML = [
      '<header>',
      '<span class="kb-title">个人知识库</span>',
      '<button type="button" data-act="refresh" title="重新扫描收藏与标注">刷新</button>',
      '<button type="button" data-act="dir" title="打开知识库目录（标签与笔记存放处）">打开目录</button>',
      '<button type="button" data-act="close" title="关闭">×</button>',
      '</header>',
      '<div class="kb-filters">',
      '<input type="search" id="mb-kb-search" placeholder="搜索标题、正文、笔记、标签… 空格分隔多个关键词" autocomplete="off">',
      '<select id="mb-kb-type" title="按来源筛选">',
      '<option value="all">全部类型</option>',
      '<option value="clip">文字收藏</option>',
      '<option value="annotation">文档标注</option>',
      '</select>',
      '</div>',
      '<div class="kb-tagbar" id="mb-kb-tagbar"></div>',
      '<div class="kb-stats" id="mb-kb-stats"></div>',
      '<div class="kb-body" id="mb-kb-body"><div class="kb-list" id="mb-kb-list"></div></div>'
    ].join('');
    document.body.appendChild(panel);
    positionPanel();

    panel.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!btn || !panel.contains(btn)) return;
      const act = btn.getAttribute('data-act');
      if (act === 'close') { hidePanel(); return; }
      if (act === 'refresh') { refreshEntries(); return; }
      if (act === 'dir') { if (API.kbReveal) API.kbReveal(); return; }
      if (act === 'back') { loadList(); return; }
      if (act === 'open-source' && currentEntry && currentEntry.url) {
        if (API.openExternal) API.openExternal(currentEntry.url);
        return;
      }
      if (act === 'copy-text' && currentEntry) {
        copyText(currentEntry.text || '');
        setDetailStatus('已复制正文');
        return;
      }
      if (act === 'tag-remove') {
        const tag = btn.getAttribute('data-tag') || '';
        if (currentEntry) {
          currentEntry.tags = (currentEntry.tags || []).filter((t) => t !== tag);
          renderDetailTags();
          saveCurrentMeta({ silent: true });
        }
        return;
      }
      if (act === 'tag-add') { addTagFromInput(); return; }
      if (act === 'save-note') { saveCurrentMeta({}); return; }
    });

    const search = panel.querySelector('#mb-kb-search');
    search.addEventListener('input', () => {
      state.query = search.value || '';
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadList(), 200);
    });
    const typeSel = panel.querySelector('#mb-kb-type');
    typeSel.addEventListener('change', () => {
      state.type = typeSel.value || 'all';
      loadList();
    });
    const body = panel.querySelector('#mb-kb-body');
    body.addEventListener('click', (e) => {
      const item = e.target && e.target.closest ? e.target.closest('.kb-item') : null;
      if (item && item.getAttribute('data-id')) openDetail(item.getAttribute('data-id'));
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
    panel.classList.remove('hidden');
    positionPanel();
    loadList();
    const search = panel.querySelector('#mb-kb-search');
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

  // ---------------- 数据加载与渲染 ----------------
  async function refreshEntries() {
    try { if (API.kbRefresh) await API.kbRefresh(); } catch (_) { /* ignore */ }
    await loadList();
  }

  async function loadList() {
    const seq = ++loadSeq;
    showList();
    try {
      const res = await API.kbList({
        query: state.query,
        type: state.type,
        tag: state.tag,
        limit: 300
      });
      if (seq !== loadSeq) return;
      if (!res || !res.ok) {
        renderError((res && res.error) || '读取知识库失败');
        return;
      }
      entries = Array.isArray(res.entries) ? res.entries : [];
      tags = Array.isArray(res.tags) ? res.tags : [];
      counts = res.counts || counts;
      totalCount = res.total || 0;
      renderTags();
      renderStats(res.matched == null ? entries.length : res.matched);
      renderList();
    } catch (e) {
      if (seq !== loadSeq) return;
      renderError('读取知识库失败：' + ((e && e.message) || e));
    }
  }

  function renderTags() {
    const bar = $('#mb-kb-tagbar');
    if (!bar) return;
    bar.textContent = '';
    if (!tags.length) {
      const span = document.createElement('span');
      span.className = 'kb-tag-none';
      span.textContent = '还没有标签：打开任意条目即可添加';
      bar.appendChild(span);
      return;
    }
    const makeChip = (label, tagValue) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'kb-tag-chip' + (state.tag === tagValue ? ' active' : '');
      chip.textContent = label;
      chip.addEventListener('click', () => {
        state.tag = state.tag === tagValue ? '' : tagValue;
        loadList();
      });
      bar.appendChild(chip);
    };
    makeChip('全部标签', '');
    for (const t of tags) makeChip(t.tag + ' (' + t.count + ')', t.tag);
  }

  function renderStats(matched) {
    const el = $('#mb-kb-stats');
    if (!el) return;
    const parts = [];
    parts.push('共 ' + totalCount + ' 条（文字收藏 ' + (counts.clip || 0) + ' / 标注 ' + (counts.annotation || 0) + '）');
    if (state.query || state.tag || (state.type && state.type !== 'all')) {
      parts.push('当前命中 ' + matched + ' 条');
    }
    el.textContent = parts.join(' · ');
  }

  function renderError(msg) {
    const list = $('#mb-kb-list');
    if (!list) return;
    list.textContent = '';
    const div = document.createElement('div');
    div.className = 'kb-empty';
    div.textContent = msg;
    list.appendChild(div);
  }

  function renderList() {
    const list = $('#mb-kb-list');
    if (!list) return;
    list.textContent = '';
    if (!entries.length) {
      const div = document.createElement('div');
      div.className = 'kb-empty';
      div.textContent = totalCount === 0
        ? '知识库还是空的。在网页里收藏选中文字，或在文档里做高亮/批注，再点「刷新」。'
        : '没有匹配的条目，试试其他关键词或清空筛选。';
      list.appendChild(div);
      return;
    }
    for (const e of entries) {
      const item = document.createElement('div');
      item.className = 'kb-item';
      item.setAttribute('data-id', e.id);

      const meta = document.createElement('div');
      meta.className = 'meta';
      const badge = document.createElement('span');
      badge.className = 'badge ' + (e.kind || e.type || '');
      badge.textContent = e.kindLabel || (e.type === 'clip' ? '文字收藏' : '标注');
      meta.appendChild(badge);
      if (e.hasNote) {
        const nm = document.createElement('span');
        nm.className = 'note-mark';
        nm.textContent = '✎ 有笔记';
        meta.appendChild(nm);
      }
      const time = document.createElement('span');
      time.className = 'time';
      time.textContent = e.timeText || '';
      meta.appendChild(time);
      item.appendChild(meta);

      const title = document.createElement('div');
      title.className = 'title';
      title.textContent = e.title || '（无标题）';
      title.title = e.title || '';
      item.appendChild(title);

      const snippet = document.createElement('div');
      snippet.className = 'snippet';
      snippet.textContent = e.snippet || '';
      item.appendChild(snippet);

      if (Array.isArray(e.tags) && e.tags.length) {
        const tagBox = document.createElement('div');
        tagBox.className = 'item-tags';
        for (const t of e.tags) {
          const chip = document.createElement('span');
          chip.className = 'item-tag';
          chip.textContent = '#' + t;
          tagBox.appendChild(chip);
        }
        item.appendChild(tagBox);
      }
      list.appendChild(item);
    }
  }

  function showList() {
    const body = $('#mb-kb-body');
    if (!body) return;
    body.textContent = '';
    const list = document.createElement('div');
    list.className = 'kb-list';
    list.id = 'mb-kb-list';
    body.appendChild(list);
    currentEntry = null;
    renderList();
  }

  // ---------------- 详情 ----------------
  async function openDetail(id) {
    try {
      const res = await API.kbGet(id);
      if (!res || !res.ok || !res.entry) {
        renderError((res && res.error) || '条目不存在');
        return;
      }
      currentEntry = res.entry;
      renderDetail();
    } catch (e) {
      renderError('读取条目失败：' + ((e && e.message) || e));
    }
  }

  function renderDetail() {
    const body = $('#mb-kb-body');
    if (!body || !currentEntry) return;
    body.textContent = '';

    const wrap = document.createElement('div');
    wrap.className = 'kb-detail';

    const head = document.createElement('div');
    head.className = 'kb-detail-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.setAttribute('data-act', 'back');
    back.textContent = '← 返回列表';
    head.appendChild(back);
    const title = document.createElement('span');
    title.className = 'kb-detail-title';
    title.textContent = currentEntry.title || '（无标题）';
    title.title = currentEntry.title || '';
    head.appendChild(title);
    wrap.appendChild(head);

    const meta = document.createElement('div');
    meta.className = 'kb-detail-meta';
    const kind = document.createElement('span');
    kind.textContent = currentEntry.kindLabel || '';
    meta.appendChild(kind);
    if (currentEntry.timeText) {
      const tm = document.createElement('span');
      tm.textContent = currentEntry.timeText;
      meta.appendChild(tm);
    }
    if (currentEntry.chars) {
      const ch = document.createElement('span');
      ch.textContent = currentEntry.chars + ' 字';
      meta.appendChild(ch);
    }
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.setAttribute('data-act', 'copy-text');
    copyBtn.textContent = '复制正文';
    meta.appendChild(copyBtn);
    if (currentEntry.url) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.setAttribute('data-act', 'open-source');
      openBtn.textContent = '打开来源';
      openBtn.title = currentEntry.url;
      meta.appendChild(openBtn);
    }
    if (currentEntry.url || currentEntry.docKey) {
      const src = document.createElement('span');
      src.textContent = currentEntry.url || currentEntry.docKey;
      src.title = currentEntry.url || currentEntry.docKey;
      src.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px';
      meta.appendChild(src);
    }
    wrap.appendChild(meta);

    const textEl = document.createElement('div');
    textEl.className = 'kb-detail-text';
    textEl.textContent = currentEntry.text || '';
    wrap.appendChild(textEl);

    const edit = document.createElement('div');
    edit.className = 'kb-edit';

    const tagLabel = document.createElement('label');
    tagLabel.textContent = '标签（回车或点「添加」；可点 × 删除）';
    edit.appendChild(tagLabel);
    const tagRow = document.createElement('div');
    tagRow.className = 'kb-edit-tags';
    tagRow.id = 'mb-kb-edit-tags';
    edit.appendChild(tagRow);

    const noteLabel = document.createElement('label');
    noteLabel.textContent = '我的笔记';
    edit.appendChild(noteLabel);
    const textarea = document.createElement('textarea');
    textarea.id = 'mb-kb-note';
    textarea.placeholder = '写下你对这条内容的批注、总结或联想…';
    textarea.value = currentEntry.note || '';
    textarea.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') saveCurrentMeta({});
    });
    edit.appendChild(textarea);

    const foot = document.createElement('div');
    foot.className = 'kb-edit-foot';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'primary';
    saveBtn.setAttribute('data-act', 'save-note');
    saveBtn.textContent = '保存笔记';
    foot.appendChild(saveBtn);
    const status = document.createElement('span');
    status.className = 'kb-edit-status';
    status.id = 'mb-kb-edit-status';
    foot.appendChild(status);
    edit.appendChild(foot);

    wrap.appendChild(edit);
    body.appendChild(wrap);
    renderDetailTags();
  }

  function renderDetailTags() {
    const row = $('#mb-kb-edit-tags');
    if (!row || !currentEntry) return;
    row.textContent = '';
    const tagsList = Array.isArray(currentEntry.tags) ? currentEntry.tags : [];
    for (const t of tagsList) {
      const chip = document.createElement('span');
      chip.className = 'kb-edit-tag';
      const label = document.createElement('span');
      label.textContent = '#' + t;
      chip.appendChild(label);
      const del = document.createElement('button');
      del.type = 'button';
      del.setAttribute('data-act', 'tag-remove');
      del.setAttribute('data-tag', t);
      del.title = '删除标签';
      del.textContent = '×';
      chip.appendChild(del);
      row.appendChild(chip);
    }
    const input = document.createElement('input');
    input.id = 'mb-kb-tag-input';
    input.type = 'text';
    input.placeholder = tagsList.length ? '再加标签…' : '输入标签，回车添加';
    input.maxLength = 32;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addTagFromInput(); }
    });
    row.appendChild(input);
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'kb-tag-add';
    add.setAttribute('data-act', 'tag-add');
    add.textContent = '添加';
    row.appendChild(add);
  }

  function addTagFromInput() {
    const input = $('#mb-kb-tag-input');
    if (!input || !currentEntry) return;
    const raw = String(input.value || '').trim().replace(/^#+/, '').trim();
    if (!raw) return;
    const tagsList = Array.isArray(currentEntry.tags) ? currentEntry.tags.slice() : [];
    if (!tagsList.some((t) => t.toLowerCase() === raw.toLowerCase())) {
      tagsList.push(raw.slice(0, 32));
      currentEntry.tags = tagsList;
      saveCurrentMeta({ silent: true });
    }
    input.value = '';
    renderDetailTags();
    const next = $('#mb-kb-tag-input');
    if (next) { try { next.focus(); } catch (_) { /* ignore */ } }
  }

  function setDetailStatus(msg) {
    const el = $('#mb-kb-edit-status');
    if (el) el.textContent = msg || '';
  }

  async function saveCurrentMeta(opts) {
    if (!currentEntry) return;
    const noteEl = $('#mb-kb-note');
    const payload = {
      id: currentEntry.id,
      tags: currentEntry.tags || []
    };
    // 显式保存时一并提交笔记；标签自动保存时保留详情里当前输入框内容
    if (noteEl) payload.note = noteEl.value || '';
    const silent = !!(opts && opts.silent);
    try {
      const res = await API.kbSetMeta(payload);
      if (!res || !res.ok) {
        setDetailStatus('保存失败：' + ((res && res.error) || '未知错误'));
        return;
      }
      currentEntry.tags = res.tags || payload.tags;
      currentEntry.note = res.note != null ? res.note : (payload.note || '');
      if (!silent) setDetailStatus('已保存');
      else setDetailStatus('已自动保存');
    } catch (e) {
      setDetailStatus('保存失败：' + ((e && e.message) || e));
    }
  }

  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
      } else {
        fallbackCopy(text);
      }
    } catch (_) { fallbackCopy(text); }
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    } catch (_) { /* ignore */ }
  }

  // ---------------- 启动 ----------------
  function init() {
    if (!document.getElementById('text-clips')) {
      // 宿主页面结构尚未就绪，等 DOMContentLoaded 后再试
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
      }
      return;
    }
    createButton();
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const panel = document.getElementById(PANEL_ID);
      if (panel && !panel.classList.contains('hidden')) hidePanel();
    }
  });
  window.addEventListener('resize', positionPanel);

  init();
  // 注入时机可能早于工具栏按钮就绪，做一次延迟兜底
  if (!document.getElementById(BTN_ID)) {
    setTimeout(createButton, 300);
  }

  window.mbKnowledgeBaseUI = {
    open: showPanel,
    close: hidePanel,
    refresh: refreshEntries
  };
})();
