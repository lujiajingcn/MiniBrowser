'use strict';

/**
 * 「文档全文」跨库检索 UI（宿主渲染进程，普通 <script>，由 preload.js 注入）。
 *
 * 作用：在知识库面板里零侵入地追加一块「文档全文」检索区——知识库搜的是
 * 收藏/标注/笔记，这里补上 BookIndex 全部文档索引（含扫描页 OCR 文本），
 * 回答「我在哪本书里读到过 XX」。共用面板顶部的搜索框，输入即查。
 *
 * 零侵入约定（与 session-doc-ui.js 同一口径）：不改 knowledge-base-ui.js，
 * 只观察 DOM 追加自己的块；样式全内联、id 前缀 mb-bsa- 防冲突。
 * 点击结果用 renderer.js 的全局 createTab(url) 打开文档（打包/开发同一上下文）。
 */
(function () {
  if (window.__mbBookSearchUI) return;
  window.__mbBookSearchUI = true;

  const API = window.electronAPI;
  if (!API || !API.bookSearchAll) return; // 老环境/诊断窗口没有桥接，静默退出

  const PANEL_ID = 'mb-kb-panel';
  const BLOCK_ID = 'mb-bsa-block';
  const STYLE_ID = 'mb-bsa-style';

  // 扩展名 → mb-view kind（与 content-convert.js EXT_TO_KIND 同口径的本地副本）
  const EXT_TO_KIND = {
    md: 'markdown', markdown: 'markdown',
    epub: 'epub', mobi: 'mobi', azw: 'azw', azw3: 'azw3',
    docx: 'docx', xlsx: 'xlsx', pptx: 'pptx', rtf: 'rtf', csv: 'csv',
    cbz: 'cbz', fb2: 'fb2'
  };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function filePathToUrl(fp) {
    const p = String(fp || '');
    const ext = (p.split('.').pop() || '').toLowerCase();
    if (ext === 'pdf') return 'mb-view://pdf/' + encodeURIComponent(p);
    const kind = EXT_TO_KIND[ext];
    if (kind) return 'mb-view://' + kind + '/' + encodeURIComponent(p);
    // 其余（html/txt 等）回落 file://
    const norm = p.replace(/\\/g, '/');
    return 'file:///' + norm.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent =
      '#' + BLOCK_ID + '{border-top:1px solid rgba(128,128,128,.25);padding:6px 12px 8px;font-size:12px;flex-shrink:0;max-height:38%;overflow:auto}' +
      '#' + BLOCK_ID + ' .mb-bsa-hd{display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;color:inherit;opacity:.75;padding:2px 0}' +
      '#' + BLOCK_ID + ' .mb-bsa-doc{margin-top:4px;padding:4px 6px;border-radius:6px;background:rgba(128,128,128,.08)}' +
      '#' + BLOCK_ID + ' .mb-bsa-title{font-weight:600;cursor:pointer}' +
      '#' + BLOCK_ID + ' .mb-bsa-title:hover{text-decoration:underline}' +
      '#' + BLOCK_ID + ' .mb-bsa-hit{margin-top:2px;padding-left:14px;cursor:pointer;color:inherit;opacity:.85;line-height:1.5;overflow-wrap:anywhere}' +
      '#' + BLOCK_ID + ' .mb-bsa-hit:hover{opacity:1;background:rgba(128,128,128,.12);border-radius:4px}' +
      '#' + BLOCK_ID + ' .mb-bsa-ocr{font-size:10px;border:1px solid currentColor;border-radius:3px;padding:0 3px;margin-right:4px;opacity:.7}' +
      '#' + BLOCK_ID + ' .mb-bsa-empty{opacity:.6;padding:2px 0}';
    document.head.appendChild(st);
  }

  function openDoc(filePath) {
    const url = filePathToUrl(filePath);
    try {
      if (typeof window.createTab === 'function') window.createTab(url, true);
      else if (typeof toast === 'function') toast('无法打开文档（缺少 createTab）');
    } catch (e) {
      try { if (typeof toast === 'function') toast('打开文档失败：' + e.message); } catch (_) { /* ignore */ }
    }
  }

  function renderBlock(block, res) {
    const list = (res && res.ok && Array.isArray(res.docs)) ? res.docs : [];
    const totalHits = (res && res.ok && Number(res.totalHits)) || 0;
    let html = '<div class="mb-bsa-hd"><b>📚 文档全文</b>' +
      (list.length ? '<span>命中 ' + esc(String(totalHits)) + ' 页 / ' + esc(String(list.length)) + ' 本</span>' : '') +
      '<span style="flex:1"></span><span>点结果打开文档</span></div>';
    if (!list.length) {
      html += '<div class="mb-bsa-empty">' + (res && !res.ok ? esc(res.error || '') : '本地文档全文里没有命中') + '</div>';
    } else {
      for (const d of list) {
        html += '<div class="mb-bsa-doc" data-fp="' + esc(d.filePath) + '">' +
          '<div class="mb-bsa-title" data-fp="' + esc(d.filePath) + '">📖 ' + esc(d.title || d.filePath.split(/[\\/]/).pop() || '未命名') +
          '（' + esc(String(d.totalHits)) + ' 页命中）</div>';
        for (const h of (d.hits || [])) {
          html += '<div class="mb-bsa-hit" data-fp="' + esc(d.filePath) + '">' +
            (h.fromOcr ? '<span class="mb-bsa-ocr">OCR</span>' : '') +
            '第 ' + esc(String(h.page)) + ' 页：' + esc(h.snippet) + '</div>';
        }
        html += '</div>';
      }
    }
    block.innerHTML = html;
    const hd = block.querySelector('.mb-bsa-hd');
    hd.addEventListener('click', () => {
      const collapsed = block.dataset.collapsed === '1';
      block.dataset.collapsed = collapsed ? '' : '1';
      for (const el of block.querySelectorAll('.mb-bsa-doc, .mb-bsa-empty')) {
        el.style.display = collapsed ? '' : 'none';
      }
    });
    for (const el of block.querySelectorAll('[data-fp]')) {
      el.addEventListener('click', () => openDoc(el.getAttribute('data-fp')));
    }
  }

  let timer = 0;
  let seq = 0;
  let lastQuery = '';

  async function runSearch(query, block) {
    const mySeq = ++seq;
    let res = null;
    try { res = await API.bookSearchAll({ query }); } catch (e) { res = { ok: false, error: String(e && e.message || e) }; }
    if (mySeq !== seq) return; // 过期响应丢弃
    renderBlock(block, res);
  }

  function attach(panel) {
    ensureStyle();
    if (document.getElementById(BLOCK_ID)) return;
    const filters = panel.querySelector('.kb-filters');
    if (!filters) return;
    const block = document.createElement('div');
    block.id = BLOCK_ID;
    block.dataset.collapsed = '1';
    block.style.display = 'none';
    if (filters.nextSibling) panel.insertBefore(block, filters.nextSibling);
    else panel.appendChild(block);

    const search = panel.querySelector('#mb-kb-search');
    if (!search) return;
    search.addEventListener('input', () => {
      const q = (search.value || '').trim();
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (q === lastQuery) return;
        lastQuery = q;
        if (!q) { block.style.display = 'none'; block.innerHTML = ''; return; }
        block.style.display = '';
        block.dataset.collapsed = '';
        runSearch(q, block);
      }, 350);
    });
  }

  // KB 面板按需创建：观察 DOM 出现后再挂自己的块
  const tryAttach = () => {
    const panel = document.getElementById(PANEL_ID);
    if (panel) attach(panel);
  };
  tryAttach();
  const mo = new MutationObserver(tryAttach);
  mo.observe(document.documentElement, { childList: true, subtree: true });
})();
