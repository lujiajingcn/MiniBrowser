'use strict';
/**
 * 回归诊断：智能体设置独立弹窗（左侧分类导航 + 右侧详情区）。
 *
 * 覆盖：
 *   A. 侧栏里不再有内嵌设置面板；点齿轮弹出独立弹窗（模型接口分类）。
 *   B. 弹窗左侧 6 个分类导航，右侧一次只显示当前分类的详情区。
 *   C. 每个分类的字段都归位（权限类在「权限与隐私」、语音在「语音识别」……）。
 *   D. 长说明默认折叠（details 未展开）。
 *   E. 导航项带状态摘要。
 *   F. 分类内保存真的落盘：改「权限模式」→ 保存 → 读回配置核对。
 *   G. 关闭按钮 / Esc 都能关掉弹窗。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-agent-settings-dialog.js
 * 结果写入 %TEMP%\mb-diag-agent-settings.json，截图写到工程根目录。
 */
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');
setupAgent(); // 生产外壳加载了智能体面板，诊断脚本需注册同一组 IPC
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const UD = path.join(os.tmpdir(), 'mb-diag-settings-' + process.pid);
const OUT = path.join(os.tmpdir(), 'mb-diag-agent-settings.json');
const LOG = path.join(os.tmpdir(), 'mb-diag-agent-settings.log');
const SHOT = path.join(__dirname, '..', 'agent-settings-dialog.png');
// 必须在 app ready 之前改 userData：本机 MiniBrowser 可能正在运行并锁着默认
// 用户目录，Electron 建不出磁盘缓存时，file:// 加载会直接 ERR_FAILED。
app.setPath('userData', UD);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  try { fs.appendFileSync(LOG, msg + '\n', 'utf8'); } catch (_) { /* ignore */ }
}

// GUI 版 Electron 的 stdout 在这里没有可用管道：渲染进程报错时 Electron 会往
// stdout 写一行，管道已断就抛 EPIPE，把真正的报错内容盖掉。先把 console 吞掉。
for (const k of ['log', 'error', 'warn', 'info']) {
  const orig = console[k].bind(console);
  console[k] = (...args) => { try { orig(...args); } catch (_) { /* ignore */ } };
}
try { process.stdout.write = () => true; } catch (_) { /* ignore */ }
try { process.stderr.write = () => true; } catch (_) { /* ignore */ }

function finish(o) {
  try {
    fs.writeFileSync(OUT, JSON.stringify(o, null, 2));
    log('wrote ' + OUT);
  } catch (e) {
    log('WRITE-ERR ' + String((e && e.stack) || e));
  }
  log('finish ' + JSON.stringify(o.fails));
  setTimeout(() => app.exit(0), 300);
}

log('script loaded ' + new Date().toISOString());
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 120000);

