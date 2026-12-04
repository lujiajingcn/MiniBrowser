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
check('preload 暴露文字收藏面板接口', () => {
  assert.match(preloadSrc, /saveTextClip:/);
  assert.match(preloadSrc, /listTextClips:/);
  assert.match(preloadSrc, /readTextClip:/);
  assert.match(preloadSrc, /revealTextClip:/);
  assert.match(preloadSrc, /deleteTextClip:/);
});
check('renderer 实现文字收藏面板与正文视图', () => {
  assert.match(rendererSrc, /function renderTextClips\(/);
  assert.match(rendererSrc, /function openTextClip\(/);
  assert.match(rendererSrc, /showPanel\(textClipsPanel\)/);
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

    console.log('=== 4. 面板读取链路 ===');
    // 脏文件：损坏 JSON、空文件、非 JSON 都不得出现在列表里
    fs.writeFileSync(path.join(DIR, 'broken.json'), '{not json');
    fs.writeFileSync(path.join(DIR, 'empty.json'), '');
    let lastSaved = null;
    check('扫描只列出有效收藏', () => {
      const r = tc.listTextClips();
      assert.strictEqual(r.ok, true, r.error);
      assert.strictEqual(path.resolve(r.dir), path.resolve(DIR));
      const names = r.files.map((f) => path.basename(f.path));
      assert.ok(names.includes(path.basename(saved.file)));
      assert.ok(!names.includes('broken.json'));
      assert.ok(!names.includes('empty.json'));
      assert.ok(!names.includes('a.txt'));
      assert.ok(r.files[0].preview && r.files[0].preview.length <= 141);
      lastSaved = r.files[0];
    });
    check('按保存时间倒序', () => {
      const r = tc.listTextClips();
      const stamp = (f) => Date.parse(f.savedAt || '') || f.mtime;
      for (let i = 1; i < r.files.length; i++) {
        assert.ok(stamp(r.files[i - 1]) >= stamp(r.files[i]));
      }
    });
    check('按需读取完整正文', () => {
      const r = tc.readTextClip(saved.file);
      assert.strictEqual(r.ok, true, r.error);
      assert.strictEqual(r.text, sample);
      assert.strictEqual(r.url, 'https://weibo.com/u/123');
      assert.strictEqual(r.title, '微博 - 首页');
    });
    check('读取拒绝目录外路径', () => {
      assert.strictEqual(tc.readTextClip('C:/Windows/win.ini').ok, false);
    });
    check('读取拒绝目录本身', () => {
      assert.strictEqual(tc.readTextClip(DIR).ok, false);
    });
    check('读取拒绝损坏 JSON', () => {
      assert.strictEqual(tc.readTextClip(path.join(DIR, 'broken.json')).ok, false);
    });

    console.log('=== 5. 删除（回收站） ===');
    const rejOutside = await tc.deleteTextClip('C:/Windows/win.ini');
    check('删除拒绝目录外路径', () => {
      assert.strictEqual(rejOutside.ok, false);
    });
    const rejNonJson = await tc.deleteTextClip(path.join(DIR, 'a.txt'));
    check('删除拒绝非 JSON', () => {
      assert.strictEqual(rejNonJson.ok, false);
    });
    // check() 是同步的，异步删除单独 await 并断言
    const target = lastSaved && lastSaved.path ? lastSaved.path : saved.file;
    const del = await tc.deleteTextClip(target);
    check('删除成功且原路径消失', () => {
      assert.strictEqual(del.ok, true, del.error);
      assert.strictEqual(fs.existsSync(target), false);
    });
    check('删除后扫描不再列出', () => {
      const names = tc.listTextClips().files.map((f) => f.path);
      assert.ok(!names.includes(target));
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
