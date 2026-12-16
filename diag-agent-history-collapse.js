'use strict';
/**
 * 回归诊断：智能体侧边栏「历史对话」列表右上角的收起/展开按钮。
 *
 * 覆盖：
 *   A. 按钮存在于历史对话标题栏右侧，初始为展开态（箭头朝上，提示「收起历史对话」）。
 *   B. 点击后列表收起（高度归零、不占位），箭头翻转为朝下，提示改为「展开历史对话」。
 *   C. 再点一次恢复展开；收起/展开状态写入 localStorage。
 *   D. 点击标题栏空白处（非右侧图标）同样能切换，且不会双重触发。
 *   E. 重新加载页面后仍保持上次的收起状态。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron.exe diag-agent-history-collapse.js
 * 结果写入 %TEMP%\mb-diag-agent-history.json（截图同目录）。
 */
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');
setupAgent(); // 生产外壳加载了智能体面板，诊断脚本需注册同一组 IPC
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const UD = path.join(os.tmpdir(), 'mb-diag-history-' + process.pid);
const OUT = path.join(os.tmpdir(), 'mb-diag-agent-history.json');
const LOG = path.join(os.tmpdir(), 'mb-diag-agent-history.log');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// GUI 版 Electron 的主进程没有可用的 stdout，诊断过程写日志文件，便于事后排查。
function log(msg) {
  try { fs.appendFileSync(LOG, msg + '\n', 'utf8'); } catch (_) { /* ignore */ }
}

function finish(o) {
  try { fs.writeFileSync(OUT, JSON.stringify(o, null, 2)); } catch (_) { /* ignore */ }
  log('finish ' + JSON.stringify(o.fails));
  setTimeout(() => app.exit(0), 300);
}

log('script loaded ' + new Date().toISOString());
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 120000);

/** 造一条历史会话，让列表里有内容可收起。 */
function seedSession() {
  const dir = path.join(UD, 'AgentSessions');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'sess-' + Date.now() + '-a1b2c3';
  const now = Date.now();
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({
    id,
    title: '诊断用历史对话',
    titleSource: 'model',
    sourceUrl: '', sourceTitle: '', sourceHost: '', sourceScanned: true,
    createdAt: now, updatedAt: now,
    messages: [{ role: 'user', content: '诊断用历史对话', displayText: '诊断用历史对话' }]
  }, null, 2), 'utf8');
}

async function main() {
  app.setPath('userData', UD);
  seedSession();
  const win = new BrowserWindow({
    width: 1200, height: 800, show: true,
    webPreferences: {
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1600);

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);
  const snap = () => js(`(function(){
    const head = document.querySelector('#sidebar-body .ag-history-head');
    const btn = document.querySelector('#sidebar-body .ag-history-toggle');
    const list = document.querySelector('#sidebar-body .ag-history-list');
    const headR = head ? head.getBoundingClientRect() : null;
    const btnR = btn ? btn.getBoundingClientRect() : null;
    return {
      hasHead: !!head,
      hasBtn: !!btn,
      headText: head ? head.textContent.trim() : '',
      btnHref: btn && btn.querySelector('use') ? btn.querySelector('use').getAttribute('href') : '',
      btnTitle: btn ? btn.title : '',
      btnLabel: btn ? btn.getAttribute('aria-label') : '',
      btnExpanded: btn ? btn.getAttribute('aria-expanded') : '',
      btnRight: btnR ? Math.round(btnR.right) : 0,
      headRight: headR ? Math.round(headR.right) : 0,
      btnVisible: btnR ? btnR.width > 0 && btnR.height > 0 : false,
      listHeight: list ? Math.round(list.getBoundingClientRect().height) : -1,
      listDisplay: list ? getComputedStyle(list).display : '',
      listHidden: list ? list.classList.contains('hidden') : true,
      itemCount: document.querySelectorAll('#sidebar-body .ag-history-item').length,
      headBottom: headR ? Math.round(headR.bottom) : 0,
      stored: localStorage.getItem('mb_agent_history_collapsed')
    };
  })()`).then((r) => { out.cases.push(r); return r; });

  // 1. 初始：展开态，按钮在标题栏右上角
  const s0 = await snap();
  if (!s0.hasBtn) out.fails.push('历史对话标题栏缺少收起/展开按钮');
  if (!s0.hasHead) out.fails.push('未找到历史对话标题栏');
  if (s0.btnHref !== '#i-chevron-up') out.fails.push('初始箭头应朝上：' + s0.btnHref);
  if (s0.btnTitle !== '收起历史对话') out.fails.push('初始提示应为收起：' + s0.btnTitle);
  if (s0.btnExpanded !== 'true') out.fails.push('初始 aria-expanded 应为 true：' + s0.btnExpanded);
  if (s0.listHeight <= 0 || s0.listHidden) out.fails.push('初始列表应展开可见：h=' + s0.listHeight);
  if (s0.itemCount < 1) out.fails.push('历史列表应有内容（诊断会话未注入）');
  // 按钮应贴在标题栏右侧（右侧间距不超过 12px）
  if (s0.headRight && s0.btnRight && (s0.headRight - s0.btnRight) > 12) {
    out.fails.push('按钮未靠标题栏右侧：btn.right=' + s0.btnRight + ' head.right=' + s0.headRight);
  }

  // 2. 点击 → 收起
  await js("document.querySelector('#sidebar-body .ag-history-toggle').click(); true");
  await wait(500);
  const s1 = await snap();
  if (!s1.listHidden) out.fails.push('点击后列表未隐藏');
  if (s1.listHeight !== 0) out.fails.push('收起后列表仍占位：h=' + s1.listHeight);
  if (s1.btnHref !== '#i-chevron-down') out.fails.push('收起后箭头应朝下：' + s1.btnHref);
  if (s1.btnTitle !== '展开历史对话') out.fails.push('收起后提示应为展开：' + s1.btnTitle);
  if (s1.btnExpanded !== 'false') out.fails.push('收起后 aria-expanded 应为 false：' + s1.btnExpanded);
  if (s1.stored !== '1') out.fails.push('收起状态未持久化：' + s1.stored);
  try {
    const png = await win.webContents.capturePage();
    out.shotCollapsed = path.join(os.tmpdir(), 'mb-diag-agent-history-collapsed.png');
    fs.writeFileSync(out.shotCollapsed, png.toPNG());
  } catch (e) {
    out.shotError = String((e && e.message) || e);
  }

  // 3. 再点 → 展开
  await js("document.querySelector('#sidebar-body .ag-history-toggle').click(); true");
  await wait(500);
  const s2 = await snap();
  if (s2.listHidden) out.fails.push('再次点击后列表仍隐藏');
  if (s2.listHeight <= 0) out.fails.push('再次点击后列表未展开：h=' + s2.listHeight);
  if (s2.btnHref !== '#i-chevron-up') out.fails.push('展开后箭头应朝上：' + s2.btnHref);
  if (s2.stored !== '0') out.fails.push('展开状态未持久化：' + s2.stored);

  // 3.5 点击标题栏本身（非右侧图标）也应切换，且不会与图标的双重冒泡冲突
  await js("document.querySelector('#sidebar-body .ag-history-head').click(); true");
  await wait(400);
  const sHeadOff = await snap();
  if (!sHeadOff.listHidden) out.fails.push('点击标题栏未收起历史对话');
  await js("document.querySelector('#sidebar-body .ag-history-head').click(); true");
  await wait(400);
  const sHeadOn = await snap();
  if (sHeadOn.listHidden) out.fails.push('再次点击标题栏未展开历史对话');

  // 4. 收起后重载页面 → 仍保持收起
  await js("document.querySelector('#sidebar-body .ag-history-toggle').click(); true");
  await wait(400);
  await win.webContents.reload();
  await wait(1600);
  const s3 = await snap();
  if (!s3.listHidden) out.fails.push('重载后应保持收起状态');
  if (s3.btnHref !== '#i-chevron-down') out.fails.push('重载后箭头应朝下：' + s3.btnHref);
  if (s3.stored !== '1') out.fails.push('重载后持久化状态异常：' + s3.stored);
  try {
    const png = await win.webContents.capturePage();
    out.shotReloaded = path.join(os.tmpdir(), 'mb-diag-agent-history-reloaded.png');
    fs.writeFileSync(out.shotReloaded, png.toPNG());
  } catch (e) {
    out.shotError2 = String((e && e.message) || e);
  }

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
