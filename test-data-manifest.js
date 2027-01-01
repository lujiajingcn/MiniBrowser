'use strict';

/**
 * data-manifest.js 单元测试（Node 直接跑，不需要 Electron）。
 *
 * 重点守住两边口径关系：
 *  - 同步数据集必须是备份数据集的真子集，且差集恰好只有 settings；
 *    任何一边单加数据集而另一边没跟上，这里立刻失败。
 *  - 同步规格字段齐全，merge 名称都能在 webdav-core.js 里找到对应导出。
 */

const assert = require('node:assert');
const M = require('./data-manifest.js');

const pending = [];
let passed = 0;
function test(name, fn) {
  pending.push({ name, fn });
}

test('清单条目字段完整且 id 唯一', () => {
  assert.ok(M.CORE_DATASETS.length >= 10, '核心数据集应不少于 10 项');
  const ids = new Set();
  for (const d of M.CORE_DATASETS) {
    assert.ok(typeof d.id === 'string' && d.id.length > 0, 'id 非法');
    assert.ok(!ids.has(d.id), 'id 重复：' + d.id);
    ids.add(d.id);
    assert.ok(typeof d.label === 'string' && d.label.length > 0, d.id + ' 缺 label');
    assert.ok(d.backup && typeof d.backup === 'object', d.id + ' 缺 backup');
    assert.ok(['dir', 'file', 'storeFile', 'settings'].includes(d.backup.kind), d.id + ' backup.kind 非法：' + d.backup.kind);
    if (d.backup.kind === 'dir') {
      assert.ok(d.backup.zipDir && d.backup.dirKey, d.id + ' 备份目录规格不全');
    } else if (d.backup.kind === 'file') {
      assert.ok(d.backup.zipName && d.backup.dirKey && d.backup.fileName, d.id + ' 备份文件规格不全');
    } else if (d.backup.kind === 'storeFile') {
      assert.ok(d.backup.zipName && d.backup.storeKey, d.id + ' 备份 storeFile 规格不全');
    } else {
      assert.ok(d.backup.zipName, d.id + ' 备份 settings 规格不全');
    }
  }
});

test('同步项是备份项的真子集，差集仅 settings', () => {
  const backupIds = M.backupDatasets().map((d) => d.id).sort();
  const syncIds = M.syncDatasets().map((d) => d.id).sort();
  const onlyBackup = backupIds.filter((id) => !syncIds.includes(id));
  assert.deepEqual(onlyBackup, ['settings'], '备份与同步的差集应只有 settings，实际：' + onlyBackup.join(','));
  assert.deepEqual(M.backupOnlyDatasets().map((d) => d.id), ['settings']);
  for (const id of syncIds) {
    assert.ok(backupIds.includes(id), id + ' 可同步但不在备份范围');
  }
  assert.equal(M.backupDatasets().length, 10);
  assert.equal(M.syncDatasets().length, 9);
});

test('同步规格字段齐全且 merge 均存在于 webdav-core', () => {
  const core = require('./webdav-core.js');
  const counts = { json: 0, doc: 0, clips: 0 };
  for (const d of M.syncDatasets()) {
    const s = d.sync;
    assert.ok(['json', 'doc', 'clips'].includes(s.kind), d.id + ' sync.kind 非法：' + s.kind);
    counts[s.kind] += 1;
    if (s.kind === 'json') {
      assert.ok(typeof s.remote === 'string' && s.remote, d.id + ' 缺 remote');
      const hasStore = !!s.storeKey;
      const hasFile = !!s.fileName;
      assert.ok(hasStore !== hasFile, d.id + ' 必须且只能有 storeKey 或 fileName 之一');
      if (hasFile) assert.ok(typeof s.dirKey === 'string' && s.dirKey, d.id + ' 缺 dirKey');
      assert.equal(typeof core[s.merge], 'function', d.id + ' 的 merge 未导出：' + s.merge);
    } else if (s.kind === 'doc') {
      assert.ok(typeof s.remoteDir === 'string' && s.remoteDir, d.id + ' 缺 remoteDir');
      assert.ok(typeof s.prefix === 'string' && s.prefix, d.id + ' 缺 prefix');
      assert.ok(s.accept instanceof RegExp, d.id + ' accept 应为 RegExp');
      assert.ok(typeof s.dirKey === 'string' && s.dirKey, d.id + ' 缺 dirKey');
      assert.equal(typeof core[s.merge], 'function', d.id + ' 的 merge 未导出：' + s.merge);
    } else {
      assert.ok(typeof s.remoteDir === 'string' && s.remoteDir, d.id + ' 缺 remoteDir');
      assert.ok(typeof s.prefix === 'string' && s.prefix, d.id + ' 缺 prefix');
      assert.ok(typeof s.dirKey === 'string' && s.dirKey, d.id + ' 缺 dirKey');
    }
  }
  assert.deepEqual(counts, { json: 5, doc: 3, clips: 1 });
});

test('备份规格覆盖预期目录与文件', () => {
  const dirs = M.backupDatasets().filter((d) => d.backup.kind === 'dir').map((d) => d.backup.zipDir).sort();
  assert.deepEqual(dirs, ['Annotations', 'Notes', 'ReadingProgress', 'TextClips', 'WordBook']);
  const files = M.backupDatasets()
    .filter((d) => d.backup.kind === 'file' || d.backup.kind === 'settings' || d.backup.kind === 'storeFile')
    .map((d) => d.backup.zipName).sort();
  assert.deepEqual(files, ['KnowledgeBase/meta.json', 'bookmarks.json', 'history.json', 'settings.json', 'ui-settings.json']);
});

test('文档类文件名规则保持严格，且各自能命中真实命名', () => {
  const hex24 = 'a'.repeat(24) + '.json';
  assert.equal(M.getDataset('annotations').sync.accept.test(hex24), true);
  assert.equal(M.getDataset('progress').sync.accept.test(hex24), true);
  assert.equal(M.getDataset('progress').sync.accept.test('prog.json'), false);
  assert.equal(M.getDataset('notes').sync.accept.test('20260101-120000-abcdef.json'), true);
  assert.equal(M.getDataset('notes').sync.accept.test('quick-note.json'), false);
});

(async () => {
  console.log('data-manifest 单元测试');
  for (const t of pending) {
    try {
      await t.fn();
      passed += 1;
      console.log('  ok - ' + t.name);
    } catch (e) {
      console.error('  FAIL - ' + t.name + ': ' + ((e && e.stack) || e));
      process.exitCode = 1;
    }
  }
  if (process.exitCode) console.error('有失败项');
  else console.log('全部通过：' + passed + ' 项');
})();
