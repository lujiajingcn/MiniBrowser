'use strict';

/**
 * 工具栏「更多工具」菜单诊断。
 *
 * 背景：工具栏按钮一度多达 25 个，1200px 窗口占三行。低频 / 模式类入口收进
 * 「更多工具」菜单（按钮留在 DOM 中，菜单项转发 click()），以此验证：
 *   A 收纳的 15 个入口仍在 DOM、带 tb-more-item 且工具栏不显示；「更多工具」可见；
 *   B 菜单打开后分组与项齐全、顺序正确、完整落在视口内；
 *   C 菜单项触发真实按钮（夜间模式开启、菜单收起、「更多工具」激活态）；
 *   D 重新打开时选中项带 ✓，可再次点击取消；
 *   E 点击外部（mousedown）收起；
 *   F 再次点击「更多工具」按钮收起；
 *   G Esc 收起；
 *   H 切标签收起；
 *   I 点击「文字收藏」转发到真实按钮并打开面板；
 *   J 视频嗅探角标同步到「更多工具」按钮；
 *   K 1200 宽工具栏不超过 2 行、1400 宽为 1 行。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE npx electron --disable-gpu --no-sandbox diag-toolbar-more.js
 */

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = __dirname;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-toolmore-'));
process.env.MB_USER_DATA_DIR = path.join(TMP, 'userData');
app.setPath('userData', path.join(TMP, 'userData'));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log((ok ? '  OK  ' : '  FAIL ') + name + (detail && !ok ? ' — ' + String(detail) : ''));
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: false
    }
  });
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code, true).catch((e) => ({ __err: String((e && e.message) || e) }));

  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(2500);

  const MORE_IDS = ['video-dl', 'save-page', 'saved-pages', 'doc-library', 'text-clips',
    'eraser', 'debold', 'grayscale', 'night-mode', 'pin', 'tile-tabs',
    'mb-kb-btn', 'mb-notes-btn', 'mb-wordbook-btn', 'mb-feat-readlater'];

  // ---------- A. 收纳状态 ----------
  const a = await js(`(() => {
    const ids = ${JSON.stringify(MORE_IDS)};
    return {
      missing: ids.filter(id => !document.getElementById(id)),
      visible: ids.filter(id => {
        const el = document.getElementById(id);
        return el && getComputedStyle(el).display !== 'none';
      }),
      tagged: ids.filter(id => {
        const el = document.getElementById(id);
        return el && el.classList.contains('tb-more-item');
      })
    };
  })()`);
  check('A1 收纳的 15 个入口都在 DOM 中', a && a.missing && a.missing.length === 0, JSON.stringify(a));
  check('A2 它们都带 tb-more-item 且不在工具栏显示',
    a && a.visible && a.visible.length === 0 && a.tagged && a.tagged.length === 15, JSON.stringify(a));

  const btnState = await js(`(() => {
    const el = document.getElementById('tool-more');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      w: Math.round(r.width), h: Math.round(r.height), display: cs.display,
      expanded: el.getAttribute('aria-expanded'),
      visible: r.width > 0 && r.height > 0 && cs.display !== 'none'
    };
  })()`);
  check('A3 「更多工具」按钮可见且初始收起', btnState && btnState.visible && btnState.expanded === 'false', JSON.stringify(btnState));

  const always = await js(`Array.from(document.querySelectorAll('.extra-buttons button'))
    .filter(b => getComputedStyle(b).display !== 'none').map(b => b.id)`);
  const expectedAlways = ['find', 'history', 'downloads', 'zoom', 'settings',
    'mb-feat-reader', 'mb-feat-translate', 'mb-feat-hub', 'tool-more'];
  // 注意 DOM 顺序里 tool-more 是静态的 settings 之后、注入按钮之前；
  // 视觉上靠 CSS order:99 排在最后，这里按 DOM 顺序比较。
  const expectedDomOrder = ['find', 'history', 'downloads', 'zoom', 'settings', 'tool-more',
    'mb-feat-reader', 'mb-feat-translate', 'mb-feat-hub'];
  check('A4 常驻扩展按钮收敛为 9 个',
    Array.isArray(always) && JSON.stringify(always) === JSON.stringify(expectedDomOrder), JSON.stringify(always));

  // ---------- B. 打开菜单 ----------
  await js(`document.getElementById('tool-more').click(); true`);
  await wait(150);
  const menu = await js(`(() => {
    const m = document.getElementById('tool-more-menu');
    const btn = document.getElementById('tool-more');
    const items = Array.from(document.querySelectorAll('#tool-more-menu-list li'))
      .map(li => li.classList.contains('menu-label') ? '[' + li.textContent + ']' : li.textContent);
    const r = m.getBoundingClientRect();
    return {
      hidden: m.classList.contains('hidden'),
      expanded: btn.getAttribute('aria-expanded'),
      items,
      rect: { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) },
      vw: window.innerWidth, vh: window.innerHeight
    };
  })()`);
  const expectedItems = ['[知识管理]', '个人知识库', '笔记', '单词本',
    '[保存与收藏]', '下载页面视频', '保存页面（离线查看）', '已保存页面', '文档库', '文字收藏', '加入稍后读',
    '[页面处理]', '橡皮擦（删除页面元素）', '去除粗体', '黑白模式', '夜间模式',
    '[窗口]', '钉在桌面', '并排显示标签页'];
  check('B1 点击后菜单可见且 aria-expanded=true',
    menu && !menu.hidden && menu.expanded === 'true', JSON.stringify(menu && { hidden: menu.hidden, expanded: menu.expanded }));
  check('B2 菜单包含 4 个分组与 15 个入口且顺序正确',
    menu && JSON.stringify(menu.items) === JSON.stringify(expectedItems), JSON.stringify(menu && menu.items));
  check('B3 菜单完整落在视口内',
    menu && menu.rect.left >= 0 && menu.rect.right <= menu.vw && menu.rect.top >= 0 && menu.rect.bottom <= menu.vh,
    JSON.stringify(menu && menu.rect));

  // ---------- C. 点击菜单项触发目标按钮 ----------
  const c = await js(`(() => {
    const li = Array.from(document.querySelectorAll('#tool-more-menu-list li')).find(x => x.textContent === '夜间模式');
    if (!li) return { noItem: true };
    li.click();
    const m = document.getElementById('tool-more-menu');
    const btn = document.getElementById('night-mode');
    return {
      menuHidden: m.classList.contains('hidden'),
      pressed: btn.getAttribute('aria-pressed'),
      moreActive: document.getElementById('tool-more').classList.contains('has-active')
    };
  })()`);
  check('C1 点击「夜间模式」后目标按钮开启、菜单收起',
    c && !c.noItem && c.pressed === 'true' && c.menuHidden, JSON.stringify(c));
  check('C2 「更多工具」按钮出现激活态', c && c.moreActive === true, JSON.stringify(c));

  // ---------- D. 选中态与取消 ----------
  const d = await js(`(() => {
    document.getElementById('tool-more').click();
    const li = Array.from(document.querySelectorAll('#tool-more-menu-list li')).find(x => x.textContent === '夜间模式');
    const state1 = li ? { selected: li.classList.contains('selected'), checked: li.getAttribute('aria-checked') } : null;
    if (li) li.click();
    return {
      state1,
      menuHidden: document.getElementById('tool-more-menu').classList.contains('hidden'),
      pressed: document.getElementById('night-mode').getAttribute('aria-pressed'),
      moreActive: document.getElementById('tool-more').classList.contains('has-active')
    };
  })()`);
  check('D1 重新打开时「夜间模式」项带 ✓ 选中态',
    d && d.state1 && d.state1.selected && d.state1.checked === 'true', JSON.stringify(d && d.state1));
  check('D2 再次点击后关闭开关、激活态消失',
    d && d.pressed === 'false' && d.moreActive === false && d.menuHidden, JSON.stringify(d));

  // ---------- E. 点击外部关闭 ----------
  const e = await js(`(() => {
    document.getElementById('tool-more').click();
    const open = !document.getElementById('tool-more-menu').classList.contains('hidden');
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    return { open, hiddenAfter: document.getElementById('tool-more-menu').classList.contains('hidden') };
  })()`);
  check('E1 点击菜单外部（mousedown）收起菜单', e && e.open && e.hiddenAfter, JSON.stringify(e));

  // ---------- F. 按钮再次点击切换 ----------
  const f = await js(`(() => {
    const btn = document.getElementById('tool-more');
    btn.click();
    const open = !document.getElementById('tool-more-menu').classList.contains('hidden');
    btn.click();
    return {
      open,
      closed: document.getElementById('tool-more-menu').classList.contains('hidden'),
      expanded: btn.getAttribute('aria-expanded')
    };
  })()`);
  check('F1 再次点击「更多工具」按钮收起菜单',
    f && f.open && f.closed && f.expanded === 'false', JSON.stringify(f));

  // ---------- G. Esc 关闭 ----------
  const g = await js(`(() => {
    document.getElementById('tool-more').click();
    const open = !document.getElementById('tool-more-menu').classList.contains('hidden');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { open, closed: document.getElementById('tool-more-menu').classList.contains('hidden') };
  })()`);
  check('G1 Esc 收起更多工具菜单', g && g.open && g.closed, JSON.stringify(g));

  // ---------- H. 切标签关闭 ----------
  const h = await js(`(async () => {
    document.getElementById('tool-more').click();
    const open = !document.getElementById('tool-more-menu').classList.contains('hidden');
    const t2 = createTab('about:blank', true);
    await new Promise(r => setTimeout(r, 80));
    const closed = document.getElementById('tool-more-menu').classList.contains('hidden');
    closeTab(t2.id);
    return { open, closed };
  })()`);
  check('H1 切换标签时收起更多工具菜单', h && h.open && h.closed, JSON.stringify(h));

  // ---------- I. 菜单项转发真实按钮 ----------
  const iRes = await js(`(() => {
    document.getElementById('tool-more').click();
    const li = Array.from(document.querySelectorAll('#tool-more-menu-list li')).find(x => x.textContent === '文字收藏');
    if (!li) return { noItem: true };
    li.click();
    const panel = document.getElementById('text-clips-panel');
    const res = {
      menuHidden: document.getElementById('tool-more-menu').classList.contains('hidden'),
      panelOpen: !!panel && !panel.classList.contains('hidden')
    };
    if (window.mbFloatPanels && window.mbFloatPanels.closeAll) window.mbFloatPanels.closeAll();
    return res;
  })()`);
  check('I1 点击「文字收藏」项打开对应面板并收起菜单',
    iRes && !iRes.noItem && iRes.menuHidden && iRes.panelOpen, JSON.stringify(iRes));
  await wait(100);

  // ---------- J. 视频角标同步 ----------
  const jRes = await js(`(async () => {
    const holder = document.getElementById('video-dl');
    const b = document.createElement('span');
    b.className = 'video-badge';
    b.textContent = '3';
    holder.appendChild(b);
    await new Promise(r => setTimeout(r, 120));
    const badge = document.getElementById('tool-more-badge');
    const on = { hidden: badge.classList.contains('hidden'), text: badge.textContent };
    b.remove();
    await new Promise(r => setTimeout(r, 120));
    const off = { hidden: badge.classList.contains('hidden') };
    return { on, off };
  })()`);
  check('J1 视频角标同步到「更多工具」按钮，移除后隐藏',
    jRes && jRes.on && !jRes.on.hidden && jRes.on.text === '3' && jRes.off && jRes.off.hidden, JSON.stringify(jRes));

  // ---------- K. 布局行数 ----------
  win.setSize(1200, 800);
  await wait(450);
  const k1 = await js(`Math.round(document.querySelector('.toolbar').getBoundingClientRect().height)`);
  win.setSize(1400, 800);
  await wait(450);
  const k2 = await js(`Math.round(document.querySelector('.toolbar').getBoundingClientRect().height)`);
  check('K1 1200 宽窗口工具栏不超过 2 行', typeof k1 === 'number' && k1 <= 90, 'toolbarH=' + k1);
  check('K2 1400 宽窗口工具栏为 1 行', typeof k2 === 'number' && k2 <= 60, 'toolbarH=' + k2);

  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    console.error('\n失败 ' + failed.length + ' 项');
    process.exitCode = 1;
  } else {
    console.log('\n全部通过：更多工具菜单收纳、状态联动、关闭时机与布局。');
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  win.destroy();
  app.quit();
}).catch((e) => {
  console.error(e && e.stack);
  app.exit(1);
});
