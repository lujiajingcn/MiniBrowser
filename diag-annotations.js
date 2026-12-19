'use strict';

/**
 * 文档标注端到端诊断（Electron）。
 *
 * 验证：
 *  1. 宿主 preload 成功注入标注 UI（#mb-anno-root 存在）
 *  2. guest 收到 mb-anno-apply 后能渲染出高亮/下划线/批注/书签 span
 *  3. guest 选中文字后能上报锚点（宿主 UI 的 pendingAnchor 非空）
 *  4. 保存标注后重新加载文档，标注能自动恢复（走存储 → apply 链路）
 *  5. 书签按钮优先用选区当锚点：选中文字后点 ⚑书签，存下的应是
 *     选区本身（文本 + start/end 偏移），而不是 guest「视口顶部文本」
 *     捕获路径的产物（PDF 页顶常是节标题，旧路径会锚错位置）
 *  6. 书签偏移漂移后仍能按上下文/heading 重定位包住正确字符（见检查 7）
 *  7. 面板书签行点击后 guest 真实滚动到该标注（onPanelClick → mb-anno-jump
 *     → anScrollTo 端到端；旧格式视点书签 + 偏移漂移的最坏形态）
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
// 清掉上一次运行的残留数据：旧标注会在页面加载时被铺上、拆散文本节点，
// 让后续选区/包裹断言漂移。每次运行都从干净的 store 开始。
try { fs.rmSync(STORE_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
fs.mkdirSync(STORE_DIR, { recursive: true });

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
    bookmarkSel: null,
    bookmarkDrift: null,
    panelJump: null,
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

    // 6. 书签按钮优先用选区当锚点：选中「价格机制」后点 ⚑书签，
    //    存下的书签应是选区本身（文本 + start/end），并在 guest 里渲染出来。
    //    若退回旧的 guest 捕获路径，存的会是「第一章 市场的运行」之类的
    //    视口顶部标题——用文本内容即可区分两条路径。
    try {
      const key = pathToFileURL(DOC_HTML).href;
      const beforeIds = new Set((A.listAnnotations(key).items || []).map((x) => x.id));
      // 先清掉已有包裹并归一化文本节点：测试 2 的 fixture 标注会把「价格机制」
      // 这类文本拆成多个节点，本测试的合成选区假设 4 个字落在同一文本节点内，
      // 不清理时 setEnd 可能越界抛 IndexSizeError。
      await win.webContents.executeJavaScript(
        '(function(){var wv=document.querySelector("webview");' +
        'if(wv&&wv.send)wv.send("mb-anno-clear");return true;})()'
      );
      await sleep(300);
      const picked = await guestEval(guest, [
        '(function(){',
        '  var full = document.body.textContent;',
        '  var i = full.indexOf("价格机制");',
        '  if (i < 0) return "not-found";',
        '  var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null, false);',
        '  var tot = 0, node = null, off = 0;',
        '  while (w.nextNode()) {',
        '    var n = w.currentNode, L = (n.nodeValue || "").length;',
        '    if (i >= tot && i < tot + L) { node = n; off = i - tot; break; }',
        '    tot += L;',
        '  }',
        '  if (!node) return "no-node";',
        '  var r = document.createRange();',
        '  r.setStart(node, off); r.setEnd(node, off + 4);',
        '  var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);',
        '  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 120, clientY: 220 }));',
        '  return true;',
        '})()'
      ].join('\n'));
      if (picked !== true) throw new Error('选区失败: ' + picked);
      await sleep(400);
      const hostAnchor = await win.webContents.executeJavaScript(
        '(function(){var a=window.mbAnnotations&&window.mbAnnotations.getAnchor&&window.mbAnnotations.getAnchor();' +
        'return a?{start:a.start,end:a.end,text:a.text}:null;})()'
      );
      if (!hostAnchor || hostAnchor.text !== '价格机制') {
        throw new Error('宿主未拿到选区锚点: ' + JSON.stringify(hostAnchor));
      }
      // 模拟真实鼠标点宿主工具栏按钮的副作用：guest 失焦 → getSelection() 坍缩到
      // 首字。合成 b.click() 不会触发焦点转移，必须手工制造这个时序差异，否则
      // 测不出「guest 现读选区是坏的、只能靠宿主 selAnchor 恢复」这条路径。
      const collapsed = await guestEval(guest, [
        '(function(){',
        '  var s=window.getSelection();',
        '  if(!s||!s.rangeCount) return "no-range";',
        '  var r=s.getRangeAt(0); r.collapse(true);',
        '  s.removeAllRanges(); s.addRange(r);',
        '  return s.toString();',
        '})()'
      ].join('\n'));
      const clicked = await win.webContents.executeJavaScript(
        '(function(){var b=document.querySelector(\'#mb-anno-toolbar button[data-act="bookmark"]\');' +
        'if(!b)return false;b.click();return true;})()'
      );
      if (!clicked) throw new Error('书签按钮不存在');
      await sleep(600);
      // 回归点：书签保存后 guest 重铺标注（mb-anno-apply）会 normalize + surroundContents
      // 重排文本节点，旧实现让选区坍缩到锚点处那 1 个字符。这里验证选区仍完整。
      const selAfter = await guestEval(guest,
        '(function(){var s=window.getSelection();return s?s.toString():"";})()');
      const added = (A.listAnnotations(key).items || []).filter((x) => !beforeIds.has(x.id));
      const bm = added.filter((x) => x.type === 'bookmark');
      const newId = (added.length === 1 && bm.length === 1) ? String(bm[0].id || '') : '';
      let guestMarked = 0;
      if (newId) {
        guestMarked = await guestEval(guest,
          'document.querySelectorAll(\'.mb-anno-bookmark[data-anno-id="' +
          newId.replace(/"/g, '\\"') + '"]\').length');
      }
      result.bookmarkSel = {
        hostAnchor,
        added: added.map((x) => ({ type: x.type, text: x.text, start: x.anchor.start, end: x.anchor.end })),
        guestMarked,
        collapsedBeforeClick: collapsed,
        selAfter,
        ok: added.length === 1 && bm.length === 1 &&
          bm[0].text === '价格机制' &&
          bm[0].anchor.start === hostAnchor.start &&
          bm[0].anchor.end === hostAnchor.end &&
          guestMarked === 1 &&
          collapsed === '' &&
          selAfter === '价格机制'
      };
    } catch (e) { result.errors.push('书签选区: ' + e.message); }

    // 7. 漂移重定位回归：把书签偏移 +5000（模拟文档重排导致的偏移漂移，
    //    文本/前后文不变），重新铺标注后仍应能按上下文包住正确的「价」字——
    //    旧逻辑（只认裸偏移）此时包不上，点击跳转毫无反应。
    try {
      const key = pathToFileURL(DOC_HTML).href;
      const all = A.listAnnotations(key).items || [];
      const bm = all.filter((x) => x.type === 'bookmark').pop();
      if (!bm || !bm.anchor || !Number.isFinite(bm.anchor.start)) {
        throw new Error('没有可漂移测试的书签');
      }
      const drifted = JSON.parse(JSON.stringify(bm));
      drifted.anchor.start += 5000;
      drifted.anchor.end += 5000;
      await win.webContents.executeJavaScript(
        '(function(){var wv=document.querySelector("webview");' +
        'wv.send("mb-anno-apply",{items:' + JSON.stringify([drifted]) + '});return true;})()'
      );
      await sleep(500);
      const spanText = await guestEval(guest,
        '(function(){var s=document.querySelector(\'.mb-anno-bookmark[data-anno-id="' +
        String(bm.id).replace(/"/g, '\\"') + '"]\');' +
        'return s ? s.textContent : null;})()');
      result.bookmarkDrift = { spanText: spanText, ok: spanText === '价' };
    } catch (e) { result.errors.push('书签漂移: ' + e.message); }

    // 8. 面板书签行点击 → guest 发起跳转（端到端，覆盖用户路径
    //    onPanelClick → mb-anno-jump → anScrollTo → scrollIntoView）。
    //    用旧格式视点书签（anchorText 字段之前保存的：text 即 heading、只有
    //    裸偏移+前后文）叠加「文档上方插入过内容」的偏移漂移——日记类文档
    //    最常见形态：前后文不再紧贴偏移、anchorText 缺失，只有 heading 兜底
    //    能包住（检查 7 验证包裹侧，本检查验证点击跳转侧）。
    //    断言契约：guest 回 mb-anno-jumped{ok:true}（span 找到、滚动已发起）。
    //    不断言像素滚动位置：诊断窗口 show:false，渲染进程 rAF 被节流，
    //    smooth 滚动不推进；真实可见窗口里滚动发起即生效。
    try {
      const key = pathToFileURL(DOC_HTML).href;
      // 漂移版视点书签：裸偏移指向别处且前后文不再紧贴（模拟日记追加内容后偏移失效）
      const drifted = {
        id: 'diag-viewpoint', type: 'bookmark', text: '第一章 市场的运行', note: '',
        color: 'default', createdAt: new Date().toISOString(),
        anchor: {
          start: 513, end: 513, prefix: '市场这只', suffix: '看不见的手引导',
          scrollY: 1000, heading: '第一章 市场的运行', probe: ''
        }
      };
      const sv = A.saveAnnotation(key, '标注诊断文档', drifted);
      if (!sv.ok) throw new Error(sv.error || '保存失败');
      // 宿主侧监听 guest 的跳转回执（webview ipc-message）
      await win.webContents.executeJavaScript(
        '(function(){var wv=document.querySelector("webview");' +
        'wv.addEventListener("ipc-message",function(e){' +
        'if(e.channel==="mb-anno-jumped")window.__jumped=e.args[0];});return true;})()'
      );
      // 打开面板（loadAndApply 会异步拉最新列表并铺标注），等行渲染出来再点
      await win.webContents.executeJavaScript(
        '(function(){var f=document.getElementById("mb-anno-fab");' +
        'var p=document.getElementById("mb-anno-panel");' +
        'if(f&&p&&p.classList.contains("hidden"))f.click();return true;})()'
      );
      await sleep(600);
      const rowClicked = await win.webContents.executeJavaScript(
        '(function(){var r=document.querySelector(\'#mb-anno-item[data-id="diag-viewpoint"]\');' +
        'if(!r)return "no-row";r.click();return "clicked";})()'
      );
      if (rowClicked !== 'clicked') throw new Error('面板行点击失败: ' + rowClicked);
      await sleep(800);
      const jumped = await win.webContents.executeJavaScript('window.__jumped || null');
      const spanCount = await guestEval(guest,
        'document.querySelectorAll(\'[data-anno-id="diag-viewpoint"]\').length');
      // 命中测试：行中心的最上层元素必须在面板内（root 是 pointer-events:none 的
      // 全屏覆盖层，面板若不自行放开，真实鼠标点击会穿过行落到下层页面上；
      // 合成 click 绕过命中测试，这一条是唯一的防线）
      const hitTest = await win.webContents.executeJavaScript(`(function(){
        const r = document.querySelector('#mb-anno-item[data-id="diag-viewpoint"]');
        if (!r) return { row: false };
        const b = r.getBoundingClientRect();
        const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
        return { row: true, pe: getComputedStyle(r).pointerEvents,
                 topInPanel: !!(top && r.contains(top)) };
      })()`);
      result.panelJump = {
        jumped, spanCount, hitTest,
        ok: !!jumped && jumped.ok === true && jumped.id === 'diag-viewpoint' &&
          spanCount === 1 && hitTest && hitTest.row === true &&
          hitTest.pe !== 'none' && hitTest.topInPanel === true
      };
      await win.webContents.executeJavaScript(
        '(function(){var c=document.querySelector(\'#mb-anno-panel button[data-act="panel-close"]\');' +
        'if(c)c.click();return true;})()'
      );
    } catch (e) { result.errors.push('面板跳转: ' + e.message); }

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
      result.bookmarkSel && result.bookmarkSel.ok === true &&
      result.bookmarkDrift && result.bookmarkDrift.ok === true &&
      result.panelJump && result.panelJump.ok === true &&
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
      bookmarkSel: result.bookmarkSel && {
        ok: result.bookmarkSel.ok,
        hostText: result.bookmarkSel.hostAnchor && result.bookmarkSel.hostAnchor.text,
        added: result.bookmarkSel.added,
        guestMarked: result.bookmarkSel.guestMarked,
        collapsedBeforeClick: result.bookmarkSel.collapsedBeforeClick,
        selAfter: result.bookmarkSel.selAfter
      },
      bookmarkDrift: result.bookmarkDrift,
      panelJump: result.panelJump,
      errors: result.errors
    }));
    cleanupFixtures();
    try { win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
});
