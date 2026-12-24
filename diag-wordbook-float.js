'use strict';

/**
 * 单词本悬浮释义端到端诊断（Electron）。
 *
 * 验证：
 *  1. 本地文档下工具栏出现「悬浮释义」按钮且可见
 *  2. 点击开关后，guest 把正文里收藏词的每处出现包进 .mb-wbf-mark
 *     （数量与用 wordbook-float-core 对同一文本算出的命中数一致）
 *  3. 包裹不改变正文 textContent（对标注/点读等按偏移锚定的能力零影响）
 *  4. 视口内的标记出现悬浮释义卡 .mb-wbf-tip，含单词与释义、有尺寸、在视口内
 *  5. guest 把命中统计回报给宿主，按钮标题带上「命中 N 处」
 *  6. 关闭开关后标记与浮卡全部清除、正文还原；再次打开可重新铺上（幂等）
 *
 * 运行：electron --disable-gpu --no-sandbox diag-wordbook-float.js
 * 结果：%TEMP%/mb-wordbook-float-diag/result.json
 */
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-wordbook-float-diag');
const BOOK_DIR = path.join(OUT_DIR, 'WordBook');
process.env.MB_WORDBOOK_DIR = BOOK_DIR;
const HOST_HTML = path.join(ROOT, '__wordbook_float_diag_host.html');
const DOC_TXT = path.join(OUT_DIR, 'doc.txt');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

// 宿主侧直接复用真源核心，对「guest 实际看到的文本」算期望命中数
const core = require('./wordbook-float-core.js');

const result = { at: new Date().toISOString(), cases: [], errors: [], pass: false };

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function check(name, ok, detail) {
  const d = detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail));
  result.cases.push({ name, ok: !!ok, detail: d });
  console.log((ok ? '  ok   - ' : '  FAIL - ') + name + (d ? '  → ' + d : ''));
  if (!ok) process.exitCode = 1;
}

const DOC_LINES = [
  'The Dictionary is a reference work.',
  'Work on work makes the work perfect.'
];
const DOC_TEXT = DOC_LINES.join('\n') + '\n';
// zebra 不在正文里：用来验证「未出现的收藏词不产生标记」
const SEED_WORDS = [
  { word: 'dictionary', phonetic: 'ˈdɪkʃənri', translation: 'n. 词典；字典' },
  { word: 'reference', phonetic: 'ˈrefrəns', translation: 'n. 参考；引用' },
  { word: 'work', phonetic: 'wɜːk', translation: 'n. 工作；劳动' },
  { word: 'zebra', phonetic: 'ˈzebrə', translation: 'n. 斑马' }
];

function writeFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  try { fs.rmSync(BOOK_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  fs.mkdirSync(BOOK_DIR, { recursive: true });
  fs.writeFileSync(DOC_TXT, DOC_TEXT, 'utf8');

  // 直接铺单词本文件：loadBook 会用 normalizeItem 补全 id/normalized/时间戳
  const now = new Date().toISOString();
  const items = SEED_WORDS.map((w, i) => ({
    id: 'seed-' + i,
    word: w.word,
    phonetic: w.phonetic,
    translation: w.translation,
    tags: [],
    docKey: '',
    docTitle: '',
    anchor: { start: 0, end: 0, prefix: '', suffix: '', scrollY: 0, heading: '', page: 0 },
    createdAt: now,
    updatedAt: now
  }));
  fs.writeFileSync(
    path.join(BOOK_DIR, 'wordbook.json'),
    JSON.stringify({ type: 'wordbook', schemaVersion: 1, items }, null, 2),
    'utf8'
  );

  const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>wordbook-float diag</title>',
    '<style>body{margin:0}.toolbar{display:flex;height:56px}.extra-buttons{display:flex;gap:4px}',
    '#webview-container{position:absolute;left:0;right:0;top:60px;bottom:0}',
    '#webview-container webview{position:absolute;left:0;top:0;width:100%;height:100%;border:0}',
    'webview:not(.active){display:none}</style></head><body>',
    '<div class="toolbar"><div class="extra-buttons">',
    '<button id="text-clips" title="文字收藏">文字收藏</button>',
    '</div></div>',
    '<div id="webview-container" class="webview-container"><webview id="doc" class="active" preload="' + preloadUrl + '" src="' + pathToFileURL(DOC_TXT).href + '"></webview></div>',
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
    'mb-dict-lookup': async (_e, word) => ({ ok: true, found: true, word, entries: [] }),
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

async function evalGuest(guest, js) {
  const raw = await guest.executeJavaScript(js);
  try { return JSON.parse(raw); } catch (_) { return raw; }
}

// guest 侧：标记数 / 浮卡信息 / 正文文本
function jsMarkCount() {
  return '(function(){return JSON.stringify({marks:document.querySelectorAll(".mb-wbf-mark").length,' +
    'tips:document.querySelectorAll(".mb-wbf-tip").length,' +
    'text:document.body.textContent});})()';
}
function jsTipDetail() {
  return '(function(){' +
    'var vw=window.innerWidth,vh=window.innerHeight;' +
    'var tips=Array.prototype.map.call(document.querySelectorAll(".mb-wbf-tip"),function(t){' +
    'var r=t.getBoundingClientRect();var cs=getComputedStyle(t);' +
    'return {text:t.textContent,display:cs.display,left:r.left,top:r.top,w:r.width,h:r.height,' +
    'inVw:r.left>=-1&&r.top>=-1&&r.left<=vw+1&&r.top<=vh+1,pointerEvents:cs.pointerEvents};});' +
    'return JSON.stringify({vw:vw,vh:vh,tips:tips});})()';
}
// 宿主侧：右侧释义栏（预留列）与卡片信息
function jsHostDock() {
  return '(function(){' +
    'var vw=window.innerWidth,vh=window.innerHeight;' +
    'var dock=document.getElementById("mb-wordbook-float-dock");' +
    'var dr=dock?dock.getBoundingClientRect():null;' +
    'var cont=document.getElementById("webview-container");var cr=cont?cont.getBoundingClientRect():null;' +
    'var cards=Array.prototype.map.call(document.querySelectorAll(".mb-wbf-dock-card"),function(t){' +
    'var r=t.getBoundingClientRect();var cs=getComputedStyle(t);' +
    'return {text:t.textContent,left:r.left,top:r.top,w:r.width,h:r.height,right:r.right,bottom:r.bottom,' +
    'display:cs.display,pointerEvents:cs.pointerEvents};});' +
    'return JSON.stringify({vw:vw,vh:vh,dockOpen:!!(dock&&dock.classList.contains("open")),' +
    'dockLeft:dr?dr.left:0,dockRight:dr?dr.right:0,dockTop:dr?dr.top:0,' +
    'contRight:cr?cr.right:0,bodyClass:document.body.classList.contains("mb-wbf-dock-open"),' +
    'cards:cards});})()';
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
        webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: false
      }
    });
    await win.loadFile(HOST_HTML);
    await sleep(1800);

    const docGuest = await guestOf(win, 'doc');
    if (!docGuest) {
      check('拿到文档 guest webContents', false, 'guestOf(doc) 为空');
    } else {
      // ① 悬浮释义按钮出现且可见（当前是本地文档）
      const btnState = JSON.parse(await win.webContents.executeJavaScript([
        '(function(){',
        '  var b=document.getElementById("mb-wordbook-float");',
        '  return JSON.stringify({',
        '    exists:!!b,',
        '    visible:!!b&&b.classList.contains("mb-wordbook-float-visible"),',
        '    pressed:!!b&&b.getAttribute("aria-pressed")==="true",',
        '    title:b?b.title:""',
        '  });',
        '})()'
      ].join('\n')) || '{}');
      check('本地文档下出现「悬浮释义」按钮且可见', btnState.exists && btnState.visible, btnState);
      check('按钮初始为关闭态', btnState.pressed === false, btnState);

      // ② 读取 guest 当前正文，用真源核心算期望命中数
      const before = await evalGuest(docGuest, jsMarkCount());
      const dict = core.wbfBuildDict(SEED_WORDS);
      const expected = core.wbfFindMatches(String(before.text || ''), dict).length;
      check('正文含收藏词，期望命中数 > 0', expected > 0, { expected, text: String(before.text || '').slice(0, 60) });
      check('初始无标记', before.marks === 0, { marks: before.marks });

      // ③ 点击开关 → 铺标记
      await win.webContents.executeJavaScript(
        '(function(){var b=document.getElementById("mb-wordbook-float");if(b)b.click();return true;})()'
      );
      await sleep(1300);
      const afterOn = await evalGuest(docGuest, jsMarkCount());
      check('开启后标记数 == 核心算出的命中数', afterOn.marks === expected && expected > 0,
        { marks: afterOn.marks, expected });
      check('包裹不改变正文 textContent', afterOn.text === before.text,
        { same: afterOn.text === before.text });

      // ④ 右侧释义栏（宿主在文档右边预留的一列）：卡片可见、含单词与释义、不盖正文
      const tipDetail = await evalGuest(docGuest, jsTipDetail());
      const tips = (tipDetail && tipDetail.tips) || [];
      const visibleGuestTips = tips.filter((t) => t.display !== 'none');
      check('文档视口内不再画浮卡（不遮挡正文）', visibleGuestTips.length === 0,
        { guestTips: tips.length, visible: visibleGuestTips.length });
      const hostDock = JSON.parse(await win.webContents.executeJavaScript(jsHostDock())) || {};
      const visibleTips = (hostDock.cards || []).filter((t) => t.display !== 'none');
      check('右侧释义栏开启并为文档让出右侧一列',
        hostDock.dockOpen === true && hostDock.bodyClass === true && hostDock.contRight <= hostDock.dockLeft + 1,
        { dockOpen: hostDock.dockOpen, contRight: Math.round(hostDock.contRight), dockLeft: Math.round(hostDock.dockLeft) });
      check('右侧释义栏出现释义卡', visibleTips.length > 0, { visible: visibleTips.length });
      const allHaveWord = visibleTips.every((t) => SEED_WORDS.some((w) => String(t.text).indexOf(w.word) >= 0));
      const allHaveTrans = visibleTips.every((t) => SEED_WORDS.some((w) => String(t.text).indexOf(w.translation) >= 0));
      check('释义卡含收藏单词与释义', allHaveWord && allHaveTrans,
        visibleTips.slice(0, 2).map((t) => t.text));
      const allSized = visibleTips.every((t) => t.w > 0 && t.h > 0);
      const allInDock = visibleTips.every((t) => t.left >= hostDock.dockLeft - 1 && t.right <= hostDock.dockRight + 1 &&
        t.top >= hostDock.dockTop - 1 && t.bottom <= hostDock.vh + 1);
      check('释义卡有尺寸且落在右侧栏内', allSized && allInDock,
        visibleTips.slice(0, 2).map((t) => ({ w: Math.round(t.w), h: Math.round(t.h), left: Math.round(t.left), top: Math.round(t.top) })));
      const allPass = visibleTips.every((t) => t.pointerEvents === 'none');
      check('释义卡 pointer-events:none（不拦截阅读/划词）', allPass,
        visibleTips.slice(0, 1).map((t) => t.pointerEvents));
      const sortedTips = visibleTips.slice().sort((a, b) => a.top - b.top);
      const noOverlap = sortedTips.every((t, i) => i === 0 || t.top >= sortedTips[i - 1].top + sortedTips[i - 1].h - 0.5);
      check('释义卡纵向错开互不重叠', noOverlap,
        sortedTips.map((t) => ({ left: Math.round(t.left), top: Math.round(t.top), h: Math.round(t.h) })));
      const workTips = visibleTips.filter((t) => /^work\b/i.test(String(t.text)));
      check('同一单词同屏只显示一张释义卡', workTips.length === 1 && visibleTips.length === 3,
        { visible: visibleTips.length, workTips: workTips.length, texts: visibleTips.map((t) => String(t.text).slice(0, 20)) });

      // ⑤ 宿主收到统计，按钮标题带命中数、呈按下态
      const hostState = JSON.parse(await win.webContents.executeJavaScript([
        '(function(){',
        '  var b=document.getElementById("mb-wordbook-float");',
        '  var st=window.mbWordbookFloat?window.mbWordbookFloat.stats():null;',
        '  return JSON.stringify({',
        '    pressed:b?b.getAttribute("aria-pressed")==="true":false,',
        '    title:b?b.title:"",',
        '    statsMarks:st?st.marks:null,',
        '    statsWords:st?st.words:null,',
        '    isEnabled:window.mbWordbookFloat?window.mbWordbookFloat.isEnabled():null',
        '  });',
        '})()'
      ].join('\n')) || '{}');
      check('宿主标记为开启态并收到命中统计', hostState.pressed === true && hostState.isEnabled === true &&
        hostState.statsMarks === expected, hostState);
      check('按钮标题带「命中 N 处」', hostState.title.indexOf('命中 ' + expected + ' 处') >= 0, hostState.title);

      // ⑥ 关闭开关 → 标记与浮卡清除、正文还原
      await win.webContents.executeJavaScript(
        '(function(){var b=document.getElementById("mb-wordbook-float");if(b)b.click();return true;})()'
      );
      await sleep(700);
      const afterOff = await evalGuest(docGuest, jsMarkCount());
      check('关闭后标记与浮卡全部清除', afterOff.marks === 0 && afterOff.tips === 0,
        { marks: afterOff.marks, tips: afterOff.tips });
      check('关闭后正文还原（与开启前一致）', afterOff.text === before.text, { same: afterOff.text === before.text });
      const hostOff = JSON.parse(await win.webContents.executeJavaScript(jsHostDock())) || {};
      check('关闭后右侧释义栏隐藏并释放预留空间',
        hostOff.dockOpen === false && hostOff.bodyClass === false && (hostOff.cards || []).length === 0,
        { dockOpen: hostOff.dockOpen, bodyClass: hostOff.bodyClass, cards: (hostOff.cards || []).length });

      // ⑦ 再次打开 → 重新铺上（幂等，不叠加）
      await win.webContents.executeJavaScript(
        '(function(){var b=document.getElementById("mb-wordbook-float");if(b)b.click();return true;})()'
      );
      await sleep(1300);
      const afterReon = await evalGuest(docGuest, jsMarkCount());
      check('再次打开重新铺上且数量一致（不叠加）', afterReon.marks === expected,
        { marks: afterReon.marks, expected });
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