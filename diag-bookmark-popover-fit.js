'use strict';
/**
 * 回归：收藏夹浮层（收藏当前页弹层）必须完整落在窗口可视区内。
 *
 * 背景：浮层用 position: fixed 定位，若它的定位包含块不是视口，
 * CSS 里按「侧边栏宽度」做的左偏移会被重复累加，侧边栏拖宽后
 * 浮层会被推到窗口右侧之外，右侧按钮（收藏当前页）被裁掉。
 *
 * 覆盖：侧边栏默认宽度 / 拖宽 / 收起 三种状态。
 * 用法：electron --disable-gpu --no-sandbox diag-bookmark-popover-fit.js
 */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const ROOT = __dirname;
const USER_DATA = path.join(os.tmpdir(), 'mb-bm-popover-fit-' + Date.now());
process.env.MB_USER_DATA_DIR = USER_DATA;
app.setPath('userData', USER_DATA);
const OUT = path.join(USER_DATA, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(1200);

  const fails = [];
  const cases = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  const measure = async (label, setup) => {
    await wc.executeJavaScript(setup);
    await wait(200);
    await wc.executeJavaScript('openBookmarksPopover(getBookmarks()); true');
    await wait(300);
    const info = await wc.executeJavaScript(`(() => {
      const p = document.getElementById('bm-popover');
      const r = p.getBoundingClientRect();
      const sb = document.getElementById('sidebar').getBoundingClientRect();
      const cs = getComputedStyle(p);
      return {
        hidden: p.classList.contains('hidden'),
        left: Math.round(r.left), right: Math.round(r.right),
        top: Math.round(r.top), bottom: Math.round(r.bottom),
        width: Math.round(r.width), vw: innerWidth, vh: innerHeight,
        sidebarRight: Math.round(sb.right),
        position: cs.position, leftCss: cs.left
      };
    })()`);
    console.log(label + ' -> ' + JSON.stringify(info));
    cases.push(Object.assign({ label }, info));
    exp(!info.hidden, label + '：浮层没有显示');
    exp(info.left >= -0.5, label + '：浮层左边越出窗口（left=' + info.left + '）');
    exp(info.right <= info.vw + 0.5, label + '：浮层右边被窗口裁掉（right=' + info.right + ' > ' + info.vw + '）');
    exp(info.bottom <= info.vh + 0.5, label + '：浮层底部越出窗口（bottom=' + info.bottom + ' > ' + info.vh + '）');
    exp(info.left >= info.sidebarRight - 0.5, label + '：浮层压在侧边栏上（left=' + info.left + ' < 侧边栏右边缘 ' + info.sidebarRight + '）');
    await wc.executeJavaScript('closeBookmarksPopover(); true');
    await wait(150);
    return info;
  };

  await measure('默认侧边栏', 'document.documentElement.style.setProperty("--sidebar-width","260px"); true');
  await measure('侧边栏拖宽(520)', 'document.documentElement.style.setProperty("--sidebar-width","520px"); true');
  await measure('侧边栏收起', 'document.body.classList.add("sidebar-collapsed"); true');

  console.log('\n======== 收藏夹浮层定位验证 ========');
  if (fails.length) {
    console.error('失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('全部通过：收藏夹浮层在各种侧边栏状态下都完整落在窗口内。');
  }
  try { fs.writeFileSync(OUT, JSON.stringify({ pass: fails.length === 0, fails, cases }, null, 2)); } catch (_) {}
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });
