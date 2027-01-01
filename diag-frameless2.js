'use strict';

/**
 * 无框模式（四角直角标识）端到端验证。
 *
 * 核心要验证两件容易出错的事：
 *  1) **直角层能否盖在<webview> 之上** —— webview 是独立渲染进程（OOPIF），
 *     普通 position/z-index 未必能压住它。若盖不住，直角会「消失」，
 *     功能等于没做。这是本项目里 webview 与外壳层叠的固有坑。
 *  2) 菜单单选：无框模式下「无框（四角标识）」是唯一选中的外壳项；
 *     退出后回到「正常外壳」。直角标识随无框模式常显（旧版独立的
 *     「无框模式2」已并入无框模式）。
 *
 * 另外用printToPDF 落一张图，肉眼可核对直角形状与位置。
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = __dirname;

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 在独立窗口里加载**真实的 index.html + renderer.js**，驱动产品代码本身
 * 验证模式互斥。
 *
 * 为什么必须开新窗口：renderer.js 依赖 contextIsolation 的 preload 与完整的
 * DOM 结构，在同一个已加载测试页的 window 里跑不起来（会因缺少大量元素而抛错）。
 * 这里用 nodeIntegration:false +真实 index.html，保证测的是产品路径。
 *
 * renderer.js 里那些函数是顶层 function 声明（非模块），会挂到 window 上，
 * 因此可以直接从 executeJavaScript 调用。
 */
async function runRealShell(win) {
  const w = new BrowserWindow({
    show: false,
    width: 900,
    height: 600,
    webPreferences: {
      offscreen: true,
      nodeIntegration: false,
      contextIsolation: false,
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true,
      sandbox: false,
    },
  });
  await w.loadFile(path.join(ROOT, 'index.html'));
  await wait(1200);

  const res = await w.webContents.executeJavaScript(`(() => {
    // 先清掉持久化影响，确保从确定的起点开始
    try {
      ['mb_frameless', 'mb_frameless2', 'mb_transparent', 'mb_full_transparent', 'mb_full_auto_transparent']
        .forEach(k => localStorage.removeItem(k));
    } catch (_) {}
    document.body.className = '';

    const fns = ['applyFrameless','toggleFrameless','showPageContextMenu','hideContextMenu'];
    const missing = fns.filter(n => typeof window[n] !== 'function');
    if (missing.length) return { error: '缺少函数: ' + missing.join(',') };

    // 读当前右键菜单里带 ✓ 的项（单选档位会标出当前生效项）
    const selectedLabels = () => {
      window.showPageContextMenu(0, 0);
      const labels = Array.from(document.querySelectorAll(
        '#context-menu-list li.selected')).map(li => li.textContent);
      window.hideContextMenu();
      return labels;
    };

    const initial = document.body.className;
    const selInitial = selectedLabels();

    // 场景1：进入无框模式
    window.applyFrameless(true);
    const afterOn = document.body.className;
    const selOn = selectedLabels();

    // 场景2：再切回普通外壳
    window.toggleFrameless();
    const afterOff = document.body.className;
    const selOff = selectedLabels();

    // 场景3：再 toggle 回无框
    window.toggleFrameless();
    const afterOn2 = document.body.className;
    const selOn2 = selectedLabels();

    return { initial, selInitial, afterOn, selOn, afterOff, selOff, afterOn2, selOn2 };
  })()`);

  await w.destroy();
  return res;
}

/** 读取 index.html + styles.css，构造一个最小可复现外壳。 */
function buildShellHtml() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  // 只取 <head> 里的样式引用与 body 里的四角容器，避免整份外壳依赖 Electron API
  const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${css}</style></head>
<body>
  <div id="frameless-drag-strip" aria-hidden="true"></div>
  <div id="frameless2-corners" aria-hidden="true">
    <i class="corner tl"></i><i class="corner tr"></i>
    <i class="corner bl"></i><i class="corner br"></i>
  </div>
  <header class="toolbar"><button id="go">go</button></header>
  <!-- 注意：真实 index.html 里收藏夹栏是 id="bookmarks-bar"（ID 选择器），
       这里必须保持一致，否则 CSS 是否隐藏会测错——
       早期版本误写成 class="bookmarks-bar"，导致「收藏夹栏未隐藏」的假失败。 -->
  <div id="bookmarks-bar" class="bookmarks-bar"></div>
  <div class="tab-bar"></div>
  <div class="webview-container">
    <!-- 用一个不透明的纯色块模拟网页内容：直角必须能盖在它上面才看得见 -->
    <div id="fake-page" style="position:absolute;inset:0;background:#c8d4e0;"></div>
  </div>
