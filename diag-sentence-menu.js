'use strict';

/**
 * 选中句子时的菜单诊断（Electron）。
 *
 * 验证：
 *  1. 选中英文句子 → 不查询离线词库、不弹「查词失败/查询词为空或过长」
 *  2. 卡片展示选中的句子，操作按钮复用「AI 翻译」「在智能体中解释」，
 *     不再出现「在智能体中翻译这句话」「在智能体中解释这句话」
 *  3. 「AI 翻译」走 dictTranslate 并在卡片内显示译文；「在智能体中解释」调用 mbAgentAsk 自动发送
 *  4. 选中单个英文单词仍走词典查词卡片（回归）
 *
 * 运行：electron --disable-gpu --no-sandbox diag-sentence-menu.js
 */
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-sentence-menu-diag');
const HOST_HTML = path.join(ROOT, '__sentence_menu_diag_host.html');
const DOC_TXT = path.join(OUT_DIR, 'doc.txt');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

const result = { at: new Date().toISOString(), cases: [], errors: [], pass: false };

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function check(name, ok, detail) {
  const d = detail === undefined ? '' : String(detail);
  result.cases.push({ name, ok: !!ok, detail: d });
  console.log((ok ? '  ok   - ' : '  FAIL - ') + name + (d ? '  → ' + d : ''));
  if (!ok) process.exitCode = 1;
}

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(DOC_TXT, 'The dictionary is a reference work. This is a second sentence with additional words.\n', 'utf8');
  const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>sentence menu diag</title>',
    '<style>body{margin:0}.toolbar{display:flex;height:56px}.extra-buttons{display:flex;gap:4px}',
    'webview{position:absolute;left:0;top:60px;width:900px;height:620px}',
    'webview:not(.active){display:none}</style></head><body>',
    '<div class="toolbar"><div class="extra-buttons"><button id="text-clips">文字收藏</button></div></div>',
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
      ok: true, found: true, word,
      entries: [{ phonetic: 'ˈdɪkʃənri', translation: '词典；字典', tags: ['CET4'] }]
    }),
    'mb-dict-translate': async (_e, text) => ({ ok: true, translation: '翻译结果：' + String(text || '') }),
    'mb-agent-sessions-list': async () => ({ ok: true, sessions: [] })
  };
  for (const [channel, fn] of Object.entries(handlers)) {
    if (!ipcMain.listeners(channel).length) ipcMain.handle(channel, fn);
  }
}

async function guestOf(win, id) {
  const wcId = await win.webContents.executeJavaScript(
    '(function(){var wv=document.getElementById(' + JSON.stringify(id) + ');return wv?wv.getWebContentsId():0;})()'
  );
  return wcId ? webContents.fromId(wcId) : null;
}

async function selectInGuest(guest, needle) {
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
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true, button: 0, clientX: b.left + 1, clientY: b.top + b.height / 2
      }));
      return true;
    }
    return false;
  } + ')(' + JSON.stringify(needle) + ')';
  return guest.executeJavaScript(js);
}

async function cardState(win) {
  const raw = await win.webContents.executeJavaScript([
    '(function(){',
    '  var d = document.getElementById("mb-dict-card");',
    '  var btns = d ? Array.prototype.map.call(d.querySelectorAll(".mb-dict-actions button"), function(b){return b.textContent;}) : [];',
    '  return JSON.stringify({',
    '    shown: !!d && d.classList.contains("mb-dict-show"),',
    '    bodyText: d ? d.textContent : "",',
    '    sentence: d && d.querySelector(".mb-dict-sentence") ? d.querySelector(".mb-dict-sentence").textContent : "",',
    '    buttons: btns,',
    '    asks: window.__asks || []',
    '  });',
    '})()'
  ].join('\n'));
  try { return JSON.parse(raw || '{}'); } catch (_) { return {}; }
}

app.whenReady().then(async () => {
  let win = null;
  try {
    writeFixtures();
    setupIpc();
    win = new BrowserWindow({
      width: 1000, height: 800, show: false,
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

    // 宿主侧桩：记录「在智能体中…」调用
    await win.webContents.executeJavaScript([
      '(function(){',
      '  window.__asks = [];',
      '  window.mbAgentAsk = function(text, meta, opts){',
      '    window.__asks.push({ text: text, meta: meta || {}, opts: opts || {} });',
      '  };',
      '  return true;',
      '})()'
    ].join('\n'));

    const guest = await guestOf(win, 'doc');
    if (!guest) {
      check('拿到文档 guest webContents', false, 'guestOf(doc) 为空');
    } else {
      // ① 英文句子（>64 字符，过去会报「查询词为空或过长」）
      const sentence = 'The dictionary is a reference work. This is a second sentence with additional words.';
      await selectInGuest(guest, sentence);
      await sleep(800);
      let card = await cardState(win);
      check('选中句子弹出菜单', card.shown === true && card.sentence === sentence, JSON.stringify(card).slice(0, 300));
      check('不显示「查词失败 / 查询词为空或过长」',
        !/查词失败|查询词为空或过长|未收录/.test(card.bodyText), JSON.stringify(card.bodyText).slice(0, 200));
      check('句子菜单复用「AI 翻译」「在智能体中解释」按钮',
        card.buttons.length === 2 &&
        card.buttons[0] === 'AI 翻译' &&
        card.buttons[1] === '在智能体中解释' &&
        card.buttons.indexOf('在智能体中翻译这句话') < 0 &&
        card.buttons.indexOf('在智能体中解释这句话') < 0,
        JSON.stringify(card.buttons));

      // ② 点击 AI 翻译：走 dictTranslate，在卡片内显示译文
      await win.webContents.executeJavaScript('(function(){var bs=document.querySelectorAll("#mb-dict-card .mb-dict-actions button");if(bs[0])bs[0].click();return true;})()');
      await sleep(500);
      const aiState = JSON.parse(await win.webContents.executeJavaScript([
        '(function(){',
        '  var d = document.getElementById("mb-dict-card");',
        '  var ai = d ? d.querySelector(".mb-dict-ai") : null;',
        '  return JSON.stringify({ text: ai ? ai.textContent : "", shown: ai ? ai.style.display : "" });',
        '})()'
      ].join('\n')) || '{}');
      check('「AI 翻译」在卡片内显示译文',
        /翻译结果/.test(aiState.text) && aiState.text.indexOf(sentence) >= 0,
        JSON.stringify(aiState));

      // ③ 点击在智能体中解释：调用 mbAgentAsk 自动发送
      await win.webContents.executeJavaScript('(function(){var bs=document.querySelectorAll("#mb-dict-card .mb-dict-actions button");if(bs[1])bs[1].click();return true;})()');
      await sleep(200);
      card = await cardState(win);
      const ask = card.asks[card.asks.length - 1] || {};
      check('点击「在智能体中解释」自动发送给智能体',
        card.asks.length === 1 && ask.text === sentence && ask.opts && ask.opts.autoSend === true,
        JSON.stringify(ask));

      // ④ 中文句子（无空格）同样走句子菜单
      const cn = '这是一个中文句子。';
      // 文档没有中文，直接在 guest 侧临时插入一段再选中
      await guest.executeJavaScript('(function(){var p=document.createElement("p");p.id="cnp";p.textContent="这是一个中文句子。";document.body.appendChild(p);return true;})()');
      await selectInGuest(guest, cn);
      await sleep(800);
      card = await cardState(win);
      check('选中中文句子也弹出相同的 AI 操作菜单',
        card.shown && card.sentence === cn &&
        card.buttons.indexOf('AI 翻译') >= 0 &&
        card.buttons.indexOf('在智能体中解释') >= 0,
        JSON.stringify({ sentence: card.sentence, buttons: card.buttons }));

      // ⑤ 单个英文单词仍走词典查词
      await selectInGuest(guest, 'dictionary');
      await sleep(800);
      card = await cardState(win);
      check('单个英文单词仍走词典卡片',
        card.shown && card.buttons.indexOf('复制释义') >= 0 &&
        card.buttons.indexOf('收藏单词') >= 0 &&
        card.buttons.indexOf('AI 翻译') >= 0,
        JSON.stringify(card.buttons));
    }
  } catch (err) {
    result.errors.push(String((err && err.stack) || err));
    console.error('[diag] 异常：', err);
    process.exitCode = 1;
  } finally {
    result.pass = result.cases.length > 0 && result.cases.every((c) => c.ok) && !result.errors.length;
    try { fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8'); } catch (_) { /* ignore */ }
    console.log('\n结果：' + (result.pass ? '✅ 全部通过' : '❌ 有失败项'));
    cleanupFixtures();
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(process.exitCode || 0);
  }
});
