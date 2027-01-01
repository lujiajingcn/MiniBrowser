'use strict';

/**
 * 浮层面板统一调度（float-panels.js）端到端诊断。
 *
 * 加载真实 index.html + preload.js，验证宿主静态面板与注入面板（知识库/笔记/单词本/功能面板）
 * 在同一份注册表下行为一致：
 *   1. 互斥：注入面板之间、宿主面板与注入面板之间，打开一个会收起其它
 *   2. 外部点击（外壳区域）：关闭当前面板；点面板内部 / 触发按钮不关闭
 *   3. Esc：关闭最近打开的面板（单词本此前没有 Esc 支持）
 *   4. 触发按钮再次点击：切换收起
 *
 * 运行：electron --disable-gpu --no-sandbox diag-float-panels.js
 */

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const isElectron = process.argv.includes('--electron') || process.versions.electron;
if (!isElectron) {
  console.log('此诊断需在 Electron 中运行：electron --disable-gpu --no-sandbox diag-float-panels.js');
  process.exit(0);
}

const ROOT = __dirname;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-float-diag-'));
process.env.MB_NOTES_DIR = path.join(TMP, 'Notes');
process.env.MB_TEXT_CLIPS_DIR = path.join(TMP, 'TextClips');
process.env.MB_ANNOTATIONS_DIR = path.join(TMP, 'Annotations');
process.env.MB_KB_DIR = path.join(TMP, 'KnowledgeBase');
process.env.MB_USER_DATA_DIR = path.join(TMP, 'userData');
fs.mkdirSync(process.env.MB_NOTES_DIR, { recursive: true });
fs.mkdirSync(process.env.MB_TEXT_CLIPS_DIR, { recursive: true });
fs.mkdirSync(process.env.MB_ANNOTATIONS_DIR, { recursive: true });
fs.mkdirSync(process.env.MB_KB_DIR, { recursive: true });
fs.mkdirSync(process.env.MB_USER_DATA_DIR, { recursive: true });
app.setPath('userData', path.join(TMP, 'userData'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log((ok ? '  OK  ' : '  FAIL ') + name + (detail && !ok ? ' — ' + String(detail) : ''));
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: {
      offscreen: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(ROOT, 'preload.js'),
      webviewTag: true,
      sandbox: false
    }
  });
  const wc = win.webContents;

  async function js(code) {
    try {
      return await wc.executeJavaScript(code, true);
    } catch (e) {
      return '_ERR_' + ((e && e.message) || e);
    }
  }
  async function waitFor(expr, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 5000);
    while (Date.now() < deadline) {
      const v = await js(expr);
      if (v) return v;
      await sleep(100);
    }
    return null;
  }
  const isVisible = (id) =>
    js("(function(){var p=document.getElementById(" + JSON.stringify(id) + ");return !!p && !p.classList.contains('hidden');})()");

  async function waitHidden(id) {
    await sleep(120);
    return !(await isVisible(id));
  }

  try {
    await wc.loadURL('about:blank');
    await wc.loadFile(path.join(ROOT, 'index.html'));
    await waitFor("!!document.getElementById('mb-kb-btn') && !!document.getElementById('mb-feat-hub')", 8000);
    await sleep(300);

    const ready = await js("(function(){return {float: typeof window.mbFloatPanels, kb: !!document.getElementById('mb-kb-btn'), notes: !!document.getElementById('mb-notes-btn'), wb: !!document.getElementById('mb-wordbook-btn'), feat: !!document.getElementById('mb-feat-hub')};})()");
    check('调度器与四个注入面板入口就绪', ready && ready.float === 'object' && ready.kb && ready.notes && ready.wb && ready.feat, JSON.stringify(ready));

    const click = (id) => js("(function(){var e=document.getElementById(" + JSON.stringify(id) + ");if(!e)return false;e.click();return true;})()");

    // ---- 1. 注入面板互斥：知识库 → 笔记 → 单词本 ----
    await click('mb-kb-btn');
    await sleep(150);
    check('点击知识库按钮打开面板', await isVisible('mb-kb-panel'));
    await click('mb-notes-btn');
    await sleep(150);
    check('打开笔记面板', await isVisible('mb-notes-panel'));
    check('知识库面板被互斥收起', await waitHidden('mb-kb-panel'));
    await click('mb-wordbook-btn');
    await sleep(150);
    check('打开单词本面板', await isVisible('mb-wordbook-panel'));
    check('笔记面板被互斥收起', await waitHidden('mb-notes-panel'));

    // ---- 2. 外壳区域 mousedown 关闭，面板内点击不关闭 ----
    await js("document.querySelector('.toolbar').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:600,clientY:20,button:0})); true");
    check('点外壳区域（mousedown）收起单词本', await waitHidden('mb-wordbook-panel'));

    await click('mb-kb-btn');
    await sleep(150);
    await js("(function(){var p=document.getElementById('mb-kb-panel');var t=document.getElementById('mb-kb-search')||p;p.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0}));if(t!==p&&t.dispatchEvent)t.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0}));return true;})()");
    await sleep(150);
    check('点面板内部不关闭知识库', await isVisible('mb-kb-panel'));
    await js("(function(){var b=document.getElementById('mb-kb-btn');b.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0}));return true;})()");
    await sleep(120);
    check('触发按钮的 mousedown 不会先把面板关掉（交给按钮自己 toggle）', await isVisible('mb-kb-panel'));

    // ---- 3. 触发按钮再次点击 = 切换收起 ----
    await click('mb-kb-btn');
    await sleep(150);
    check('再次点击知识库按钮收起面板', await waitHidden('mb-kb-panel'));

    // ---- 4. 宿主静态面板与注入面板互斥 ----
    await click('mb-notes-btn');
    await sleep(150);
    check('再次打开笔记面板', await isVisible('mb-notes-panel'));
    await click('settings');
    await sleep(200);
    check('打开宿主设置面板', await isVisible('settings-panel'));
    check('注入的笔记面板被统一调度收起', await waitHidden('mb-notes-panel'));

    await click('mb-kb-btn');
    await sleep(150);
    check('打开知识库面板', await isVisible('mb-kb-panel'));
    check('宿主设置面板被统一调度收起', await waitHidden('settings-panel'));

    await click('history');
    await sleep(200);
    check('打开宿主历史面板', await isVisible('history-panel'));
    check('知识库面板被宿主面板打开时收起', await waitHidden('mb-kb-panel'));

    await click('mb-wordbook-btn');
    await sleep(150);
    check('打开单词本面板', await isVisible('mb-wordbook-panel'));
    check('宿主历史面板被注入面板打开时收起', await waitHidden('history-panel'));

    // ---- 5. Esc 关闭最上层（单词本此前没有 Esc 处理） ----
    await js("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); true");
    check('Esc 收起当前单词本面板', await waitHidden('mb-wordbook-panel'));

    // ---- 6. 功能面板（features-ui）接入同一调度 ----
    await click('mb-feat-hub');
    await sleep(250);
    check('打开功能面板', await isVisible('mb-feat-panel'));
    await click('mb-kb-btn');
    await sleep(150);
    check('打开知识库面板', await isVisible('mb-kb-panel'));
    check('功能面板被互斥收起', await waitHidden('mb-feat-panel'));

    await click('mb-feat-hub');
    await sleep(250);
    check('再次打开功能面板', await isVisible('mb-feat-panel'));
    check('知识库面板被功能面板互斥收起', await waitHidden('mb-kb-panel'));

    // 点功能面板内部不关闭
    await js("document.querySelector('#mb-feat-panel nav button').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0})); true");
    await sleep(150);
    check('点功能面板内部不关闭', await isVisible('mb-feat-panel'));

    // 点功能面板外（宿主工具栏）关闭
    await js("document.querySelector('.toolbar').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:500,clientY:20,button:0})); true");
    check('点外壳区域收起功能面板', await waitHidden('mb-feat-panel'));

    // ---- 7. 点击外部收起宿主设置面板（原先的 click 监听已迁移到统一调度） ----
    await click('settings');
    await sleep(200);
    check('打开设置面板', await isVisible('settings-panel'));
    await js("(function(){var p=document.getElementById('settings-panel');var i=document.getElementById('set-home')||p;i.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0}));return true;})()");
    await sleep(150);
    check('点设置面板内部不关闭', await isVisible('settings-panel'));
    await js("document.querySelector('.toolbar').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:600,clientY:20,button:0})); true");
    check('点外壳区域收起设置面板', await waitHidden('settings-panel'));
  } catch (e) {
    check('诊断脚本执行', false, (e && e.stack) || String(e));
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  app.exit(failed.length ? 1 : 0);
});