async function main() {
  const win = new BrowserWindow({
    width: 1280, height: 860, show: true,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.webContents.on('console-message', (e, level, message, line, source) => {
    log('CONSOLE[' + level + '] ' + message + ' @' + source + ':' + line);
  });
  win.webContents.on('did-fail-load', (e, code, desc, url) => {
    log('FAIL ' + code + ' ' + desc + ' ' + url);
  });
  win.webContents.on('render-process-gone', (e, d) => {
    log('GONE ' + JSON.stringify(d));
  });
  try {
    await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  } catch (e) {
    log('LOAD-ERR ' + String((e && e.stack) || e));
  }
  await wait(2000);

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);
  const check = (name, ok, detail) => {
    out.cases.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
    if (!ok) out.fails.push(name + (detail ? ' — ' + detail : ''));
  };

  // A. 点齿轮打开弹窗
  const clicked = await js("(() => {" +
    "const btn = Array.from(document.querySelectorAll('#sidebar-body .ag-toolbar button'))" +
    ".find(b => b.title === '智能体设置');" +
    "if (!btn) return false; btn.click(); return true;})()");
  check('工具栏有「智能体设置」齿轮按钮', clicked);
  await wait(900);

  const dlg = await js("(() => {" +
    "const mask = document.querySelector('.ag-dlg-mask');" +
    "const active = document.querySelector('.ag-dlg-nav-item.active');" +
    "return {" +
    "  hasMask: !!mask," +
    "  maskVisible: !!(mask && !mask.classList.contains('hidden'))," +
    "  inlinePanelGone: !document.querySelector('#sidebar-body .ag-config')," +
    "  navCount: document.querySelectorAll('.ag-dlg-nav-item').length," +
    "  paneCount: document.querySelectorAll('.ag-dlg-pane').length," +
    "  visiblePanes: [...document.querySelectorAll('.ag-dlg-pane')].filter(p => !p.classList.contains('hidden')).length," +
    "  activeCat: active ? active.dataset.cat : ''," +
    "  sums: [...document.querySelectorAll('.ag-dlg-nav-sum')].map(x => x.textContent.trim())," +
    "  noteCount: document.querySelectorAll('.ag-note-fold').length," +
    "  noteOpen: [...document.querySelectorAll('.ag-note-fold')].filter(d => d.open).length" +
    "};})()");
  check('设置弹窗已弹出', dlg.hasMask && dlg.maskVisible, JSON.stringify(dlg));
  check('侧栏不再有内嵌设置面板', dlg.inlinePanelGone, JSON.stringify(dlg));
  check('左侧有 6 个分类导航', dlg.navCount === 6, 'navCount=' + dlg.navCount);
  check('右侧有 6 个详情区', dlg.paneCount === 6, 'paneCount=' + dlg.paneCount);
  check('一次只显示一个详情区', dlg.visiblePanes === 1, 'visiblePanes=' + dlg.visiblePanes);
  check('默认落在「模型接口」分类', dlg.activeCat === 'model', 'activeCat=' + dlg.activeCat);
  check('导航项都有状态摘要', dlg.sums.length === 6 && dlg.sums.every((s) => s.length > 0), JSON.stringify(dlg.sums));
  check('长说明默认折叠', dlg.noteCount > 0 && dlg.noteOpen === 0,
    'noteCount=' + dlg.noteCount + ' noteOpen=' + dlg.noteOpen);

  // A2. 登录方式为 API Key 时，网页端面板必须真的看不见（不只是带 hidden 类）
  const paneVis = await js("(() => {" +
    "const panes = [...document.querySelectorAll('.ag-dlg-pane[data-cat=model] .ag-pane')];" +
    "return panes.map(p => ({ hidden: p.classList.contains('hidden'), visible: !!p.offsetParent }));})()");
  check('API Key 模式下网页端面板不显示',
    paneVis.length === 2 && paneVis[0].visible === true && paneVis[1].visible === false,
    JSON.stringify(paneVis));

  // B/C. 逐个分类切换，核对字段归属
  const catChecks = [
    ['model', ['登录方式', '接口地址', '模型', 'API key']],
    ['prompt', ['角色', '新角色名']],
    ['perm', ['权限模式', '始终允许', '视觉输入']],
    ['web', ['网页交互', '交互域名']],
    ['asr', ['识别服务', '服务商', '语言']],
    ['ext', ['MCP server', '工作区']]
  ];
  for (const [cat, labels] of catChecks) {
    await js("(() => { const b = document.querySelector('.ag-dlg-nav-item[data-cat=" + cat + "]');" +
      " if (b) b.click(); return !!b; })()");
    await wait(260);
    const pane = await js("(() => {" +
      "const p = document.querySelector('.ag-dlg-pane[data-cat=" + cat + "]');" +
      "if (!p) return null;" +
      "const shown = !p.classList.contains('hidden');" +
      "const texts = [...p.querySelectorAll('.ag-label, .ag-subhead')].map(x => x.textContent.trim());" +
      "const otherShown = [...document.querySelectorAll('.ag-dlg-pane')]" +
      "  .filter(x => x.dataset.cat !== '" + cat + "' && !x.classList.contains('hidden')).length;" +
      "return { shown, texts, otherShown };})()");
    const missing = labels.filter((l) => !pane || pane.texts.indexOf(l) < 0);
    check('分类「' + cat + '」可切换且只显示自己',
      pane && pane.shown && pane.otherShown === 0, JSON.stringify(pane && pane.shown) + ' other=' + (pane && pane.otherShown));
    check('分类「' + cat + '」包含字段 ' + labels.join('/'),
      missing.length === 0, '缺: ' + missing.join(',') + ' 实有: ' + JSON.stringify(pane && pane.texts));
  }

  // F1. 「权限与隐私」分类内保存：改权限模式 → 保存 → 读回配置
  await js("(() => { const b = document.querySelector('.ag-dlg-nav-item[data-cat=perm]');" +
    " if (b) b.click(); return !!b; })()");
  await wait(250);
  const setPerm = await js("(() => {" +
    "const sel = document.querySelector('.ag-dlg-pane[data-cat=perm] .ag-row select');" +
    "if (!sel) return false;" +
    "sel.value = 'readonly'; sel.dispatchEvent(new Event('change')); return true;})()");
  check('权限模式下拉可操作', setPerm);
  await wait(150);
  const savePerm = await js("(() => {" +
    "const b = [...document.querySelectorAll('.ag-dlg-pane[data-cat=perm] .ag-btn')]" +
    "  .find(x => x.textContent.indexOf('保存权限与隐私') >= 0);" +
    "if (!b) return false; b.click(); return true;})()");
  check('权限分类有独立保存按钮', savePerm);
  await wait(900);
  const permCfg = await js("window.electronAPI.agentConfigGet(true)");
  check('权限模式已落盘', permCfg && permCfg.permissionMode === 'readonly',
    JSON.stringify(permCfg && permCfg.permissionMode));
  const permStatus = await js("(() => {" +
    "const s = document.querySelector('.ag-dlg-pane[data-cat=perm] .ag-config-status');" +
    "return s ? s.textContent.trim() : '';})()");
  check('权限分类状态行提示保存成功', permStatus.indexOf('已保存') >= 0, permStatus);

  // 权限分类的界面截图（弹窗停在这一页时拍）
  win.show();
  win.focus();
  await wait(800);
  out.shotPerm = path.join(__dirname, '..', 'agent-settings-perm.png');
  try {
    const png = await win.webContents.capturePage();
    fs.writeFileSync(out.shotPerm, png.toPNG());
    out.shotBytesPerm = fs.statSync(out.shotPerm).size;
  } catch (e) {
    out.shotError = String((e && e.message) || e);
  }

  // F2. 「模型接口」分类内保存：改模型名 → 保存 → 读回配置
  await js("(() => { const b = document.querySelector('.ag-dlg-nav-item[data-cat=model]');" +
    " if (b) b.click(); return !!b; })()");
  await wait(250);
  const setModel = await js("(() => {" +
    "const rows = [...document.querySelectorAll('.ag-dlg-pane[data-cat=model] .ag-row')];" +
    "const row = rows.find(r => { const l = r.querySelector('.ag-label');" +
    "  return l && l.textContent.trim() === '模型'; });" +
    "const inp = row ? row.querySelector('input') : null;" +
    "if (!inp) return false; inp.value = 'deepseek-reasoner';" +
    "inp.dispatchEvent(new Event('input')); return true;})()");
  check('模型输入框可定位', setModel);
  await wait(120);
  const saveModel = await js("(() => {" +
    "const b = [...document.querySelectorAll('.ag-dlg-pane[data-cat=model] .ag-btn')]" +
    "  .find(x => x.textContent.trim() === '保存');" +
    "if (!b) return false; b.click(); return true;})()");
  check('模型分类有保存按钮', saveModel);
  await wait(900);
  const modelCfg = await js("window.electronAPI.agentConfigGet(true)");
  check('模型名已落盘', modelCfg && modelCfg.model === 'deepseek-reasoner',
    JSON.stringify(modelCfg && modelCfg.model));

  // 截图：弹窗打开的样子（窗口要先真正显示出来，否则 capturePage 会拿到空图）
  win.show();
  win.focus();
  await wait(900);
  async function shoot(file) {
    try {
      const png = await win.webContents.capturePage();
      fs.writeFileSync(file, png.toPNG());
      return fs.statSync(file).size;
    } catch (e) {
      out.shotError = String((e && e.message) || e);
      return 0;
    }
  }
  out.shot = SHOT;
  out.shotBytes = await shoot(SHOT);

  // G. 关闭按钮 / Esc
  await js("(() => { const c = document.querySelector('.ag-dlg-close'); if (c) c.click(); return !!c; })()");
  await wait(300);
  const closed = await js("(() => { const m = document.querySelector('.ag-dlg-mask');" +
    "return !!(m && m.classList.contains('hidden')); })()");
  check('关闭按钮能关掉弹窗', closed);

  await js("(() => { const btn = Array.from(document.querySelectorAll('#sidebar-body .ag-toolbar button'))" +
    ".find(b => b.title === '智能体设置'); if (btn) btn.click(); return true; })()");
  await wait(700);
  await js("(() => { document.dispatchEvent(new KeyboardEvent('keydown'," +
    "{ key: 'Escape', keyCode: 27, bubbles: true, cancelable: true })); return true; })()");
  await wait(300);
  const escClosed = await js("(() => { const m = document.querySelector('.ag-dlg-mask');" +
    "return !!(m && m.classList.contains('hidden')); })()");
  check('Esc 能关掉弹窗', escClosed);

  out.pass = out.fails.length === 0;
  finish(out);
}

process.on('uncaughtException', (e) => {
  log('uncaught: ' + String((e && e.stack) || e));
  try { fs.writeFileSync(OUT, JSON.stringify({ error: String((e && e.stack) || e), fails: ['uncaught'] }, null, 2)); } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(1), 200);
});

app.whenReady().then(() => { log('app ready'); return main(); })
  .catch((e) => finish({ error: String((e && e.stack) || e), fails: ['fatal'] }));
