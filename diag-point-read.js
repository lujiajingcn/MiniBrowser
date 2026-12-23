'use strict';

/**
 * 点读端到端诊断（Electron）。
 *
 * 验证的是「点读」这条链路上最容易出错、也最没法靠肉眼判断的几环：
 *  1. 宿主工具栏出现「点读」按钮（当前标签是本地文档时）
 *  2. 点按钮 → 模式下发到 guest
 *  3. guest 单击英文单词 → 取词上报 → 宿主弹词典卡 + 页面上高亮
 *  4. 被标签拆开的单词（hy|phen）能接起来
 *  5. 点中文、点标点**不**触发（不猜词 —— 对齐 AudioBook）
 *  6. 点单词最后一个字母的右边缘仍能取到词（落点 → 字符的换算没写错）
 *  7. 关掉点读 → guest 清除高亮
 *
 * 运行：electron --disable-gpu --no-sandbox diag-point-read.js
 * 结果：%TEMP%/mb-point-read-diag/result.json
 */
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-point-read-diag');
// 宿主页放在工程根目录：preload 注入的 UI 脚本是相对路径加载的，
// 放到临时目录会 404（那样测的就不是真实产物了）。
const HOST_HTML = path.join(ROOT, '__point_read_diag_host.html');
const DOC_TXT = path.join(OUT_DIR, 'doc.txt');
const MARKUP_HTML = path.join(OUT_DIR, 'markup.html');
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
  fs.writeFileSync(DOC_TXT, 'The dictionary is a reference work.\n', 'utf8');
  // 故意把一个词拆成两个节点（<b>hy</b>phen），模拟 PDF 文本层/行内标签的切分
  fs.writeFileSync(MARKUP_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>markup</title></head>',
    '<body>',
    '<p id="p1">The <b>hy</b>phen is a compound word.</p>',
    '<p id="p2">这是一个中文段落，不该命中。</p>',
    '<p id="p3">Hello, world!</p>',
    '</body></html>'
  ].join('\n'), 'utf8');

  const preloadUrl = pathToFileURL(path.join(ROOT, 'webview-preload.js')).href;
  fs.writeFileSync(HOST_HTML, [
    '<!doctype html><html><head><meta charset="utf-8"><title>point read diag</title>',
    '<style>body{margin:0}.toolbar{display:flex;height:56px}.extra-buttons{display:flex;gap:4px}',
    'webview{position:absolute;left:0;top:60px;width:900px;height:620px}',
    'webview:not(.active){display:none}</style></head><body>',
    '<div class="toolbar"><div class="extra-buttons"></div></div>',
    '<webview id="doc" class="active" preload="' + preloadUrl + '" src="' + pathToFileURL(DOC_TXT).href + '"></webview>',
    '<webview id="markup" preload="' + preloadUrl + '" src="' + pathToFileURL(MARKUP_HTML).href + '"></webview>',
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
}

/** 取 webview 元素对应的 guest webContents。 */
async function guestOf(win, id) {
  const wcId = await win.webContents.executeJavaScript(
    '(function(){var wv=document.getElementById(' + JSON.stringify(id) + ');return wv?wv.getWebContentsId():0;})()'
  );
  return wcId ? webContents.fromId(wcId) : null;
}

/** 在 guest 里找出 needle 第一次出现的位置（可取右边缘）。 */
async function rectOf(guest, needle, edge) {
  const js = '(' + function () {
    const needle = arguments[0];
    const edge = arguments[1];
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
      return JSON.stringify({
        x: Math.round(edge === 'right' ? b.right - 1 : b.left + b.width / 2),
        y: Math.round(b.top + b.height / 2)
      });
    }
    return '';
  } + ')(' + JSON.stringify(needle) + ',' + JSON.stringify(edge || '') + ')';
  const raw = await guest.executeJavaScript(js);
  return raw ? JSON.parse(raw) : null;
}

/** 在 guest 的某个坐标上真实点一下（mouseDown + mouseUp → 浏览器合成 click）。 */
async function clickAt(guest, pt) {
  if (!pt) return false;
  guest.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  guest.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  return true;
}

function reports(win) {
  return win.webContents.executeJavaScript('JSON.stringify(window.__prReports || [])')
    .then((raw) => { try { return JSON.parse(raw || '[]'); } catch (_) { return []; } })
    .catch(() => []);
}

async function guestHighlighted(guest) {
  try {
    return await guest.executeJavaScript(
      '(function(){try{return !!(window.CSS && CSS.highlights && CSS.highlights.has("mb-point-read"));}catch(e){return "err:"+e.message;}})()'
    );
  } catch (e) {
    return 'err:' + (e && e.message);
  }
}

