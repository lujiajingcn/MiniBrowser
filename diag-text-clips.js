'use strict';
/**
 * 回归诊断：选中文字收藏（JSON 文件）+ 选中/未选中文字右键菜单分流。
 *
 * 用法：
 *   node diag-text-clips.js                  # 主进程逻辑 + 静态检查
 *   electron.exe diag-text-clips.js          # 追加真实 UI/IPC 验证（需 --electron 参数）
 *
 * 纯 Node 部分不需要 Electron：用 MB_TEXT_CLIPS_DIR 指向临时目录，
 * 但 text-clips.js require('electron') —— 纯 Node 下拿到的是路径字符串，
 * 故此处通过子进程在 Electron 环境内完成落盘验证（见 --electron 分支）。
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log('  OK  ' + name);
  } catch (e) {
    results.push({ name, ok: false, error: String(e && e.message || e) });
    console.log('  FAIL ' + name + ': ' + (e && e.message || e));
  }
}

function summary() {
  const failed = results.filter((r) => !r.ok);
  console.log('\n=== 汇总 ===');
  console.log('通过 ' + (results.length - failed.length) + '/' + results.length);
  if (failed.length) {
    failed.forEach((f) => console.error('  X ' + f.name + ': ' + f.error));
    process.exitCode = 1;
  } else {
    console.log('RESULT: ALL PASS');
  }
}

const isElectron = process.argv.includes('--electron');
const R = path.join(__dirname, 'renderer.js');
const W = path.join(__dirname, 'webview-preload.js');
const PRE = path.join(__dirname, 'preload.js');
const MAIN = path.join(__dirname, 'main.js');

console.log('=== 1. 静态接线检查 ===');
const rendererSrc = fs.readFileSync(R, 'utf8');
const preloadSrc = fs.readFileSync(PRE, 'utf8');
const webSrc = fs.readFileSync(W, 'utf8');
const mainSrc = fs.readFileSync(MAIN, 'utf8');

check('renderer 有选中文字专用菜单函数', () => {
  assert.match(rendererSrc, /function showSelectionContextMenu\(/);
});
check('选中文字时分流到新菜单', () => {
  const i = rendererSrc.indexOf("e.channel === 'mb-context-menu'");
  const seg = rendererSrc.slice(i, i + 900);
  assert.match(seg, /payload\.selection/);
  assert.match(seg, /showSelectionContextMenu\(x, y, payload\)/);
});
check('无选中时仍走链接/通用菜单', () => {
  const i = rendererSrc.indexOf("e.channel === 'mb-context-menu'");
  const seg = rendererSrc.slice(i, i + 900);
  assert.match(seg, /showContextMenu\(x, y, link\.url\)/);
  assert.match(seg, /showPageContextMenu\(x, y\)/);
});
check('新菜单首项是收藏并写 JSON', () => {
  const i = rendererSrc.indexOf('function showSelectionContextMenu');
  const seg = rendererSrc.slice(i, i + 2600);
  assert.match(seg, /收藏/);
  assert.match(seg, /saveTextClip\(\{ text, url, title \}\)/);
});
check('webview 转发完整选中文字与来源', () => {
  assert.match(webSrc, /sel\.toString\(\)\.slice\(0, 200000\)/);
  assert.match(webSrc, /pageUrl:/);
  assert.match(webSrc, /pageTitle:/);
});
check('preload 暴露 saveTextClip / revealTextClip', () => {
  assert.match(preloadSrc, /saveTextClip:/);
  assert.match(preloadSrc, /revealTextClip:/);
});
check('main.js 注册 setupTextClips', () => {
  assert.match(mainSrc, /setupTextClips\(\)/);
});

if (!isElectron) {
  console.log('\n（跳过 Electron 落盘验证；加 --electron 参数运行完整验证）');
  summary();
} else {
  const { app } = require('electron');
  const DIR = path.join(require('node:os').tmpdir(), 'mb-text-clips-diag-' + process.pid);
  process.env.MB_TEXT_CLIPS_DIR = DIR;
  app.setPath('userData', path.join(require('node:os').tmpdir(), 'mb-text-clips-ud-' + process.pid));

  const tc = require('./text-clips');

  app.whenReady().then(async () => {
    console.log('=== 2. 真实 JSON 落盘 ===');
    const sample = 'Cursor 被 SpaceX 收购后，昨天正式改名 Grok Build。\n从商业角度看当然无可厚非，不过——';
    const saved = tc.saveTextClip({
      text: sample,
      url: 'https://weibo.com/u/123',
      title: '微博 - 首页'
    });
    check('保存成功', () => {
      assert.strictEqual(saved.ok, true, saved.error);
      assert.ok(fs.existsSync(saved.file));
    });
    check('落在 TextClips 覆盖目录', () => {
      assert.strictEqual(path.dirname(saved.file), path.resolve(DIR));
    });
    check('JSON 内容正确', () => {
      const obj = JSON.parse(fs.readFileSync(saved.file, 'utf8'));
      assert.strictEqual(obj.type, 'text-clip');
      assert.strictEqual(obj.text, sample);
      assert.strictEqual(obj.url, 'https://weibo.com/u/123');
      assert.strictEqual(obj.title, '微博 - 首页');
      assert.ok(obj.savedAt && !isNaN(Date.parse(obj.savedAt)));
    });
    check('文件名含净化后的标题片段', () => {
      assert.match(path.basename(saved.file), /\.json$/);
      assert.ok(path.basename(saved.file).includes('微博'));
    });

    console.log('=== 3. 边界与安全 ===');
    check('空文字拒绝', () => {
      const r = tc.saveTextClip({ text: '   ' });
      assert.strictEqual(r.ok, false);
    });
    check('超长文字拒绝', () => {
      const r = tc.saveTextClip({ text: 'x'.repeat(tc.MAX_TEXT_LEN + 1) });
      assert.strictEqual(r.ok, false);
    });
    check('文件名净化：非法字符被清除', () => {
      const s = tc.safeFilePart('a/b:c*d?e"f<g>h|i\r\nj');
      assert.ok(!/[\\/:*?"<>|\r\n]/.test(s));
    });
    check('reveal 拒绝目录外路径', () => {
      const r = tc.revealTextClip('C:/Windows/win.ini');
      assert.strictEqual(r.ok, false);
    });
    check('reveal 拒绝非 JSON', () => {
      const p = path.join(DIR, 'a.txt');
      fs.writeFileSync(p, 'x');
      const r = tc.revealTextClip(p);
      assert.strictEqual(r.ok, false);
    });
    check('同一秒多次保存不覆盖', () => {
      const a = tc.saveTextClip({ text: '第一条', title: 't' });
      const b = tc.saveTextClip({ text: '第二条', title: 't' });
      assert.strictEqual(a.ok, true);
      assert.strictEqual(b.ok, true);
      assert.notStrictEqual(a.file, b.file);
    });

    fs.rmSync(DIR, { recursive: true, force: true });
    summary();
    setTimeout(() => app.exit(process.exitCode || 0), 200);
  }).catch((e) => {
    console.error(e && e.stack);
    process.exitCode = 1;
    setTimeout(() => app.exit(1), 200);
  });
}
