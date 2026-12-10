'use strict';

/**
 * 诊断：工具栏「黑白模式」按钮。
 *
 * 覆盖：
 *   A 按钮初始未激活；点击后 aria-pressed / body class / webview filter 生效
 *   B 像素采样：主文档红块、iframe 绿块都变灰
 *   C 新建标签自动继承黑白模式，按钮态一致
 *   D 从新标签关闭后，两个标签都恢复彩色
 *   E 重启后保持（localStorage.mb_grayscale）
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox diag-grayscale.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 独立 userData：诊断会改 localStorage，不能污染真实 profile。
const UD = path.join(os.tmpdir(), 'mb-diag-grayscale-' + process.pid);
app.setPath('userData', UD);
fs.mkdirSync(UD, { recursive: true });

const FRAME_FILE = path.join(UD, 'color-frame.html');
const PAGE_FILE = path.join(UD, 'color.html');
fs.writeFileSync(
  FRAME_FILE,
  '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' +
    'html,body{margin:0}#fb{width:100px;height:60px;background:#00ff00}</style>' +
    '</head><body><div id="fb"></div></body></html>',
  'utf8'
);
fs.writeFileSync(
  PAGE_FILE,
  '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' +
    'html,body{margin:0;background:#ffffff}' +
    '#color{width:200px;height:100px;background:#ff0000}' +
    '#fr{width:120px;height:80px;border:0;display:block}' +
    '#blacktext{font:700 48px Arial,sans-serif;color:#000;background:#fff;margin:8px 0}' +
    '#grad{width:180px;height:50px;background:linear-gradient(90deg,#ff0000,#0000ff)}' +
    '</style></head><body>' +
    '<div id="blacktext">BLACK 000</div><div id="grad"></div><div id="color"></div><iframe id="fr" src="file:///' +
    FRAME_FILE.replace(/\\/g, '/') + '"></iframe>' +
    '</body></html>',
  'utf8'
);
const TEST_URL = 'file:///' + PAGE_FILE.replace(/\\/g, '/');

app.whenReady().then(async () => {
  const fails = [];
  const log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  const win = new BrowserWindow({
    width: 1000,
    height: 700,
    show: false,
    webPreferences: {
      offscreen: true,
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  const wc = win.webContents;
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(2200);

  const openTestPage = () => wc.executeJavaScript(`
    (() => { activeTab().webview.src = ${JSON.stringify(TEST_URL)}; })();
  `);
  await openTestPage();
  await wait(2500);

  const state = () => wc.executeJavaScript(`(async () => ({
    pressed: document.getElementById('grayscale').getAttribute('aria-pressed'),
    bodyClass: document.body.classList.contains('grayscale'),
    pageOn: !!(await activeTab().webview.executeJavaScript('!!window.__mbGrayOn')),
    stored: localStorage.getItem('mb_grayscale')
  }))()`);

  /** 取页面中某个元素中心的宿主窗口坐标（webview 在宿主里的偏移要算进去）。 */
  const pointOf = (id) => wc.executeJavaScript(`(async () => {
    const wv = activeTab().webview;
    const host = wv.getBoundingClientRect();
    const g = await wv.executeJavaScript(\`
      (() => {
        const el = document.getElementById(${JSON.stringify(id)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      })()
    \`);
    if (!g) return null;
    const p = JSON.parse(g);
    return JSON.stringify({ x: Math.round(host.left + p.x), y: Math.round(host.top + p.y) });
  })()`);

  /** 采样宿主截图指定坐标的 RGB（bitmap 是 BGRA，且可能是 DPI 放大后的位图）。 */
  const sample = async (id) => {
    const p = JSON.parse(await pointOf(id));
    if (!p) return null;
    const img = await wc.capturePage();
    const buf = img.toBitmap();
    const size = img.getSize();
    // capturePage 位图在高 DPI 下比窗口逻辑尺寸大（实测 1000x700 窗口 -> 1500x1050），
    // 不换算会采到空白处，看起来像「页面没变灰」。
    const scale = size.width / win.getBounds().width;
    const x = Math.round(p.x * scale);
    const y = Math.round(p.y * scale);
    const i = (y * size.width + x) * 4;
    return [buf[i + 2], buf[i + 1], buf[i], buf[i + 3]];
  };
  /** 页面元素区域在宿主截图中的矩形（逻辑坐标）。 */
  const regionOf = (id) => wc.executeJavaScript(`(async () => {
    const wv = activeTab().webview;
    const host = wv.getBoundingClientRect();
    const g = await wv.executeJavaScript(\`
      (() => {
        const el = document.getElementById(${JSON.stringify(id)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height });
      })()
    \`);
    if (!g) return null;
    const p = JSON.parse(g);
    return JSON.stringify({
      x: Math.round(host.left + p.x), y: Math.round(host.top + p.y),
      w: Math.round(p.w), h: Math.round(p.h)
    });
  })()`);

  /** 文字区域的像素指纹：用于验证黑白模式不改变黑色文字的渲染。 */
  const fingerprint = async (id) => {
    const p = JSON.parse(await regionOf(id));
    if (!p) return null;
    const img = await wc.capturePage();
    const buf = img.toBitmap();
    const size = img.getSize();
    const scale = size.width / win.getBounds().width;
    let h = 2166136261;
    for (let yy = 0; yy < p.h; yy++) {
      for (let xx = 0; xx < p.w; xx++) {
        const x = Math.round((p.x + xx) * scale);
        const y = Math.round((p.y + yy) * scale);
        const i = (y * size.width + x) * 4;
        h = Math.imul(h ^ buf[i + 2], 16777619) >>> 0;
        h = Math.imul(h ^ buf[i + 1], 16777619) >>> 0;
        h = Math.imul(h ^ buf[i], 16777619) >>> 0;
      }
    }
    return h;
  };

  const isGray = (c) => c && Math.abs(c[0] - c[1]) <= 6 && Math.abs(c[1] - c[2]) <= 6;
  const isRed = (c) => c && c[0] > 200 && c[1] < 60 && c[2] < 60;
  const isGreen = (c) => c && c[1] > 200 && c[0] < 60 && c[2] < 60;

  // ---------- A. 初始 & 点击 ----------
  const s0 = await state();
  log.push(['初始 状态', JSON.stringify(s0)]);
  exp(s0.pressed === 'false', '场景A：按钮初始应为未激活');
  exp(s0.bodyClass === false, '场景A：body 初始不应有 grayscale 类');
  exp(s0.pageOn === false, '场景A：页面内黑白状态初始应为关');

  const c0 = await sample('color');
  const f0 = await sample('fr');
  const g0 = await sample('grad');
  log.push(['初始 主文档红块', JSON.stringify(c0)]);
  log.push(['初始 iframe 绿块', JSON.stringify(f0)]);
  log.push(['初始 渐变块', JSON.stringify(g0)]);
  exp(isRed(c0), '场景A：主文档红块初始应为纯红，实际 ' + JSON.stringify(c0));
  exp(isGreen(f0), '场景A：iframe 绿块初始应为纯绿，实际 ' + JSON.stringify(f0));
  const text0 = await fingerprint('blacktext');

  await wc.executeJavaScript(`document.getElementById('grayscale').click();`);
  await wait(900);
  const s1 = await state();
  log.push(['开启后 状态', JSON.stringify(s1)]);
  exp(s1.pressed === 'true', '场景A：点击后按钮应激活');
  exp(s1.bodyClass === true, '场景A：body 应加上 grayscale 类');
  exp(s1.pageOn === true, '场景A：页面内黑白状态应为开');
  exp(s1.stored === '1', '场景A：应持久化 mb_grayscale=1');

  // ---------- B. 像素验证 ----------
  const c1 = await sample('color');
  const f1 = await sample('fr');
  const g1 = await sample('grad');
  log.push(['黑白 主文档红块', JSON.stringify(c1)]);
  log.push(['黑白 iframe 绿块', JSON.stringify(f1)]);
  log.push(['黑白 渐变块', JSON.stringify(g1)]);
  exp(isGray(c1) && !isRed(c1), '场景B：主文档红块应变灰，实际 ' + JSON.stringify(c1));
  exp(isGray(f1) && !isGreen(f1), '场景B：iframe 绿块应变灰，实际 ' + JSON.stringify(f1));
  exp(isGray(g1), '场景B：CSS 渐变里的颜色也应转灰，实际 ' + JSON.stringify(g1));
  const text1 = await fingerprint('blacktext');
  log.push(['黑字指纹 初始/黑白', text0 + ' / ' + text1]);
  exp(text0 === text1, '场景B2：黑色文字区域的像素应完全不变');

  // ---------- C. 新标签继承 ----------
  const ts = JSON.parse(await wc.executeJavaScript(`
    (() => {
      const t1 = activeTab();
      const t2 = createTab(${JSON.stringify(TEST_URL)}, false);
      setActiveTab(t2.id);
      return JSON.stringify({ t1Id: t1.id, t2Id: t2.id });
    })();
  `));
  await wait(2500);
  const s2 = await state();
  const c2 = await sample('color');
  log.push(['新标签 状态', JSON.stringify(s2)]);
  log.push(['新标签 红块', JSON.stringify(c2)]);
  exp(s2.pressed === 'true' && s2.pageOn === true, '场景C：切到新标签按钮与页面状态都应激活');
  exp(isGray(c2) && !isRed(c2), '场景C：新标签页面也应黑白，实际 ' + JSON.stringify(c2));

  // ---------- D. 从新标签关闭，两个标签都恢复 ----------
  await wc.executeJavaScript(`document.getElementById('grayscale').click();`);
  await wait(800);
  const s3 = await state();
  const c3 = await sample('color');
  log.push(['关闭后 新标签状态', JSON.stringify(s3)]);
  log.push(['关闭后 新标签红块', JSON.stringify(c3)]);
  exp(s3.pressed === 'false' && s3.bodyClass === false && s3.pageOn === false, '场景D：关闭后按钮与页面状态都应复位');
  exp(isRed(c3), '场景D：新标签应恢复彩色，实际 ' + JSON.stringify(c3));

  await wc.executeJavaScript(`
    (() => {
      const t = tabs.find((x) => x.id === ${ts.t1Id});
      if (t) setActiveTab(t.id);
    })();
  `);
  await wait(400);
  const c4 = await sample('color');
  log.push(['关闭后 原标签红块', JSON.stringify(c4)]);
  exp(isRed(c4), '场景D：原标签也应恢复彩色，实际 ' + JSON.stringify(c4));

  // ---------- E. 重启后保持 ----------
  await wc.executeJavaScript(`document.getElementById('grayscale').click();`);
  await wait(500);
  await wc.loadURL('about:blank');
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(2200);
  const s5 = await state();
  log.push(['重启后 状态', JSON.stringify(s5)]);
  exp(s5.pressed === 'true' && s5.bodyClass === true && s5.pageOn === true, '场景E：重启后应保持黑白模式');
  exp(s5.stored === '1', '场景E：重启后 localStorage 应仍为 1');

  console.log('\n======== 黑白模式按钮 验证 ========');
  log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(20, ' ') + v));
  console.log('====================================');
  if (fails.length) {
    console.error('\n失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('\n全部通过：整页/iframe 去色、新标签继承、关闭恢复、重启保持。');
  }
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });
