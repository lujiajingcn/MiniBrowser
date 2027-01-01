(function () {
  if (window.__mbNotesUI) return;
  const API = window.electronAPI;
  if (!API || !API.noteList) return; // 老环境/诊断窗口没有桥接，静默退出

  const STYLE_ID = 'mb-notes-ui-style';
  const PANEL_ID = 'mb-notes-panel';
  const BTN_ID = 'mb-notes-btn';
  const AUTOSAVE_MS = 1200;

  let notes = [];
  let notebooks = [];
  let tags = [];
  let totalCount = 0;
  let state = { query: '', notebook: 'all', tag: '', sort: 'updated' };
  let current = null;      // 编辑中的完整笔记（id 为空表示新建）
  let dirty = false;
  let previewOn = false;
  let searchTimer = 0;
  let saveTimer = 0;
  let pendingDelete = false;
  let pendingDeleteTimer = 0;
  let editSeq = 0;   // 每次用户输入 +1，用来判断保存期间是否又有改动
  let saveSeq = 0;   // 每次发起保存 +1，用来丢弃过期的保存结果
  let busy = false;  // 切换笔记（新建/打开/返回/预览）期间忽略新的切换点击

  function $(sel) { return document.querySelector(sel); }

  // ---------------- 样式 ----------------
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const css = [
      '#mb-notes-panel{position:absolute;right:12px;top:120px;width:520px;max-width:calc(100vw - 24px);max-height:76vh;background:#fff;border:1px solid #d0d7de;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.2);display:flex;flex-direction:column;overflow:hidden;z-index:20;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2328;-webkit-app-region:no-drag}',
      '#mb-notes-panel.hidden{display:none}',
      '#mb-notes-panel *{box-sizing:border-box}',
      '#mb-notes-panel header{display:flex;align-items:center;gap:6px;padding:9px 12px;border-bottom:1px solid #eaeef2;font-weight:600;flex-shrink:0}',
      '#mb-notes-panel header .nt-title{flex:1;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mb-notes-panel button{border:1px solid #d0d7de;background:#f6f8fa;color:#24292f;border-radius:5px;padding:3px 8px;cursor:pointer;font-size:12px;font-weight:400;white-space:nowrap}',
      '#mb-notes-panel button:hover{background:#eef1f4}',
      '#mb-notes-panel button.primary{border-color:#0969da;background:#0969da;color:#fff}',
      '#mb-notes-panel button.primary:hover{background:#0860c9}',
      '#mb-notes-panel button.danger{border-color:#f0c3c7;color:#cf222e}',
      '#mb-notes-panel button.danger.armed{background:#cf222e;border-color:#cf222e;color:#fff}',
      '.nt-filters{display:flex;gap:6px;padding:8px 12px 4px;flex-shrink:0}',
      '.nt-filters input[type="search"]{flex:1;min-width:0;border:1px solid #d0d7de;border-radius:6px;padding:6px 9px;font:inherit;outline:none;background:#fff;color:#1f2328}',
      '.nt-filters input[type="search"]:focus,.nt-field input:focus,.nt-field textarea:focus{border-color:#0969da}',
      '.nt-filters select{border:1px solid #d0d7de;border-radius:6px;padding:5px 6px;font:inherit;font-size:12px;background:#fff;color:#1f2328;outline:none}',
      '.nt-tagbar{display:flex;flex-wrap:wrap;gap:5px;padding:4px 12px 7px;max-height:60px;overflow:auto;flex-shrink:0}',
      '.nt-tagbar .nt-chip{border:1px solid #d0d7de;background:#f6f8fa;color:#57606a;border-radius:10px;padding:1px 8px;font-size:11px;cursor:pointer;white-space:nowrap}',
      '.nt-tagbar .nt-chip:hover{border-color:#0969da;color:#0969da}',
      '.nt-tagbar .nt-chip.active{background:#0969da;border-color:#0969da;color:#fff}',
      '.nt-stats{padding:0 12px 6px;font-size:11px;color:#8b949e;flex-shrink:0}',
      '.nt-body{flex:1;min-height:0;overflow:auto;border-top:1px solid #eaeef2}',
      '.nt-list{padding:6px}',
      '.nt-item{border:1px solid #eaeef2;border-radius:8px;padding:8px 9px;margin-bottom:6px;cursor:pointer;background:#fff}',
      '.nt-item:hover{border-color:#0969da;background:#f6faff}',
      '.nt-item .nt-item-title{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-bottom:2px}',
      '.nt-item .nt-item-meta{display:flex;align-items:center;gap:6px;font-size:11px;color:#57606a;margin-bottom:3px}',
      '.nt-item .nt-nb{border-radius:4px;padding:1px 6px;font-size:10px;font-weight:600;background:#fde68a;color:#92400e;white-space:nowrap}',
      '.nt-item .nt-time{margin-left:auto;white-space:nowrap;color:#8b949e}',
      '.nt-item .nt-preview{font-size:12px;color:#57606a;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}',
      '.nt-item .nt-item-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}',
      '.nt-item .nt-item-tag{font-size:10px;background:#eef1f4;color:#57606a;border-radius:4px;padding:0 5px}',
      '.nt-empty{color:#8b949e;text-align:center;padding:30px 12px;font-size:12px}',
      '.nt-editor{display:flex;flex-direction:column;height:100%}',
      '.nt-editor-head{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid #eaeef2;flex-shrink:0}',
      '.nt-editor-head .nt-status{font-size:11px;color:#8b949e;margin-left:auto;white-space:nowrap}',
      '.nt-field{padding:8px 12px 0;display:flex;flex-direction:column;gap:4px}',
      '.nt-field label{font-size:11px;color:#57606a}',
      '.nt-field input,.nt-field textarea{width:100%;border:1px solid #d0d7de;border-radius:6px;padding:6px 8px;font:inherit;font-size:13px;background:#fff;color:#1f2328;outline:none}',
      '.nt-field textarea{min-height:230px;resize:vertical;line-height:1.7;font-family:ui-monospace,SFMono-Regular,Consolas,"Microsoft YaHei",monospace}',
      '.nt-source{padding:6px 12px 0;font-size:11px;color:#8b949e;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.nt-editor-foot{display:flex;align-items:center;gap:8px;padding:10px 12px;flex-shrink:0}',
      '.nt-preview{padding:10px 12px;font-size:13px;line-height:1.7;overflow-wrap:anywhere;user-select:text}',
      '.nt-preview h1,.nt-preview h2,.nt-preview h3{margin:.6em 0 .3em}',
      '.nt-preview pre{background:#f6f8fa;border-radius:6px;padding:8px;overflow:auto}',
      '.nt-preview code{background:#f6f8fa;border-radius:3px;padding:0 3px}',
      '.nt-preview blockquote{border-left:3px solid #d0d7de;margin:.4em 0;padding-left:10px;color:#57606a}',
      '.nt-preview img{max-width:100%}',
      '@media(prefers-color-scheme:dark){',
      '#mb-notes-panel{background:#161b22;border-color:#30363d;color:#e6edf3}',
      '#mb-notes-panel header,.nt-body,.nt-editor-head{border-color:#30363d}',
      '#mb-notes-panel button{background:#21262d;border-color:#30363d;color:#e6edf3}',
      '#mb-notes-panel button.primary{background:#0969da;border-color:#0969da;color:#fff}',
      '.nt-filters input[type="search"],.nt-filters select,.nt-field input,.nt-field textarea{background:#0d1117;border-color:#30363d;color:#e6edf3}',
      '.nt-tagbar .nt-chip{background:#21262d;border-color:#30363d;color:#9da7b3}',
      '.nt-item{background:#161b22;border-color:#30363d}',
      '.nt-item:hover{background:#1c2430}',
      '.nt-item .nt-preview,.nt-item .nt-item-meta,.nt-field label,.nt-stats,.nt-source{color:#8b949e}',
      '.nt-item .nt-item-title{color:#e6edf3}',
      '.nt-item .nt-item-tag{background:#21262d;color:#c9d1d9}',
      '.nt-preview pre,.nt-preview code{background:#0d1117}',
      '.nt-preview blockquote{border-left-color:#30363d;color:#9da7b3}',
      '}'
    ].join('\n');
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------------- 工具栏入口 ----------------
  function createButton() {
    if (document.getElementById(BTN_ID)) return;
    const kbBtn = document.getElementById('mb-kb-btn');
    const anchor = kbBtn || document.getElementById('text-clips');
    if (!anchor || !anchor.parentNode) return;
    const btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.type = 'button';
    // 入口收进工具栏「更多工具」菜单（按钮仍在 DOM 中，面板定位只依赖 .toolbar）
    btn.className = 'tb-more-item';
    btn.title = '笔记（Markdown 笔记，支持笔记本与标签）';
    btn.setAttribute('aria-label', '笔记');
    btn.innerHTML =
      '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M6 3h8l5 5v13H6z"/>' +
      '<path d="M14 3v5h5"/>' +
      '<path d="M9 12h7"/><path d="M9 16h7"/>' +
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
      '<span class="nt-title">笔记</span>',
      '<button type="button" data-act="new" title="新建笔记">新建</button>',
      '<button type="button" data-act="export" title="导出为 Markdown（当前笔记或全部）">导出</button>',
      '<button type="button" data-act="dir" title="打开笔记目录">目录</button>',
      '<button type="button" data-act="close" title="关闭">×</button>',
      '</header>',
      '<div class="nt-filters">',
      '<input type="search" id="mb-notes-search" placeholder="搜索标题、正文、标签… 空格分隔多个关键词" autocomplete="off">',
      '<select id="mb-notes-nb" title="按笔记本筛选"></select>',
      '<select id="mb-notes-sort" title="排序方式">',
      '<option value="updated">最近修改</option>',
      '<option value="created">创建时间</option>',
      '<option value="relevance">相关度</option>',
      '<option value="title">标题</option>',
      '</select>',
      '</div>',
      '<div class="nt-tagbar" id="mb-notes-tagbar"></div>',
      '<div class="nt-stats" id="mb-notes-stats"></div>',
      '<div class="nt-body" id="mb-notes-body"></div>'
    ].join('');
    document.body.appendChild(panel);

    panel.addEventListener('click', onPanelClick);
    const search = $('#mb-notes-search');
    if (search) {
      search.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          state.query = search.value || '';
          loadList();
        }, 220);
      });
    }
    const nbSel = $('#mb-notes-nb');
    if (nbSel) {
      nbSel.addEventListener('change', () => {
        state.notebook = nbSel.value || 'all';
        loadList();
      });
    }
    const sortSel = $('#mb-notes-sort');
    if (sortSel) {
      sortSel.addEventListener('change', () => {
        state.sort = sortSel.value || 'updated';
        loadList();
      });
    }
  }

  function isPanelVisible() {
    const p = document.getElementById(PANEL_ID);
    return !!p && !p.classList.contains('hidden');
  }

  function showPanel() {
    buildPanel();
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    if (window.mbFloatPanels) window.mbFloatPanels.open(PANEL_ID);
    panel.classList.remove('hidden');
    if (current) renderEditor();
    else loadList();
  }

  function hidePanel() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    flushSave();
    panel.classList.add('hidden');
  }

  function togglePanel() {
    if (isPanelVisible()) hidePanel();
    else showPanel();
  }

  // ---------------- 列表 ----------------
  async function loadList() {
    const body = $('#mb-notes-body');
    if (!body) return;
    let r;
    try {
      r = await API.noteList({
        query: state.query,
        notebook: state.notebook === 'all' ? '' : state.notebook,
        tag: state.tag,
        sort: state.sort,
        limit: 200
      });
    } catch (e) {
      body.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'nt-empty';
      empty.textContent = '读取笔记失败：' + ((e && e.message) || String(e));
      body.appendChild(empty);
      return;
    }
    if (!r || !r.ok) {
      body.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'nt-empty';
      empty.textContent = '读取笔记失败：' + ((r && r.error) || '未知错误');
      body.appendChild(empty);
      return;
    }
    notes = Array.isArray(r.notes) ? r.notes : [];
    notebooks = Array.isArray(r.notebooks) ? r.notebooks : [];
    tags = Array.isArray(r.tags) ? r.tags : [];
    totalCount = Number(r.total) || 0;
    renderFilters();
    renderList();
  }

  function renderFilters() {
    const nbSel = $('#mb-notes-nb');
    if (nbSel) {
      const prev = state.notebook;
      nbSel.textContent = '';
      const all = document.createElement('option');
      all.value = 'all';
      all.textContent = '全部笔记本';
      nbSel.appendChild(all);
      for (const nb of notebooks) {
        const opt = document.createElement('option');
        opt.value = nb.name;
        opt.textContent = nb.name + '（' + nb.count + '）';
        nbSel.appendChild(opt);
      }
      nbSel.value = notebooks.some((n) => n.name === prev) ? prev : 'all';
      state.notebook = nbSel.value;
    }
    const bar = $('#mb-notes-tagbar');
    if (bar) {
      bar.textContent = '';
      if (!tags.length) return;
      for (const t of tags) {
        const chip = document.createElement('span');
        chip.className = 'nt-chip' + (state.tag === t.tag ? ' active' : '');
        chip.textContent = '#' + t.tag + ' ' + t.count;
        chip.setAttribute('data-act', 'tag');
        chip.setAttribute('data-tag', t.tag);
        bar.appendChild(chip);
      }
    }
  }

  function renderList() {
    const body = $('#mb-notes-body');
    const stats = $('#mb-notes-stats');
    if (!body) return;
    body.textContent = '';
    if (stats) {
      stats.textContent = '共 ' + totalCount + ' 条' +
        (notes.length !== totalCount ? '，当前筛选命中 ' + notes.length + ' 条' : '');
    }
    if (!notes.length) {
      const empty = document.createElement('div');
      empty.className = 'nt-empty';
      empty.textContent = totalCount ? '没有匹配的笔记' : '还没有笔记，点右上角「新建」开始写';
      body.appendChild(empty);
      return;
    }
    const list = document.createElement('div');
    list.className = 'nt-list';
    for (const n of notes) {
      const item = document.createElement('div');
      item.className = 'nt-item';
      item.setAttribute('data-act', 'open');
      item.setAttribute('data-id', n.id);

      const title = document.createElement('div');
      title.className = 'nt-item-title';
      title.textContent = n.title || '（无标题）';
      item.appendChild(title);

      const meta = document.createElement('div');
      meta.className = 'nt-item-meta';
      const nb = document.createElement('span');
      nb.className = 'nt-nb';
      nb.textContent = n.notebook || '默认笔记本';
      meta.appendChild(nb);
      const chars = document.createElement('span');
      chars.textContent = (n.chars || 0) + ' 字';
      meta.appendChild(chars);
      const time = document.createElement('span');
      time.className = 'nt-time';
      time.textContent = n.timeText || '';
      meta.appendChild(time);
      item.appendChild(meta);

      if (n.preview) {
        const pv = document.createElement('div');
        pv.className = 'nt-preview';
        pv.textContent = n.preview;
        item.appendChild(pv);
      }
      if (Array.isArray(n.tags) && n.tags.length) {
        const tagRow = document.createElement('div');
        tagRow.className = 'nt-item-tags';
        for (const t of n.tags) {
          const chip = document.createElement('span');
          chip.className = 'nt-item-tag';
          chip.textContent = '#' + t;
          tagRow.appendChild(chip);
        }
        item.appendChild(tagRow);
      }
      list.appendChild(item);
    }
    body.appendChild(list);
  }

  // ---------------- 编辑器 ----------------
  function parseTagsInput(value) {
    return String(value || '')
      .split(/[,，\s]+/)
      .map((t) => t.replace(/^#+/, '').trim())
      .filter(Boolean);
  }

  function startNewNote(seed) {
    const s = seed && typeof seed === 'object' ? seed : {};
    current = {
      id: '',
      title: String(s.title || ''),
      content: String(s.content || ''),
      notebook: String(s.notebook || (state.notebook !== 'all' ? state.notebook : '')),
      tags: Array.isArray(s.tags) ? s.tags : [],
      source: s.source && typeof s.source === 'object' ? s.source : {},
      createdAt: '',
      updatedAt: ''
    };
    dirty = !!current.title || !!current.content;
    previewOn = false;
    clearTimeout(saveTimer);
    resetPendingDelete();
    renderEditor();
    setStatus(current.title || current.content ? '未保存' : '新笔记');
    const titleEl = $('#mb-notes-title');
    if (titleEl) { try { titleEl.focus(); } catch (_) { /* ignore */ } }
  }

  async function openNote(id) {
    let r;
    try {
      r = await API.noteGet(id);
    } catch (e) {
      r = { ok: false, error: (e && e.message) || String(e) };
    }
    if (!r || !r.ok || !r.note) {
      const body = $('#mb-notes-body');
      if (body) {
        body.textContent = '';
        const empty = document.createElement('div');
        empty.className = 'nt-empty';
        empty.textContent = '打开笔记失败：' + ((r && r.error) || '未知错误');
        body.appendChild(empty);
      }
      return;
    }
    current = r.note;
    dirty = false;
    previewOn = false;
    resetPendingDelete();
    renderEditor();
  }

  function renderEditor() {
    const body = $('#mb-notes-body');
    if (!body || !current) return;
    body.textContent = '';

    const wrap = document.createElement('div');
    wrap.className = 'nt-editor';

    const head = document.createElement('div');
    head.className = 'nt-editor-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.setAttribute('data-act', 'back');
    back.textContent = '← 返回列表';
    head.appendChild(back);
    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.setAttribute('data-act', 'preview');
    previewBtn.textContent = previewOn ? '编辑' : '预览';
    head.appendChild(previewBtn);
    const status = document.createElement('span');
    status.className = 'nt-status';
    status.id = 'mb-notes-status';
    status.textContent = current.id ? (dirty ? '未保存' : '已保存') : '新笔记';
    head.appendChild(status);
    wrap.appendChild(head);

    if (previewOn) {
      const pv = document.createElement('div');
      pv.className = 'nt-preview';
      pv.id = 'mb-notes-preview';
      pv.textContent = '渲染中…';
      wrap.appendChild(pv);
      renderPreview(pv);
    } else {
      const titleField = document.createElement('div');
      titleField.className = 'nt-field';
      const titleLabel = document.createElement('label');
      titleLabel.textContent = '标题（留空则取正文首行）';
      titleField.appendChild(titleLabel);
      const titleInput = document.createElement('input');
      titleInput.id = 'mb-notes-title';
      titleInput.type = 'text';
      titleInput.maxLength = 200;
      titleInput.value = current.title || '';
      titleInput.addEventListener('input', () => { current.title = titleInput.value; markDirty(); });
      titleField.appendChild(titleInput);
      wrap.appendChild(titleField);

      const nbField = document.createElement('div');
      nbField.className = 'nt-field';
      const nbLabel = document.createElement('label');
      nbLabel.textContent = '笔记本';
      nbField.appendChild(nbLabel);
      const nbInput = document.createElement('input');
      nbInput.id = 'mb-notes-notebook';
      nbInput.type = 'text';
      nbInput.maxLength = 60;
      nbInput.setAttribute('list', 'mb-notes-nb-list');
      nbInput.value = current.notebook || '';
      nbInput.placeholder = '默认笔记本';
      nbInput.addEventListener('input', () => { current.notebook = nbInput.value; markDirty(); });
      nbField.appendChild(nbInput);
      const datalist = document.createElement('datalist');
      datalist.id = 'mb-notes-nb-list';
      for (const nb of notebooks) {
        const opt = document.createElement('option');
        opt.value = nb.name;
        datalist.appendChild(opt);
      }
      nbField.appendChild(datalist);
      wrap.appendChild(nbField);

      const tagField = document.createElement('div');
      tagField.className = 'nt-field';
      const tagLabel = document.createElement('label');
      tagLabel.textContent = '标签（多个用逗号或空格分隔）';
      tagField.appendChild(tagLabel);
      const tagInput = document.createElement('input');
      tagInput.id = 'mb-notes-tags';
      tagInput.type = 'text';
      tagInput.value = (current.tags || []).join(', ');
      tagInput.addEventListener('input', () => {
        current.tags = parseTagsInput(tagInput.value);
        markDirty();
      });
      tagField.appendChild(tagInput);
      wrap.appendChild(tagField);

      const src = current.source || {};
      if (src.url || src.docKey || src.quote) {
        const srcLine = document.createElement('div');
        srcLine.className = 'nt-source';
        srcLine.textContent = '来源：' + (src.title || src.url || src.docKey || '');
        srcLine.title = src.url || src.docKey || '';
        wrap.appendChild(srcLine);
      }

      const bodyField = document.createElement('div');
      bodyField.className = 'nt-field';
      const bodyLabel = document.createElement('label');
      bodyLabel.textContent = '正文（Markdown）';
      bodyField.appendChild(bodyLabel);
      const textarea = document.createElement('textarea');
      textarea.id = 'mb-notes-content';
      textarea.value = current.content || '';
      textarea.placeholder = '支持 Markdown 语法；Ctrl+S 保存';
      textarea.addEventListener('input', () => { current.content = textarea.value; markDirty(); });
      textarea.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
          e.preventDefault();
          flushSave(true);
        }
      });
      bodyField.appendChild(textarea);
      wrap.appendChild(bodyField);
    }

    const foot = document.createElement('div');
    foot.className = 'nt-editor-foot';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'primary';
    saveBtn.setAttribute('data-act', 'save');
    saveBtn.textContent = '保存';
    foot.appendChild(saveBtn);
    if (current.id) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger';
      delBtn.id = 'mb-notes-del';
      delBtn.setAttribute('data-act', 'delete');
      delBtn.textContent = '删除';
      delBtn.title = '删除该笔记（移入回收站）';
      foot.appendChild(delBtn);
    }
    wrap.appendChild(foot);

    body.appendChild(wrap);
  }

  async function renderPreview(el) {
    const src = current ? String(current.content || '') : '';
    if (!src.trim()) {
      el.textContent = '（空）';
      return;
    }
    if (API.agentRenderMarkdown) {
      try {
        // 主进程 renderMarkdownSafe：丢弃原始 HTML、拦截 javascript: 链接
        const html = await API.agentRenderMarkdown(src);
        if (typeof html === 'string' && html) {
          el.innerHTML = html;
          return;
        }
      } catch (_) { /* 渲染失败退回纯文本 */ }
    }
    el.textContent = src;
  }

  function setStatus(text) {
    const status = $('#mb-notes-status');
    if (status) status.textContent = text;
  }

  function focusEditor() {
    const el = $('#mb-notes-content') || $('#mb-notes-title');
    if (el) { try { el.focus(); } catch (_) { /* ignore */ } }
  }

  /** 新建笔记首次保存成功后补出「删除」按钮；只追加节点，不重建编辑器（避免打断输入焦点）。 */
  function ensureDeleteButton() {
    const delBtn = $('#mb-notes-del');
    const foot = document.querySelector('#mb-notes-panel .nt-editor-foot');
    if (delBtn || !current || !current.id || !foot) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'danger';
    btn.id = 'mb-notes-del';
    btn.setAttribute('data-act', 'delete');
    btn.textContent = '删除';
    btn.title = '删除该笔记（移入回收站）';
    foot.appendChild(btn);
  }

  function markDirty() {
    dirty = true;
    editSeq += 1;
    setStatus('未保存');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { flushSave(false); }, AUTOSAVE_MS);
  }

  /**
   * 保存当前笔记。返回 true 表示「可以继续切换」（已保存 / 无需保存），false 表示保存失败。
   *
   * 手动保存（点「保存」/Ctrl+S）永远给出反馈：内容为空会提示并聚焦正文，
   * 即使没有未保存改动也会真正写一次盘，避免「点了没反应」。
   * 自动保存只在有改动时写盘。
   */
  async function flushSave(manual) {
    clearTimeout(saveTimer);
    if (!current) return true;
    if (!dirty && !manual) return true;

    const target = current;   // 保存期间用户可能已新建/切换笔记
    const myEdit = editSeq;   // 保存期间用户可能又改了内容
    const mySave = ++saveSeq;
    const payload = {
      id: target.id || '',
      title: target.title || '',
      content: target.content || '',
      notebook: target.notebook || '',
      tags: Array.isArray(target.tags) ? target.tags : [],
      source: target.source || {}
    };

    if (!payload.title.trim() && !payload.content.trim()) {
      setStatus('内容为空，未保存');
      if (manual) focusEditor();
      return true; // 空笔记不算保存失败，允许继续切换
    }

    let r;
    try {
      r = await API.noteSave(payload);
    } catch (e) {
      r = { ok: false, error: (e && e.message) || String(e) };
    }

    // 已经切到别的笔记、或有更新的保存请求在飞：丢弃这次结果，绝不覆盖当前编辑态
    if (current !== target || mySave !== saveSeq) return true;

    if (!r || !r.ok || !r.note) {
      setStatus('保存失败：' + ((r && r.error) || '未知错误'));
      return false;
    }

    // 只回填服务端确定的东西；标题/正文保留用户当前输入（保存期间可能又改了）
    target.id = r.note.id;
    target.createdAt = r.note.createdAt;
    target.updatedAt = r.note.updatedAt;
    target.tags = r.note.tags;
    target.notebook = r.note.notebook;
    if (!target.title && r.note.title) target.title = r.note.title;

    if (editSeq === myEdit) {
      dirty = false;
      setStatus(manual ? '已保存' : '已自动保存');
    } else {
      dirty = true;
      setStatus('未保存（保存期间又有改动）');
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => { flushSave(false); }, AUTOSAVE_MS);
    }
    ensureDeleteButton();
    return true;
  }

  /** 切换笔记前先落盘；失败就留在当前编辑器，避免丢改动。 */
  async function switchAfterSave(fn) {
    if (busy) return;
    busy = true;
    try {
      const ok = await flushSave(false);
      if (ok) fn();
    } finally {
      busy = false;
    }
  }

  function resetPendingDelete() {
    pendingDelete = false;
    clearTimeout(pendingDeleteTimer);
    const btn = $('#mb-notes-del');
    if (btn) {
      btn.classList.remove('armed');
      btn.textContent = '删除';
    }
  }

  async function onDeleteClick() {
    if (!current || !current.id) return;
    const btn = $('#mb-notes-del');
    if (!pendingDelete) {
      pendingDelete = true;
      if (btn) {
        btn.classList.add('armed');
        btn.textContent = '确认删除';
      }
      pendingDeleteTimer = setTimeout(resetPendingDelete, 3000);
      return;
    }
    resetPendingDelete();
    let r;
    try {
      r = await API.noteDelete({ ids: [current.id] });
    } catch (e) {
      r = { ok: false, error: (e && e.message) || String(e) };
    }
    if (!r || !r.ok) {
      const status = $('#mb-notes-status');
      if (status) status.textContent = '删除失败：' + ((r && r.error) || '未知错误');
      return;
    }
    current = null;
    dirty = false;
    loadList();
  }

  // ---------------- 事件 ----------------
  async function onPanelClick(e) {
    const target = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!target) return;
    const panel = document.getElementById(PANEL_ID);
    if (!panel || !panel.contains(target)) return;
    const act = target.getAttribute('data-act');
    if (act === 'close') { hidePanel(); return; }
    if (act === 'new') { switchAfterSave(() => startNewNote()); return; }
    if (act === 'dir') { if (API.noteReveal) API.noteReveal(); return; }
    if (act === 'export') {
      const ids = current && current.id ? [current.id] : [];
      if (API.noteExport) API.noteExport({ ids });
      return;
    }
    if (act === 'tag') {
      const tag = target.getAttribute('data-tag') || '';
      state.tag = state.tag === tag ? '' : tag;
      loadList();
      return;
    }
    if (act === 'open') {
      const id = target.getAttribute('data-id') || '';
      switchAfterSave(() => openNote(id));
      return;
    }
    if (act === 'back') {
      switchAfterSave(() => {
        current = null;
        dirty = false;
        loadList();
      });
      return;
    }
    if (act === 'preview') {
      switchAfterSave(() => {
        previewOn = !previewOn;
        renderEditor();
      });
      return;
    }
    if (act === 'save') { flushSave(true); return; }
    if (act === 'delete') { onDeleteClick(); }
  }

  // ---------------- 对外入口（供划词菜单/知识库面板调用） ----------------
  window.__mbNotesUI = {
    open: showPanel,
    close: hidePanel,
    toggle: togglePanel,
    /** 用给定内容新建一条笔记并打开编辑器。 */
    createFrom: (seed) => {
      switchAfterSave(() => {
        showPanel();
        startNewNote(seed || {});
      });
    }
  };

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

  function boot() {
    createButton();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
  // 工具栏可能由 renderer 稍后渲染：再补一次，找不到就放弃
  setTimeout(boot, 1500);
})();
