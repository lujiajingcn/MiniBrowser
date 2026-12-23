'use strict';

/**
 * 单词本端到端诊断（Electron）。
 *
 * 验证：
 *  1. 点读查词卡片在「在智能体中解释」右侧出现「收藏单词」按钮
 *  2. 点击后单词写进 WordBook/wordbook.json，带音标/释义
 *  3. 位置锚点正确：docKey 指向来源文档，start/end 对应正文 textContent 偏移，
 *     prefix/suffix 是单词前后文，scrollY 等一并记录
 *  4. 同一位置重复收藏幂等；另一个位置的单词另成一条
 *  5. 工具栏出现「单词本」入口，面板能列出收藏并支持定位（guest 收到跳转并高亮）
 *
 * 运行：electron --disable-gpu --no-sandbox diag-wordbook.js
 * 结果：%TEMP%/mb-wordbook-diag/result.json
 */
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-wordbook-diag');
const BOOK_DIR = path.join(OUT_DIR, 'WordBook');
process.env.MB_WORDBOOK_DIR = BOOK_DIR;
const HOST_HTML = path.join(ROOT, '__wordbook_diag_host.html');
const DOC_TXT = path.join(OUT_DIR, 'doc.txt');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

const result = {
  at: new Date().toISOString(),
  cases: [],
  errors: [],
  pass: false
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function check(name, ok, detail) {
  const d = detail === undefined ? '' : String(detail);
  result.cases.push({ name, ok: !!ok, detail: d });
  console.log((ok ? '  ok   - ' : '  FAIL - ') + name + (d ? '  → ' + d : ''));
  if (!ok) process.exitCode = 1;
}

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  try { fs.rmSync(BOOK_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  fs.writeFileSync(DOC_TXT, 'The dictionary is a reference work.\n', 'utf8');

  const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>wordbook diag</title>',
    '<style>body{margin:0}.toolbar{display:flex;height:56px}.extra-buttons{display:flex;gap:4px}',
    'webview{position:absolute;left:0;top:60px;width:900px;height:620px}',
    'webview:not(.active){display:none}</style></head><body>',
    '<div class="toolbar"><div class="extra-buttons">',
    '<button id="text-clips" title="文字收藏">文字收藏</button>',
    '</div></div>',
    '<webview id="doc" class="active" preload="' + preloadUrl + '" src="' + pathToFileURL(DOC_TXT).href + '"></webview>',
    '</body></html>'
  ].join('\n'), 'utf8');
}

function cleanupFixtures() {
  try { fs.unlinkSync(HOST_HTML); } catch (_) { /* ignore */ }
}

function setupIpc() {
  const handlers = {
    'mb-anno-list': async () => ({ ok: true, items: [] }),
    'mb-anno-save': async () => ({ ok: true }),
    'mb-anno-delete': async () => ({ ok: true }),
    'mb-anno-export': async () => ({ ok: true }),
    'mb-progress-get': async () => ({ ok: true, record: null }),
    'mb-progress-save': async () => ({ ok: true }),
    'mb-book-index-status': async () => ({ ok: true, status: 'ready', totalPages: 1, imagePages: 0 }),
    'mb-book-index-ensure': async () => ({ ok: true }),
    'mb-book-summary-status': async () => ({ ok: true, stats: { blockCount: 1 } }),
    'mb-book-summary-build': async () => ({ ok: true }),
    'mb-kb-list': async () => ({ ok: true, entries: [], tags: [], counts: {}, total: 0, matched: 0, hasMore: false }),
    'mb-dict-lookup': async (_e, word) => ({
      ok: true,
      found: true,
      word,
      entries: [{ phonetic: 'ˈdɪkʃənri', translation: '词典；字典', tags: ['CET4'] }]
    }),
    'mb-dict-translate': async () => ({ ok: false, error: '诊断不调用模型' }),
    'mb-agent-sessions-list': async () => ({ ok: true, sessions: [] })
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    if (!ipcMain.listeners(channel).length) ipcMain.handle(channel, fn);
  }
  // 用真实的单词本模块注册 mb-wordbook-* 通道
  require('./wordbook.js').setupWordbook();
}

