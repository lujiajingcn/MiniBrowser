'use strict';

/**
 * 个人知识库 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 职责：
 *  - 在工具栏「文字收藏」旁注入知识库入口按钮
 *  - 弹出面板：关键词搜索（高亮命中）、类型/标签过滤、排序、分页加载
 *  - 条目详情：全文查看、应用内打开来源、复制正文、编辑标签与个人笔记、删除条目
 *  - 导出 Markdown（勾选条目或全部）、JSON 备份与导入恢复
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
  const PAGE_SIZE = 50;

  let entries = [];
  let tags = [];
  let counts = { clip: 0, annotation: 0, note: 0 };
  let totalCount = 0;
  let matchedCount = 0;
  let hasMore = false;
  let state = { query: '', type: 'all', tag: '', sort: 'relevance' };
  let selectedIds = new Set();
  let currentEntry = null;
  let searchTimer = 0;
  let loadSeq = 0;
  let statsNote = '';
  let noteTimer = 0;
  let pendingDeleteId = '';
  let pendingDeleteTimer = 0;

  function $(sel) { return document.querySelector(sel); }

  // ---------------- 样式 ----------------
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-kb-panel{position:absolute;right:12px;top:120px;width:480px;max-width:calc(100vw - 24px);max-height:72vh;background:#fff;border:1px solid #d0d7de;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.2);display:flex;flex-direction:column;overflow:hidden;z-index:19;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328;-webkit-app-region:no-drag}',
      '#mb-kb-panel.hidden{display:none}',
      '#mb-kb-panel *{box-sizing:border-box}',
      '#mb-kb-panel header{display:flex;align-items:center;gap:6px;padding:9px 12px;border-bottom:1px solid #eaeef2;font-weight:600;flex-shrink:0;position:relative}',
      '#mb-kb-panel header .kb-title{flex:1;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mb-kb-panel header button{border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:5px;padding:3px 8px;cursor:pointer;font-size:12px;font-weight:400;white-space:nowrap}',
      '#mb-kb-panel header button:hover{background:#eef1f4}',
      '.kb-backup-wrap{position:relative}',
      '.kb-menu{position:absolute;right:0;top:calc(100% + 4px);min-width:150px;background:#fff;border:1px solid #d0d7de;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:4px;z-index:2;display:flex;flex-direction:column}',
      '.kb-menu.hidden{display:none}',
      '.kb-menu button{border:0;background:transparent;text-align:left;padding:6px 9px;border-radius:5px;font-size:12px;color:#1f2328;cursor:pointer;white-space:nowrap}',
      '.kb-menu button:hover{background:#f1f3f5}',
      '.kb-filters{display:flex;gap:6px;padding:8px 12px 4px;flex-shrink:0}',
      '.kb-filters input[type="search"]{flex:1;min-width:0;border:1px solid #d0d7de;border-radius:6px;padding:6px 9px;font:inherit;outline:none;background:#fff;color:#1f2328}',
      '.kb-filters input[type="search"]:focus{border-color:#0969da}',
      '.kb-filters select{border:1px solid #d0d7de;border-radius:6px;padding:5px 6px;font:inherit;font-size:12px;background:#fff;color:#1f2328;outline:none}',
      '.kb-tagbar{display:flex;flex-wrap:wrap;gap:5px;padding:4px 12px 7px;max-height:66px;overflow:auto;flex-shrink:0}',
      '.kb-tagbar .kb-tag-chip{border:1px solid #d0d7de;background:#f6f8fa;color:#57606a;border-radius:10px;padding:1px 8px;font-size:11px;cursor:pointer;white-space:nowrap}',
      '.kb-tagbar .kb-tag-chip:hover{border-color:#0969da;color:#0969da}',
      '.kb-tagbar .kb-tag-chip.active{background:#0969da;border-color:#0969da;color:#fff}',
      '.kb-tagbar .kb-tag-none{color:#8b949e;font-size:11px;padding:1px 0}',
      '.kb-stats{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 12px 6px;font-size:11px;color:#8b949e;flex-shrink:0}',
      '.kb-selbar{display:inline-flex;align-items:center;gap:6px}',
      '.kb-selbar button{border:1px solid #d0d7de;background:#f6f8fa;color:#57606a;border-radius:4px;padding:0 6px;font-size:10px;cursor:pointer;line-height:16px}',
      '.kb-selbar button:hover{border-color:#0969da;color:#0969da}',
      '.kb-body{flex:1;min-height:0;overflow:auto;border-top:1px solid #eaeef2}',
      '.kb-list{padding:6px}',
      '.kb-item{display:flex;align-items:flex-start;gap:8px;border:1px solid #eaeef2;border-radius:8px;padding:8px 9px;margin-bottom:6px;cursor:pointer;background:#fff}',
      '.kb-item:hover{border-color:#0969da;background:#f6faff}',
      '.kb-check{margin:3px 0 0;flex-shrink:0;cursor:pointer}',
      '.kb-item-main{flex:1;min-width:0}',
      '.kb-item .meta{display:flex;align-items:center;gap:6px;font-size:11px;color:#57606a;margin-bottom:3px}',
      '.kb-item .badge{border-radius:4px;padding:1px 6px;font-size:10px;font-weight:600;background:#dbeafe;color:#0a4f9c;white-space:nowrap}',
      '.kb-item .badge.clip{background:#dcfce7;color:#166534}',
      '.kb-item .badge.highlight{background:#fff3b0;color:#7a5b00}',
      '.kb-item .badge.underline{background:#ffe3e3;color:#a40e26}',
      '.kb-item .badge.comment{background:#dbeafe;color:#0a4f9c}',
      '.kb-item .badge.bookmark{background:#ede9fe;color:#5b21b6}',
      '.kb-item .badge.note{background:#fde68a;color:#92400e}',
      '.kb-item .chunk{color:#8b949e;white-space:nowrap}',
      '.kb-item .time{margin-left:auto;white-space:nowrap}',
      '.kb-item .title{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-bottom:2px}',
      '.kb-item .snippet{font-size:12px;color:#57606a;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}',
      '.kb-item .item-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}',
      '.kb-item .item-tag{font-size:10px;background:#eef1f4;color:#57606a;border-radius:4px;padding:0 5px}',
      '.kb-item .note-mark{font-size:10px;color:#9a6700}',
      '.kb-mark{background:#fff3b0;color:inherit;border-radius:2px;padding:0 1px}',
      '.kb-empty{color:#8b949e;text-align:center;padding:30px 12px;font-size:12px}',
      '.kb-load-more{display:block;margin:2px auto 8px;border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:6px;padding:5px 12px;font-size:12px;cursor:pointer}',
      '.kb-load-more:hover{background:#eef1f4}',
      '.kb-detail{display:flex;flex-direction:column;height:100%}',
      '.kb-detail-head{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid #eaeef2;flex-shrink:0}',
      '.kb-detail-head button{border:0;background:#f6f8fa;color:#24292f;font-size:12px;padding:3px 8px;border-radius:5px;cursor:pointer;white-space:nowrap}',
      '.kb-detail-head button:hover{background:#eef1f4}',
      '.kb-detail-title{flex:1;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.kb-detail-meta{padding:5px 12px;font-size:11px;color:#8b949e;border-bottom:1px solid #eaeef2;display:flex;flex-wrap:wrap;gap:8px;align-items:center;flex-shrink:0}',
      '.kb-detail-meta button{border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:5px;padding:1px 7px;font-size:11px;cursor:pointer}',
      '.kb-detail-meta button.kb-del{border-color:#f0c3c7;color:#cf222e}',
      '.kb-detail-meta button.kb-del.armed{background:#cf222e;border-color:#cf222e;color:#fff}',
      '@media(prefers-color-scheme:dark){.kb-detail-meta button.kb-del.armed{background:#da3633;border-color:#da3633;color:#fff}}',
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
      '#mb-kb-panel header button,.kb-detail-head button,.kb-detail-meta button,.kb-load-more,.kb-selbar button{background:#21262d;border-color:#30363d;color:#e6edf3}',
      '.kb-menu{background:#161b22;border-color:#30363d}',
      '.kb-menu button{color:#e6edf3}',
      '.kb-menu button:hover{background:#21262d}',
      '.kb-filters input[type="search"],.kb-filters select,.kb-edit-tags input,.kb-edit textarea{background:#0d1117;border-color:#30363d;color:#e6edf3}',
      '.kb-tagbar .kb-tag-chip{background:#21262d;border-color:#30363d;color:#9da7b3}',
      '.kb-item{background:#161b22;border-color:#30363d}',
      '.kb-item:hover{background:#1c2430}',
      '.kb-item .snippet,.kb-item .meta,.kb-edit label,.kb-edit-status,.kb-stats{color:#8b949e}',
      '.kb-item .title{color:#e6edf3}',
      '.kb-item .item-tag,.kb-edit-tag{background:#21262d;color:#c9d1d9}',
      '.kb-mark{background:#5c4d14;color:#fff}',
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
    // 三节点知识网络：收藏 / 标注 / 笔记的汇聚关联，与文字收藏的双页书区分
    btn.innerHTML =
      '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<circle cx="12" cy="5.8" r="2.2"/>' +
      '<circle cx="6" cy="17.2" r="2.2"/>' +
      '<circle cx="18" cy="17.2" r="2.2"/>' +
      '<path d="M10.8 8.1 7.2 14.9"/>' +
      '<path d="M13.2 8.1 16.8 14.9"/>' +
      '<path d="M8.6 17.2h6.8"/>' +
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
      '<button type="button" data-act="export" id="mb-kb-export-btn" title="导出为 Markdown（勾选条目或全部）">导出</button>',
      '<span class="kb-backup-wrap">',
      '<button type="button" data-act="backup" id="mb-kb-backup-btn" title="JSON 备份与导入恢复">备份</button>',
      '<div class="kb-menu hidden" id="mb-kb-backup-menu">',
      '<button type="button" data-act="backup-export">备份为 JSON…</button>',
      '<button type="button" data-act="backup-import">从备份导入…</button>',
      '</div>',
      '</span>',
      '<button type="button" data-act="dir" title="打开知识库目录（标签与笔记存放处）">目录</button>',
      '<button type="button" data-act="close" title="关闭">×</button>',
      '</header>',
      '<div class="kb-filters">',
      '<input type="search" id="mb-kb-search" placeholder="搜索标题、正文、笔记、标签… 空格分隔多个关键词" autocomplete="off">',
      '<select id="mb-kb-type" title="按来源筛选">',
      '<option value="all">全部类型</option>',
      '<option value="clip">文字收藏</option>',
      '<option value="annotation">文档标注</option>',
      '<option value="note">笔记</option>',
      '</select>',
      '<select id="mb-kb-sort" title="排序方式">',
      '<option value="relevance">相关度</option>',
      '<option value="time">最新</option>',
      '<option value="chars">最长</option>',
      '</select>',
      '</div>',
      '<div class="kb-tagbar" id="mb-kb-tagbar"></div>',
      '<div class="kb-stats"><span id="mb-kb-stats"></span><span class="kb-selbar" id="mb-kb-selbar"></span></div>',
      '<div class="kb-body" id="mb-kb-body"><div class="kb-list" id="mb-kb-list"></div></div>'
    ].join('');
    document.body.appendChild(panel);
    positionPanel();

    panel.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!btn || !panel.contains(btn)) return;
      const act = btn.getAttribute('data-act');
      if (!act) return;
      if (act === 'close') { hidePanel(); return; }
      if (act === 'refresh') { refreshEntries(); return; }
      if (act === 'dir') { if (API.kbReveal) API.kbReveal(); return; }
      if (act === 'export') { doExport('markdown'); return; }
      if (act === 'backup') { toggleBackupMenu(); return; }
      if (act === 'backup-export') { hideBackupMenu(); doExport('backup'); return; }
      if (act === 'backup-import') { hideBackupMenu(); doImportBackup(); return; }
      if (act === 'load-more') { loadList({ append: true }); return; }
      if (act === 'sel-all') {
        for (const e of entries) selectedIds.add(e.id);
        renderList(); renderSelectionBar();
        return;
      }
      if (act === 'sel-clear') { selectedIds.clear(); renderList(); renderSelectionBar(); return; }
      if (act === 'back') { loadList(); return; }
      if (act === 'open-source') {
        const target = currentEntry && (currentEntry.url || currentEntry.docKey);
        if (target) openInApp(target);
        return;
      }
      if (act === 'copy-text' && currentEntry) {
        copyText(currentEntry.text || '');
        setDetailStatus('已复制正文');
        return;
      }
      if (act === 'to-note') { saveEntryAsNote(); return; }
      if (act === 'delete-entry') { onDeleteEntryClick(btn); return; }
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
    const sortSel = panel.querySelector('#mb-kb-sort');
    sortSel.addEventListener('change', () => {
      state.sort = sortSel.value || 'relevance';
      loadList();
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
    const search = panel.querySelector('#mb-kb-search');
    if (search) { try { search.focus(); search.select(); } catch (_) { /* ignore */ } }
  }

  function hidePanel() {
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.classList.add('hidden');
    hideBackupMenu();
  }

  function togglePanel() {
    const panel = document.getElementById(PANEL_ID);
    if (panel && !panel.classList.contains('hidden')) hidePanel();
    else showPanel();
  }

  function hideBackupMenu() {
    const menu = document.getElementById('mb-kb-backup-menu');
    if (menu) menu.classList.add('hidden');
  }

  function toggleBackupMenu() {
    const menu = document.getElementById('mb-kb-backup-menu');
    if (menu) menu.classList.toggle('hidden');
  }

  function showPanelNote(msg) {
    statsNote = String(msg || '');
    renderStats();
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => {
      statsNote = '';
      renderStats();
    }, 6000);
  }

  // ---------------- 数据加载与渲染 ----------------
  async function refreshEntries() {
    try { if (API.kbRefresh) await API.kbRefresh(); } catch (_) { /* ignore */ }
    await loadList();
  }

  function queryTerms() {
    return String(state.query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  }

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** 把文本写入容器，并把查询关键词包成 <mark>（全部走 DOM API，不拼 innerHTML）。 */
  function appendHighlighted(el, text, terms) {
    const s = String(text == null ? '' : text);
    if (!terms || !terms.length || !s) {
      el.textContent = s;
      return;
    }
    const uniq = Array.from(new Set(terms.filter(Boolean))).sort((a, b) => b.length - a.length);
    let re;
    try {
      re = new RegExp(uniq.map(escapeRegExp).join('|'), 'gi');
    } catch (_) {
      el.textContent = s;
      return;
    }
    let last = 0;
    let m;
    let count = 0;
    while ((m = re.exec(s)) !== null && count < 400) {
      if (m[0].length === 0) { re.lastIndex += 1; continue; }
      if (m.index > last) el.appendChild(document.createTextNode(s.slice(last, m.index)));
      const mark = document.createElement('mark');
      mark.className = 'kb-mark';
      mark.textContent = m[0];
      el.appendChild(mark);
      last = m.index + m[0].length;
      count += 1;
    }
    if (last < s.length) el.appendChild(document.createTextNode(s.slice(last)));
  }

  async function loadList(opts) {
    const append = !!(opts && opts.append);
    const seq = ++loadSeq;
    if (!append) {
      showList();
    }
    try {
      const res = await API.kbList({
        query: state.query,
        type: state.type,
        tag: state.tag,
        sort: state.sort,
        limit: PAGE_SIZE,
        offset: append ? entries.length : 0
      });
      if (seq !== loadSeq) return;
      if (!res || !res.ok) {
        renderError((res && res.error) || '读取知识库失败');
        return;
      }
      const incoming = Array.isArray(res.entries) ? res.entries : [];
      entries = append ? entries.concat(incoming) : incoming;
      tags = Array.isArray(res.tags) ? res.tags : [];
      counts = res.counts || counts;
      totalCount = res.total || 0;
      matchedCount = res.matched == null ? entries.length : res.matched;
      hasMore = !!res.hasMore;
      renderTags();
      renderStats();
      renderList();
      renderSelectionBar();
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

  function renderStats() {
    const el = $('#mb-kb-stats');
    if (!el) return;
    const parts = [];
    parts.push('共 ' + totalCount + ' 条（文字收藏 ' + (counts.clip || 0) + ' / 标注 ' + (counts.annotation || 0) +
      ' / 笔记 ' + (counts.note || 0) + '）');
    if (state.query || state.tag || (state.type && state.type !== 'all')) {
      parts.push('命中 ' + matchedCount + ' 条');
    }
    el.textContent = statsNote || parts.join(' · ');
  }

  function renderSelectionBar() {
    const bar = $('#mb-kb-selbar');
    if (!bar) return;
    bar.textContent = '';
    if (selectedIds.size) {
      const label = document.createElement('span');
      label.textContent = '已选 ' + selectedIds.size + ' 项';
      bar.appendChild(label);
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.setAttribute('data-act', 'sel-clear');
      clear.textContent = '清除';
      bar.appendChild(clear);
    }
    if (entries.length) {
      const all = document.createElement('button');
      all.type = 'button';
      all.setAttribute('data-act', 'sel-all');
      all.title = '全选当前已加载的条目';
      all.textContent = '全选当前（' + entries.length + '）';
      bar.appendChild(all);
    }
    updateExportButton();
  }

  function updateExportButton() {
    const btn = $('#mb-kb-export-btn');
    if (!btn) return;
    btn.textContent = selectedIds.size ? ('导出所选(' + selectedIds.size + ')') : '导出';
    btn.title = selectedIds.size
      ? '把勾选的 ' + selectedIds.size + ' 条导出为 Markdown'
      : '把全部条目导出为 Markdown（可先在列表里勾选部分条目）';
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
    const terms = queryTerms();
    for (const e of entries) {
      const item = document.createElement('div');
      item.className = 'kb-item';
      item.setAttribute('data-id', e.id);

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'kb-check';
      cb.title = '勾选用于导出 / 备份';
      cb.checked = selectedIds.has(e.id);
      cb.addEventListener('click', (ev) => ev.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) selectedIds.add(e.id);
        else selectedIds.delete(e.id);
        renderSelectionBar();
      });
      item.appendChild(cb);

      const main = document.createElement('div');
      main.className = 'kb-item-main';

      const meta = document.createElement('div');
      meta.className = 'meta';
      const badge = document.createElement('span');
      badge.className = 'badge ' + (e.kind || e.type || '');
      badge.textContent = e.kindLabel || (e.type === 'clip' ? '文字收藏' : '标注');
      meta.appendChild(badge);
      if (e.chunkCount > 1) {
        const ch = document.createElement('span');
        ch.className = 'chunk';
        ch.textContent = '第 ' + e.chunk + '/' + e.chunkCount + ' 块';
        meta.appendChild(ch);
      }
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
      main.appendChild(meta);

      const title = document.createElement('div');
      title.className = 'title';
      title.title = e.title || '';
      appendHighlighted(title, e.title || '（无标题）', terms);
      main.appendChild(title);

      const snippet = document.createElement('div');
      snippet.className = 'snippet';
      appendHighlighted(snippet, e.snippet || '', terms);
      main.appendChild(snippet);

      if (Array.isArray(e.tags) && e.tags.length) {
        const tagBox = document.createElement('div');
        tagBox.className = 'item-tags';
        for (const t of e.tags) {
          const chip = document.createElement('span');
          chip.className = 'item-tag';
          chip.textContent = '#' + t;
          tagBox.appendChild(chip);
        }
        main.appendChild(tagBox);
      }

      item.appendChild(main);
      item.addEventListener('click', (ev) => {
        if (ev.target === cb) return;
        openDetail(e.id);
      });
      list.appendChild(item);
    }
    if (hasMore) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'kb-load-more';
      more.setAttribute('data-act', 'load-more');
      more.textContent = '加载更多（已显示 ' + entries.length + ' / 共 ' + matchedCount + ' 条）';
      list.appendChild(more);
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
    let res;
    try {
      res = await API.kbGet(id);
    } catch (e) {
      renderError('读取条目失败：' + ((e && e.message) || e));
      return;
    }
    if (!res || !res.ok || !res.entry) {
      renderError((res && res.error) || '条目不存在');
      return;
    }
    currentEntry = res.entry;
    renderDetail();
  }

  function openInApp(target) {
    const t = String(target || '').trim();
    if (!t) return false;
    // 应用内新标签：复用渲染层的 mbAgentHost.openTab（支持 http(s) / file / mb-view PDF）
    if (window.mbAgentHost && typeof window.mbAgentHost.openTab === 'function' &&
        /^(https?:|file:|mb-view:\/\/pdf\/)/i.test(t)) {
      try {
        const r = window.mbAgentHost.openTab(t);
        if (r) return true;
      } catch (_) { /* 回退系统浏览器 */ }
    }
    if (/^https?:\/\//i.test(t) && API.openExternal) {
      API.openExternal(t);
      return true;
    }
    return false;
  }

  function resetPendingDelete() {
    pendingDeleteId = '';
    clearTimeout(pendingDeleteTimer);
  }

  function renderDetail() {
    const body = $('#mb-kb-body');
    if (!body || !currentEntry) return;
    resetPendingDelete();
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
      ch.textContent = currentEntry.chars + ' 字' +
        (currentEntry.chunkCount > 1 ? ' · 共 ' + currentEntry.chunkCount + ' 块' : '');
      meta.appendChild(ch);
    }
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.setAttribute('data-act', 'copy-text');
    copyBtn.textContent = '复制正文';
    meta.appendChild(copyBtn);
    if (currentEntry.type !== 'note') {
      const toNoteBtn = document.createElement('button');
      toNoteBtn.type = 'button';
      toNoteBtn.setAttribute('data-act', 'to-note');
      toNoteBtn.textContent = '存为笔记';
      toNoteBtn.title = '把这条内容存成一条可编辑的 Markdown 笔记';
      meta.appendChild(toNoteBtn);
    }
    const target = currentEntry.url || currentEntry.docKey || '';
    if (target && /^(https?:|file:|mb-view:)/i.test(target)) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.setAttribute('data-act', 'open-source');
      openBtn.textContent = '打开来源';
      openBtn.title = '在应用内新标签打开：' + target;
      meta.appendChild(openBtn);
    }
    if (target) {
      const src = document.createElement('span');
      src.textContent = target;
      src.title = target;
      src.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px';
      meta.appendChild(src);
    }
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'kb-del';
    delBtn.setAttribute('data-act', 'delete-entry');
    delBtn.textContent = '删除条目';
    delBtn.title = '删除该条目（文字收藏与笔记移入回收站；标注从文档标注中移除）';
    meta.appendChild(delBtn);
    wrap.appendChild(meta);

    const textEl = document.createElement('div');
    textEl.className = 'kb-detail-text';
    const terms = queryTerms();
    const fullText = currentEntry.text || '';
    if (terms.length && fullText.length <= 30000) appendHighlighted(textEl, fullText, terms);
    else textEl.textContent = fullText;
    wrap.appendChild(textEl);

    const edit = document.createElement('div');
    edit.className = 'kb-edit';

    const tagLabel = document.createElement('label');
    tagLabel.textContent = currentEntry.tagsReadOnly
      ? '标签（在笔记面板里管理）'
      : '标签（回车或点「添加」；可点 × 删除）';
    edit.appendChild(tagLabel);
    const tagRow = document.createElement('div');
    tagRow.className = 'kb-edit-tags';
    tagRow.id = 'mb-kb-edit-tags';
    edit.appendChild(tagRow);

    const noteLabel = document.createElement('label');
    // 批注收口到 Notes/：保存时会写进笔记面板「知识库批注」笔记本里的关联笔记
    noteLabel.textContent = '我的笔记（保存为笔记 · 笔记本「知识库批注」）';
    edit.appendChild(noteLabel);
    const textarea = document.createElement('textarea');
    textarea.id = 'mb-kb-note';
    textarea.placeholder = '写下你对这条内容的批注、总结或联想；保存后可在笔记面板的「知识库批注」笔记本里继续编辑…';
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
    const readOnly = !!currentEntry.tagsReadOnly; // 笔记条目的标签以 Notes/ 文件为准
    for (const t of tagsList) {
      const chip = document.createElement('span');
      chip.className = 'kb-edit-tag';
      const label = document.createElement('span');
      label.textContent = '#' + t;
      chip.appendChild(label);
      if (readOnly) { row.appendChild(chip); continue; }
      const del = document.createElement('button');
      del.type = 'button';
      del.setAttribute('data-act', 'tag-remove');
      del.setAttribute('data-tag', t);
      del.title = '删除标签';
      del.textContent = '×';
      chip.appendChild(del);
      row.appendChild(chip);
    }
    if (readOnly) return;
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

  /** 把当前知识条目（收藏/标注）存成一条可编辑的 Markdown 笔记，交给笔记面板。 */
  function saveEntryAsNote() {
    if (!currentEntry) return;
    const ui = window.__mbNotesUI;
    if (!ui || typeof ui.createFrom !== 'function') {
      setDetailStatus('笔记面板未就绪');
      return;
    }
    const text = String(currentEntry.text || '').trim();
    const title = String(currentEntry.title || '').slice(0, 200);
    ui.createFrom({
      title,
      content: '> ' + text.split(/\r?\n/).join('\n> ') + '\n',
      tags: Array.isArray(currentEntry.tags) ? currentEntry.tags.slice(0, 20) : [],
      source: {
        url: currentEntry.url || '',
        title,
        quote: text.slice(0, 20000),
        docKey: currentEntry.docKey || ''
      }
    });
  }

  /** 两步确认删除（避免原生 confirm 弹窗阻塞渲染进程）：第一次变「确认删除？」，第二次执行。 */
  function onDeleteEntryClick(btn) {
    if (!currentEntry) return;
    if (pendingDeleteId === currentEntry.id) {
      resetPendingDelete();
      doDeleteEntry();
      return;
    }
    pendingDeleteId = currentEntry.id;
    if (btn) {
      btn.textContent = '确认删除？';
      btn.classList.add('armed');
    }
    const desc = (currentEntry.type === 'clip' || currentEntry.type === 'note')
      ? '对应的文件会移入系统回收站（可恢复）'
      : '该标注会从文档的 Annotations 记录中移除（不会修改原文档）';
    setDetailStatus('再次点击「确认删除？」执行：' + desc);
    clearTimeout(pendingDeleteTimer);
    pendingDeleteTimer = setTimeout(() => {
      if (pendingDeleteId === (currentEntry && currentEntry.id)) {
        resetPendingDelete();
        setDetailStatus('');
        const b = document.querySelector('[data-act="delete-entry"]');
        if (b) { b.textContent = '删除条目'; b.classList.remove('armed'); }
      }
    }, 5000);
  }

  async function doDeleteEntry() {
    if (!currentEntry) return;
    const entry = currentEntry;
    const label = entry.title || '（无标题）';
    if (!API.kbDelete) { setDetailStatus('当前环境不支持删除'); return; }
    try {
      const r = await API.kbDelete({ ids: [entry.id] });
      const deleted = r && Array.isArray(r.deleted) ? r.deleted : [];
      if (r && r.ok && deleted.length) {
        selectedIds.delete(entry.id);
        resetPendingDelete();
        showPanelNote('已删除条目：' + label);
        await loadList();
      } else {
        const err = r && Array.isArray(r.failed) && r.failed[0] && r.failed[0].error;
        setDetailStatus('删除失败：' + (err || (r && r.error) || '未知错误'));
      }
    } catch (e) {
      setDetailStatus('删除失败：' + ((e && e.message) || e));
    }
  }

  function exportPayload() {
    return selectedIds.size ? { ids: Array.from(selectedIds) } : {};
  }

  async function doExport(kind) {
    const payload = exportPayload();
    const scope = selectedIds.size ? ('所选 ' + selectedIds.size + ' 条') : '全部条目';
    try {
      let r;
      if (kind === 'markdown') {
        if (!API.kbExportMarkdown) { showPanelNote('当前环境不支持导出'); return; }
        r = await API.kbExportMarkdown(payload);
      } else {
        if (!API.kbExportBackup) { showPanelNote('当前环境不支持备份'); return; }
        r = await API.kbExportBackup(payload);
      }
      if (r && r.canceled) return;
      if (r && r.ok) {
        const label = kind === 'markdown' ? '已导出 Markdown' : '已备份 JSON';
        showPanelNote(label + '（' + (r.count || 0) + ' 条，' + scope + '）：' + (r.path || ''));
      } else {
        showPanelNote('导出失败：' + ((r && r.error) || '未知错误'));
      }
    } catch (e) {
      showPanelNote('导出失败：' + ((e && e.message) || e));
    }
  }

  async function doImportBackup() {
    if (!API.kbImportBackup) { showPanelNote('当前环境不支持导入备份'); return; }
    if (!window.confirm('从 JSON 备份导入？\n备份中的条目会还原为新的文字收藏（写入 TextClips），已有收藏不会被覆盖；标签与笔记一并恢复。')) return;
    try {
      const r = await API.kbImportBackup();
      if (r && r.canceled) return;
      if (r && r.ok) {
        showPanelNote('已导入 ' + (r.imported || 0) + ' 条' +
          (r.skipped ? '，跳过 ' + r.skipped + ' 条' : '') +
          (r.failed ? '，失败 ' + r.failed + ' 条' : ''));
        await loadList();
      } else {
        showPanelNote('导入失败：' + ((r && r.error) || '未知错误'));
      }
    } catch (e) {
      showPanelNote('导入失败：' + ((e && e.message) || e));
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

  // 供智能体回答里的 mb-kb://entry/<id> 引用链接调用：打开面板并定位条目
  async function openEntry(id) {
    buildPanel();
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    if (window.mbFloatPanels) window.mbFloatPanels.open(PANEL_ID);
    panel.classList.remove('hidden');
    positionPanel();
    await loadList();
    await openDetail(String(id || ''));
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

  document.addEventListener('click', (e) => {
    const menu = document.getElementById('mb-kb-backup-menu');
    if (!menu || menu.classList.contains('hidden')) return;
    const inWrap = e.target && e.target.closest ? e.target.closest('.kb-backup-wrap') : null;
    if (!inWrap) hideBackupMenu();
  });
  window.addEventListener('resize', positionPanel);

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

  init();
  // 注入时机可能早于工具栏按钮就绪，做一次延迟兜底
  if (!document.getElementById(BTN_ID)) {
    setTimeout(createButton, 300);
  }

  window.mbKnowledgeBaseUI = {
    open: showPanel,
    close: hidePanel,
    refresh: refreshEntries,
    openEntry: openEntry
  };
})();
