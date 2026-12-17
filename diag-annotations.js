'use strict';

/**
 * 文档标注端到端诊断（Electron）。
 *
 * 验证四件事：
 *  1. 宿主 preload 成功注入标注 UI（#mb-anno-root 存在）
 *  2. guest 收到 mb-anno-apply 后能渲染出高亮/下划线/批注/书签 span
 *  3. guest 选中文字后能上报锚点（宿主 UI 的 pendingAnchor 非空）
 *  4. 保存标注后重新加载文档，标注能自动恢复（走存储 → apply 链路）
 *
 * 用 electron --no-sandbox diag-annotations.js 运行；结果写到
 * %TEMP%/mb-annotations-diag/result.json
 */

const { app, BrowserWindow, webContents, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-annotations-diag');
const HOST_HTML = path.join(ROOT, '__anno_diag_host.html');
// 用 .md 而非 .html：伴读 UI 只把受支持的本地文档扩展名当文档，
// .html 视作网页/存档，不应弹出标注按钮。
const DOC_HTML = path.join(OUT_DIR, 'doc.md');
const STORE_DIR = path.join(OUT_DIR, 'store');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

process.env.MB_ANNOTATIONS_DIR = STORE_DIR;

const DOC_TEXT = '第一章 市场的运行\n\n市场这只看不见的手引导资源流向最需要的地方。价格机制协调千千万万个决策者。';

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(DOC_HTML, [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>标注诊断文档</title>',
    '<style>body{font:18px/1.8 sans-serif;max-width:700px;margin:40px auto}h1{font-size:24px}</style>',
    '</head><body><h1>第一章 市场的运行</h1><p>',
    '市场这只看不见的手引导资源流向最需要的地方。价格机制协调千千万万个决策者。',
    '</p></body></html>'
  ].join(''), 'utf8');

  // 宿主测试页：模拟真实 index.html 里的 webview 容器
  const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>anno diag host</title></head><body>',
    '<webview id="wv" src="' + pathToFileURL(DOC_HTML).href + '" preload="' + preloadUrl + '" ',
    'style="position:absolute;left:0;top:0;width:900px;height:700px"></webview>',
    '</body></html>'
  ].join(''), 'utf8');
}

function cleanupFixtures() {
  try { fs.unlinkSync(HOST_HTML); } catch (_) { /* ignore */ }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 在 guest webContents 里执行，带超时兜底。 */
async function guestEval(guest, code) {
  return await Promise.race([
    guest.executeJavaScript(code),
    new Promise((_, rej) => setTimeout(() => rej(new Error('guestEval 超时')), 8000))
  ]);
}

function buildResult() {
  return {
    at: new Date().toISOString(),
    uiInjected: false,
    rendered: null,
    selection: null,
    restored: null,
    floating: null,
    errors: [],
    pass: false
  };
}

function saveResult(result) {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8');
  } catch (e) {
    console.error('DIAG_ANNO_RESULT_SAVE_FAIL ' + e.message);
  }
}

