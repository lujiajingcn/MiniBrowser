'use strict';
/**
 * 验证「透明模式」下外壳三栏（标签栏 / 收藏栏 / 地址栏）的透明状态。
 *
 * 【背景】
 * 透明模式（body.transparent）原先只清掉外壳容器
 *（.toolbar / #bookmarks-bar / .tab-bar / .webview-container）与网页背景的底色，
 * 但容器**内部的部件**各自还带着不透明底色：
 *   - 标签块 .tab / .tab.active      → --tab-bg / --tab-active-bg
 *   - 地址栏胶囊 .url-bar、#go 按钮   → --urlbar-bg / --accent
 *   - 收藏chip .bookmark             → --bookmark-bg
 * 这些只在「完全透明模式」里被清掉，于是普通透明模式下三栏看上去仍是一块块色块。
 * 现在的约定：普通透明模式就把三栏连同其内部部件一起清透明，
 * 完全透明模式在此基础上再清浮层面板与网页内元素。
 *
 * 【本诊断做什么】
 * 依次切到档位 0 / 1 / 2，读各部件的 computed backgroundColor，
 * 断言：
 *   档位 0：全部不透明（外观与普通浏览器一致）；
 *   档位 1：三栏容器与内部部件（标签块、地址栏、#go、收藏chip）全部透明；
 *   档位 2：与档位 1 相同（完全透明包含透明的全部外壳效果）。
 * 用临时 userData，不碰正式窗口的持久化状态。
 */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const ROOT = __dirname;
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-diag-trans-shell-'));
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 透明色判定：rgba(0,0,0,0) / transparent
const clearBg = (c) => c === 'transparent' || /^rgba\(\s*0,\s*0,\s*0,\s*0\s*\)$/.test(c);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, width: 1100, height: 720,
    webPreferences: {
      offscreen: true, contextIsolation: true, nodeIntegration: false,
      preload: path.join(ROOT, 'preload.js'), webviewTag: true, sandbox: false,
    },
  });
  const wc = win.webContents;
  wc.on('console-message', (_e, _l, m) => console.log('  [页面] ' + m));

  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(1800);

  const fails = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  // 读外壳各部件的计算样式（背景色/背景图/前景色/阴影）
  const READ = `(() => {
    const read = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, img: s.backgroundImage, fg: s.color, shadow: s.boxShadow };
    };
    return {
      level: (typeof transparentLevel === 'function') ? transparentLevel() : -1,
      body: read('body'),
      toolbar: read('.toolbar'),
      urlbar: read('.url-bar'),
      go: read('#go'),
      bookmarksBar: read('#bookmarks-bar'),
      bookmark: read('#bookmarks-bar .bookmark'),
      tabBar: read('.tab-bar'),
      tab: read('.tab-bar .tab'),
      tabActive: read('.tab-bar .tab.active'),
      webviewContainer: read('.webview-container'),
    };
  })()`;

  const states = {};
  for (const lv of [0, 1, 2]) {
    await wc.executeJavaScript(`setTransparentLevel(${lv})`);
    await wait(350);
    states[lv] = await wc.executeJavaScript(READ);
  }

  console.log('\n======== 各档位外壳部件背景（computed）========');
  for (const lv of [0, 1, 2]) {
    const st = states[lv];
    console.log(`---- 档位 ${lv}（transparentLevel=${st.level}）----`);
    for (const k of ['body', 'toolbar', 'urlbar', 'go', 'bookmarksBar', 'bookmark',
                     'tabBar', 'tab', 'tabActive', 'webviewContainer']) {
      const v = st[k];
      console.log('  ' + k.padEnd(18) + (v ? `bg=${v.bg}  img=${v.img}` : '(元素不存在)'));
    }
  }
  console.log('================================================\n');

  // ---- 档位 0：普通视图，所有部件都应不透明 ----
  const s0 = states[0];
  exp(!clearBg(s0.toolbar.bg), '档位0：.toolbar 应有底色，实际 ' + s0.toolbar.bg);
  exp(!clearBg(s0.urlbar.bg), '档位0：.url-bar 应有底色，实际 ' + s0.urlbar.bg);
  exp(!clearBg(s0.tabBar.bg), '档位0：.tab-bar 应有底色，实际 ' + s0.tabBar.bg);
  if (s0.tab) exp(!clearBg(s0.tab.bg), '档位0：.tab 应有底色，实际 ' + s0.tab.bg);
  if (s0.bookmark) exp(!clearBg(s0.bookmark.bg), '档位0：.bookmark 应有底色，实际 ' + s0.bookmark.bg);

  // ---- 档位 1：普通透明，三栏容器 + 内部部件全部透明 ----
  const s1 = states[1];
  exp(s1.level === 1, '档位1：transparentLevel 应为 1，实际 ' + s1.level);
  const level1Clear = [
    ['body', s1.body], ['工具栏容器 .toolbar', s1.toolbar], ['地址栏 .url-bar', s1.urlbar],
    ['#go 按钮', s1.go], ['收藏栏容器 #bookmarks-bar', s1.bookmarksBar],
    ['收藏chip .bookmark', s1.bookmark], ['标签栏容器 .tab-bar', s1.tabBar],
    ['标签块 .tab', s1.tab], ['选中标签 .tab.active', s1.tabActive],
    ['网页容器 .webview-container', s1.webviewContainer],
  ];
  for (const [name, v] of level1Clear) {
    if (!v) { exp(false, `档位1：${name} 元素不存在`); continue; }
    exp(clearBg(v.bg) && v.img === 'none',
      `档位1：${name} 背景应为透明，实际 bg=${v.bg} img=${v.img}`);
  }
  // 前景色：容器透明后部件文字必须换成浮在桌面上的浅色（--overlay-fg），
  // 否则浅色主题下的深色文字在深色壁纸上不可读。
  // overlay-fg = #e4e7eb → rgb(228, 231, 235)
  const overlayFg = 'rgb(228, 231, 235)';
  for (const [name, v] of [['.url-bar', s1.urlbar], ['#go', s1.go], ['.bookmark', s1.bookmark],
                           ['.tab', s1.tab], ['.tab.active', s1.tabActive]]) {
    if (v) exp(v.fg === overlayFg,
      `档位1：${name} 前景色应为浮层浅色 ${overlayFg}，实际 ${v.fg}`);
  }
  // 收藏chip 底色清掉后，残留的投影会在桌面上留下一块模糊色块，必须一并清掉
  if (s1.bookmark) exp(s1.bookmark.shadow === 'none',
    '档位1：.bookmark 的 box-shadow 应为 none，实际 ' + s1.bookmark.shadow);
  // 选中标签失去底色后靠底部指示线表达选中态
  if (s1.tabActive) exp(s1.tabActive.shadow !== 'none',
    '档位1：.tab.active 应保留底部指示线（box-shadow），实际 none');

  // ---- 档位 2：完全透明，外壳效果与档位 1 一致（完全透明包含透明）----
  const s2 = states[2];
  exp(s2.level === 2, '档位2：transparentLevel 应为 2，实际 ' + s2.level);
  for (const [name, k] of [['.url-bar', 'urlbar'], ['#go', 'go'], ['.tab', 'tab'],
                           ['.bookmark', 'bookmark'], ['.tab-bar', 'tabBar'],
                           ['#bookmarks-bar', 'bookmarksBar'], ['.toolbar', 'toolbar']]) {
    const v = s2[k];
    if (v) exp(clearBg(v.bg) && v.img === 'none',
      `档位2：${name} 背景应为透明，实际 bg=${v.bg} img=${v.img}`);
  }

  // 清理临时目录
  try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }

  console.log('======== 透明模式外壳三栏验证 ========');
  if (fails.length) {
    console.error('失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('全部通过：档位0各部件不透明；档位1三栏容器与内部部件（标签块/地址栏/#go/收藏chip）' +
      '全部透明且前景色为浮层浅色；档位2外壳效果与档位1一致。');
  }
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });