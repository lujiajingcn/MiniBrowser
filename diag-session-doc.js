'use strict';

/**
 * 会话-文档绑定端到端诊断（Electron 主进程，无需窗口、无需模型）。
 *
 * 用独立会话目录验证：
 *  1. docKeyOfUrl：去 hash/query 得到稳定键
 *  2. sessionForDoc：同文档复用会话、不同文档隔离、老会话不被接管
 *  3. sessionForDocApi：幂等预取（切标签时调用不重复建会话）
 *  4. listSessions：返回项带 docKey/docTitle 归属
 *  5. 新建会话落盘可被 loadSession 读回
 *
 * 运行：electron --no-sandbox diag-session-doc.js
 * 结果：%TEMP%/mb-session-doc-diag/result.json
 */
const { app } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-session-doc-diag');
const SESSIONS_DIR = path.join(OUT_DIR, 'sessions');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');

process.env.MB_SESSIONS_DIR = SESSIONS_DIR;
process.env.MB_DOC_LIBRARY_DIR = path.join(OUT_DIR, 'doclibrary');

// 清空隔离目录，保证幂等
try { fs.rmSync(SESSIONS_DIR, { recursive: true, force: true }); } catch (_) {}

const A = require('./agent-core.js');

const result = {
  at: new Date().toISOString(),
  docKey: {},
  binding: {},
  list: [],
  errors: [],
  pass: false
};

function check(cond, msg) {
  if (!cond) result.errors.push(msg);
}

