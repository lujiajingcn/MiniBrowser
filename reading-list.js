'use strict';

/**
 * 稍后读队列（Electron 主进程）。
 *
 * 落盘：<userData>/reading-list.json，纯逻辑在 reading-list-core.js。
 * 刻意不并入 user-store：user-store 只有书签/历史/界面设置三类，
 * 加一类会牵动 WebDAV 同步的数据集清单，风险大于收益。
 */

const { ipcMain, app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const core = require('./reading-list-core');

const FILE = 'reading-list.json';

let cache = null;

function listFile() {
  return path.join(app.getPath('userData'), FILE);
}

function load() {
  if (cache) return cache;
  let raw = [];
  try {
    raw = JSON.parse(fs.readFileSync(listFile(), 'utf8'));
  } catch (_) {
    raw = [];
  }
  cache = core.normalizeList(raw);
  return cache;
}

function save(list) {
  cache = list;
  try {
    const tmp = listFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
    fs.renameSync(tmp, listFile());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function setupReadingList() {
  ipcMain.handle('mb-reading-list-get', () => ({ ok: true, list: load() }));

  ipcMain.handle('mb-reading-list-add', (_e, item) => {
    const r = core.addItem(load(), item);
    if (!r.ok) return { ok: false, error: r.error, list: load() };
    const w = save(r.list);
    if (!w.ok) return { ok: false, error: w.error, list: load() };
    return { ok: true, list: r.list, item: r.item, existed: !!r.existed };
  });

  ipcMain.handle('mb-reading-list-remove', (_e, id) => {
    const r = core.removeItem(load(), id);
    if (!r.ok) return { ok: false, error: '条目不存在', list: load() };
    save(r.list);
    return { ok: true, list: r.list };
  });

  ipcMain.handle('mb-reading-list-set-read', (_e, id, read) => {
    const r = core.setRead(load(), id, read);
    if (!r.ok) return { ok: false, error: '条目不存在', list: load() };
    save(r.list);
    return { ok: true, list: r.list, item: r.item };
  });

  ipcMain.handle('mb-reading-list-clear-read', () => {
    const r = core.clearRead(load());
    save(r.list);
    return { ok: true, list: r.list, removed: r.removed };
  });
}

module.exports = { setupReadingList, listFile };