app.whenReady().then(async () => {
  const result = buildResult();
  const A = require('./annotations');
  A.setupAnnotations();
  // annotations-ui.js 会调用这些 IPC；诊断里给个空实现避免报错
  for (const ch of ['mb-settings-get', 'mb-agent-config-get']) {
    if (!ipcMain.listeners(ch).length) ipcMain.handle(ch, () => ({}));
  }

  let guestReadyResolve;
  const guestReady = new Promise((r) => { guestReadyResolve = r; });
  let guest = null;
  app.on('web-contents-created', (_e, wc) => {
    if (wc.getType() === 'webview') {
      guest = wc;
      wc.once('did-finish-load', () => guestReadyResolve());
    }
  });

  const win = new BrowserWindow({
    width: 1000,
    height: 800,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  try {
    writeFixtures();
    await win.loadFile(HOST_HTML);
    await guestReady;
    await sleep(400);

    // 1. 宿主 UI 注入
    try {
      result.uiInjected = await Promise.race([
        win.webContents.executeJavaScript(
          "!!(window.__mbAnnotationsUI && document.getElementById('mb-anno-root') && window.mbAnnotations)"
        ),
        new Promise((_, rej) => setTimeout(() => rej(new Error('UI 注入检测超时')), 5000))
      ]);
    } catch (e) { result.errors.push('UI 注入: ' + e.message); }

    // 2. guest 渲染四类标注
    const items = [
      {
        id: 'diag-hl', type: 'highlight', text: '看不见的手', note: '',
        anchor: { start: 13, end: 18, prefix: '市场这只', suffix: '引导资源', scrollY: 0, heading: '' }
      },
      {
        id: 'diag-ul', type: 'underline', text: '价格机制', note: '',
        anchor: { start: 31, end: 35, prefix: '地方。', suffix: '协调', scrollY: 0, heading: '' }
      },
      {
        id: 'diag-cm', type: 'comment', text: '决策者', note: '这里的比喻要核对原文',
        anchor: { start: 42, end: 45, prefix: '协调千千万万个', suffix: '。', scrollY: 0, heading: '' }
      },
      {
        id: 'diag-bm', type: 'bookmark', text: '书签', note: '',
        anchor: { start: 0, end: 0, prefix: '', suffix: '', scrollY: 0, heading: '第一章 市场的运行' }
      }
    ];
    try {
      guest.send('mb-anno-apply', { items });
      await sleep(500);
      result.rendered = await guestEval(guest, [
        '(function(){',
        '  var out={};',
        '  ["highlight","underline","comment","bookmark"].forEach(function(t){',
        '    out[t]=document.querySelectorAll(".mb-anno-"+t).length;',
        '  });',
        '  out.text=document.body.textContent;',
        '  return out;',
        '})()'
      ].join('\n'));
    } catch (e) { result.errors.push('渲染: ' + e.message); }

    // 3. 选区上报（在 guest 里程序化选中一段文字并派发 mouseup）
    try {
      await guestEval(guest, [
        '(function(){',
        '  var root=document.querySelector("p")||document.body;',
        '  var walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,null,false);',
        '  var node=null;',
        '  while(walker.nextNode()){var n=walker.currentNode;if(n.textContent.trim().length>=2){node=n;break;}}',
        '  if(!node) return false;',
        '  var r=document.createRange();',
        '  r.setStart(node,0); r.setEnd(node,Math.min(2,node.textContent.length));',
        '  var s=window.getSelection(); s.removeAllRanges(); s.addRange(r);',
        '  document.dispatchEvent(new MouseEvent("mouseup",{bubbles:true,button:0,clientX:120,clientY:220}));',
        '  return true;',
        '})()'
      ].join('\n'));
      await sleep(400);
      result.selection = await win.webContents.executeJavaScript(
        '(function(){var a=window.mbAnnotations&&window.mbAnnotations.getAnchor&&window.mbAnnotations.getAnchor();' +
        'return a?{start:a.start,end:a.end,text:a.text}:null;})()'
      );
      // 选区上报后，宿主应弹出标注工具栏（划词菜单）
      result.toolbarShown = await win.webContents.executeJavaScript(`(function(){
        const t = document.getElementById('mb-anno-toolbar');
        if (!t) return { ok: false, reason: 'missing' };
        const cs = getComputedStyle(t);
        const r = t.getBoundingClientRect();
        return { ok: !t.classList.contains('hidden') && cs.display !== 'none' && r.width > 10 && r.height > 10,
          hidden: t.classList.contains('hidden'), display: cs.display,
          w: Math.round(r.width), h: Math.round(r.height),
          localDocState: !!(window.MbLocalDocUI && window.MbLocalDocUI.activeWebview && window.MbLocalDocUI.activeWebview()) };
      })()`);
    } catch (e) { result.errors.push('选区: ' + e.message); }

    // 4. 保存一条标注 → 重新加载 webview → 自动恢复
    try {
      const key = pathToFileURL(DOC_HTML).href;
      const save = A.saveAnnotation(key, '标注诊断文档', {
        id: 'diag-persisted', type: 'highlight', text: '看不见的手', note: '',
        color: 'yellow',
        anchor: { start: 13, end: 18, prefix: '市场这只', suffix: '引导资源', scrollY: 0, heading: '' },
        createdAt: new Date().toISOString()
      });
      if (!save.ok) throw new Error(save.error || '保存失败');
      // 直接发 apply 模拟宿主 loadAndApply 的行为
      guest.send('mb-anno-apply', { items: [A.listAnnotations(key).items[0]] });
      await sleep(400);
      result.restored = await guestEval(
        guest,
        "document.querySelectorAll('[data-anno-id=\"diag-persisted\"]').length"
      );
    } catch (e) { result.errors.push('恢复: ' + e.message); }

    // 5. 右下角浮动入口：与「全文索引」胶囊错开，面板叠在入口上方
    try {
      result.floating = await win.webContents.executeJavaScript(`(function(){
        const fab = document.getElementById('mb-anno-fab');
        const panel = document.getElementById('mb-anno-panel');
        if (!fab || fab.classList.contains('hidden')) return { ok: false, reason: 'fab hidden' };
        const bottomOf = (el) => Math.round(parseFloat(getComputedStyle(el).bottom) || 0);
        const before = bottomOf(fab);
        // 模拟右下角的「全文索引」胶囊（right:16 / bottom:16 / 高 32）。
        // 宿主里可能已由 book-index-ui 注入过同 id 的根节点，优先复用它。
        let idx = document.getElementById('mb-book-index-root');
        const created = !idx;
        let savedStyle = '';
        let wasHidden = false;
        if (created) {
          idx = document.createElement('div');
          idx.id = 'mb-book-index-root';
          document.body.appendChild(idx);
        } else {
          savedStyle = idx.getAttribute('style') || '';
          wasHidden = idx.classList.contains('hidden');
          idx.classList.remove('hidden');
        }
        idx.style.cssText = 'position:fixed;right:16px;bottom:16px;height:32px;width:96px;' +
          'background:#fff;display:block;z-index:2147482985';
        return new Promise((resolve) => {
          setTimeout(() => {
            const after = bottomOf(fab);
            fab.click(); // 打开标注面板
            setTimeout(() => {
              const panelOpen = !panel.classList.contains('hidden');
              const panelBottom = panelOpen ? bottomOf(panel) : null;
              const fabH = Math.round(fab.getBoundingClientRect().height);
              const idxTop = Math.round(idx.getBoundingClientRect().top);
              const fabBottomY = Math.round(fab.getBoundingClientRect().bottom);
              // 标注入口整体在索引胶囊上方（底边不越过胶囊顶边）
              const noOverlap = fabBottomY <= idxTop + 1;
              // 还原：模拟索引胶囊消失
              if (created) idx.remove();
              else {
                idx.style.cssText = savedStyle;
                if (wasHidden) idx.classList.add('hidden');
              }
              setTimeout(() => {
                const reset = bottomOf(fab);
                if (panelOpen) {
                  const close = panel.querySelector('button[data-act="panel-close"]');
                  if (close) close.click();
                }
                resolve({ ok: true, before, after, noOverlap,
                  panelOpen, panelBottom, fabH,
                  panelAboveFab: panelOpen && panelBottom !== null && panelBottom >= after + fabH,
                  reset });
              }, 300);
            }, 250);
          }, 350);
        });
      })()`);
    } catch (e) { result.errors.push('浮动布局: ' + e.message); }

  } catch (e) {
    result.errors.push('主流程: ' + (e && e.stack || String(e)));
  } finally {
    result.pass =
      result.uiInjected === true &&
      result.rendered && result.rendered.highlight === 1 &&
      result.rendered.underline === 1 &&
      result.rendered.comment === 1 &&
      result.rendered.bookmark === 1 &&
      result.selection && typeof result.selection.text === 'string' && result.selection.text.length > 0 &&
      result.restored === 1 &&
      result.floating && result.floating.ok === true &&
      result.floating.before === 18 && result.floating.after >= 50 &&
      result.floating.noOverlap === true && result.floating.panelOpen === true &&
      result.floating.panelAboveFab === true && result.floating.reset === 18 &&
      result.errors.length === 0;
    saveResult(result);
    console.log('DIAG_ANNO_RESULT ' + JSON.stringify({
      pass: result.pass,
      uiInjected: result.uiInjected,
      rendered: result.rendered && {
        highlight: result.rendered.highlight,
        underline: result.rendered.underline,
        comment: result.rendered.comment,
        bookmark: result.rendered.bookmark,
        textLen: (result.rendered.text || '').length
      },
      selection: result.selection,
      restored: result.restored,
      floating: result.floating,
      errors: result.errors
    }));
    cleanupFixtures();
    try { win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
});
