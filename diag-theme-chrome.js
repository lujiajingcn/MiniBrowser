'use strict';
/**
 * 验证「外观主题」切换后，外壳（菜单栏 / 地址栏 / 标签栏）的配色是否真的跟随主题。
 *
 * 背景：此前浅色主题的变量表里，--toolbar-bg / --urlbar-bg / --tabbar-bg 仍是深色值，
 * 导致「外观主题=浅色」时菜单栏和标签页右侧空白依旧是深色块（内容区却是浅色）。
 *
 * 断言要点：
 *   1) 浅色主题下 工具栏 / 地址栏 / 标签栏 / 标签块 底色必须是浅色；
 *   2) 深色主题下 必须仍是深色（不能被浅色主题的改动带偏）；
 *   3) 文字前景色与底色必须有足够对比度（不能出现浅字压浅底）；
 *   4) 透明 / 完全透明模式下，外壳前景色必须回到浅色（浮在桌面上才看得见）。
 */
const { app, BrowserWindow, nativeTheme } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const ROOT = __dirname;
const wait = ms => new Promise(r => setTimeout(r, ms));

/* 相对亮度（WCAG）与对比度 */
function srgbToLin(c) {
  c /= 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function luminance(rgb) {
  const [r, g, b] = rgb;
  return 0.2126 * srgbToLin(r) + 0.7152 * srgbToLin(g) + 0.0722 * srgbToLin(b);
}
function parseRgb(str) {
  const m = String(str).match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(',').map(s => parseFloat(s.trim()));
  return { rgb: [p[0], p[1], p[2]], a: p.length > 3 ? p[3] : 1 };
}
function contrast(fg, bg) {
  const a = parseRgb(fg), b = parseRgb(bg);
  if (!a || !b) return null;
  const l1 = luminance(a.rgb), l2 = luminance(b.rgb);
  const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 820,
    webPreferences: {
      offscreen: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true,
      sandbox: false
    }
  });
  const wc = win.webContents;

  await wc.loadURL('about:blank');
  await wc.executeJavaScript(`
    try {
      ['mb_settings','mb_transparent','mb_full_transparent','mb_frameless','mb_frameless2']
        .forEach(k => localStorage.removeItem(k));
    } catch (e) {}
  `);
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(1500);

  const fails = [], log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  /* 采样各主题下的外壳配色 */
  const sample = theme => wc.executeJavaScript(`(async () => {
    document.documentElement.dataset.theme = '${theme}';
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const cs = sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, color: s.color };
    };
    return {
      theme: document.documentElement.dataset.theme,
      toolbar: cs('.toolbar'),
      urlbar: cs('.url-bar'),
      urlInput: cs('.url-bar #url'),
      tabbar: cs('.tab-bar'),
      tab: cs('.tab-bar .tab'),
      tabActive: cs('.tab-bar .tab.active'),
      bookmark: cs('.bookmark'),
      settings: cs('#settings-panel'),
      body: cs('body')
    };
  })()`);

  /* ---------- 1. 浅色主题：外壳底色必须是浅色 ---------- */
  const light = await sample('light');
  log.push(['浅色 · 工具栏底色', light.toolbar.bg]);
  log.push(['浅色 · 地址栏底色', light.urlbar.bg]);
  log.push(['浅色 · 标签栏底色', light.tabbar.bg]);
  log.push(['浅色 · 标签块底色', light.tab.bg]);
  log.push(['浅色 · 选中标签底色', light.tabActive.bg]);

  const isLight = c => {
    const p = parseRgb(c);
    if (!p || p.a === 0) return false;
    return luminance(p.rgb) > 0.45;
  };
  exp(isLight(light.toolbar.bg), '浅色主题下工具栏底色仍偏深：' + light.toolbar.bg);
  exp(isLight(light.urlbar.bg), '浅色主题下地址栏底色仍偏深：' + light.urlbar.bg);
  exp(isLight(light.tabbar.bg), '浅色主题下标签栏底色仍偏深（标签页右侧空白）：' + light.tabbar.bg);
  exp(isLight(light.tab.bg), '浅色主题下标签块底色仍偏深：' + light.tab.bg);
  exp(isLight(light.tabActive.bg), '浅色主题下选中标签底色仍偏深：' + light.tabActive.bg);

  /* 前景 / 背景对比度 */
  const c1 = contrast(light.toolbar.color, light.toolbar.bg);
  const c2 = contrast(light.urlInput.color, light.urlbar.bg);
  const c3 = contrast(light.tab.color, light.tab.bg);
  const c4 = contrast(light.tabActive.color, light.tabActive.bg);
  log.push(['浅色 · 工具栏文字对比度', c1 ? c1.toFixed(2) : 'n/a']);
  log.push(['浅色 · 地址栏文字对比度', c2 ? c2.toFixed(2) : 'n/a']);
  log.push(['浅色 · 标签文字对比度', c3 ? c3.toFixed(2) : 'n/a']);
  log.push(['浅色 · 选中标签对比度', c4 ? c4.toFixed(2) : 'n/a']);
  exp(c1 === null || c1 >= 4.5, '浅色主题下工具栏文字对比度不足：' + c1);
  exp(c2 === null || c2 >= 4.5, '浅色主题下地址栏文字对比度不足：' + c2);
  exp(c3 === null || c3 >= 4.5, '浅色主题下标签文字对比度不足：' + c3);
  exp(c4 === null || c4 >= 4.5, '浅色主题下选中标签文字对比度不足：' + c4);

  /* ---------- 视觉存档 ----------
     <webview> 是独立原生合成层，在离屏窗口里会盖住整窗截图，
     拍不到外壳配色。所以另开一个静态快照页：复用同一份 styles.css，
     把工具栏 / 收藏栏 / 标签栏的 DOM 抽出来渲染，再截图对比两套主题。 */
  const snapshot = async theme => {
    const html = await wc.executeJavaScript(`(() => {
      const sprite = document.querySelector('.icon-sprite').outerHTML;
      const toolbar = document.querySelector('.toolbar').outerHTML;
      const bm = document.querySelector('#bookmarks-bar').outerHTML;
      const tabs = document.querySelector('#tab-bar').outerHTML;
      return { sprite, toolbar, bm, tabs };
    })()`);
    const page = `<!DOCTYPE html><html data-theme="${theme}"><head><meta charset="utf-8">
<link rel="stylesheet" href="file:///${path.join(ROOT, 'styles.css').replace(/\\/g, '/')}">
<style>body{height:auto;overflow:hidden}#webview-container{display:none}
#tab-bar .tab{max-width:200px}</style></head><body>
${html.sprite}
${html.toolbar}
${html.bm}
${html.tabs}
<div id="webview-container"></div>
</body></html>`;
    const tmp = path.join(os.tmpdir(), 'mb-theme-shot-' + theme + '.html');
    fs.writeFileSync(tmp, page, 'utf8');

    const sw = new BrowserWindow({
      show: false,
      width: 1280,
      height: 220,
      webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, sandbox: false }
    });
    await sw.loadFile(tmp);
    await wait(700);
    const png = await sw.capturePage();
    const out = path.join(os.tmpdir(), 'mb-theme-' + theme + '.png');
    fs.writeFileSync(out, png.toPNG());
    sw.destroy();
    return out;
  };
  const shotLight = await snapshot('light');
  const shotDark = await snapshot('dark');
  log.push(['浅色主题截图', shotLight]);
  log.push(['深色主题截图', shotDark]);

  /* ---------- 2. 深色主题：外壳底色必须仍是深色 ---------- */
  const dark = await sample('dark');
  log.push(['深色 · 工具栏底色', dark.toolbar.bg]);
  log.push(['深色 · 地址栏底色', dark.urlbar.bg]);
  log.push(['深色 · 标签栏底色', dark.tabbar.bg]);
  log.push(['深色 · 标签块底色', dark.tab.bg]);
  const isDark = c => {
    const p = parseRgb(c);
    if (!p || p.a === 0) return false;
    return luminance(p.rgb) < 0.35;
  };
  exp(isDark(dark.toolbar.bg), '深色主题下工具栏底色被改浅了：' + dark.toolbar.bg);
  exp(isDark(dark.urlbar.bg), '深色主题下地址栏底色被改浅了：' + dark.urlbar.bg);
  exp(isDark(dark.tabbar.bg), '深色主题下标签栏底色被改浅了：' + dark.tabbar.bg);
  exp(isDark(dark.tab.bg), '深色主题下标签块底色被改浅了：' + dark.tab.bg);
  const d1 = contrast(dark.toolbar.color, dark.toolbar.bg);
  const d2 = contrast(dark.tab.color, dark.tab.bg);
  log.push(['深色 · 工具栏文字对比度', d1 ? d1.toFixed(2) : 'n/a']);
  log.push(['深色 · 标签文字对比度', d2 ? d2.toFixed(2) : 'n/a']);
  exp(d1 === null || d1 >= 4.5, '深色主题下工具栏文字对比度不足：' + d1);
  exp(d2 === null || d2 >= 4.5, '深色主题下标签文字对比度不足：' + d2);

  /* ---------- 3. 透明模式：外壳前景色必须是浅色 ---------- */
  await wc.executeJavaScript(`
    document.documentElement.dataset.theme = 'light';
    document.body.classList.add('transparent');
  `);
  await wait(150);
  const tr = await wc.executeJavaScript(`(() => {
    const s = getComputedStyle(document.querySelector('.toolbar button'));
    const tab = getComputedStyle(document.querySelector('.tab-bar .tab'));
    return { btn: s.color, tab: tab.color };
  })()`);
  log.push(['透明模式 · 工具栏按钮前景', tr.btn]);
  log.push(['透明模式 · 标签前景', tr.tab]);
  const tLight = parseRgb(tr.btn);
  exp(tLight && luminance(tLight.rgb) > 0.6, '透明模式下工具栏前景应回到浅色：' + tr.btn);

  await wc.executeJavaScript(`
    document.body.classList.remove('transparent');
    document.body.classList.add('full-transparent');
  `);
  await wait(150);
  const ft = await wc.executeJavaScript(`(() => {
    const btn = getComputedStyle(document.querySelector('.toolbar button'));
    const url = getComputedStyle(document.querySelector('.url-bar #url'));
    const go = getComputedStyle(document.querySelector('.url-bar #go'));
    const tab = getComputedStyle(document.querySelector('.tab-bar .tab'));
    return { btn: btn.color, url: url.color, go: go.color, tab: tab.color };
  })()`);
  log.push(['完全透明 · 工具栏按钮前景', ft.btn]);
  log.push(['完全透明 · 地址栏文字前景', ft.url]);
  log.push(['完全透明 · 前往按钮前景', ft.go]);
  log.push(['完全透明 · 标签前景', ft.tab]);
  ['btn', 'url', 'go', 'tab'].forEach(k => {
    const p = parseRgb(ft[k]);
    exp(p && luminance(p.rgb) > 0.6,
      '完全透明模式下 ' + k + ' 前景应回到浅色：' + ft[k]);
  });
  await wc.executeJavaScript(`document.body.classList.remove('full-transparent')`);
  await wait(100);

  /* ---------- 4. 通过系统主题变化，确认 applyTheme 走通（外观主题设置已移除，外壳跟随系统） ---------- */
  nativeTheme.themeSource = 'dark';
  await wait(300);
  const afterDark = await wc.executeJavaScript(
    `document.documentElement.dataset.theme`
  );
  log.push(['系统切到深色后的 data-theme', afterDark]);
  exp(afterDark === 'dark', '系统切深色后 data-theme 未更新：' + afterDark);
  nativeTheme.themeSource = 'light';
  await wait(300);
  const afterSwitch = await wc.executeJavaScript(
    `document.documentElement.dataset.theme`
  );
  log.push(['系统切到浅色后的 data-theme', afterSwitch]);
  exp(afterSwitch === 'light', '系统切浅色后 data-theme 未更新：' + afterSwitch);

  console.log('\n======== 主题外壳配色验证 ========');
  log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(30) + v));
  console.log('====================================');
  console.log('截图：' + shotLight);
  console.log('      ' + shotDark);
  if (fails.length) {
    console.error('\n失败 ' + fails.length + ' 项：');
    fails.forEach(f => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('\n全部通过：浅/深两套主题的外壳底色与前景对比度均正确，透明模式前景回退正常。');
  }
  app.quit();
}).catch(e => { console.error(e && e.stack); app.quit(); });