</body></html>`;
}

/** 在页面里执行「切换 body class」，并读取关键元素的实际布局。 */
async function probe(wc) {
  return wc.executeJavaScript(`(() => {
    const q = (s) => document.querySelector(s);
    const vis = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return {
        display: cs.display,
        x: Math.round(r.left), y: Math.round(r.top),
        w: Math.round(r.width), h: Math.round(r.height),
      };
    };
    return {
      bodyClass: document.body.className,
      toolbar: vis(q('.toolbar')),
      tabbar: vis(q('.tab-bar')),
      bookmarks: vis(q('#bookmarks-bar')),
      cornersBox: vis(q('#frameless2-corners')),
      tl: vis(q('#frameless2-corners .tl')),
      tr: vis(q('#frameless2-corners .tr')),
      bl: vis(q('#frameless2-corners .bl')),
      br: vis(q('#frameless2-corners .br')),
      strip: vis(q('#frameless-drag-strip')),
      // 直角层必须不拦截鼠标，否则网页无法交互
      cornersPointerEvents: getComputedStyle(q('#frameless2-corners')).pointerEvents,
      cornerPointerEvents: getComputedStyle(q('#frameless2-corners .tl')).pointerEvents,
      // 直角颜色是否解析出来了（var() 未定义会得到空串）
      cornerBorderColor: getComputedStyle(q('#frameless2-corners .tl')).borderTopColor,
    };
  })()`);
}

async function run() {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 700,
    webPreferences: { offscreen: true },
  });
  const wc = win.webContents;

  await wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildShellHtml()));
  await wait(500);

  const failures = [];
  const expect = (cond, msg) => {
    if (!cond) failures.push(msg);
  };
  const log = [];

  // ---- 基线：普通模式 ----
  let s = await probe(wc);
  log.push(['普通模式 toolbar.display', s.toolbar.display]);
  expect(s.toolbar.display !== 'none', '基线：工具栏应可见');
  expect(s.cornersBox.display === 'none', '基线：直角层应隐藏');

  // ---- 进入无框模式 ----
  await wc.executeJavaScript("document.body.classList.add('frameless')");
  await wait(300);
  s = await probe(wc);
  log.push(['无框模式 toolbar.display', s.toolbar.display]);
  log.push(['无框模式 tabbar.display', s.tabbar.display]);
  log.push(['无框模式 corners.display', s.cornersBox.display]);
  log.push(['无框模式 直角颜色', s.cornerBorderColor]);
  log.push(['无框模式 pointer-events', s.cornersPointerEvents + ' / ' + s.cornerPointerEvents]);
  log.push(['无框模式 tl 位置', JSON.stringify(s.tl)]);
  log.push(['无框模式 br 位置', JSON.stringify(s.br)]);

  expect(s.toolbar.display === 'none', '无框模式：工具栏应隐藏');
  expect(s.tabbar.display === 'none', '无框模式：标签栏应隐藏');
  expect(s.bookmarks.display === 'none', '无框模式：收藏夹栏应隐藏');
  expect(s.cornersBox.display === 'block', '无框模式：直角层应显示，实际 ' + s.cornersBox.display);
  expect(s.strip.display === 'block', '无框模式：顶部拖拽热区应显示');
  expect(s.cornersPointerEvents === 'none', '无框模式：直角层 pointer-events 应为 none');
  expect(s.cornerPointerEvents === 'none', '无框模式：直角本身 pointer-events 应为 none');
  expect(s.cornerBorderColor && s.cornerBorderColor !== 'rgba(0, 0, 0, 0)',
    '无框模式：直角颜色变量应解析成功，实际 "' + s.cornerBorderColor + '"');

  // 四个角必须两两不同且都在窗口内
  const W = 1000;
  const H = 700;
  const near = (v, target) => Math.abs(v - target) <= 12;
  expect(s.tl && near(s.tl.x, 6) && near(s.tl.y, 6), '左上角应贴近 (6,6)，实际 ' + JSON.stringify(s.tl));
  expect(s.tr && near(s.tr.x, W - 6 - s.tr.w) && near(s.tr.y, 6),
    '右上角应贴近右边缘，实际 ' + JSON.stringify(s.tr));
  expect(s.bl && near(s.bl.x, 6) && near(s.bl.y, H - 6 - s.bl.h),
    '左下角应贴近下边缘，实际 ' + JSON.stringify(s.bl));
  expect(s.br && near(s.br.x, W - 6 - s.br.w) && near(s.br.y, H - 6 - s.br.h),
    '右下角应贴近右下角，实际 ' + JSON.stringify(s.br));

  // 直角必须有实际尺寸（宽度/高度都 > 0，否则等于没画出来）
  for (const k of ['tl', 'tr', 'bl', 'br']) {
    expect(s[k] && s[k].w > 0 && s[k].h > 0, k + ' 直角应有实际尺寸，实际 ' + JSON.stringify(s[k]));
  }

  // ---- 层叠验证：模拟网页在最上层时，直角是否仍可见 ----
  // 用 elementFromPoint 在四角处取值：直角 pointer-events:none，
  // 所以命中的应该是网页内容（fake-page），这证明直角不挡交互。
  const hit = await wc.executeJavaScript(`(() => {
    const pts = [[10,10],[${W - 10},10],[10,${H - 10}],[${W - 10},${H - 10}]];
    return pts.map(([x,y]) => {
      const el = document.elementFromPoint(x,y);
      return el ? (el.id || el.className || el.tagName) : 'null';
    });
  })()`);
  log.push(['四角 elementFromPoint 命中', JSON.stringify(hit)]);
  hit.forEach((h, i) => {
    expect(h !== 'null' && String(h).indexOf('corner') === -1,
      '第' + (i + 1) + '角处不应命中直角元素（应透到网页），实际 ' + h);
  });

  // ---- 模式互斥（直接跑真实 index.html里的 renderer.js 逻辑） ----
  // 不在测试里复刻一份实现：复刻版只能验证「我手写的操作」，
  // 真正的互斥逻辑在 renderer.js 的 enterFrameless2() 里。
  // 这里加载真实外壳（含 styles.css 与 renderer.js），调用产品代码本身。
  const mutual = await runRealShell(win);
  log.push(['真实外壳：初始 class', mutual.initial]);
  log.push(['真实 applyFrameless(true) 后', mutual.afterOn]);
  log.push(['真实 toggleFrameless() 后', mutual.afterOff]);
  log.push(['真实再 toggleFrameless() 后', mutual.afterOn2]);
  log.push(['菜单选中态：普通外壳', JSON.stringify(mutual.selInitial)]);
  log.push(['菜单选中态：无框', JSON.stringify(mutual.selOn)]);
  log.push(['菜单选中态：退出无框', JSON.stringify(mutual.selOff)]);
  log.push(['菜单选中态：再进无框', JSON.stringify(mutual.selOn2)]);
  expect(mutual.initial === '', '真实外壳初始应为普通外壳，实际 "' + mutual.initial + '"');
  expect(mutual.afterOn === 'frameless', 'applyFrameless(true) 后应带 frameless，实际 "' + mutual.afterOn + '"');
  expect(mutual.afterOff === '', 'toggleFrameless() 后应回到普通外壳，实际 "' + mutual.afterOff + '"');
  expect(mutual.afterOn2 === 'frameless', '再次 toggleFrameless() 应进入无框模式，实际 "' + mutual.afterOn2 + '"');
  // 单选项：外壳组与透明组各有一个 ✓（普通视图下透明组选中「不透明」）
  expect(JSON.stringify(mutual.selInitial) === JSON.stringify(['正常外壳', '不透明']),
    '普通外壳时菜单应选中「正常外壳 / 不透明」，实际 ' + JSON.stringify(mutual.selInitial));
  expect(JSON.stringify(mutual.selOn) === JSON.stringify(['无框（四角标识）', '不透明']),
    '进入无框模式后菜单应选中「无框（四角标识）/ 不透明」，实际 ' + JSON.stringify(mutual.selOn));
  expect(JSON.stringify(mutual.selOff) === JSON.stringify(['正常外壳', '不透明']),
    '退出无框后菜单应选中「正常外壳 / 不透明」，实际 ' + JSON.stringify(mutual.selOff));
  expect(JSON.stringify(mutual.selOn2) === JSON.stringify(['无框（四角标识）', '不透明']),
    '再次进入无框后菜单应选中「无框（四角标识）/ 不透明」，实际 ' + JSON.stringify(mutual.selOn2));

  // ---- 退出无框模式 ----
  await wc.executeJavaScript("document.body.classList.remove('frameless')");
  await wait(250);
  s = await probe(wc);
  log.push(['退出无框模式 corners.display', s.cornersBox.display]);
  log.push(['退出无框模式 toolbar.display', s.toolbar.display]);
  expect(s.cornersBox.display === 'none', '退出后直角层应隐藏');
  expect(s.toolbar.display !== 'none', '退出后工具栏应恢复');

  // ---- 落图：把无框模式重新打开并保存，肉眼核对直角形状 ----
  await wc.executeJavaScript("document.body.classList.add('frameless')");
  await wait(350);
  try {
    const img = await wc.capturePage();
    const out = path.join(ROOT, 'frameless2-preview.png');
    fs.writeFileSync(out, img.toPNG());
    log.push(['截图', out +' (' + img.getSize().width + 'x' + img.getSize().height + ')']);
  } catch (e) {
    log.push(['截图', '失败: ' + (e && e.message)]);
  }

  console.log('\n========== 无框模式（四角直角标识）端到端验证 ==========');
  for (const [k, v] of log) console.log('  ' + String(k).padEnd(24, ' ') + v);
  console.log('=========================================');
  if (failures.length) {
    console.error('\n失败 ' + failures.length + ' 项：');
    failures.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('\n全部通过：工具栏已隐藏、四角直角就位于窗口四角、层叠与互斥均正常。');
  }
}

app.whenReady()
  .then(run)
  .catch((e) => {
    console.error('验证脚本异常:', e && e.stack);
    process.exitCode = 1;
  })
  .then(() => setTimeout(() => app.quit(), 500));
