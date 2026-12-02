'use strict';
/**
 * 收藏弹层顶部「当前页」区域的就地修改诊断。
 *
 * 验证：
 *  1) 已收藏时 header 出现「✎ 修改」按钮，未收藏时不出现；
 *  2) 点击后 header 内出现编辑行（含标题/地址输入框），信息行被取代；
 *  3) 关键场景：当前页书签位于**别的文件夹**（不在当前 _bmCurrent 的直接子节点里），
 *     仍能在 header 就地修改并保存成功；
 *  4) 保存后数据更新、编辑态退出；取消 / Esc 也能退出且不改数据。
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

  console.log('\n========== 当前页就地修改 诊断 ==========');

  const CURRENT = 'https://current.example/page';
  const seed = {
    type: 'folder', title: '', children: [
      {
        type: 'folder', title: '子文件夹', children: [
          { type: 'bookmark', title: '旧名称', url: CURRENT, icon: 'data:image/svg+xml,%3Csvg/%3E' }
        ]
      }
    ]
  };
  await win.webContents.executeJavaScript(`
    saveBookmarks(${JSON.stringify(seed)});
    urlInput.value = ${JSON.stringify(CURRENT)};
    openBookmarksPopover(getBookmarks());
  `, true);
  await wait(200);

  // 1) 当前页已收藏 → 有「✎ 修改」
  const hasEdit = await win.webContents.executeJavaScript(`
    Array.from(document.querySelectorAll('.bm-header-btn')).some((b) => b.textContent.indexOf('修改') >= 0)
  `, true);
  check('已收藏时 header 有「修改」按钮', hasEdit === true, hasEdit);

  // 确认这条书签确实在子文件夹里，而不是当前文件夹的直接子节点
  const nested = await win.webContents.executeJavaScript(`
    !getBookmarks().children.some((c) => c.type === 'bookmark' && c.url === ${JSON.stringify(CURRENT)})
  `, true);
  check('当前页书签位于子文件夹（跨文件夹场景）', nested === true, nested);

  // 2) 点击修改 → header 出现编辑行
  const rowShown = await win.webContents.executeJavaScript(`(function () {
    const btn = Array.from(document.querySelectorAll('.bm-header-btn'))
      .find((b) => b.textContent.indexOf('修改') >= 0);
    btn.click();
    const wrap = document.querySelector('.bm-header-edit');
    return {
      wrap: !!wrap,
      titleInput: !!document.querySelector('.bm-header-edit .bm-edit-title'),
      urlInput: !!document.querySelector('.bm-header-edit .bm-edit-url'),
      infoGone: !document.querySelector('.bm-header-info'),
      listEditRows: document.querySelectorAll('.bm-list .bm-edit-row').length
    };
  })()`, true);
  check('点击后 header 内出现标题/地址输入框',
    rowShown && rowShown.wrap && rowShown.titleInput && rowShown.urlInput && rowShown.infoGone, rowShown);
  check('跨文件夹时列表里没有多余编辑行',
    rowShown && rowShown.listEditRows === 0, rowShown && rowShown.listEditRows);

  // 3) 改名称并保存
  const saved = await win.webContents.executeJavaScript(`(function () {
    const row = document.querySelector('.bm-header-edit .bm-edit-row');
    const t = row.querySelector('.bm-edit-title');
    t.value = '改后的名称';
    row.querySelector('.bm-edit-save').click();
    const node = window.BookmarksIO.findBookmarkByUrl(getBookmarks(), ${JSON.stringify(CURRENT)});
    return {
      title: node ? node.title : null,
      url: node ? node.url : null,
      editGone: !document.querySelector('.bm-header-edit'),
      infoBack: !!document.querySelector('.bm-header-info')
    };
  })()`, true);
  check('跨文件夹修改保存成功', saved && saved.title === '改后的名称' && saved.url === CURRENT, saved);
  check('保存后退出编辑态并恢复信息行',
    saved && saved.editGone && saved.infoBack, saved);

  // 4) 取消不改数据
  const cancelled = await win.webContents.executeJavaScript(`(function () {
    const before = window.BookmarksIO.findBookmarkByUrl(getBookmarks(), ${JSON.stringify(CURRENT)}).title;
    Array.from(document.querySelectorAll('.bm-header-btn'))
      .find((b) => b.textContent.indexOf('修改') >= 0).click();
    const row = document.querySelector('.bm-header-edit .bm-edit-row');
    row.querySelector('.bm-edit-title').value = '不该被保存';
    row.querySelector('.bm-edit-btn:not(.bm-edit-save)').click();
    const after = window.BookmarksIO.findBookmarkByUrl(getBookmarks(), ${JSON.stringify(CURRENT)}).title;
    return { before, after, editGone: !document.querySelector('.bm-header-edit') };
  })()`, true);
  check('取消退出编辑态且不改数据',
    cancelled && cancelled.before === '改后的名称' && cancelled.after === '改后的名称' && cancelled.editGone,
    cancelled);

  // 5) 未收藏时不出现「修改」
  const unmarked = await win.webContents.executeJavaScript(`(function () {
    urlInput.value = 'https://not-bookmarked.example';
    renderBookmarksPopover();
    const btns = Array.from(document.querySelectorAll('.bm-header-btn')).map((b) => b.textContent);
    return { btns, hasEdit: btns.some((t) => t.indexOf('修改') >= 0) };
  })()`, true);
  check('未收藏时 header 不出现「修改」按钮',
    unmarked && !unmarked.hasEdit && unmarked.btns.some((t) => t.indexOf('收藏') >= 0), unmarked);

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