async function guestOf(win, id) {
  const wcId = await win.webContents.executeJavaScript(
    '(function(){var wv=document.getElementById(' + JSON.stringify(id) + ');return wv?wv.getWebContentsId():0;})()'
  );
  return wcId ? webContents.fromId(wcId) : null;
}

async function rectOf(guest, needle) {
  const js = '(' + function () {
    const needle = arguments[0];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = node.nodeValue || '';
      const i = txt.indexOf(needle);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(node, i);
      r.setEnd(node, i + needle.length);
      const b = r.getBoundingClientRect();
      if (!b || (!b.width && !b.height)) continue;
      return JSON.stringify({ x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) });
    }
    return '';
  } + ')(' + JSON.stringify(needle) + ')';
  const raw = await guest.executeJavaScript(js);
  return raw ? JSON.parse(raw) : null;
}

async function clickAt(guest, pt) {
  if (!pt) return false;
  guest.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  guest.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  return true;
}

async function cardState(win) {
  const raw = await win.webContents.executeJavaScript([
    '(function(){',
    '  var d = document.getElementById("mb-dict-card");',
    '  var btns = d ? Array.prototype.map.call(d.querySelectorAll(".mb-dict-actions button"), function(b){return b.textContent;}) : [];',
    '  var fav = d ? d.querySelector(".mb-dict-fav") : null;',
    '  return JSON.stringify({',
    '    shown: !!d && d.classList.contains("mb-dict-show"),',
    '    text: window.mbDictionaryUI ? window.mbDictionaryUI.getText() : "",',
    '    buttons: btns,',
    '    favText: fav ? fav.textContent : "",',
    '    favBusy: !!(fav && fav.dataset.busy === "1")',
    '  });',
    '})()'
  ].join('\n'));
  try { return JSON.parse(raw || '{}'); } catch (_) { return {}; }
}

async function readBook(win) {
  const raw = await win.webContents.executeJavaScript(
    'window.electronAPI.wordbookList().then(function(r){return JSON.stringify(r);})'
  );
  try { return JSON.parse(raw || '{}'); } catch (_) { return {}; }
}

