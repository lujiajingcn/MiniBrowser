'use strict';
/**
 * 收藏名称允许为空 + 空名称只显示图标 的诊断。
 *
 * 验证：
 *  1) 数据层：normalizeRoot / 解析 / 导出 Netscape 书签都保留空标题（不回填 URL）；
 *  2) 收藏夹栏：空标题项只有图标，没有文字节点，tooltip 仍是地址；
 *  3) 收藏夹弹层：空标题项只有图标，没有 .bm-row-label；
 *  4) 图标加载失败时显示 🌐 占位而不是空白；
 *  5) 编辑态把名称清空后可以保存（不再被「名称不能为空」拦截）。
 */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const io = require('./bookmarks-io');

const failures = [];
function check(name, ok, extra) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
  if (!ok) failures.push(name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
}

async function main() {
  console.log('\n========== 收藏空名称 诊断 ==========');

  // ---------- 1) 数据层（纯函数） ----------
  const normalized = io.normalizeRoot([
    { title: '', url: 'https://empty.example' },
    { title: '有名称', url: 'https://named.example' }
  ]);
  check('normalizeRoot 保留空标题',
    normalized.children[0].title === '' && normalized.children[1].title === '有名称',
    normalized.children.map((c) => c.title));

  const parsed = io.parseNetscapeBookmarks(
    '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p>' +
    '<DT><A HREF="https://empty.example"></A>' +
    '<DT><A HREF="https://named.example">有名称</A>' +
    '</DL><p>'
  );
  check('导入 Netscape 保留空标题',
    parsed.children.length === 2 && parsed.children[0].title === '' &&
    parsed.children[1].title === '有名称',
    parsed.children.map((c) => c.title));

  const exported = io.buildNetscapeBookmarks({
    type: 'folder', title: '', children: [
      { type: 'bookmark', title: '', url: 'https://empty.example' },
      { type: 'bookmark', title: '有名称', url: 'https://named.example' }
    ]
  });
  const emptyAnchor = exported.match(/<A[^>]*HREF="https:\/\/empty\.example"[^>]*>([^<]*)<\/A>/);
  check('导出 Netscape 空标题不回填 URL', !!emptyAnchor && emptyAnchor[1] === '',
    emptyAnchor ? emptyAnchor[1] : '(no anchor)');

  // ---------- 2~5) UI 层 ----------
  if (!app.isReady()) await app.whenReady();
  const win = new BrowserWindow({
    show: false, width: 1280, height: 820,
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(700);

  const ICON = 'data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2716%27 height=%2716%27%3E%3Crect width=%2716%27 height=%2716%27 fill=%27%233377ff%27/%3E%3C/svg%3E';
  const seed = {
    type: 'folder', title: '', children: [
      { type: 'bookmark', title: '', url: 'https://empty.example', icon: ICON },
      { type: 'bookmark', title: '有名称', url: 'https://named.example', icon: ICON }
    ]
  };
  await win.webContents.executeJavaScript(
    'saveBookmarks(' + JSON.stringify(seed) + '); renderBookmarks();', true);
  await wait(200);

  // 2) 收藏夹栏
  const bar = await win.webContents.executeJavaScript(`(function () {
    const items = Array.from(document.querySelectorAll('#bookmarks-bar .bookmark'));
    const empty = items.find((e) => e.title === 'https://empty.example');
    const named = items.find((e) => e.title === 'https://named.example');
    if (!empty || !named) return { error: 'items not found', titles: items.map((e) => e.title) };
    return {
      empty: {
        iconOnly: empty.classList.contains('bm-icon-only'),
        label: !!empty.querySelector('.bm-label'),
        icon: !!empty.querySelector('.bm-bar-favicon'),
        text: (empty.textContent || '').replace('×', '').trim()
      },
      named: {
        iconOnly: named.classList.contains('bm-icon-only'),
        label: named.querySelector('.bm-label') ? named.querySelector('.bm-label').textContent : null
      }
    };
  })()`, true);
  check('收藏夹栏：空标题项有 bm-icon-only 且无文字',
    bar && bar.empty && bar.empty.iconOnly && !bar.empty.label && bar.empty.text === '',
    bar && bar.empty);
  check('收藏夹栏：空标题项仍显示图标',
    !!(bar && bar.empty && bar.empty.icon), bar && bar.empty);
  check('收藏夹栏：有标题项保持原样',
    !!(bar && bar.named && !bar.named.iconOnly && bar.named.label === '有名称'), bar && bar.named);

  // 3) 弹层
  await win.webContents.executeJavaScript('openBookmarksPopover(getBookmarks());', true);
  await wait(200);
  const pop = await win.webContents.executeJavaScript(`(function () {
    const rows = Array.from(document.querySelectorAll('.bm-row-bm .bm-row-main'));
    const empty = rows.find((e) => e.title === 'https://empty.example');
    const named = rows.find((e) => e.title === 'https://named.example');
    if (!empty || !named) return { error: 'rows not found', titles: rows.map((e) => e.title) };
    return {
      empty: {
        iconOnly: empty.classList.contains('bm-icon-only'),
        label: !!empty.querySelector('.bm-row-label'),
        icon: !!empty.querySelector('.bm-favicon'),
        text: (empty.textContent || '').trim()
      },
      named: {
        label: named.querySelector('.bm-row-label') ? named.querySelector('.bm-row-label').textContent : null
      }
    };
  })()`, true);
  check('弹层：空标题项只有图标、无文字',
    pop && pop.empty && pop.empty.iconOnly && !pop.empty.label && pop.empty.text === '',
    pop && pop.empty);
  check('弹层：有标题项仍显示标题',
    !!(pop && pop.named && pop.named.label === '有名称'), pop && pop.named);

  // 4) 图标加载失败 → 🌐 占位（直接派发 error 模拟）
  const ph = await win.webContents.executeJavaScript(`(function () {
    const empty = Array.from(document.querySelectorAll('.bm-row-bm .bm-row-main'))
      .find((e) => e.title === 'https://empty.example');
    const img = empty && empty.querySelector('.bm-favicon');
    if (!img) return { error: 'icon not found' };
    img.dispatchEvent(new Event('error'));
    const p = empty.querySelector('.bm-icon-ph');
    return { hasPlaceholder: !!p, text: p ? p.textContent : '', label: !!empty.querySelector('.bm-row-label') };
  })()`, true);
  check('弹层：图标失败显示 🌐 占位而非文字',
    ph && ph.hasPlaceholder && ph.text === '🌐' && !ph.label, ph);

  // 5) 编辑态清空名称可保存
  const edited = await win.webContents.executeJavaScript(`(function () {
    const node = window.BookmarksIO.findBookmarkByUrl(getBookmarks(), 'https://named.example');
    bmStartEditBookmark(node);
    const row = document.querySelector('.bm-edit-row');
    if (!row) return { error: 'edit row not found' };
    const titleInput = row.querySelector('.bm-edit-title');
    titleInput.value = '   ';
    row.querySelector('.bm-edit-save').click();
    return { title: node.title, url: node.url };
  })()`, true);
  check('编辑态：名称清空后可以保存',
    edited && edited.title === '' && edited.url === 'https://named.example', edited);

  try { win.destroy(); } catch (_) {}

  console.log('\n========== 结果 ==========');
  if (failures.length) {
    console.log('失败 ' + failures.length + ' 项：\n  - ' + failures.join('\n  - '));
    process.exitCode = 1;
  } else {
    console.log('全部通过 ✓');
  }
  app.exit(process.exitCode || 0);
}

main().catch((e) => {
  console.error('诊断脚本异常：', e && e.stack || e);
  app.exit(1);
});
