'use strict';

/**
 * WebDAV 多设备同步测试（Node 直接跑，不需要 Electron）：
 *  1) webdav-core.js 的三路合并算法与 WebDAV 客户端（对手写假 WebDAV 服务器）
 *  2) webdav-sync.js 端到端：两个模拟设备目录共用一个远端，验证新增/修改/删除传播与冲突合并
 *
 * 假服务器只实现同步用到的方法：MKCOL / GET / PUT(If-Match) / DELETE / PROPFIND(Depth:1) + Basic 认证。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-webdav-test-'));
const core = require('./webdav-core.js');

let passed = 0;
const pending = [];
function test(name, fn) {
  pending.push({ name, fn });
}

// ================= 一、纯逻辑合并 =================

test('书签：首次同步取并集，后续删除能传播', () => {
  const empty = null;
  const treeA = {
    type: 'folder', title: '', children: [
      { type: 'bookmark', title: 'A', url: 'https://a.example/' },
      { type: 'folder', title: '工作', children: [{ type: 'bookmark', title: 'W', url: 'https://w.example/' }] }
    ]
  };
  const treeB = {
    type: 'folder', title: '', children: [{ type: 'bookmark', title: 'B', url: 'https://b.example/' }]
  };
  // 首次：两端并集（本地优先排序）
  const m1 = core.mergeBookmarks(empty, treeA, treeB);
  const urls1 = core.flattenBookmarks(m1).filter((x) => x.kind === 'bookmark').map((x) => x.data.url).sort();
  assert.deepEqual(urls1, ['https://a.example/', 'https://b.example/', 'https://w.example/']);
  assert.equal(core.flattenBookmarks(m1).some((x) => x.kind === 'folder' && x.data.title === '工作'), true);

  // 远端（A）删除了 https://a.example/ 与「工作」文件夹及其书签，本地（B）未变
  const mergedBase = m1;
  const treeARemote = {
    type: 'folder', title: '', children: [{ type: 'bookmark', title: 'B', url: 'https://b.example/' }]
  };
  const m2 = core.mergeBookmarks(mergedBase, m1, treeARemote);
  const urls2 = core.flattenBookmarks(m2).filter((x) => x.kind === 'bookmark').map((x) => x.data.url);
  assert.deepEqual(urls2, ['https://b.example/']);
  assert.equal(core.flattenBookmarks(m2).some((x) => x.kind === 'folder'), false);

  // base=null 时也不应复活已删除项：本地新增 C，远端只有 B
  const m3 = core.mergeBookmarks(null, {
    type: 'folder', title: '', children: [{ type: 'bookmark', title: 'B', url: 'https://b.example/' }, { type: 'bookmark', title: 'C', url: 'https://c.example/' }]
  }, treeARemote);
  assert.deepEqual(core.flattenBookmarks(m3).filter((x) => x.kind === 'bookmark').map((x) => x.data.url).sort(),
    ['https://b.example/', 'https://c.example/']);
});

test('书签：文件夹重命名与书签移动可传播', () => {
  const base = {
    type: 'folder', title: '', children: [
      { type: 'folder', title: '旧名', children: [{ type: 'bookmark', title: 'X', url: 'https://x.example/' }] }
    ]
  };
  const localRenamed = {
    type: 'folder', title: '', children: [
      { type: 'folder', title: '新名', children: [{ type: 'bookmark', title: 'X', url: 'https://x.example/' }] }
    ]
  };
  const merged = core.mergeBookmarks(base, localRenamed, base);
  assert.deepEqual(merged, localRenamed);
  // 未改动方（remote=base）再次合并应得到相同结果并收敛
  const merged2 = core.mergeBookmarks(base, localRenamed, merged);
  assert.deepEqual(merged2, localRenamed);
});

test('历史：按 url 去重取新、清除可传播、上限 200', () => {
  const base = [{ url: 'https://a/', title: 'A', time: 100 }, { url: 'https://b/', title: 'B', time: 90 }];
  const local = [{ url: 'https://a/', title: 'A2', time: 200 }, { url: 'https://b/', title: 'B', time: 90 }];
  const remote = [{ url: 'https://a/', title: 'A', time: 100 }, { url: 'https://c/', title: 'C', time: 150 }];
  const m = core.mergeHistory(base, local, remote);
  assert.deepEqual(m.map((x) => x.url), ['https://a/', 'https://c/']);
  assert.equal(m[0].title, 'A2');
  // 本地清空历史（remote 未变 = base）→ 结果为空
  assert.deepEqual(core.mergeHistory(base, [], base), []);
  // 上限
  const many = Array.from({ length: 260 }, (_, i) => ({ url: 'https://s/' + i, title: String(i), time: i }));
  assert.equal(core.mergeHistory(null, many, []).length, 200);
  // 首次并集
  assert.equal(core.mergeHistory(null, [{ url: 'https://l/', title: 'L', time: 2 }], [{ url: 'https://r/', title: 'R', time: 1 }]).length, 2);
});

test('单词本：按 id 合并，双方都改时取 updatedAt 更新的一方，删除可传播', () => {
  const base = { type: 'wordbook', schemaVersion: 1, items: [{ id: 'w1', word: 'a', translation: '', updatedAt: '2026-01-01T00:00:00.000Z' }] };
  const local = { type: 'wordbook', schemaVersion: 1, items: [
    { id: 'w1', word: 'a', translation: '本地', updatedAt: '2026-01-03T00:00:00.000Z' },
    { id: 'w2', word: 'b', translation: '乙', updatedAt: '2026-01-02T00:00:00.000Z' }
  ] };
  const remote = { type: 'wordbook', schemaVersion: 1, items: [
    { id: 'w1', word: 'a', translation: '远端', updatedAt: '2026-01-02T00:00:00.000Z' },
    { id: 'w3', word: 'c', translation: '丙', updatedAt: '2026-01-02T00:00:00.000Z' }
  ] };
  const m = core.mergeWordbook(base, local, remote);
  const byId = Object.fromEntries(m.items.map((x) => [x.id, x]));
  assert.deepEqual(Object.keys(byId).sort(), ['w1', 'w2', 'w3']);
  assert.equal(byId.w1.translation, '本地'); // updatedAt 更新
  // 删除传播：remote 删掉 w1（= base 内容），local 未改
  const m2 = core.mergeWordbook(base, base, { type: 'wordbook', schemaVersion: 1, items: [] });
  assert.equal(m2.items.length, 0);
});

test('标注：条目三路合并，整篇清空返回 null（传播删除）', () => {
  const base = { type: 'annotations-doc', schemaVersion: 1, docKey: 'd', title: '文档', items: [{ id: 'a1', type: 'highlight', text: 'x', updatedAt: '2026-01-01T00:00:00.000Z' }] };
  const local = { ...base, items: base.items.concat([{ id: 'a2', type: 'comment', note: '新', updatedAt: '2026-01-02T00:00:00.000Z' }]) };
  const remote = { ...base, items: [{ ...base.items[0], note: '远端改', updatedAt: '2026-01-03T00:00:00.000Z' }] };
  const m = core.mergeAnnotationsDoc(base, local, remote);
  const ids = m.items.map((x) => x.id).sort();
  assert.deepEqual(ids, ['a1', 'a2']);
  assert.equal(m.items.find((x) => x.id === 'a1').note, '远端改');
  // 本地删光（空 items 文档）而远端未变 → null
  assert.equal(core.mergeAnnotationsDoc(base, { ...base, items: [] }, base), null);
  assert.equal(core.mergeAnnotationsDoc(base, base, base).items.length, 1);
});

test('阅读进度：取 updatedAt 更新的一方；删除可传播', () => {
  const base = { type: 'reading-progress-doc', docKey: 'd', updatedAt: '2026-01-01T00:00:00.000Z', page: 1 };
  const local = { ...base, updatedAt: '2026-01-03T00:00:00.000Z', page: 3 };
  const remote = { ...base, updatedAt: '2026-01-02T00:00:00.000Z', page: 2 };
  assert.equal(core.mergeProgress(base, local, remote).page, 3);
  assert.equal(core.mergeProgress(base, base, base), base);
  assert.equal(core.mergeProgress(base, null, base), null);
  assert.equal(core.mergeProgress(base, null, { ...base, updatedAt: '2026-01-05T00:00:00.000Z' }).updatedAt, '2026-01-05T00:00:00.000Z');
});

test('笔记：整篇取 updatedAt 更新的一方；删除可传播；单端改动取改动端', () => {
  const base = { type: 'note', id: '20260101-000000-abcdef', title: 'T', content: 'v1', updatedAt: '2026-01-01T00:00:00.000Z' };
  const localNew = { ...base, content: 'v2', updatedAt: '2026-01-03T00:00:00.000Z' };
  const remoteNew = { ...base, content: 'v3', updatedAt: '2026-01-02T00:00:00.000Z' };
  assert.equal(core.mergeNote(base, localNew, remoteNew).content, 'v2', '两端都改取更新的一方');
  assert.equal(core.mergeNote(base, base, remoteNew).content, 'v3', '只有远端改取远端');
  assert.equal(core.mergeNote(base, localNew, base).content, 'v2', '只有本地改取本地');
  assert.equal(core.mergeNote(base, null, base), null, '本地删除 + 远端未改 → 删除传播');
  assert.equal(core.mergeNote(base, base, null), null, '远端删除 + 本地未改 → 删除传播');
  assert.equal(core.mergeNote(base, null, remoteNew).content, 'v3', '本地删除但远端改过 → 保留远端改动');
  assert.equal(core.mergeNote(null, localNew, remoteNew).content, 'v2', '首次同步本地优先');
  assert.equal(core.mergeNote(null, null, null), null);
});

test('界面设置：普通键三路合并，映射表按条目合并', () => {
  const base = { searchEngine: 'bing', zoomLevels: { 'a.com': 110 }, fitWidthDocs: {} };
  const local = { searchEngine: 'google', zoomLevels: { 'a.com': 110, 'b.com': 125 }, fitWidthDocs: { 'doc1': true },
    docDarkDocs: { 'old-doc': true }, theme: 'dark' };
  const remote = { searchEngine: 'bing', zoomLevels: { 'a.com': 110, 'c.com': 90 }, fitWidthDocs: {} };
  const m = core.mergeUiSettings(base, local, remote);
  assert.equal(m.searchEngine, 'google');
  assert.deepEqual(m.zoomLevels, { 'a.com': 110, 'b.com': 125, 'c.com': 90 });
  assert.deepEqual(m.fitWidthDocs, { 'doc1': true });
  // 旧版本遗留字段（PDF 按文档夜间记忆、外观主题均已移除）：合并不再传播，直接丢弃
  assert.equal('docDarkDocs' in m, false);
  assert.equal('theme' in m, false);
  assert.equal(core.mergeUiSettings(null, null, null), null);
  assert.equal(core.mergeUiSettings(null, { searchEngine: 'baidu' }, null).searchEngine, 'baidu');
});

test('知识库 meta：条目级三路合并', () => {
  const base = { version: 1, entries: { k1: { tags: ['a'], note: '' }, k2: { tags: [], note: '旧' } } };
  const local = { version: 1, entries: { k1: { tags: ['a', 'b'], note: '' }, k2: { tags: [], note: '旧' } } };
  const remote = { version: 1, entries: { k1: { tags: ['a'], note: '' }, k2: { tags: [], note: '远端改' } } };
  const m = core.mergeKbMeta(base, local, remote);
  assert.deepEqual(m.entries.k1.tags, ['a', 'b']);
  assert.equal(m.entries.k2.note, '远端改');
  assert.equal(core.mergeKbMeta(null, null, null), null);
});

test('文字收藏文件集合：三路存在性决策', () => {
  const plan = core.planFileSet(['both.json', 'delLocal.json', 'delRemote.json', 'baseOnly.json'],
    ['both.json', 'delLocal.json', 'newLocal.json'],
    ['both.json', 'delRemote.json', 'newRemote.json']);
  assert.deepEqual(plan.both.sort(), ['both.json']);
  assert.deepEqual(plan.deleteLocal, ['delLocal.json']);
  assert.deepEqual(plan.deleteRemote, ['delRemote.json']);
  assert.deepEqual(plan.upload, ['newLocal.json']);
  assert.deepEqual(plan.download, ['newRemote.json']);
  // baseOnly 两端都没了 → 不出现在任何列表
});

test('文件名校验与 PROPFIND 解析', () => {
  assert.equal(core.isSafeSyncName('20261224-101010-0-标题.json'), true);
  assert.equal(core.isSafeSyncName('../evil.json'), false);
  assert.equal(core.isSafeSyncName('a/b.json'), false);
  assert.equal(core.isSafeSyncName('a\\b.json'), false);
  assert.equal(core.isSafeSyncName('.hidden.json'), false);
  assert.equal(core.isSafeSyncName('note.txt'), false);
  const xml = '<d:multistatus xmlns:d="DAV:">' +
    '<d:response><d:href>/dav/MiniBrowser/clips/</d:href></d:response>' +
    '<d:response><d:href>/dav/MiniBrowser/clips/20261224-101010-0-%E6%A0%87%E9%A2%98.json</d:href></d:response>' +
    '<d:response><d:href>/dav/MiniBrowser/clips/bad%2Fname.json</d:href></d:response>' +
    '</d:multistatus>';
  assert.deepEqual(core.parsePropfindNames(xml), ['20261224-101010-0-标题.json']);
  assert.equal(core.normalizeBaseUrl('https://dav.jianguoyun.com/dav/MiniBrowser/').url, 'https://dav.jianguoyun.com/dav/MiniBrowser');
  assert.equal(core.normalizeBaseUrl('ftp://x').ok, false);
  assert.equal(core.normalizeBaseUrl('').ok, false);
});

// ================= 二、假 WebDAV 服务器 =================

function startFakeWebdav(authUser, authPass, opts) {
  const option = opts || {};
  const dirs = new Set(['/dav']);
  if (option.baseExists) dirs.add('/dav/MiniBrowser');
  const files = new Map(); // path -> { buf, etag }
  let seq = 0;
  const authHeader = 'Basic ' + Buffer.from(authUser + ':' + authPass, 'utf8').toString('base64');
  const PREFIX = '/dav/MiniBrowser';

  function norm(p) {
    const s = decodeURIComponent(p);
    return s.length > 1 ? s.replace(/\/+$/, '') : s;
  }
  function xmlEsc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== authHeader) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="dav"' });
      res.end('unauthorized');
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const urlPath = norm(req.url.split('?')[0]);
      const method = req.method;

      if (method === 'MKCOL') {
        if (option.mkcolForbidden) { res.writeHead(403); res.end(); return; }
        if (dirs.has(urlPath)) { res.writeHead(option.mkcolExistingStatus || 405); res.end(); return; }
        const parent = urlPath.slice(0, urlPath.lastIndexOf('/')) || '/';
        if (!dirs.has(parent)) { res.writeHead(409); res.end(); return; }
        dirs.add(urlPath);
        res.writeHead(201);
        res.end();
        return;
      }

      if (method === 'PROPFIND') {
        if (option.propfindForbidden) { res.writeHead(403); res.end(); return; }
        if (!dirs.has(urlPath)) { res.writeHead(404); res.end(); return; }
        const entries = ['<d:response><d:href>' + xmlEsc(encodeURI(urlPath) + '/') + '</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'];
        for (const [fp, f] of files) {
          const dir = fp.slice(0, fp.lastIndexOf('/'));
          if (dir !== urlPath) continue;
          const name = fp.slice(fp.lastIndexOf('/') + 1);
          const href = encodeURI(urlPath + '/' + name);
          entries.push('<d:response><d:href>' + xmlEsc(href) + '</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>' + xmlEsc(f.etag) + '</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>');
        }
        const xml = '<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">' + entries.join('') + '</d:multistatus>';
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }

      if (method === 'GET') {
        const f = files.get(urlPath);
        if (!f) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ETag: f.etag, 'Content-Length': f.buf.length });
        res.end(f.buf);
        return;
      }

      if (method === 'PUT') {
        const dir = urlPath.slice(0, urlPath.lastIndexOf('/'));
        if (!dirs.has(dir)) { res.writeHead(409); res.end(); return; }
        const cur = files.get(urlPath);
        if (req.headers['if-match'] !== undefined) {
          if (!cur || req.headers['if-match'] !== cur.etag) { res.writeHead(412); res.end(); return; }
        }
        if (req.headers['if-none-match'] === '*' && cur) { res.writeHead(412); res.end(); return; }
        seq += 1;
        const etag = '"v' + seq + '"';
        files.set(urlPath, { buf: Buffer.from(body), etag });
        res.writeHead(cur ? 200 : 201, { ETag: etag });
        res.end();
        return;
      }

      if (method === 'DELETE') {
        if (!files.has(urlPath)) { res.writeHead(404); res.end(); return; }
        files.delete(urlPath);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        files,
        dirs,
        baseUrl: 'http://127.0.0.1:' + port + PREFIX,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

// ================= 三、WebDAV 客户端 =================

test('客户端：MKCOL / PUT / GET / If-Match 412 / list / DELETE / 认证失败', async () => {
  const dav = await startFakeWebdav('alice', 'secret');
  try {
    const c = core.createWebdavClient({ baseUrl: dav.baseUrl, username: 'alice', password: 'secret' });
    assert.equal((await c.mkcol('')).ok, true);
    assert.equal((await c.mkcol('clips')).ok, true);
    assert.equal((await c.mkcol('clips')).ok, true); // 已存在 405 也视为成功
    assert.equal((await c.get('clips/x.json')).exists, false);
    const put1 = await c.put('clips/x.json', Buffer.from('{"a":1}'));
    assert.equal(put1.ok, true);
    const got = await c.get('clips/x.json');
    assert.equal(got.exists, true);
    assert.equal(got.body.toString('utf8'), '{"a":1}');
    // 带 ETag 的 If-Match 成功
    assert.equal((await c.put('clips/x.json', '{"a":2}', { ifMatch: got.etag })).ok, true);
    // 过期 ETag → 412 conflict
    const stale = await c.put('clips/x.json', '{"a":3}', { ifMatch: got.etag });
    assert.equal(stale.ok, false);
    assert.equal(stale.conflict, true);
    // 列出
    await c.put('clips/y.json', '{}');
    const listed = await c.list('clips');
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.names.sort(), ['x.json', 'y.json']);
    // 删除
    assert.equal((await c.del('clips/x.json')).ok, true);
    assert.equal((await c.get('clips/x.json')).exists, false);
    assert.equal((await c.del('clips/x.json')).ok, true); // 404 幂等
    // 认证失败
    const bad = core.createWebdavClient({ baseUrl: dav.baseUrl, username: 'alice', password: 'wrong' });
    const failed = await bad.get('clips/y.json');
    assert.equal(failed.ok, false);
    assert.match(failed.error, /认证失败/);
  } finally {
    await dav.close();
  }
});

// ================= 四、端到端：两个模拟设备 =================

function makeDevice(label) {
  const dir = path.join(ROOT, label);
  const dev = {
    label,
    root: dir,
    user: path.join(dir, 'userData'),
    clips: path.join(dir, 'TextClips'),
    annotations: path.join(dir, 'Annotations'),
    progress: path.join(dir, 'ReadingProgress'),
    wordbook: path.join(dir, 'WordBook'),
    kb: path.join(dir, 'KnowledgeBase'),
    stateFile: path.join(dir, 'webdav-sync-state.json')
  };
  for (const d of [dev.user, dev.clips, dev.annotations, dev.progress, dev.wordbook, dev.kb]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return dev;
}

function useDevice(dev) {
  process.env.MB_USER_STORE_DIR = dev.user;
  process.env.MB_TEXT_CLIPS_DIR = dev.clips;
  process.env.MB_ANNOTATIONS_DIR = dev.annotations;
  process.env.MB_READING_PROGRESS_DIR = dev.progress;
  process.env.MB_WORDBOOK_DIR = dev.wordbook;
  process.env.MB_KB_DIR = dev.kb;
  process.env.MB_SYNC_STATE_FILE = dev.stateFile;
}

test('端到端：A 上传 → B 拉取 → B 修改/删除 → A 收敛', async () => {
  const dav = await startFakeWebdav('alice', 'secret');
  const A = makeDevice('devA');
  const B = makeDevice('devB');
  const US = require('./user-store.js');
  let SYNC = null;
  try {
    SYNC = require('./webdav-sync.js');
    const config = { url: dav.baseUrl, username: 'alice', password: 'secret' };
    const run = (dev) => {
      useDevice(dev);
      return SYNC.runSync({ config, transport: core.nodeTransport });
    };

    // ---- 设备 A 准备数据 ----
    useDevice(A);
    US.writeStore('bookmarks', {
      type: 'folder', title: '', children: [
        { type: 'bookmark', title: 'A站', url: 'https://a.example/' },
        { type: 'folder', title: '工作', children: [{ type: 'bookmark', title: 'W', url: 'https://w.example/' }] }
      ]
    });
    US.writeStore('history', [
      { url: 'https://a.example/', title: 'A站', time: 1000 },
      { url: 'https://w.example/', title: 'W', time: 900 }
    ]);
    US.writeStore('uiSettings', { searchEngine: 'google', homeUrl: 'https://a.example/', zoomLevels: { 'a.example': 110 } });
    fs.writeFileSync(path.join(A.wordbook, 'wordbook.json'), JSON.stringify({
      type: 'wordbook', schemaVersion: 1,
      items: [{ id: 'w1', word: 'apple', translation: '苹果', updatedAt: '2026-01-01T00:00:00.000Z' }]
    }));
    fs.writeFileSync(path.join(A.kb, 'meta.json'), JSON.stringify({
      version: 1, entries: { 'clip:c1.json': { tags: ['英语'], note: '复习' } }
    }));
    const clipName = '20261224-100000-0-标题.json';
    fs.writeFileSync(path.join(A.clips, clipName), JSON.stringify({ type: 'text-clip', schemaVersion: 1, text: '收藏正文', title: '标题', savedAt: '2026-12-24T10:00:00.000Z' }));
    const hash = 'a'.repeat(24) + '.json';
    fs.writeFileSync(path.join(A.annotations, hash), JSON.stringify({
      type: 'annotations-doc', schemaVersion: 1, docKey: 'file:///doc.pdf', title: '文档',
      items: [{ id: 'an1', type: 'highlight', text: '重点', updatedAt: '2026-01-01T00:00:00.000Z' }]
    }));
    const phash = 'b'.repeat(24) + '.json';
    fs.writeFileSync(path.join(A.progress, phash), JSON.stringify({
      type: 'reading-progress-doc', docKey: 'file:///doc.pdf', title: '文档', mode: 'page', page: 5,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }));

    // ---- A 同步 ----
    let r = await run(A);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(dav.files.has('/dav/MiniBrowser/bookmarks.json'), true);
    assert.equal(dav.files.has('/dav/MiniBrowser/clips/' + clipName), true);
    assert.equal(dav.files.has('/dav/MiniBrowser/annotations/' + hash), true);
    assert.equal(dav.files.has('/dav/MiniBrowser/progress/' + phash), true);
    assert.equal(dav.files.has('/dav/MiniBrowser/wordbook.json'), true);
    assert.equal(dav.files.has('/dav/MiniBrowser/kb-meta.json'), true);
    // 再次同步应无变化
    r = await run(A);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.changed.length, 0);

    // ---- B 首次同步：拉取全部 ----
    r = await run(B);
    assert.equal(r.ok, true, JSON.stringify(r));
    useDevice(B);
    const bBookmarks = US.readStore('bookmarks').data;
    const bUrls = core.flattenBookmarks(bBookmarks).filter((x) => x.kind === 'bookmark').map((x) => x.data.url).sort();
    assert.deepEqual(bUrls, ['https://a.example/', 'https://w.example/']);
    assert.equal(US.readStore('uiSettings').data.searchEngine, 'google');
    assert.equal(US.readStore('history').data.length, 2);
    assert.equal(fs.existsSync(path.join(B.clips, clipName)), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(B.annotations, hash), 'utf8')).items.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(B.progress, phash), 'utf8')).page, 5);
    assert.equal(JSON.parse(fs.readFileSync(path.join(B.wordbook, 'wordbook.json'), 'utf8')).items[0].word, 'apple');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(B.kb, 'meta.json'), 'utf8')).entries['clip:c1.json'].tags, ['英语']);

    // ---- B 修改：删掉 A站、加 B站；改搜索引擎；加单词；写第二条标注；改进度；删掉收藏 ----
    US.writeStore('bookmarks', {
      type: 'folder', title: '', children: [
        { type: 'bookmark', title: 'B站', url: 'https://b.example/' },
        { type: 'folder', title: '工作', children: [{ type: 'bookmark', title: 'W', url: 'https://w.example/' }] }
      ]
    });
    US.writeStore('uiSettings', { searchEngine: 'baidu', homeUrl: 'https://a.example/', zoomLevels: { 'a.example': 110, 'b.example': 125 } });
    fs.writeFileSync(path.join(B.wordbook, 'wordbook.json'), JSON.stringify({
      type: 'wordbook', schemaVersion: 1,
      items: [
        { id: 'w1', word: 'apple', translation: '苹果', updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'w2', word: 'banana', translation: '香蕉', updatedAt: '2026-01-02T00:00:00.000Z' }
      ]
    }));
    fs.writeFileSync(path.join(B.annotations, hash), JSON.stringify({
      type: 'annotations-doc', schemaVersion: 1, docKey: 'file:///doc.pdf', title: '文档',
      items: [
        { id: 'an1', type: 'highlight', text: '重点', updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'an2', type: 'comment', note: '新批注', updatedAt: '2026-01-02T00:00:00.000Z' }
      ]
    }));
    fs.writeFileSync(path.join(B.progress, phash), JSON.stringify({
      type: 'reading-progress-doc', docKey: 'file:///doc.pdf', title: '文档', mode: 'page', page: 12,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z'
    }));
    fs.unlinkSync(path.join(B.clips, clipName)); // 删除收藏

    r = await run(B);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(dav.files.has('/dav/MiniBrowser/clips/' + clipName), false);

    // ---- A 再次同步：应收敛到 B 的修改（删除传播 + 增量合并） ----
    r = await run(A);
    assert.equal(r.ok, true, JSON.stringify(r));
    useDevice(A);
    const aUrls = core.flattenBookmarks(US.readStore('bookmarks').data).filter((x) => x.kind === 'bookmark').map((x) => x.data.url).sort();
    assert.deepEqual(aUrls, ['https://b.example/', 'https://w.example/']);
    assert.equal(US.readStore('uiSettings').data.searchEngine, 'baidu');
    assert.equal(US.readStore('uiSettings').data.zoomLevels['b.example'], 125);
    assert.equal(fs.existsSync(path.join(A.clips, clipName)), false);
    const aAnnoItems = JSON.parse(fs.readFileSync(path.join(A.annotations, hash), 'utf8')).items;
    assert.deepEqual(aAnnoItems.map((x) => x.id).sort(), ['an1', 'an2']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(A.progress, phash), 'utf8')).page, 12);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(A.wordbook, 'wordbook.json'), 'utf8')).items.map((x) => x.id).sort(), ['w1', 'w2']);

    // ---- 两端同时改不同键的界面设置：合并而非覆盖 ----
    useDevice(A);
    US.writeStore('uiSettings', { searchEngine: 'google', homeUrl: 'https://a.example/', zoomLevels: { 'a.example': 110, 'b.example': 125 } });
    useDevice(B);
    US.writeStore('uiSettings', { searchEngine: 'bing', homeUrl: 'https://b-home.example/', zoomLevels: { 'a.example': 110, 'b.example': 125 } });
    r = await run(A);
    assert.equal(r.ok, true, JSON.stringify(r));
    r = await run(B);
    assert.equal(r.ok, true, JSON.stringify(r));
    r = await run(A);
    assert.equal(r.ok, true, JSON.stringify(r));
    useDevice(A);
    const mergedUi = US.readStore('uiSettings').data;
    assert.equal(mergedUi.homeUrl, 'https://b-home.example/');
    // searchEngine 两端都改过且值不同 → 本地优先，但最终两端应一致
    useDevice(B);
    assert.equal(US.readStore('uiSettings').data.searchEngine, mergedUi.searchEngine);

    // ---- 错误密码：整体失败且不破坏本地 ----
    const wrong = await SYNC.runSync({ config: { url: dav.baseUrl, username: 'alice', password: 'nope' }, transport: core.nodeTransport });
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /认证失败/);
  } finally {
    await dav.close();
  }
});

// ================= 五、坚果云等服务的目录兼容 =================

test('兼容：基础目录已存在 + 对已存在目录 MKCOL 返回 403（坚果云行为）仍能同步', async () => {
  const dav = await startFakeWebdav('alice', 'secret', { baseExists: true, mkcolExistingStatus: 403 });
  const A = makeDevice('devCompatA');
  const clipName = '20261224-120000-0-兼容.json';
  try {
    const SYNC = require('./webdav-sync.js');
    useDevice(A);
    fs.writeFileSync(path.join(A.clips, clipName), JSON.stringify({ type: 'text-clip', schemaVersion: 1, text: 'x', title: '兼容', savedAt: '2026-12-24T12:00:00.000Z' }));
    const r = await SYNC.runSync({ config: { url: dav.baseUrl, username: 'alice', password: 'secret' }, transport: core.nodeTransport });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(dav.dirs.has('/dav/MiniBrowser/clips'), true);
    assert.equal(dav.files.has('/dav/MiniBrowser/clips/' + clipName), true);
  } finally {
    await dav.close();
  }
});

test('兼容：服务端完全禁止 MKCOL（始终 403）时降级扁平布局并完成双设备同步', async () => {
  const dav = await startFakeWebdav('alice', 'secret', { baseExists: true, mkcolForbidden: true });
  const A = makeDevice('devFlatA');
  const B = makeDevice('devFlatB');
  const clipName = '20261224-120100-0-扁平.json';
  const hash = 'c'.repeat(24) + '.json';
  const phash = 'd'.repeat(24) + '.json';
  try {
    const SYNC = require('./webdav-sync.js');
    const config = { url: dav.baseUrl, username: 'alice', password: 'secret' };
    const run = (dev) => {
      useDevice(dev);
      return SYNC.runSync({ config, transport: core.nodeTransport });
    };

    useDevice(A);
    fs.writeFileSync(path.join(A.clips, clipName), JSON.stringify({ type: 'text-clip', schemaVersion: 1, text: '扁平布局', title: '扁平', savedAt: '2026-12-24T12:01:00.000Z' }));
    fs.writeFileSync(path.join(A.annotations, hash), JSON.stringify({
      type: 'annotations-doc', schemaVersion: 1, docKey: 'file:///flat.pdf', title: '扁平',
      items: [{ id: 'f1', type: 'highlight', text: '重点', updatedAt: '2026-01-01T00:00:00.000Z' }]
    }));
    fs.writeFileSync(path.join(A.progress, phash), JSON.stringify({
      type: 'reading-progress-doc', docKey: 'file:///flat.pdf', title: '扁平', mode: 'page', page: 8,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }));

    let r = await run(A);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(dav.files.has('/dav/MiniBrowser/clips~' + clipName), true);
    assert.equal(dav.files.has('/dav/MiniBrowser/annotations~' + hash), true);
    assert.equal(dav.files.has('/dav/MiniBrowser/progress~' + phash), true);
    assert.equal(dav.dirs.has('/dav/MiniBrowser/clips'), false);
    const st = JSON.parse(fs.readFileSync(A.stateFile, 'utf8'));
    assert.equal(st.layout, 'flat');

    r = await run(A);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.changed.length, 0);

    r = await run(B);
    assert.equal(r.ok, true, JSON.stringify(r));
    useDevice(B);
    assert.equal(fs.existsSync(path.join(B.clips, clipName)), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(B.annotations, hash), 'utf8')).items.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(B.progress, phash), 'utf8')).page, 8);
  } finally {
    await dav.close();
  }
});

test('兼容：基础目录不可访问（403）时报错包含坚果云二次验证指引且不写入任何文件', async () => {
  const dav = await startFakeWebdav('alice', 'secret', { propfindForbidden: true, mkcolForbidden: true });
  const A = makeDevice('devForbidden');
  try {
    const SYNC = require('./webdav-sync.js');
    useDevice(A);
    const r = await SYNC.runSync({ config: { url: dav.baseUrl, username: 'alice', password: 'secret' }, transport: core.nodeTransport });
    assert.equal(r.ok, false);
    assert.match(String(r.error), /HTTP 403/);
    assert.match(String(r.error), /微信二次验证/);
    assert.equal(dav.files.size, 0);
  } finally {
    await dav.close();
  }
});

test('兼容：同步目录不存在且禁止自动创建时报错引导先建文件夹', async () => {
  const dav = await startFakeWebdav('alice', 'secret', { mkcolForbidden: true });
  const A = makeDevice('devNoBase');
  try {
    const SYNC = require('./webdav-sync.js');
    useDevice(A);
    const r = await SYNC.runSync({ config: { url: dav.baseUrl, username: 'alice', password: 'secret' }, transport: core.nodeTransport });
    assert.equal(r.ok, false);
    assert.match(String(r.error), /先在坚果云等云端的网页端手动创建/);
    assert.equal(dav.files.size, 0);
  } finally {
    await dav.close();
  }
});

// ================= 执行 =================

(async () => {
  console.log('webdav-sync 单元测试 + 双设备端到端');
  for (const t of pending) {
    try {
      await t.fn();
      passed += 1;
      console.log('  ok - ' + t.name);
    } catch (e) {
      console.error('  FAIL - ' + t.name + ': ' + (e && e.stack || e));
      process.exitCode = 1;
    }
  }
  if (process.exitCode) console.error('有失败项');
  else console.log('全部通过：' + passed + ' 项');
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) {}
})();
