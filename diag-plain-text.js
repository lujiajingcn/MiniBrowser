'use strict';

/**
 * 诊断：工具栏「纯文本视图」按钮 + 右键菜单项。
 *
 * 覆盖：
 *   A 按钮存在，初始未激活
 *   B 点击后页面出现覆盖层，只含文字，关键样式为纯文本白底黑字
 *   C 原页面 DOM 未被破坏（关闭即可完整恢复）
 *   D 再次点击覆盖层消失，页面滚动恢复
 *   E 切标签后各自状态独立，按钮态跟随当前标签
 *   F 页面导航后覆盖层按新页面文字重建（DOM 节点会随旧文档消失）
 *   G 右键菜单里有对应项，且文案随状态切换
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE MB_CONSOLE_ENCODING=utf8 electron.exe diag-plain-text.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const os = require('node:os');

// 独立 userData：诊断会改 localStorage，不能污染真实 profile。
app.setPath('userData', path.join(os.tmpdir(), 'minibrowser-diag-plaintext-' + process.pid));

const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const TEST_HTML = 'file:///' + ROOT.replace(/\\/g, '/') + '/tools/test-plaintext.html';
const SECOND_HTML = 'file:///' + ROOT.replace(/\\/g, '/') + '/tools/test-plaintext-second.html';

app.whenReady().then(async () => {
  const fails = [];
  const log = [];
  const exp = (c, m) => { if (!c) fails.push(m); };

  const win = new BrowserWindow({
    width: 1000, height: 700, show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: false,
    },
  });
  const wc = win.webContents;
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(2200);

  // 把当前标签的页面换成测试页
  await wc.executeJavaScript(`
    (() => {
      const t = activeTab();
      t.webview.src = ${JSON.stringify(TEST_HTML)};
    })();
  `);
  await wait(2000);

  /** 读 guest 内覆盖层的存在性、文本与计算样式。 */
  const overlay = () => wc.executeJavaScript(`
    (() => {
      const t = activeTab();
      return t.webview.executeJavaScript(\`
        (() => {
          const el = document.getElementById('__mb_plain_text_view');
          const heading = document.getElementById('heading');
          const base = {
            exists: false,
            bodyOverflow: document.documentElement.style.overflow,
            headingStillThere: !!heading,
            headingBg: heading ? getComputedStyle(heading).backgroundColor : null,
          };
          if (!el) return JSON.stringify(base);
          const cs = getComputedStyle(el);
          const text = el.textContent || '';
          return JSON.stringify({
            exists: true,
            text: text.slice(0, 200),
            len: text.length,
            bg: cs.backgroundColor,
            color: cs.color,
            position: cs.position,
            zIndex: cs.zIndex,
            whiteSpace: cs.whiteSpace,
            bodyOverflow: document.documentElement.style.overflow,
            headingStillThere: base.headingStillThere,
            headingBg: base.headingBg,
          });
        })();
      \`);
    })();
  `);

  const btnState = () => wc.executeJavaScript(`
    (() => {
      const b = document.getElementById('plain-text');
      if (!b) return 'no-btn';
      const t = activeTab();
      return JSON.stringify({
        pressed: b.getAttribute('aria-pressed'),
        tabOn: t ? !!t.plainText : null,
      });
    })();
  `);

  // ---------- A. 初始状态 ----------
  let o0 = JSON.parse(await overlay());
  let b0 = JSON.parse(await btnState());
  log.push(['初始 覆盖层', JSON.stringify(o0)]);
  log.push(['初始 按钮', JSON.stringify(b0)]);
  exp(b0.pressed === 'false', 'A：按钮初始应为未激活');
  exp(b0.tabOn === false, 'A：标签初始应为未开启');
  exp(o0.exists === false, 'A：初始不应有覆盖层');
  exp(o0.headingBg === 'rgb(0, 0, 255)', 'A：测试页标题初始应有蓝色背景，实际 ' + o0.headingBg);

  // ---------- B. 点击开启 ----------
  await wc.executeJavaScript(`document.getElementById('plain-text').click();`);
  await wait(700);
  let o1 = JSON.parse(await overlay());
  let b1 = JSON.parse(await btnState());
  log.push(['开启 覆盖层', JSON.stringify(o1)]);
  log.push(['开启 按钮', JSON.stringify(b1)]);
  exp(b1.pressed === 'true' && b1.tabOn === true, 'B：点击后按钮与标签状态都应为开启');
  exp(o1.exists === true, 'B：点击后应出现覆盖层');
  exp(o1.text.indexOf('测试标题') >= 0, 'B：覆盖层应含页面标题文字，实际 "' + o1.text + '"');
  exp(o1.text.indexOf('第一段文字内容') >= 0, 'B：覆盖层应含正文文字，实际 "' + o1.text + '"');
  exp(o1.text.indexOf('第二段文字内容') >= 0, 'B：覆盖层应含第二段文字，实际 "' + o1.text + '"');
  exp(o1.bg === 'rgb(255, 255, 255)', 'B：覆盖层背景应为纯白，实际 ' + o1.bg);
  exp(o1.color === 'rgb(17, 17, 17)', 'B：覆盖层文字应为深色，实际 ' + o1.color);
  exp(o1.position === 'fixed', 'B：覆盖层应为 fixed 定位，实际 ' + o1.position);
  exp(Number(o1.zIndex) >= 2147483647 - 1, 'B：覆盖层 z-index 应为最大，实际 ' + o1.zIndex);
  exp(o1.whiteSpace === 'pre-wrap', 'B：覆盖层应保留换行，实际 ' + o1.whiteSpace);
  exp(o1.bodyOverflow === 'hidden', 'B：开启后原页面滚动应被锁住，实际 ' + o1.bodyOverflow);

  // ---------- C. 原 DOM 未破坏 ----------
  exp(o1.headingStillThere === true, 'C：原页面元素应仍在 DOM 中');
  exp(o1.headingBg === 'rgb(0, 0, 255)', 'C：原页面样式不应被改写，实际 ' + o1.headingBg);

  // ---------- D. 关闭 ----------
  await wc.executeJavaScript(`document.getElementById('plain-text').click();`);
  await wait(500);
  let o2 = JSON.parse(await overlay());
  let b2 = JSON.parse(await btnState());
  log.push(['关闭 覆盖层', JSON.stringify(o2)]);
  exp(b2.pressed === 'false' && b2.tabOn === false, 'D：再次点击应关闭');
  exp(o2.exists === false, 'D：关闭后覆盖层应移除');
  exp(o2.bodyOverflow === '', 'D：关闭后页面滚动应恢复，实际 ' + o2.bodyOverflow);
  exp(o2.headingBg === 'rgb(0, 0, 255)', 'D：关闭后原页面仍完好，实际 ' + o2.headingBg);

  // ---------- F. 导航后重建 ----------
  await wc.executeJavaScript(`document.getElementById('plain-text').click();`);
  await wait(400);
  await wc.executeJavaScript(`
    (() => {
      const t = activeTab();
      t.webview.src = ${JSON.stringify(SECOND_HTML)};
    })();
  `);
  await wait(2400);
  let o3 = JSON.parse(await overlay());
  log.push(['导航后 覆盖层', JSON.stringify(o3)]);
  exp(o3.exists === true, 'F：导航后覆盖层应重建（DOM 节点随旧文档消失）');
  exp(o3.text.indexOf('导航后的新页面文字') >= 0, 'F：覆盖层应显示新页面文字，实际 "' + o3.text + '"');
  exp(o3.text.indexOf('测试标题') < 0, 'F：不应残留旧页面文字，实际 "' + o3.text + '"');

  // ---------- E. 切标签独立 ----------
  const tabState = await wc.executeJavaScript(`
    (() => {
      const t1 = activeTab();
      const t2 = createTab('about:blank', false);
      setActiveTab(t2.id);
      const offPressed = document.getElementById('plain-text').getAttribute('aria-pressed');
      setActiveTab(t1.id);
      // 必须在切回之后读按钮态：按钮反映的是「当前标签」，不是构造结果时的标签。
      return JSON.stringify({
        t1On: !!t1.plainText, t2On: !!t2.plainText,
        offPressed,
        pressed: document.getElementById('plain-text').getAttribute('aria-pressed'),
      });
    })();
  `);
  log.push(['切标签 状态', tabState]);
  const ts = JSON.parse(tabState);
  exp(ts.t1On === true && ts.t2On === false, 'E：两个标签的开关应互相独立');
  exp(ts.pressed === 'true', 'E：切回开启的标签时按钮应显示激活');

  // ---------- G. 右键菜单项 ----------
  const menu = await wc.executeJavaScript(`
    (() => {
      showPageContextMenu(0, 0);
      const text = document.getElementById('context-menu-list').textContent || '';
      const selected = Array.from(
        document.querySelectorAll('#context-menu-list li.selected')).map(li => ({
          label: li.textContent,
          checked: li.getAttribute('aria-checked'),
          mark: getComputedStyle(li, '::after').content,
        }));
      hideContextMenu();
      return { text, selected };
    })();
  `);
  log.push(['右键菜单', menu.text.replace(/\s+/g, ' ').slice(0, 160)]);
  log.push(['右键菜单选中态', JSON.stringify(menu.selected)]);
  exp(menu.text.indexOf('退出纯文本视图') >= 0, 'G：已开启时右键菜单应显示「退出纯文本视图」');
  exp(menu.selected.length === 1 && menu.selected[0].label === '退出纯文本视图' &&
      menu.selected[0].checked === 'true' && menu.selected[0].mark.indexOf('✓') >= 0,
    'G：纯文本视图开启时右键菜单该项应带 ✓ 选中态，实际 ' + JSON.stringify(menu.selected));

  console.log('\n======== 纯文本视图 验证 ========');
  log.forEach(([k, v]) => console.log('  ' + String(k).padEnd(18, ' ') + v));
  console.log('====================================');
  if (fails.length) {
    console.error('\n失败 ' + fails.length + ' 项：');
    fails.forEach((f) => console.error('  X ' + f));
    process.exitCode = 1;
  } else {
    console.log('\n全部通过：纯文本覆盖层、原页完好、恢复、切标签独立、导航重建、右键菜单。');
  }
  app.quit();
}).catch((e) => { console.error(e && e.stack); app.quit(); });