app.whenReady().then(async () => {
  let win = null;
  try {
    writeFixtures();
    setupIpc();

    win = new BrowserWindow({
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
    await win.loadFile(HOST_HTML);
    await sleep(1500);

    // ① 工具栏出现单词本入口；点读按钮出现
    const toolbarState = JSON.parse(await win.webContents.executeJavaScript([
      '(function(){',
      '  var wb = document.getElementById("mb-wordbook-btn");',
      '  var pr = document.getElementById("mb-point-read");',
      '  return JSON.stringify({',
      '    wb: !!wb, wbVisible: !!wb && getComputedStyle(wb).display !== "none",',
      '    pr: !!pr, prVisible: !!pr && pr.classList.contains("mb-point-read-visible")',
      '  });',
      '})()'
    ].join('\n')) || '{}');
    check('工具栏出现「单词本」入口按钮', toolbarState.wb && toolbarState.wbVisible, JSON.stringify(toolbarState));
    check('本地文档下出现「点读」按钮', toolbarState.pr && toolbarState.prVisible, JSON.stringify(toolbarState));

    // ② 开启点读，单击 dictionary
    await win.webContents.executeJavaScript('(function(){var b=document.getElementById("mb-point-read");if(b)b.click();return true;})()');
    await sleep(400);
    const docGuest = await guestOf(win, 'doc');
    if (!docGuest) {
      check('拿到文档 guest webContents', false, 'guestOf(doc) 为空');
    } else {
      const bodyText = await docGuest.executeJavaScript('document.body.textContent');
      const wordStart = bodyText.indexOf('dictionary');
      const pt = await rectOf(docGuest, 'dictionary');
      await clickAt(docGuest, pt);
      await sleep(800);

      const card = await cardState(win);
      check('点读弹出词典卡并显示 dictionary', card.shown && card.text === 'dictionary', JSON.stringify(card));
      const askIdx = card.buttons.indexOf('在智能体中解释');
      const favIdx = card.buttons.indexOf('收藏单词');
      check('「收藏单词」按钮位于「在智能体中解释」右侧',
        askIdx >= 0 && favIdx === askIdx + 1, JSON.stringify(card.buttons));

      // ③ 点击收藏单词
      await win.webContents.executeJavaScript('(function(){var b=document.querySelector("#mb-dict-card .mb-dict-fav");if(b)b.click();return true;})()');
      await sleep(500);
      const after = await cardState(win);
      check('收藏后按钮反馈已收藏', /已收藏|已在单词本/.test(after.favText), JSON.stringify(after));

      const list = await readBook(win);
      check('单词写入单词本', list.ok && list.items && list.items.length === 1, JSON.stringify(list.items && list.items.length));
      const item = list.items && list.items[0];
      check('记录单词与释义', !!item && item.word === 'dictionary' && item.translation.includes('词典') && item.phonetic === 'ˈdɪkʃənri',
        JSON.stringify(item && { word: item.word, translation: item.translation, phonetic: item.phonetic }));
      check('记录来源文档 docKey', !!item && /\/doc\.txt$/i.test(item.docKey) && item.docTitle.length > 0,
        JSON.stringify(item && { docKey: item.docKey, docTitle: item.docTitle }));
      const a = (item && item.anchor) || {};
      check('记录正文位置 start/end', a.start === wordStart && a.end === wordStart + 'dictionary'.length,
        JSON.stringify({ start: a.start, end: a.end, want: wordStart }));
      check('记录位置前后文 prefix/suffix',
        a.prefix === bodyText.slice(Math.max(0, wordStart - 40), wordStart) &&
        a.suffix === bodyText.slice(wordStart + 10, wordStart + 50),
        JSON.stringify({ prefix: a.prefix, suffix: a.suffix }));
      check('记录 scrollY 等位置字段', Number.isFinite(a.scrollY), JSON.stringify(a));

      const disk = JSON.parse(fs.readFileSync(path.join(BOOK_DIR, 'wordbook.json'), 'utf8'));
      check('落盘文件 wordbook.json 含位置', disk.type === 'wordbook' && disk.items.length === 1 && disk.items[0].anchor.start === wordStart,
        JSON.stringify({ type: disk.type, count: disk.items.length, start: disk.items[0] && disk.items[0].anchor.start }));

      // 同一位置重复收藏：直接调用 IPC 应幂等
      const dupRaw = await win.webContents.executeJavaScript(
        'window.electronAPI.wordbookAdd({word:"dictionary",docKey:' + JSON.stringify(item.docKey) +
        ',docTitle:' + JSON.stringify(item.docTitle) + ',anchor:' + JSON.stringify(item.anchor) +
        ',phonetic:"ˈdɪkʃənri",translation:"词典；字典"}).then(function(r){return JSON.stringify(r);})'
      );
      const dup = JSON.parse(dupRaw || '{}');
      check('同一位置重复收藏幂等', dup.ok && dup.duplicate === true && dup.count === 1, dupRaw);

      // ④ 单击另一个词 reference → 位置不同，另成一条
      const refPt = await rectOf(docGuest, 'reference');
      await clickAt(docGuest, refPt);
      await sleep(800);
      const card2 = await cardState(win);
      check('再次点读 reference 弹卡', card2.shown && card2.text === 'reference', JSON.stringify(card2));
      await win.webContents.executeJavaScript('(function(){var b=document.querySelector("#mb-dict-card .mb-dict-fav");if(b)b.click();return true;})()');
      await sleep(500);
      const list2 = await readBook(win);
      const refItem = (list2.items || []).find((x) => x.word === 'reference');
      const refStart = bodyText.indexOf('reference');
      check('第二个位置的单词另成一条并记录位置',
        list2.items.length === 2 && !!refItem && refItem.anchor.start === refStart && refItem.anchor.end === refStart + 9,
        JSON.stringify(refItem && { start: refItem.anchor.start, end: refItem.anchor.end, want: refStart }));

      // ④b 划词路径：选中 work，卡片同样应能收藏并记录位置
      await docGuest.executeJavaScript([
        '(function(){',
        '  var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);',
        '  var node = walker.nextNode();',
        '  var txt = node.nodeValue || "";',
        '  var i = txt.indexOf("work");',
        '  var r = document.createRange();',
        '  r.setStart(node, i); r.setEnd(node, i + 4);',
        '  var sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);',
        '  var b = r.getBoundingClientRect();',
        '  document.dispatchEvent(new MouseEvent("mouseup", {',
        '    bubbles: true, button: 0, clientX: b.left + 2, clientY: b.top + b.height / 2',
        '  }));',
        '  return i;',
        '})()'
      ].join('\n'));
      await sleep(800);
      const selCard = await cardState(win);
      check('划词查词卡片同样带「收藏单词」', selCard.shown && selCard.text === 'work' &&
        selCard.buttons.indexOf('收藏单词') === selCard.buttons.indexOf('在智能体中解释') + 1,
        JSON.stringify(selCard));
      await win.webContents.executeJavaScript('(function(){var b=document.querySelector("#mb-dict-card .mb-dict-fav");if(b)b.click();return true;})()');
      await sleep(500);
      const listSel = await readBook(win);
      const workItem = (listSel.items || []).find((x) => x.word === 'work');
      const workStart = bodyText.indexOf('work');
      check('划词收藏记录对应位置', !!workItem && workItem.anchor.start === workStart && workItem.anchor.end === workStart + 4,
        JSON.stringify(workItem && { start: workItem.anchor.start, end: workItem.anchor.end, want: workStart }));

      // ⑤ 打开单词本面板：列出三条
      await win.webContents.executeJavaScript('(function(){var b=document.getElementById("mb-wordbook-btn");if(b)b.click();return true;})()');
      await sleep(700);
      const panelState = JSON.parse(await win.webContents.executeJavaScript([
        '(function(){',
        '  var p = document.getElementById("mb-wordbook-panel");',
        '  var rows = p ? p.querySelectorAll(".wb-item") : [];',
        '  var words = Array.prototype.map.call(p ? p.querySelectorAll(".wb-word") : [], function(x){return x.textContent;});',
        '  return JSON.stringify({ hidden: !p || p.classList.contains("hidden"), rows: rows.length, words: words });',
        '})()'
      ].join('\n')) || '{}');
      check('单词本面板列出收藏的单词',
        panelState.hidden === false && panelState.rows === 3 &&
        panelState.words.indexOf('dictionary') >= 0 && panelState.words.indexOf('reference') >= 0 &&
        panelState.words.indexOf('work') >= 0,
        JSON.stringify(panelState));

      // ⑥ 定位：点击面板里的「定位」，guest 应收到跳转并高亮
      await win.webContents.executeJavaScript([
        '(function(){',
        '  var p = document.getElementById("mb-wordbook-panel");',
        '  var row = p ? Array.prototype.find.call(p.querySelectorAll(".wb-item"), function(r){',
        '    var w = r.querySelector(".wb-word"); return w && w.textContent === "reference";',
        '  }) : null;',
        '  var b = row ? row.querySelector("[data-act=jump]") : null;',
        '  if (b) b.click();',
        '  return !!b;',
        '})()'
      ].join('\n'));
      await sleep(500);
      const hl = await docGuest.executeJavaScript(
        '(function(){try{return !!(window.CSS && CSS.highlights && CSS.highlights.has("mb-wordbook-jump"));}catch(e){return "err:"+e.message;}})()'
      );
      const statusText = await win.webContents.executeJavaScript('(function(){var s=document.getElementById("mb-wordbook-status");return s?s.textContent:"";})()');
      check('点击定位 → guest 高亮目标单词位置', hl === true, 'highlight=' + hl + ', status=' + statusText);
    }
  } catch (err) {
    result.errors.push(String((err && err.stack) || err));
    console.error('[diag] 异常：', err);
    process.exitCode = 1;
  } finally {
    result.pass = result.cases.length > 0 && result.cases.every((c) => c.ok) && !result.errors.length;
    try { fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8'); } catch (_) { /* ignore */ }
    console.log('\n结果：' + (result.pass ? '✅ 全部通过' : '❌ 有失败项'));
    console.log('详情：' + RESULT_FILE);
    cleanupFixtures();
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(process.exitCode || 0);
  }
});