app.whenReady().then(async () => {
  let win = null;
  try {
    setupIpc();
    writeFixtures();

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

    // 收集 guest 上报的取词结果
    await win.webContents.executeJavaScript([
      '(function(){',
      '  window.__prReports = [];',
      '  var all = document.querySelectorAll("webview");',
      '  for (var i = 0; i < all.length; i++) {',
      '    (function(wv){',
      '      wv.addEventListener("ipc-message", function(e){',
      '        if (e.channel === "mb-point-read-click") window.__prReports.push((e.args && e.args[0]) || {});',
      '      });',
      '    })(all[i]);',
      '  }',
      '  return true;',
      '})()'
    ].join('\n'));

    // ① 工具栏按钮
    const btn = await win.webContents.executeJavaScript([
      '(function(){',
      '  var b = document.getElementById("mb-point-read");',
      '  return JSON.stringify({',
      '    exists: !!b,',
      '    visible: !!b && b.classList.contains("mb-point-read-visible"),',
      '    pressed: b ? b.getAttribute("aria-pressed") : null',
      '  });',
      '})()'
    ].join('\n'));
    const btnState = JSON.parse(btn || '{}');
    check('本地文档标签下工具栏出现「点读」按钮', btnState.exists && btnState.visible, JSON.stringify(btnState));

    // ② 打开点读
    await win.webContents.executeJavaScript('(function(){var b=document.getElementById("mb-point-read");if(b)b.click();return true;})()');
    await sleep(400);
    const on = await win.webContents.executeJavaScript('!!(window.mbPointRead && window.mbPointRead.isEnabled())');
    check('点按钮后点读模式开启', on === true, String(on));

    // ③ 单击英文单词
    const docGuest = await guestOf(win, 'doc');
    if (!docGuest) {
      check('拿到文档 guest webContents', false, 'guestOf(doc) 为空');
    } else {
      const pt = await rectOf(docGuest, 'dictionary');
      await clickAt(docGuest, pt);
      await sleep(700);
      const rep = await reports(win);
      check('单击英文单词 → guest 上报该词',
        rep.length > 0 && rep[rep.length - 1].word === 'dictionary',
        JSON.stringify(rep));

      const card = JSON.parse(await win.webContents.executeJavaScript([
        '(function(){',
        '  var d = document.getElementById("mb-dict-card");',
        '  return JSON.stringify({',
        '    shown: !!d && d.classList.contains("mb-dict-show"),',
        '    text: window.mbDictionaryUI ? window.mbDictionaryUI.getText() : ""',
        '  });',
        '})()'
      ].join('\n')) || '{}');
      check('点读弹出词典卡并显示该词', card.shown === true && card.text === 'dictionary', JSON.stringify(card));

      const hl = await guestHighlighted(docGuest);
      check('被点的词在页面上高亮', hl === true, String(hl));

      // ③b 点空白处：取消上一个词的选中高亮
      await clickAt(docGuest, { x: 640, y: 520 });
      await sleep(300);
      const hlBlank = await guestHighlighted(docGuest);
      check('点读模式点击空白处取消单词选中状态', hlBlank === false, String(hlBlank));

      // 重新点词恢复高亮，供下一步验证「关掉点读清除高亮」
      await clickAt(docGuest, pt);
      await sleep(500);
      const hlAgain = await guestHighlighted(docGuest);
      check('再次点击单词重新高亮', hlAgain === true, String(hlAgain));
    }

    // ④ 关掉点读 → guest 清除高亮（必须在切换激活标签之前做：
    //    切走后宿主会主动给旧标签下发「关闭点读」，顺序颠倒这条断言就失真了）
    await win.webContents.executeJavaScript('(function(){if(window.mbPointRead)window.mbPointRead.toggle();return true;})()');
    await sleep(500);
    if (docGuest) {
      const hl = await guestHighlighted(docGuest);
      check('关掉点读清除高亮', hl === false, String(hl));
    }

    // ⑤~⑧ guest 侧取词边界（直接给 markup 标签下发模式，不经宿主 UI）
    // markup 必须是**激活**标签：隐藏的 webview 没有版面，文字宽度为 0，
    // 命中测试根本落不到字上。
    await win.webContents.executeJavaScript([
      '(function(){',
      '  document.getElementById("doc").classList.remove("active");',
      '  document.getElementById("markup").classList.add("active");',
      '  return true;',
      '})()'
    ].join('\n'));
    await sleep(600);

    // markup 是普通网页（.html 不在受支持的文档扩展名里）→ 点读必须整体不生效
    const btnOnWeb = JSON.parse(await win.webContents.executeJavaScript([
      '(function(){',
      '  var b = document.getElementById("mb-point-read");',
      '  return JSON.stringify({',
      '    visible: !!b && b.classList.contains("mb-point-read-visible"),',
      '    pressed: b ? b.getAttribute("aria-pressed") : null',
      '  });',
      '})()'
    ].join('\n')) || '{}');
    check('切到普通网页后「点读」按钮隐藏（点读只服务本地文档）',
      btnOnWeb.visible === false, JSON.stringify(btnOnWeb));

    const markGuest = await guestOf(win, 'markup');
    if (markGuest) {
      await markGuest.send('mb-point-read-mode', { enabled: true });
      await sleep(300);

      const before = (await reports(win)).length;

      // 被标签拆开的词
      const splitPt = await rectOf(markGuest, 'hy');
      await clickAt(markGuest, splitPt);
      await sleep(500);
      let rep = await reports(win);
      check('被标签拆开的单词能接起来（hy|phen → hyphen）',
        rep.length > before && rep[rep.length - 1].word === 'hyphen',
        JSON.stringify(rep.slice(-1)));

      const afterSplit = rep.length;

      // 点中文：不触发
      const cnPt = await rectOf(markGuest, '中文');
      await clickAt(markGuest, cnPt);
      await sleep(400);
      rep = await reports(win);
      check('点中文不触发（不猜词）', rep.length === afterSplit, JSON.stringify(rep.slice(-1)));

      // 点标点：不触发
      const dotPt = await rectOf(markGuest, '!');
      await clickAt(markGuest, dotPt);
      await sleep(400);
      rep = await reports(win);
      check('点标点不触发（不猜词）', rep.length === afterSplit, JSON.stringify(rep.slice(-1)));

      // 点单词最后一个字母的右边缘：仍要取到整个词
      const edgePt = await rectOf(markGuest, 'world', 'right');
      await clickAt(markGuest, edgePt);
      await sleep(500);
      rep = await reports(win);
      check('点单词末字母右边缘仍取到整词',
        rep.length > afterSplit && rep[rep.length - 1].word === 'world',
        JSON.stringify(rep.slice(-1)));
    } else {
      check('拿到 markup guest webContents', false, 'guestOf(markup) 为空');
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
