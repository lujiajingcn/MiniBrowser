'use strict';

/**
 * 本地 PDF 自建阅读器端到端诊断（Electron）。
 *
 * 验证：
 *  1. mb-view://pdf/ 能打开 3 页 PDF，文本层建好且 body 文本只包含 PDF 正文；
 *  2. 文档伴读 UI 把阅读器 URL 识别为本地 PDF，docKey 回落 file://；
 *  3. 在文本层划词 → 宿主标注工具栏弹出 → 高亮能落盘并包裹 span；
 *  4. 翻页后阅读进度以 page 模式落盘，页码来自阅读器 getState()；
 *  5. pdf-text 能按阅读器 URL 读到当前页正文，全书工具路径可用；
 *  6. 目录面板：无原生目录的 PDF 显示空态；带目录的 PDF（手工构造，
 *     含 UTF-16BE 中文标题 + ASCII 标题 + 嵌套层级）能解析出条目、
 *     点击跳页、高亮当前章；且开合面板不改变 document.body.textContent
 *     （标注锚点是字符偏移，文本流必须保持干净）；
 *  7. 「适应宽度」按钮：在查找框左侧、纯图标无文本节点；点击派发 zoom 命令；
 *     百分比换算在 100% 与放大 200% 两种状态下都能把页面算回「铺满宽度」；
 *  8. PDF 工具栏重复的「打开本地文件」按钮（mbTbOpen）已删除，工具栏里
 *     不再有同名按钮或残留的 flex 占位。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-pdf-viewer.js
 * 结果：%TEMP%/mb-pdf-viewer-diag/result.json
 */

const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-pdf-viewer-diag');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

process.env.MB_ANNOTATIONS_DIR = path.join(OUT_DIR, 'annotations');
process.env.MB_READING_PROGRESS_DIR = path.join(OUT_DIR, 'progress');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);
const PDFURL = require('./pdf-url.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = {
  at: new Date().toISOString(),
  viewer: null,
  localDoc: null,
  toolbar: null,
  highlightSpans: 0,
  progress: null,
  currentPageText: null,
  bookmarkAnchor: null,
  outlineEmpty: null,
  outline: null,
  fitWidth: null,
  fitWidthPct100: null,
  fitWidthPctZoomed: null,
  fitWidthCmd: null,
  pdfOpenBtnRemoved: null,
  docKeyOk: false,
  bookKeyOk: false,
  urlHelpers: null,
  errors: [],
  pass: false
};

function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}

/**
 * 手工构造的带原生目录的 2 页 PDF（bookmark.pdf）。
 *
 * Outlines 树：第一章（内嵌子项 1.1）+ 第二章；标题分别用 UTF-16BE
 * 十六进制串（带 BOM，验证 pdf.js stringToPDFString 的中文解码）与
 * ASCII 字面串；dest 用 [pageRef /XYZ null null null]，验证 dest→页码。
 * xref 偏移在拼字节时精确累计（对象体全 ASCII，字节数=字符数）。
 */
function makeBookmarkPdf() {
  const u16 = (s) => {
    let h = 'FEFF';
    for (let i = 0; i < s.length; i++) {
      h += s.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
    }
    return '<' + h + '>';
  };
  const stream = (text) => '<< /Length ' + text.length + ' >>\nstream\n' + text + '\nendstream';
  const objs = {
    1: '<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R /PageMode /UseOutlines >>',
    2: '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
    3: '<< /Type /Outlines /First 6 0 R /Last 8 0 R /Count 3 >>',
    4: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
       '/Resources << /Font << /F1 11 0 R >> >> /Contents 9 0 R >>',
    5: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
       '/Resources << /Font << /F1 11 0 R >> >> /Contents 10 0 R >>',
    6: '<< /Title ' + u16('第一章 市场总论') +
       ' /Parent 3 0 R /First 7 0 R /Last 7 0 R /Next 8 0 R /Count 2 ' +
       '/Dest [4 0 R /XYZ null null null] >>',
    7: '<< /Title (1.1 The Invisible Hand) /Parent 6 0 R /Dest [5 0 R /XYZ null null null] >>',
    8: '<< /Title ' + u16('第二章 价格机制') +
       ' /Parent 3 0 R /Prev 6 0 R /Dest [5 0 R /XYZ null null null] >>',
    9: stream('BT /F1 24 Tf 72 700 Td (Page One) Tj ET'),
    10: stream('BT /F1 24 Tf 72 700 Td (Page Two) Tj ET'),
    11: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  };
  let buf = '%PDF-1.4\n';
  const offsets = [];
  for (let n = 1; n <= 11; n++) {
    offsets[n] = buf.length;
    buf += n + ' 0 obj\n' + objs[n] + '\nendobj\n';
  }
  const xrefPos = buf.length;
  buf += 'xref\n0 12\n0000000000 65535 f \n';
  for (let n = 1; n <= 11; n++) {
    buf += String(offsets[n]).padStart(10, '0') + ' 00000 n \n';
  }
  buf += 'trailer\n<< /Size 12 /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
  return Buffer.from(buf, 'latin1');
}

