'use strict';

/**
 * 回归测试：完成时不能把成品文件当分段删掉。
 *
 * 【这个 bug 的由来】一次跑到底的下载只有一个分段，而该分段是**直接写在成品路径上**的
 * （runFfmpeg：没有分段时 outPath = rec.savePath，省一次拷贝）。旧实现在 completeDownload
 * 里无脑 clearParts(rec)，于是把刚下好的成品一起删了 —— 任务报 completed，下载目录却空空如也。
 * 实测复现：diag-video-sniff 里 done 事件正常，OUT_DIR 为空。
 *
 * 跑法：node test-video-complete-keep.js
 *
 * 需要 electron 的模块在纯 Node 下 require 会拿到一堆 undefined，所以这里先把
 * require('electron') 的缓存替换成假实现，再 require 生产模块（测的是同一份代码）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---- 用假 electron 顶替真实模块 ----
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: { fromWebContents: () => null },
    session: { defaultSession: {} },
    shell: {},
    ipcMain: { handle() {}, on() {} },
    dialog: {}
  }
};

const { _internals } = require('./video-download');
const { clearParts } = _internals;

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS  ' + name);
  } else {
    fail++;
    console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : ''));
  }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-keep-'));
function touch(name) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, 'x');
  return p;
}
function exists(p) {
  return fs.existsSync(p);
}

console.log('[1] 单段直写成品：完成时必须保留成品');
{
  const savePath = touch('video.mp4');
  const rec = { savePath, parts: [{ path: savePath, trimHead: 0 }] };
  clearParts(rec, savePath); // completeDownload 的调用方式
  ok('成品仍在', exists(savePath));
  ok('分段表已清空', rec.parts.length === 0);
}

console.log('[2] 多段：分段文件全删，成品保留');
{
  const savePath = touch('video2.mp4');
  const p1 = touch('video2.part-1.mp4');
  const p2 = touch('video2.part-2.mp4');
  const rec = { savePath, parts: [{ path: p1, trimHead: 0 }, { path: p2, trimHead: 3 }] };
  clearParts(rec, savePath);
  ok('成品仍在', exists(savePath));
  ok('分段 1 已删', !exists(p1));
  ok('分段 2 已删', !exists(p2));
}

console.log('[3] 不传 keep（取消 / 彻底失败路径）：全部删除');
{
  const savePath = touch('video3.mp4');
  const p1 = touch('video3.part-1.mp4');
  const rec = { savePath, parts: [{ path: savePath, trimHead: 0 }, { path: p1, trimHead: 0 }] };
  clearParts(rec); // 取消时就是要连成品一起清
  ok('成品已删', !exists(savePath));
  ok('分段已删', !exists(p1));
}

console.log('[4] 字符串形式的分段（向后兼容）');
{
  const savePath = touch('video4.mp4');
  const p1 = touch('video4.part-1.mp4');
  const rec = { savePath, parts: [p1] };
  clearParts(rec, savePath);
  ok('成品仍在', exists(savePath));
  ok('字符串分段已删', !exists(p1));
}

console.log('[5] 边界输入不抛错');
{
  let threw = false;
  try {
    clearParts(null, 'x');
    clearParts({}, 'x');
    clearParts({ parts: [] }, 'x');
    clearParts({ parts: [null, { path: '' }] }, 'x');
  } catch (e) {
    threw = true;
  }
  ok('空记录 / 空分段 / 空路径都不抛', !threw);
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch (_) {
  /* ignore */
}

console.log('\n==== RESULT: ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail === 0 ? 0 : 1);
