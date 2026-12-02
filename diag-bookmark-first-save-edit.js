'use strict';
/**
 * 首次收藏即进入可编辑态的诊断。
 *
 * 验证：
 *  1) 未收藏时点「收藏到此文件夹」→ 弹层不关闭，header 直接进入编辑行；
 *  2) 新书签已入树（星标点亮、收藏夹栏出现）；
 *  3) 当场改名保存 → 树中名称更新、编辑态退出；
 *  4) 再收藏一页并取消编辑 → 收藏保留默认名称（取消不是撤销收藏）；
 *  5) 底部「收藏当前页」按钮同样进入编辑态。
 */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const ROOT = __dirname;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const failures = [];
function check(name, ok, extra) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
  if (!ok) failures.push(name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
}

async function main() {
  if (!app.isReady()) await app.whenReady();
  const win = new BrowserWindow({
    show: false, width: 1280, height: 820,
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  await win.loadFile(path.join(ROOT, 'index.html'));
  await wait(700);

  console.log('\n========== 首次收藏即可修改 诊断 ==========');

  const URL1 = 'https://first.example/page';
  const URL2 = 'https://second.example/page';

  // 1) 未收藏 → 点 header 的「收藏到此文件夹」
  const first = await win.webContents.executeJavaScript(`(function () {
    saveBookmarks({ type: 'folder', title: '', children: [] });
    urlInput.value = ${JSON.stringify(URL1)};
    openBookmarksPopover(getBookmarks());
    const btn = Array.from(document.querySelectorAll('.bm-header-btn'))
      .find((b) => b.textContent.indexOf('收藏到此文件夹') >= 0);
    if (!btn) return { error: 'collect button not found' };
    btn.click();
    const node = window.BookmarksIO.findBookmarkByUrl(getBookmarks(), ${JSON.stringify(URL1)});
    return {
      popoverOpen: !document.getElementById('bm-popover').classList.contains('hidden'),
      editRow: !!document.querySelector('.bm-header-edit .bm-edit-row'),
      titleInput: !!document.querySelector('.bm-header-edit .bm-edit-title'),
      titleValue: document.querySelector('.bm-header-edit .bm-edit-title')
        ? document.querySelector('.bm-header-edit .bm-edit-title').value : null,
      inTree: !!node,
      nodeTitle: node ? node.title : null,
      barHas: Array.from(document.querySelectorAll('#bookmarks-bar .bookmark'))
        .some((e) => e.title === ${JSON.stringify(URL1)})
    };
  })()`, true);
  check('首次收藏后弹层仍打开', first && first.popoverOpen === true, first && first.popoverOpen);
  check('首次收藏直接进入 header 编辑行',
    first && first.editRow && first.titleInput, first && { editRow: first.editRow, titleInput: first.titleInput });
  check('新书签已入树且收藏夹栏可见',
    first && first.inTree && first.barHas, first && { inTree: first.inTree, barHas: first.barHas });
  check('标题输入框预填了页面标题（或空）',
    first && typeof first.titleValue === 'string', first && first.titleValue);

  // 2) 当场改名保存
  const renamed = await win.webContents.executeJavaScript(`(function () {
    const row = document.querySelector('.bm-header-edit .bm-edit-row');
    row.querySelector('.bm-edit-title').value = '当场改的名字';
    row.querySelector('.bm-edit-save').click();
    const node = window.BookmarksIO.findBookmarkByUrl(getBookmarks(), ${JSON.stringify(URL1)});
    return {
      title: node ? node.title : null,
      editGone: !document.querySelector('.bm-header-edit'),
      infoBack: !!document.querySelector('.bm-header-info')
    };
  })()`, true);
  check('当场改名保存成功并退出编辑态',
    renamed && renamed.title === '当场改的名字' && renamed.editGone && renamed.infoBack, renamed);

  // 3) 再收藏一页，取消编辑 → 收藏保留默认名称
  const cancelled = await win.webContents.executeJavaScript(`(function () {
    urlInput.value = ${JSON.stringify(URL2)};
    renderBookmarksPopover();
    Array.from(document.querySelectorAll('.bm-header-btn'))
      .find((b) => b.textContent.indexOf('收藏到此文件夹') >= 0).click();
    const row = document.querySelector('.bm-header-edit .bm-edit-row');
    if (!row) return { error: 'no edit row' };
    row.querySelector('.bm-edit-title').value = '不该保存';
    row.querySelector('.bm-edit-btn:not(.bm-edit-save)').click();
    const node = window.BookmarksIO.findBookmarkByUrl(getBookmarks(), ${JSON.stringify(URL2)});
    return {
      stillCollected: !!node,
      title: node ? node.title : null,
      editGone: !document.querySelector('.bm-header-edit')
    };
  })()`, true);
  check('取消编辑后收藏仍保留（不是撤销收藏）',
    cancelled && cancelled.stillCollected && cancelled.editGone, cancelled);
  check('取消编辑后保留默认名称',
    cancelled && cancelled.title !== '不该保存', cancelled && cancelled.title);

  // 4) 底部「收藏当前页」按钮同样进入编辑态
  const bottom = await win.webContents.executeJavaScript(`(function () {
    const URL3 = 'https://third.example/page';
    urlInput.value = URL3;
    // 上一场景取消后弹层已关闭，必须重新打开再点底部按钮
    openBookmarksPopover(getBookmarks());
    document.getElementById('bm-add-current').click();
    const node = window.BookmarksIO.findBookmarkByUrl(getBookmarks(), URL3);
    return {
      inTree: !!node,
      editRow: !!document.querySelector('.bm-header-edit .bm-edit-row'),
      popoverOpen: !document.getElementById('bm-popover').classList.contains('hidden')
    };
  })()`, true);
  check('底部按钮收藏也进入编辑态',
    bottom && bottom.inTree && bottom.editRow && bottom.popoverOpen, bottom);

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
