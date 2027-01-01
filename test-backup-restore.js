'use strict';

/**
 * backup-restore.js 单元测试（纯 Node，不需要 Electron）：
 *  - buildTargets：按 data-manifest 生成恢复目标
 *  - planRestore：解析 ZIP、识别数据集、跳过未知条目、拒绝损坏/非法路径/非备份包
 *  - applyRestore：写回文件（同名覆盖、不删备份后新增的文件）、拒绝非法目标
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeZip } = require('./zip-writer');
const manifest = require('./data-manifest');
const BR = require('./backup-restore');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-backup-restore-test-'));
const DIRS = {
  clips: path.join(ROOT, 'TextClips'),
  notes: path.join(ROOT, 'Notes'),
  annotations: path.join(ROOT, 'Annotations'),
  progress: path.join(ROOT, 'ReadingProgress'),
  wordbook: path.join(ROOT, 'WordBook'),
  kb: path.join(ROOT, 'KnowledgeBase'),
  storeDir: path.join(ROOT, 'userData'),
  settingsFile: path.join(ROOT, 'userData', 'settings.json')
};
for (const k of ['clips', 'notes', 'annotations', 'progress', 'wordbook', 'kb', 'storeDir']) {
  fs.mkdirSync(DIRS[k], { recursive: true });
}

let passed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + ': ' + e.stack); process.exitCode = 1; }
}

function snapshotEntries() {
  return new Map([
    ['bookmarks.json', Buffer.from(JSON.stringify({ type: 'folder', title: '', children: [{ type: 'bookmark', title: '还原书签', url: 'https://restored.example/' }] }))],
    ['history.json', Buffer.from(JSON.stringify([{ url: 'https://restored.example/', title: '还原历史', time: 1 }]))],
    ['ui-settings.json', Buffer.from(JSON.stringify({ homeUrl: 'https://restored.example/', searchEngine: 'baidu' }))],
    ['settings.json', Buffer.from(JSON.stringify({ downloadDir: '', askWhereToSave: false, autoBackupEnabled: true }))],
    ['KnowledgeBase/meta.json', Buffer.from(JSON.stringify({ version: 1, tags: [] }))],
    ['TextClips/20260101-120000-0-还原收藏.json', Buffer.from(JSON.stringify({ type: 'text-clip', schemaVersion: 1, text: '还原收藏' }))],
    ['Notes/20260101-120000-abcdef.json', Buffer.from(JSON.stringify({ id: '20260101-120000-abcdef', title: '还原笔记', content: '# 还原' }))],
    ['Annotations/abcdef1234567890abcdef12.json', Buffer.from(JSON.stringify({ type: 'annotations-doc', items: [] }))],
    ['ReadingProgress/abcdef1234567890abcdef12.json', Buffer.from(JSON.stringify({ ratio: 0.6 }))],
    ['WordBook/wordbook.json', Buffer.from(JSON.stringify({ version: 1, words: [] }))]
  ]);
}

test('buildTargets 覆盖清单中的全部备份数据集', () => {
  const targets = BR.buildTargets(DIRS);
  assert.equal(targets.length, manifest.backupDatasets().length);
  assert.deepEqual(targets.map((t) => t.id), manifest.backupDatasets().map((d) => d.id));
  const byId = Object.fromEntries(targets.map((t) => [t.id, t]));
  assert.equal(byId.clips.kind, 'dir');
  assert.equal(byId.clips.dir, DIRS.clips);
  assert.equal(byId['kb-meta'].kind, 'file');
  assert.equal(byId['kb-meta'].file, path.join(DIRS.kb, 'meta.json'));
  assert.equal(byId.bookmarks.kind, 'file');
  assert.equal(byId.bookmarks.file, path.join(DIRS.storeDir, 'bookmarks.json'));
  assert.equal(byId.settings.file, DIRS.settingsFile);
});

test('buildTargets 缺少目录配置时报错而不是悄悄写错位置', () => {
  assert.throws(() => BR.buildTargets({}), /缺少恢复目录配置/);
  const missingSettings = Object.assign({}, DIRS);
  delete missingSettings.settingsFile;
  assert.throws(() => BR.buildTargets(missingSettings), /settingsFile/);
});

test('planRestore 解析完整备份并忽略未知条目', () => {
  const entries = snapshotEntries();
  entries.set('SavedPages/ignored.html', Buffer.from('<h1>x</h1>'));
  const zip = writeZip(entries);
  const plan = BR.planRestore(zip, BR.buildTargets(DIRS));
  assert.equal(plan.ok, true, plan.error);
  assert.equal(plan.totalFiles, 10);
  assert.equal(plan.datasets.length, 10);
  assert.deepEqual(plan.skipped, ['SavedPages/ignored.html']);
  const clips = plan.datasets.find((d) => d.id === 'clips');
  assert.equal(clips.files.length, 1);
  assert.equal(clips.files[0].name, '20260101-120000-0-还原收藏.json');
});

test('applyRestore 写回所有数据集：同名覆盖、备份后新增文件保留', () => {
  const entries = snapshotEntries();
  const plan = BR.planRestore(writeZip(entries), BR.buildTargets(DIRS));
  assert.equal(plan.ok, true, plan.error);

  // 当前数据：将被覆盖的同名文件 + 备份之后新增的文件
  fs.writeFileSync(path.join(DIRS.storeDir, 'bookmarks.json'), JSON.stringify({ type: 'folder', children: [{ title: '旧书签' }] }));
  fs.writeFileSync(path.join(DIRS.clips, '20270101-000000-0-新增.json'), JSON.stringify({ text: '新增收藏' }));
  fs.writeFileSync(path.join(DIRS.kb, 'meta.json'), JSON.stringify({ version: 1, tags: ['old'] }));
  fs.writeFileSync(path.join(DIRS.notes, '20270101-000000-ffffff.json'), JSON.stringify({ title: '新增笔记' }));

  const r = BR.applyRestore(plan, BR.buildTargets(DIRS));
  assert.equal(r.ok, true, r.error);
  assert.equal(r.files, 10);
  assert.equal(r.applied.length, 10);

  const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(readJson(path.join(DIRS.storeDir, 'bookmarks.json')).children[0].title, '还原书签');
  assert.equal(readJson(path.join(DIRS.storeDir, 'history.json'))[0].url, 'https://restored.example/');
  assert.equal(readJson(path.join(DIRS.storeDir, 'ui-settings.json')).searchEngine, 'baidu');
  assert.equal(readJson(DIRS.settingsFile).autoBackupEnabled, true);
  assert.equal(readJson(path.join(DIRS.kb, 'meta.json')).tags.length, 0);
  assert.equal(readJson(path.join(DIRS.clips, '20260101-120000-0-还原收藏.json')).text, '还原收藏');
  assert.equal(readJson(path.join(DIRS.notes, '20260101-120000-abcdef.json')).title, '还原笔记');
  assert.equal(readJson(path.join(DIRS.annotations, 'abcdef1234567890abcdef12.json')).type, 'annotations-doc');
  assert.equal(readJson(path.join(DIRS.progress, 'abcdef1234567890abcdef12.json')).ratio, 0.6);
  assert.equal(readJson(path.join(DIRS.wordbook, 'wordbook.json')).version, 1);

  // 备份之后新增的文件不被删除
  assert.equal(readJson(path.join(DIRS.clips, '20270101-000000-0-新增.json')).text, '新增收藏');
  assert.equal(readJson(path.join(DIRS.notes, '20270101-000000-ffffff.json')).title, '新增笔记');
});

test('只含部分数据集的备份：未包含的数据集保持原样', () => {
  const partial = new Map([['bookmarks.json', Buffer.from(JSON.stringify({ title: 'partial' }))]]);
  const plan = BR.planRestore(writeZip(partial), BR.buildTargets(DIRS));
  assert.equal(plan.ok, true, plan.error);
  assert.deepEqual(plan.datasets.map((d) => d.id), ['bookmarks']);
  // 写入 history 的哨兵文件，恢复后必须保持
  fs.writeFileSync(path.join(DIRS.storeDir, 'history.json'), JSON.stringify([{ url: 'keep-me' }]));
  const before = fs.readFileSync(path.join(DIRS.storeDir, 'history.json'), 'utf8');
  const r = BR.applyRestore(plan, BR.buildTargets(DIRS));
  assert.equal(r.ok, true, r.error);
  assert.equal(r.files, 1);
  assert.equal(fs.readFileSync(path.join(DIRS.storeDir, 'history.json'), 'utf8'), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(DIRS.storeDir, 'bookmarks.json'), 'utf8')).title, 'partial');
});

test('拒绝非 ZIP / 没有可识别数据的 ZIP', () => {
  const targets = BR.buildTargets(DIRS);
  const bad = BR.planRestore(Buffer.from('not a zip file at all, just text'), targets);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /读取备份 ZIP 失败/);

  const unrelated = BR.planRestore(writeZip(new Map([['foo/bar.txt', Buffer.from('x')]])), targets);
  assert.equal(unrelated.ok, false);
  assert.match(unrelated.error, /没有可恢复的 MiniBrowser 数据/);
});

test('拒绝非法路径、非法文件名与损坏 JSON', () => {
  const targets = BR.buildTargets(DIRS);
  const cases = [
    ['TextClips/../../evil.json', /非法路径/],
    ['TextClips/../bookmarks.json', /非法路径/],
    ['./bookmarks.json', /非法路径/],
    ['/bookmarks.json', /非法路径/],
    ['TextClips\\evil.json', /非法路径/],
    ['TextClips/sub/dir.json', /非法文件名/],
    ['TextClips/bad:name.json', /非法文件名/],
    ['TextClips/a*.json', /非法文件名/]
  ];
  for (const [name, re] of cases) {
    const plan = BR.planRestore(writeZip(new Map([[name, Buffer.from('{}')]])), targets);
    assert.equal(plan.ok, false, name + ' 应被拒绝');
    assert.match(plan.error, re, name + ' 错误信息：' + plan.error);
  }
  const corrupt = BR.planRestore(
    writeZip(new Map([['bookmarks.json', Buffer.from('{broken json')]])), targets);
  assert.equal(corrupt.ok, false);
  assert.match(corrupt.error, /不是合法 JSON/);

  const corruptClip = BR.planRestore(
    writeZip(new Map([['bookmarks.json', Buffer.from('{}')], ['TextClips/x.json', Buffer.from('{oops')]])), targets);
  assert.equal(corruptClip.ok, false);
  assert.match(corruptClip.error, /TextClips\/x\.json/);
});

test('applyRestore 拒绝无效计划与未知数据集', () => {
  const targets = BR.buildTargets(DIRS);
  assert.equal(BR.applyRestore(null, targets).ok, false);
  assert.equal(BR.applyRestore({ ok: true, datasets: [] }, targets).ok, false);
  const fake = { ok: true, datasets: [{ id: 'nope', label: 'x', kind: 'file', files: [{ name: 'a.json', buf: Buffer.from('{}') }] }] };
  const r = BR.applyRestore(fake, targets);
  assert.equal(r.ok, false);
  assert.match(r.error, /未知数据集/);
});

test('isSafeJsonName 校验文件名', () => {
  assert.equal(BR.isSafeJsonName('a.json'), true);
  assert.equal(BR.isSafeJsonName('20260101-120000-0-标题.json'), true);
  assert.equal(BR.isSafeJsonName('a.txt'), false);
  assert.equal(BR.isSafeJsonName('..json'), true); // 只是普通文件名，不含路径分隔符
  assert.equal(BR.isSafeJsonName('a/b.json'), false);
  assert.equal(BR.isSafeJsonName('a\\b.json'), false);
  assert.equal(BR.isSafeJsonName(''), false);
  assert.equal(BR.isSafeJsonName('x'.repeat(250) + '.json'), false);
});

console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
