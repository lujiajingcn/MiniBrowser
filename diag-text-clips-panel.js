'use strict';
/**
 * 端到端诊断：文字收藏面板（Electron）。
 *
 * 加载真实 index.html + preload.js，用临时 TextClips 目录放样本，
 * 验证：面板打开 → 列表渲染 → 点击查看正文 → 详情按钮状态 → 删除（回收站）。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron.exe diag-text-clips-panel.js
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DIR = path.join(os.tmpdir(), 'mb-tc-panel-' + process.pid);
const UD = path.join(os.tmpdir(), 'mb-tc-panel-ud-' + process.pid);
process.env.MB_TEXT_CLIPS_DIR = DIR;
app.setPath('userData', UD);
const OUT = path.join(UD, 'result.json');

function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 120000);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  require('./text-clips').setupTextClips();

  const sampleText = '第一行正文\n第二行正文，包含中文与空格。\n第三行';
  const full = path.join(DIR, '20261204-000000-0-测试来源.json');
  fs.writeFileSync(full, JSON.stringify({
    type: 'text-clip',
    text: sampleText,
    url: 'https://example.com/article',
    title: '测试来源',
    savedAt: '2026-12-04T00:00:00.000Z'
  }, null, 2), 'utf8');
  const shortPath = path.join(DIR, '20261203-000000-0-短收藏.json');
  fs.writeFileSync(shortPath, JSON.stringify({
    type: 'text-clip', text: '短文本', url: '', title: '短收藏', savedAt: '2026-12-03T00:00:00.000Z'
  }), 'utf8');

  const win = new BrowserWindow({
    width: 1100, height: 760, show: true,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.webContents.loadURL('file:///' + path.join(__dirname, 'index.html').replace(/\\/g, '/'));
  await wait(1800);

  const out = { fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);

  // 打开面板并等扫描完成
  await js("document.getElementById('text-clips').click(); true");
  await wait(1500);
  const listed = await js(`(function(){
    const panel = document.getElementById('text-clips-panel');
    const items = document.querySelectorAll('#text-clips-list li.saved-page-item');
    return {
      visible: !panel.classList.contains('hidden'),
      dir: document.getElementById('text-clips-dirpath').textContent,
      count: items.length,
      detailHidden: document.getElementById('text-clips-detail').classList.contains('hidden')
    };
  })()`);
  out.listed = listed;
  if (!listed.visible) out.fails.push('面板未显示');
  if (listed.count !== 2) out.fails.push('列表项数量应为 2，实际 ' + listed.count);
  if (!listed.detailHidden) out.fails.push('初始应显示列表而非详情');
  if (!listed.dir || listed.dir.indexOf('mb-tc-panel-') < 0) out.fails.push('目录路径不正确');

  // 点击第一条 → 详情视图
  const detail = await js(`(async function(){
    window.confirm = () => true;
    const items = Array.from(document.querySelectorAll('#text-clips-list li.saved-page-item'));
    const li = items.find((x) => x.textContent.indexOf('测试来源') >= 0);
    if (!li) return { error: '没有找到测试来源条目' };
    li.click();
    await new Promise(r => setTimeout(r, 800));
    return {
      listHidden: document.getElementById('text-clips-list').classList.contains('hidden'),
      detailVisible: !document.getElementById('text-clips-detail').classList.contains('hidden'),
      title: document.getElementById('text-clips-detail-title').textContent,
      text: document.getElementById('text-clips-detail-body').textContent,
      sourceDisabled: document.getElementById('text-clips-open-source').disabled,
      sourceTitle: document.getElementById('text-clips-open-source').title,
      listDisplay: getComputedStyle(document.getElementById('text-clips-list')).display,
      detailDisplay: getComputedStyle(document.getElementById('text-clips-detail')).display
    };
  })()`);
  out.detail = detail;
  if (detail.error) out.fails.push(detail.error);
  if (!detail.listHidden) out.fails.push('详情模式下列表未收起');
  if (!detail.detailVisible) out.fails.push('详情未显示');
  if (detail.title !== '测试来源') out.fails.push('详情标题不正确');
  if (detail.text !== sampleText) out.fails.push('详情正文与保存内容不一致');
  if (detail.sourceDisabled !== false) out.fails.push('有来源 URL 时按钮不应禁用');
  if (detail.listDisplay !== 'none') out.fails.push('详情模式下列表 CSS 未隐藏');
  if (detail.detailDisplay === 'none') out.fails.push('详情视图 CSS 未显示');

  // 详情截图，供人工检查排版
  try {
    const png = await win.webContents.capturePage();
    const shot = path.join(UD, 'detail.png');
    fs.writeFileSync(shot, png.toPNG());
    out.shot = shot;
  } catch (e) {
    out.shotError = String(e && e.message || e);
  }

  // 删除当前收藏
  await js("document.getElementById('text-clips-delete').click(); true");
  await wait(1500);
  out.afterDelete = {
    fileGone: !fs.existsSync(full),
    otherStillThere: fs.existsSync(shortPath),
    listVisible: await js("!document.getElementById('text-clips-list').classList.contains('hidden')"),
    count: await js("document.querySelectorAll('#text-clips-list li.saved-page-item').length")
  };
  if (!out.afterDelete.fileGone) out.fails.push('删除后文件仍存在');
  if (!out.afterDelete.otherStillThere) out.fails.push('误删了其它收藏');
  if (!out.afterDelete.listVisible) out.fails.push('删除后未回到列表');
  if (out.afterDelete.count !== 1) out.fails.push('删除后列表应剩 1 项');

  finish(out);
}

app.whenReady().then(main).catch((e) => finish({ error: String(e && e.stack || e), fails: ['fatal'] }));
