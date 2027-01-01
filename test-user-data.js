'use strict';

/**
 * 第一阶段文件存储单元测试（Node 直接跑，不需要 Electron）：
 *  - user-store.js：书签/历史/界面设置 JSON 读写、白名单、大小上限、损坏文件保护
 *  - auto-backup.js：收集备份文件、生成 ZIP、旧备份轮转
 *  - TextClips / Annotations 写入带 schemaVersion
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-userdata-test-'));
const CLIPS = path.join(ROOT, 'TextClips');
const ANNOS = path.join(ROOT, 'Annotations');
const PROGRESS = path.join(ROOT, 'ReadingProgress');
const KB = path.join(ROOT, 'KnowledgeBase');
const USER = path.join(ROOT, 'userData');
const OUT = path.join(ROOT, 'backup-out');
for (const d of [CLIPS, ANNOS, PROGRESS, KB, USER, OUT]) fs.mkdirSync(d, { recursive: true });
process.env.MB_TEXT_CLIPS_DIR = CLIPS;
process.env.MB_ANNOTATIONS_DIR = ANNOS;
process.env.MB_READING_PROGRESS_DIR = PROGRESS;
process.env.MB_KB_DIR = KB;
process.env.MB_USER_STORE_DIR = USER;

const US = require('./user-store.js');
const AB = require('./auto-backup.js');
const TC = require('./text-clips.js');
const AN = require('./annotations.js');
const { readZip } = require('./zip-reader.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + ': ' + e.stack); process.exitCode = 1; }
}

console.log('user-store / auto-backup 单元测试');

// ---------- user-store ----------
test('书签/历史/界面设置写入 userData 下的 JSON 文件并读回', () => {
  const tree = { type: 'folder', title: '', children: [{ type: 'bookmark', title: 'A', url: 'https://a.com' }] };
  const w = US.writeStore('bookmarks', tree);
  assert.equal(w.ok, true, w.error);
  const file = path.join(USER, 'bookmarks.json');
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), tree);
  const r = US.readStore('bookmarks');
  assert.equal(r.ok, true);
  assert.equal(r.exists, true);
  assert.deepEqual(r.data, tree);

  assert.equal(US.writeStore('history', [{ url: 'https://x.com', title: 'X', time: 1 }]).ok, true);
  assert.equal(US.writeStore('uiSettings', { theme: 'dark', homeUrl: 'https://a.com' }).ok, true);
  assert.equal(US.readStore('uiSettings').data.theme, 'dark');
  // 读取不存在的文件返回 exists:false 而不是报错
  US.removeStore('history');
  const none = US.readStore('history');
  assert.equal(none.ok, true);
  assert.equal(none.exists, false);
  assert.equal(none.data, null);
});

test('白名单拒绝未知名称与超大小上限', () => {
  assert.equal(US.readStore('../evil').ok, false);
  assert.equal(US.writeStore('unknown', {}).ok, false);
  assert.equal(US.removeStore('unknown').ok, false);
  const big = { s: 'x'.repeat(2 * 1024 * 1024 + 10) };
  const r = US.writeStore('uiSettings', big);
  assert.equal(r.ok, false);
  assert.match(r.error, /大小上限/);
});

test('损坏的 JSON 文件改名保留现场并返回空数据', () => {
  const file = path.join(USER, 'history.json');
  fs.writeFileSync(file, '{bad json');
  const r = US.readStore('history');
  assert.equal(r.ok, false);
  assert.equal(r.data, null);
  assert.equal(fs.existsSync(file), false, '损坏文件应已改名');
  const corrupts = fs.readdirSync(USER).filter((n) => n.startsWith('history.json.corrupt-'));
  assert.equal(corrupts.length, 1);
  assert.equal(fs.readFileSync(path.join(USER, corrupts[0]), 'utf8'), '{bad json');
});

// ---------- schemaVersion ----------
test('TextClips 写入带 schemaVersion=1', () => {
  const r = TC.saveTextClip({ text: '收藏正文', url: 'https://example.com/p', title: '示例' });
  assert.equal(r.ok, true, r.error);
  const obj = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  assert.equal(obj.type, 'text-clip');
  assert.equal(obj.schemaVersion, 1);
  assert.equal(obj.text, '收藏正文');
});

test('Annotations 写入带 schemaVersion=1', () => {
  const docKey = 'file:///C:/books/demo.pdf';
  const r = AN.saveAnnotation(docKey, 'Demo Book', { id: 'a1', type: 'highlight', text: '重点内容' });
  assert.equal(r.ok, true, r.error);
  const doc = JSON.parse(fs.readFileSync(AN.docFilePath(docKey), 'utf8'));
  assert.equal(doc.type, 'annotations-doc');
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.items.length, 1);
});

// ---------- auto-backup ----------
test('收集备份文件与写入 ZIP', () => {
  fs.mkdirSync(KB, { recursive: true });
  fs.writeFileSync(path.join(KB, 'meta.json'), JSON.stringify({ version: 1, entries: {} }));
  fs.writeFileSync(path.join(KB, 'index-cache.json'), JSON.stringify({ version: 1, entries: [] }));
  fs.writeFileSync(path.join(PROGRESS, 'prog.json'), JSON.stringify({ ratio: 0.5 }));
  US.writeStore('bookmarks', { type: 'folder', title: '', children: [] });
  US.writeStore('history', [{ url: 'https://a.com', title: 'A', time: 1 }]);
  US.writeStore('uiSettings', { theme: 'light' });

  const entries = AB.collectBackupEntries();
  const names = Array.from(entries.keys());
  assert.ok(names.some((n) => /^TextClips\/.+\.json$/.test(n)), '应包含 TextClips：' + names.join(','));
  assert.ok(names.some((n) => /^Annotations\/.+\.json$/.test(n)), '应包含 Annotations');
  assert.ok(names.includes('KnowledgeBase/meta.json'));
  assert.ok(!names.includes('KnowledgeBase/index-cache.json'), '索引缓存不应进备份');
  assert.ok(names.some((n) => /^ReadingProgress\/.+\.json$/.test(n)));
  assert.ok(names.includes('bookmarks.json'));
  assert.ok(names.includes('history.json'));
  assert.ok(names.includes('ui-settings.json'));

  const w = AB.writeBackupZip(OUT, entries);
  assert.equal(w.ok, true, w.error);
  assert.match(path.basename(w.path), /^MiniBrowser-backup-\d{8}-\d{6}(-\d+)?\.zip$/);
  assert.ok(w.bytes > 0);
  assert.equal(w.files, entries.size);
  const zip = readZip(fs.readFileSync(w.path));
  assert.equal(zip.entries.size, entries.size);
  assert.equal(zip.entries.get('bookmarks.json').toString('utf8'),
    fs.readFileSync(path.join(USER, 'bookmarks.json'), 'utf8'));
});

test('旧备份轮转：只保留最近 10 份', () => {
  // 造 11 份旧备份（文件名时间早于当前）
  for (let i = 0; i < 11; i++) {
    const name = 'MiniBrowser-backup-20200101-0000' + String(i).padStart(2, '0') + '.zip';
    fs.writeFileSync(path.join(OUT, name), 'old');
  }
  const entries = new Map([['a.txt', Buffer.from('hello')]]);
  const w = AB.writeBackupZip(OUT, entries);
  assert.equal(w.ok, true, w.error);
  const left = fs.readdirSync(OUT).filter((n) => AB.BACKUP_RE.test(n));
  assert.equal(left.length, AB.KEEP_BACKUPS, '应只保留 10 份：' + left.length);
  assert.equal(left.includes('MiniBrowser-backup-20200101-000000.zip'), false, '最旧的应被清理');
  const latest = AB.latestBackupInDir(OUT);
  assert.ok(latest && latest.file.endsWith('.zip'));
});

test('恢复前安全备份使用独立命名前缀，保留最近 3 份且不影响普通备份', () => {
  const SAFETY = path.join(ROOT, 'safety-out');
  fs.mkdirSync(SAFETY, { recursive: true });
  for (let i = 0; i < 4; i++) {
    const w = AB.writeSafetyBackup(SAFETY, new Map([['a.json', Buffer.from('{}')]]));
    assert.equal(w.ok, true, w.error);
    assert.match(path.basename(w.path), AB.PRERESTORE_RE);
  }
  const safety = fs.readdirSync(SAFETY).filter((n) => AB.PRERESTORE_RE.test(n));
  assert.equal(safety.length, AB.KEEP_PRERESTORE);
  // 安全备份不匹配普通备份的命名规则，也不会被普通备份轮转清理
  assert.equal(safety.some((n) => AB.BACKUP_RE.test(n)), false);
  assert.equal(AB.writeSafetyBackup('', new Map([['a.json', Buffer.from('{}')]])).ok, false);
  assert.equal(AB.writeSafetyBackup(SAFETY, new Map()).ok, false);
});

test('备份参数与周期归一化', () => {
  assert.equal(AB.normalizeIntervalDays(1), 1);
  assert.equal(AB.normalizeIntervalDays('30'), 30);
  assert.equal(AB.normalizeIntervalDays(5), 7);
  assert.equal(AB.normalizeIntervalDays('bad'), 7);
  assert.equal(AB.writeBackupZip('', new Map([['a', Buffer.from('x')]])).ok, false);
  assert.equal(AB.writeBackupZip(OUT, new Map()).ok, false);
});

console.log('\n' + passed + ' passed' + (process.exitCode ? ', some FAILED' : ''));