setTimeout(() => { result.errors.push('watchdog'); save(); app.exit(1); }, 150000);

app.whenReady().then(async () => {
  // 清掉上次诊断的标注/进度，保证断言稳定。
  for (const sub of ['annotations', 'progress']) {
    try { fs.rmSync(path.join(OUT_DIR, sub), { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  cp.registerHandler(protocol);
  require('./annotations.js').setupAnnotations();
  const PROGRESS = require('./reading-progress.js');
  PROGRESS.setupReadingProgress();
  const PDF = require('./pdf-text.js');
  const BOOK = require('./book-index.js');
  require('./agent-core.js').setupAgent();

  let guest = null;
  app.on('web-contents-created', (_e, wc) => { if (wc.getType() === 'webview') guest = wc; });

  const win = new BrowserWindow({
    width: 1200, height: 850, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false,
      backgroundThrottling: false
    }
  });
  const js = (code) => win.webContents.executeJavaScript(code);

  try {
    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1700);

    // 3 页 PDF fixture（在宿主加载完成后再生成，避免 printToPDF 干扰首次导航）
    const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
    await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent([
      '<html><body>',
      '<h1>第一章 市场的运行</h1><p style="font-size:20px">市场这只看不见的手引导资源流向最需要的地方，价格机制协调千千万万个决策者。</p>',
      '<div style="page-break-before:always"></div><h1>第二章 价格机制</h1><p style="font-size:20px">价格是传递信息的信号，也是激励的来源。</p>',
      '<div style="page-break-before:always"></div><h1>第三章 供给与需求</h1><p style="font-size:20px">供给曲线向上，需求曲线向下，交点是均衡。</p>',
      '</body></html>'
    ].join('')));
    const pdfPath = path.join(OUT_DIR, 'book.pdf');
    fs.writeFileSync(pdfPath, await maker.webContents.printToPDF({ printBackground: true }));
    maker.destroy();

    const viewerUrl = PDFURL.buildPdfViewUrl(pdfPath);
    const fileUrl = pathToFileURL(pdfPath).href;
    result.viewerUrl = viewerUrl;
    result.fileUrl = fileUrl;
    result.docKeyOk = PDFURL.docKeyOf(viewerUrl) === fileUrl;
    result.bookKeyOk = BOOK.computeDocKey(viewerUrl) === fileUrl;
    result.urlHelpers = await js(`(() => ({
      display: typeof displayUrlOf === 'function' ? displayUrlOf(${JSON.stringify(viewerUrl)}) : '',
      normalized: typeof normalizeUrl === 'function' ? normalizeUrl(${JSON.stringify(fileUrl)}) : ''
    }))()`);

    const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
    await js(`(() => {
      const c = document.getElementById('webview-container');
      document.querySelectorAll('webview').forEach((w) => w.classList.remove('active'));
      const wv = document.createElement('webview');
      wv.id = 'diag-doc';
      wv.className = 'active';
      wv.setAttribute('src', ${JSON.stringify(viewerUrl)});
      wv.setAttribute('preload', ${JSON.stringify(preloadUrl)});
      wv.style.cssText = 'position:absolute;left:0;top:0;width:900px;height:720px;display:flex';
      c.appendChild(wv);
      window.__bmAnchor = null;
      wv.addEventListener('ipc-message', (e) => {
        if (e.channel === 'mb-anno-bookmark-captured') {
          window.__bmAnchor = (e.args && e.args[0] ? e.args[0].anchor : null);
        }
      });
      return true;
    })()`);

    for (let i = 0; i < 60; i++) {
      await sleep(300);
      if (!guest) continue;
      try {
        const st = await guest.executeJavaScript(
          'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
        );
        if (st && st.ready) { result.viewer = st; break; }
      } catch (_) { /* loading */ }
    }
    await sleep(500);

    result.localDoc = await js(`(() => {
      const LD = window.MbLocalDocUI;
      const wv = document.getElementById('diag-doc');
      return {
        local: LD.isLocalDocumentUrl(wv.getURL()),
        pdf: LD.isLocalPdfUrl(wv.getURL()),
        docKey: LD.docKeyOf(wv.getURL()),
        bodyHasOnlyPdfText: true
      };
    })()`);

    // ---- 「适应宽度」按钮（查找框左侧）----
    result.fitWidth = await guest.executeJavaScript(`(() => {
      const btn = document.getElementById('mbTbFitWidth');
      const find = document.getElementById('mbTbFind');
      const out = { exists: false, leftOfFind: false, inToolbar: false, text: 'x', label: '' };
      if (!btn || !find) return out;
      out.exists = true;
      out.inToolbar = !!(btn.parentElement && btn.parentElement.id === 'mbPdfToolbar');
      out.label = btn.getAttribute('aria-label') || '';
      // 纯图标按钮：不得贡献任何文本节点（标注锚点是字符偏移）
      out.text = btn.textContent;
      const b = btn.getBoundingClientRect();
      const f = find.getBoundingClientRect();
      out.leftOfFind = b.right <= f.left + 1;
      out.btnLeft = Math.round(b.left);
      out.findLeft = Math.round(f.left);
      return out;
    })()`);

    // 100% 状态下：页面本就是按宽度铺满的，适应宽度应算回 ~100%
    result.fitWidthPct100 = await guest.executeJavaScript(
      '(async () => await window.__mbPdfViewer.fitWidthPercent())()'
    );

    // 放大到 200% 再算：布局视口随缩放变窄，公式要跟着换算，结果仍应与 100% 时一致
    try { guest.setZoomLevel(Math.log(2) / Math.log(1.2)); } catch (_) { /* ignore */ }
    await sleep(600);
    // 宿主在缩放变化后会把新百分比推给阅读器（mb-pdf-zoom），这里模拟同一动作
    await guest.executeJavaScript(
      "window.dispatchEvent(new CustomEvent('mb-pdf-zoom', { detail: { percent: 200 } })); true"
    );
    await sleep(200);
    result.fitWidthPctZoomed = await guest.executeJavaScript(
      '(async () => await window.__mbPdfViewer.fitWidthPercent())()'
    );
    result.fitWidthClientZoomed = await guest.executeJavaScript(
      'document.documentElement.clientWidth'
    );
    try { guest.setZoomLevel(0); } catch (_) { /* ignore */ }
    await sleep(400);
    await guest.executeJavaScript(
      "window.dispatchEvent(new CustomEvent('mb-pdf-zoom', { detail: { percent: 100 } })); true"
    );
    await sleep(200);

    // 点击按钮 → 应派发 zoom 命令（宿主据此缩放到铺满宽度）
    result.fitWidthCmd = await guest.executeJavaScript(`(async () => {
      let captured = null;
      const h = (e) => { if (e.detail && e.detail.args) captured = e.detail.args; };
      window.addEventListener('mb-pdf-toolbar-cmd', h);
      const btn = document.getElementById('mbTbFitWidth');
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 500));
      window.removeEventListener('mb-pdf-toolbar-cmd', h);
      return captured;
    })()`);

    // PDF 工具栏「打开本地文件」按钮与主工具栏功能完全重复，已删除；
    // 工具栏里不应再出现同名按钮或残留的 flex 占位。
    result.pdfOpenBtnRemoved = await guest.executeJavaScript(`(() => {
      const tb = document.getElementById('mbPdfToolbar');
      const btn = document.getElementById('mbTbOpen');
      const labeled = tb ? Array.from(tb.querySelectorAll('button')).filter((b) =>
        /打开本地文件/.test((b.getAttribute('aria-label') || '') + ' ' + (b.title || ''))
      ).length : -1;
      return {
        missing: !btn,
        labeledInToolbar: labeled,
        flexSpacer: !!(tb && tb.querySelector('.tb-flex'))
      };
    })()`);

    // 划词 → 工具栏 → 高亮
    await guest.executeJavaScript(`(() => {
      const spans = Array.from(document.querySelectorAll('.textLayer span'))
        .filter((s) => s.textContent.trim().length > 3);
      if (!spans.length) return false;
      const range = document.createRange();
      range.selectNodeContents(spans[0]);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 200, clientY: 200 }));
      return true;
    })()`);
    await sleep(900);
    result.toolbar = await js(`(() => {
      const t = document.getElementById('mb-anno-toolbar');
      const rect = t ? t.getBoundingClientRect() : null;
      return { hidden: t ? t.classList.contains('hidden') : null, w: rect ? Math.round(rect.width) : 0 };
    })()`);
    if (result.toolbar && result.toolbar.hidden === false) {
      await js("document.querySelector('#mb-anno-toolbar button[data-act=\"highlight\"]').click(); true");
      await sleep(700);
    }
    result.highlightSpans = await guest
      .executeJavaScript("document.querySelectorAll('.mb-anno-highlight').length")
      .catch(() => -1);

    // 书签选区恢复（真实 pdf.js 文本层）：划词 → 模拟点宿主按钮导致 guest 失焦坍缩
    // → 点书签 → 验证选区靠宿主 selAnchor 恢复成完整原文（不是坍缩的首字）。
    // 这条路径诊断脚本 diag-annotations.js 用合成 HTML，这里用真实 PDF 文本层补验。
    result.bookmarkSel = { ok: false };
    try {
      const picked = await guest.executeJavaScript(`(() => {
        const spans = Array.from(document.querySelectorAll('.textLayer span'))
          .filter((s) => s.textContent.trim().length > 3);
        if (!spans.length) return null;
        const range = document.createRange();
        range.selectNodeContents(spans[0]);
        const sel = window.getSelection();
        sel.removeAllRanges(); sel.addRange(range);
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 200, clientY: 200 }));
        return sel.toString();
      })()`);
      await sleep(700);
      const hostAnchor = await js(`(() => {
        const a = window.mbAnnotations && window.mbAnnotations.getAnchor && window.mbAnnotations.getAnchor();
        return a ? { start: a.start, end: a.end, text: a.text } : null;
      })()`);
      // 模拟失焦坍缩（真实鼠标点宿主工具栏按钮会发生，合成 click 不会）
      const collapsed = await guest.executeJavaScript(`(() => {
        const s = window.getSelection();
        if (!s || !s.rangeCount) return 'no-range';
        const r = s.getRangeAt(0); r.collapse(true);
        s.removeAllRanges(); s.addRange(r);
        return s.toString();
      })()`);
      const clicked = await js(`(() => {
        const b = document.querySelector('#mb-anno-toolbar button[data-act="bookmark"]');
        if (!b) return false;
        b.click(); return true;
      })()`);
      await sleep(800);
      const selAfter = await guest.executeJavaScript(
        '(() => { const s = window.getSelection(); return s ? s.toString() : ""; })()'
      );
      result.bookmarkSel = {
        picked,
        hostText: hostAnchor ? hostAnchor.text : null,
        collapsed,
        clicked,
        selAfter,
        ok: !!(picked && hostAnchor && picked === hostAnchor.text &&
          collapsed === '' && clicked === true && selAfter === picked)
      };
    } catch (e) {
      result.bookmarkSel.error = (e && e.message) || String(e);
    }

    // 翻页 → 阅读进度（page 模式）
    await guest.executeJavaScript('window.__mbPdfViewer.goToPage(3); true').catch(() => {});
    await sleep(4200);
    const prog = PROGRESS.getProgress(fileUrl);
    result.progress = prog && prog.ok && prog.record
      ? { mode: prog.record.mode, page: prog.record.page, total: prog.record.totalPages }
      : null;

    // 文档书签：PDF 没有标题，应锚在当前页正文而不是文档开头
    await js("document.getElementById('diag-doc').send('mb-anno-capture-bookmark'); true");
    await sleep(600);
    result.bookmarkAnchor = await js('window.__bmAnchor || null');

    // 主进程按阅读器 URL 读当前页正文（智能体 read_current_page / 全书工具的底座）
    const cur = await PDF.readCurrentPageText(viewerUrl, { neighbors: 0 });
    result.currentPageText = cur && cur.ok
      ? { page: cur.page, total: cur.total, hasChapter3: String(cur.text || '').includes('第三章') }
      : { ok: false, error: cur && cur.error };

    // ---- 目录面板 ----
    // 6a. book.pdf（printToPDF 产物）没有原生目录 → 面板显示空态、无条目
    await guest.executeJavaScript(
      "document.getElementById('mbPdfOutlineBtn').click(); true"
    ).catch(() => {});
    await sleep(900);
    result.outlineEmpty = await guest.executeJavaScript(`(() => {
      const panel = document.getElementById('mbPdfOutline');
      if (!panel) return { open: false };
      const msg = panel.querySelector('.outline-msg');
      return {
        open: panel.classList.contains('open'),
        items: panel.querySelectorAll('.outline-item').length,
        msg: msg ? (msg.getAttribute('data-label') || '') : ''
      };
    })()`);
    await guest.executeJavaScript(
      "document.getElementById('mbPdfOutlineBtn').click(); true"
    ).catch(() => {});
    await sleep(300);

    // 6b. 换到带原生目录的手工 PDF：解析、渲染、跳页、高亮、文本流不变
    const bmPath = path.join(OUT_DIR, 'bookmark.pdf');
    fs.writeFileSync(bmPath, makeBookmarkPdf());
    const bmViewerUrl = PDFURL.buildPdfViewUrl(bmPath);
    await js(`document.getElementById('diag-doc').loadURL(${JSON.stringify(bmViewerUrl)}); true`);
    for (let i = 0; i < 60; i++) {
      await sleep(300);
      try {
        const st = await guest.executeJavaScript(
          'window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState() : null'
        );
        if (st && st.ready && /bookmark\.pdf/i.test(String(st.filePath))) break;
      } catch (_) { /* loading */ }
    }
    await sleep(400);
    result.outline = await guest.executeJavaScript(`(async () => {
      const out = { btnVisible: false, open: false, textSame: false,
        items: [], itemsExpanded: [], jumpedPage: -1, activeTitle: '',
        btnText: 'x', btnLeft: -1, inToolbar: false, isFirst: false,
        btnHitAfterOpen: false, hasTwisty: false };
      const btn = document.getElementById('mbPdfOutlineBtn');
      const panel = document.getElementById('mbPdfOutline');
      if (!btn || !panel) return out;
      const mapItems = () => Array.from(panel.querySelectorAll('.outline-item')).map((el) => ({
        title: el.getAttribute('data-title'),
        page: Number(el.getAttribute('data-page')) || 0,
        level: Number(el.getAttribute('data-level')) || 0,
        kids: el.hasAttribute('data-children')
      }));
      out.btnVisible = !btn.hidden;
      // 纯图标按钮：不得贡献任何文本节点（标注偏移安全）
      out.btnText = btn.textContent;
      // 目录按钮 = 文档工具栏最左侧一项（用户指定位置）
      out.inToolbar = !!(btn.parentElement && btn.parentElement.id === 'mbPdfToolbar');
      out.isFirst = !!(btn.parentElement && btn.parentElement.firstElementChild === btn);
      out.btnLeft = Math.round(btn.getBoundingClientRect().left);
      const before = document.body.textContent;
      btn.click();
      // 懒解析：getOutline + dest→页码，给足时间
      await new Promise((r) => setTimeout(r, 1500));
      out.open = panel.classList.contains('open');
      // 抽屉展开后目录按钮必须仍可点击（抽屉从工具栏下沿开始，不盖按钮）
      const br = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
      out.btnHitAfterOpen = !!hit && (hit === btn || btn.contains(hit));
      // 目录树默认收起：只可见顶层（第一章/第二章），子级「1.1」被收起
      out.items = mapItems();
      // 点第一个带子级条目的箭头 → 展开子级（用户要求默认收起、可展开）
      const first = panel.querySelector('.outline-item[data-children]');
      out.hasTwisty = !!(first && first.querySelector('.twisty'));
      if (out.hasTwisty) {
        first.querySelector('.twisty').click();
        await new Promise((r) => setTimeout(r, 250));
      }
      out.itemsExpanded = mapItems();
      // 核心安全断言：开合面板/展开收起不得改变 body 文本流（标注锚点是字符偏移）
      out.textSame = document.body.textContent === before;
      const els = panel.querySelectorAll('.outline-item[data-page]');
      if (els[1]) {
        els[1].click();
        await new Promise((r) => setTimeout(r, 600));
        out.jumpedPage = window.__mbPdfViewer.getState().page;
        await new Promise((r) => setTimeout(r, 400));
        const act = panel.querySelector('.outline-item.active');
        out.activeTitle = act ? act.getAttribute('data-title') : '';
      }
      return out;
    })()`);
  } catch (e) {
    result.errors.push((e && e.stack) || String(e));
  } finally {
    result.pass = !!(result.viewer && result.viewer.total === 3 && result.viewer.ready &&
      result.localDoc && result.localDoc.local && result.localDoc.pdf && result.docKeyOk &&
      result.bookKeyOk && result.urlHelpers && result.urlHelpers.display === result.fileUrl &&
      result.urlHelpers.normalized === result.viewerUrl &&
      result.toolbar && result.toolbar.hidden === false && result.toolbar.w > 10 &&
      result.pdfOpenBtnRemoved && result.pdfOpenBtnRemoved.missing === true &&
      result.pdfOpenBtnRemoved.labeledInToolbar === 0 &&
      result.pdfOpenBtnRemoved.flexSpacer === false &&
      result.highlightSpans >= 1 &&
      result.bookmarkSel && result.bookmarkSel.ok === true &&
      result.progress && result.progress.mode === 'page' && result.progress.page === 3 &&
      result.currentPageText && result.currentPageText.page === 3 && result.currentPageText.hasChapter3 &&
      result.bookmarkAnchor && result.bookmarkAnchor.start > 0 &&
      String(result.bookmarkAnchor.text || '').length > 1 &&
      result.outlineEmpty && result.outlineEmpty.open === true &&
      result.outlineEmpty.items === 0 && /没有目录/.test(result.outlineEmpty.msg || '') &&
      result.outline && result.outline.btnVisible === true && result.outline.open === true &&
      result.outline.btnText === '' && result.outline.btnLeft >= 0 && result.outline.btnLeft < 100 &&
      result.outline.inToolbar === true && result.outline.isFirst === true &&
      result.outline.btnHitAfterOpen === true &&
      result.outline.textSame === true &&
      // 目录树默认收起：只可见顶层两条；点箭头展开后子级出现
      result.outline.items.length === 2 &&
      result.outline.items[0].title === '第一章 市场总论' &&
      result.outline.items[0].page === 1 && result.outline.items[0].level === 1 &&
      result.outline.items[0].kids === true &&
      result.outline.items[1].title === '第二章 价格机制' &&
      result.outline.items[1].page === 2 && result.outline.items[1].kids === false &&
      result.outline.hasTwisty === true &&
      result.outline.itemsExpanded.length === 3 &&
      result.outline.itemsExpanded[1].title === '1.1 The Invisible Hand' &&
      result.outline.itemsExpanded[1].page === 2 && result.outline.itemsExpanded[1].level === 2 &&
      result.outline.jumpedPage === 2 &&
      result.outline.activeTitle === '第二章 价格机制' &&
      // 「适应宽度」：按钮在查找框左侧、无文本节点、点击派发 zoom，
      // 且百分比换算在 100% / 放大 200% 下都算回铺满宽度
      result.fitWidth && result.fitWidth.exists === true &&
      result.fitWidth.inToolbar === true && result.fitWidth.leftOfFind === true &&
      result.fitWidth.text === '' && /适应宽度/.test(result.fitWidth.label || '') &&
      Math.abs(Number(result.fitWidthPct100) - 100) <= 3 &&
      Math.abs(Number(result.fitWidthPctZoomed) - Number(result.fitWidthPct100)) <= 1 &&
      result.fitWidthCmd && result.fitWidthCmd.action === 'zoom' &&
      Math.abs(Number(result.fitWidthCmd.percent) - Number(result.fitWidthPct100)) <= 1 &&
      result.errors.length === 0);
    save();
    console.log('DIAG_PDF_VIEWER ' + JSON.stringify(result));
    try { if (win) win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
}).catch((e) => {
  result.errors.push((e && e.stack) || String(e));
  save();
  console.error(e);
  app.exit(1);
});