function run() {
  // 1. docKey 归一化
  const k1 = A.docKeyOfUrl('file:///D:/books/C++Primer.pdf#page=7');
  const k2 = A.docKeyOfUrl('file:///D:/books/C++Primer.pdf?page=3&x=1');
  const k3 = A.docKeyOfUrl('file:///D:/books/Other.pdf');
  result.docKey = { k1, k2, k3 };
  check(k1 === k2, 'docKey 应忽略 hash/query');
  check(k1 !== k3, '不同文档 docKey 应不同');

  // 2. 同一文档：第一次新建，第二次复用
  const p1 = A.sessionForDocApi({ url: 'file:///D:/books/C++Primer.pdf#page=1', docTitle: 'C++ Primer' });
  check(p1.ok && p1.created === true, '首次应为新建');
  const p2 = A.sessionForDocApi({ url: 'file:///D:/books/C++Primer.pdf#page=99', docTitle: 'C++ Primer' });
  check(p2.ok && p2.created === false, '同文档再次应复用');
  check(p2.sessionId === p1.sessionId, '复用应返回同一 sessionId');

  // 3. 不同文档：隔离
  const p3 = A.sessionForDocApi({ url: 'file:///D:/books/Other.pdf', docTitle: 'Other Book' });
  check(p3.ok && p3.created === true, '不同文档应新建');
  check(p3.sessionId !== p1.sessionId, '不同文档 sessionId 应不同');

  // 4. 老会话（无 docKey）不被自动接管
  const legacy = A.createSession(); // 无 docKey → 全局会话
  legacy.title = '全局旧对话';
  A.saveSession(legacy, { touch: false });
  const p4 = A.sessionForDoc(legacy.id, k1, 'C++ Primer');
  check(p4.session.id !== legacy.id, '传全局老会话 id + 文档上下文应切到文档会话，不接管老会话');
  const p4b = A.sessionForDoc(legacy.id, '', '');
  check(p4b.session.id === legacy.id, '无文档上下文时应沿用候选会话');

  // 5. 首条消息绑定逻辑所依赖的字段：sessionDocKey
  const loaded = A.loadSession(p1.sessionId);
  check(loaded && A.sessionDocKey(loaded) === k1, '落盘会话的 docKey 应可回读');
  check(loaded && loaded.docTitle === 'C++ Primer', 'docTitle 应落盘');

  // 6. listSessions 带归属
  const list = A.listSessions();
  result.list = list.map((s) => ({ id: s.id, title: s.title, docKey: s.docKey, docTitle: s.docTitle, source: s.source }));
  const boundInList = list.find((s) => s.id === p1.sessionId);
  check(!!boundInList && boundInList.docKey === k1, 'listSessions 应带 docKey');
  check(!!boundInList && boundInList.docTitle === 'C++ Primer', 'listSessions 应带 docTitle');
  const legacyInList = list.find((s) => s.id === legacy.id);
  check(!!legacyInList && legacyInList.docKey === '', '老会话 docKey 应为空（全局）');

  // 7. 文档库副本（?mbKey=原 docKey）：新口径统一 + 旧会话归一化
  const libDir = path.join(OUT_DIR, 'doclibrary');
  const libId = 'b'.repeat(32);
  const copyDir = path.join(libDir, 'docs', libId);
  fs.mkdirSync(copyDir, { recursive: true });
  const copyPath = path.join(copyDir, 'C++Primer.pdf');
  fs.writeFileSync(copyPath, 'dummy');
  fs.writeFileSync(path.join(libDir, 'index.json'), JSON.stringify({
    version: 1,
    docs: [{
      id: libId, name: 'C++Primer.pdf', ext: 'pdf', kind: 'pdf', size: 5, sha256: 'x',
      originalPath: 'D:\\books\\C++Primer.pdf', docKey: k1,
      storedRel: path.join('docs', libId, 'C++Primer.pdf'), createdAt: '', lastOpenedAt: ''
    }]
  }, null, 2));
  const copyUrl = require('node:url').pathToFileURL(copyPath).href;
  const libViewerUrl = 'mb-view://pdf/' + encodeURIComponent(copyPath) + '?mbKey=' + encodeURIComponent(k1);
  const k4 = A.docKeyOfUrl(libViewerUrl);
  check(k4 === k1, '文档库副本 URL 的 docKey 应为原文档 docKey，实际 ' + k4);
  // 旧口径会话：docKey 误存为副本 file URL → 读取时归一化回原 docKey，且能被接上
  const oldLib = A.createSession({ docKey: copyUrl, docTitle: 'C++ Primer' });
  oldLib.updatedAt = Date.now() + 60000;
  A.saveSession(oldLib, { touch: false });
  const loadedOld = A.loadSession(oldLib.id);
  check(A.sessionDocKey(loadedOld) === k1, '旧会话（docKey=副本路径）应归一化为原 docKey，实际 ' + A.sessionDocKey(loadedOld));
  const pickedOld = A.sessionForDoc(null, k1, 'C++ Primer');
  check(pickedOld.session.id === oldLib.id, 'sessionForDoc 应接上旧口径会话，实际 ' + pickedOld.session.id);

  result.binding = {
    p1: { id: p1.sessionId, created: p1.created, key: p1.docKey },
    p2: { id: p2.sessionId, created: p2.created },
    p3: { id: p3.sessionId, created: p3.created, key: p3.docKey },
    p4Switched: p4.session.id !== legacy.id,
    p4bKept: p4b.session.id === legacy.id,
    libKey: k4,
    oldLibNormalized: A.sessionDocKey(loadedOld) === k1
  };

  result.pass = result.errors.length === 0;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  console.log('DIAG_SESSION_DOC_RESULT=' + JSON.stringify({
    pass: result.pass,
    docKey: result.docKey,
    binding: result.binding,
    listCount: result.list.length,
    errors: result.errors,
    resultFile: RESULT_FILE
  }));
  app.quit();
}

app.whenReady().then(() => {
  try { run(); }
  catch (e) {
    result.errors.push('run 抛异常：' + ((e && e.stack) || String(e)));
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
    console.log('DIAG_SESSION_DOC_RESULT=' + JSON.stringify({ pass: false, errors: result.errors }));
    app.quit();
  }
});
