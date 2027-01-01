'use strict';
/**
 * 回归诊断：智能体侧边栏「设置」弹窗顶部的登录方式下拉。
 *
 * 覆盖：
 *   A. 设置弹窗顶部第一个控件就是「登录方式」下拉，选项为 1. API Key（默认） / 2. 网页端登录。
 *   B. 默认选中 API Key，此时显示的是原有设置内容（接口地址 / 模型 / API key / 高级设置）。
 *   C. 切到「网页端登录」：原设置内容隐藏，出现服务商选择（DeepSeek / 千问 / Kimi）
 *      与「打开网页登录 / 检测登录状态 / 退出登录」三个按钮。
 *   D. 切回 API Key：网页端面板隐藏，原设置内容恢复。
 *   E. 选择写进配置文件（agent-config.json 的 authMode / webProvider）。
 *
 * 用法：electron --disable-gpu --no-sandbox diag-agent-web-login.js
 * 结果写入 %TEMP%\mb-diag-agent-web.json
 */
const { app, BrowserWindow } = require('electron');
const { setupAgent } = require('./agent-core');
setupAgent(); // 生产外壳加载了智能体面板，诊断脚本需注册同一组 IPC
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const UD = path.join(os.tmpdir(), 'mb-diag-agentweb-' + process.pid);
// 必须在 app ready 之前改 userData：本机 MiniBrowser 可能正在运行并锁着默认
// 用户目录，Electron 建不出磁盘缓存时，file:// 加载会直接 ERR_FAILED。
app.setPath('userData', UD);
const OUT = path.join(os.tmpdir(), 'mb-diag-agent-web.json');
const LOG = path.join(os.tmpdir(), 'mb-diag-agent-web.log');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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
  await win.webContents.loadFile(path.join(__dirname, 'index.html'));
  await wait(1800);

  const out = { cases: [], fails: [] };
  const js = (code) => win.webContents.executeJavaScript(code);
  const check = (name, ok, detail) => {
    out.cases.push({ name, ok: !!ok, detail: detail === undefined ? '' : detail });
    if (!ok) out.fails.push(name + (detail ? ' — ' + detail : ''));
  };

  // 打开智能体设置弹窗（点工具栏的「设置」按钮；按钮已改为纯图标，按 title 定位）
  await js("(function(){const b=document.querySelector('#sidebar-body .ag-btn');return true;})()");
  await js("(function(){const btns=[...document.querySelectorAll('#sidebar-body .ag-toolbar .ag-btn')];" +
    "const s=btns.find(b=>b.title==='智能体设置'); if(s) s.click(); return !!s;})()");
  await wait(400);

  // A. 下拉存在、在设置面板最上方、两个选项
  const top = await js("(function(){const c=document.querySelector('.ag-dlg-pane[data-cat=model] .ag-dlg-pane-body');" +
    "if(!c) return null;" +
    "const sel=c.querySelector('.ag-mode-select');" +
    "return {" +
    "  hasConfig: true," +
    "  hasSelect: !!sel," +
    "  firstIsSelect: c.firstElementChild" +
    "    ? (c.firstElementChild === sel || c.firstElementChild.contains(sel)) : false," +
    "  children: [...c.children].map(x=>x.tagName+'.'+x.className)," +
    "  options: sel ? [...sel.options].map(o=>o.value+'|'+o.textContent.trim()) : []," +
    "  value: sel ? sel.value : ''" +
    "};})()");
  check('设置弹窗顶部有「登录方式」下拉', top && top.hasSelect, JSON.stringify(top));
  check('下拉是设置面板的第一个控件', top && top.firstIsSelect, JSON.stringify(top));
  check('下拉有两个选项：apikey / web',
    top && top.options.length === 2
      && top.options[0].indexOf('apikey') === 0
      && top.options[1].indexOf('web') === 0,
    JSON.stringify(top && top.options));
  check('默认选中 API Key', top && top.value === 'apikey', top && top.value);

  // A2. 工具栏登录方式状态标识：常驻、默认 API Key
  const badgeJs = "(function(){const b=document.querySelector('#sidebar-body .ag-toolbar .ag-auth-badge');" +
    "return b ? { text: b.textContent.trim(), web: b.classList.contains('web')," +
    "  apikey: b.classList.contains('apikey') } : null;})()";
  const badge0 = await js(badgeJs);
  check('工具栏有登录方式状态标识', badge0 !== null, JSON.stringify(badge0));
  check('默认状态标识为 API Key',
    // 徽标会带厂商后缀（如「API Key·DeepSeek」），按前缀匹配
    badge0 && badge0.text.indexOf('API Key') === 0 && badge0.apikey && !badge0.web,
    JSON.stringify(badge0));

  // B. API Key 模式显示原有设置内容（高级区已在两个模式之外，单独判断）
  const apiPane = await js("(function(){const p=document.querySelector('.ag-dlg-pane[data-cat=model] .ag-pane:not(.hidden)');" +
    "if(!p) return null;" +
    "const labels=[...p.querySelectorAll('.ag-label')].map(x=>x.textContent.trim());" +
    "return { labels, hasCats: document.querySelectorAll('.ag-dlg-nav-item').length === 6," +
    "  hasKey: !!p.querySelector('input[type=password]') };})()");
  check('API Key 模式显示原有设置内容',
    apiPane && apiPane.hasKey && apiPane.hasCats
      && apiPane.labels.indexOf('接口地址') >= 0 && apiPane.labels.indexOf('模型') >= 0,
    JSON.stringify(apiPane));

  // C. 切到网页端登录
  await js("(function(){const s=document.querySelector('.ag-dlg-mask .ag-mode-select');" +
    "s.value='web'; s.dispatchEvent(new Event('change')); return true;})()");
  await wait(700);
  const webPane = await js("(function(){" +
    "const panes=[...document.querySelectorAll('.ag-dlg-pane[data-cat=model] .ag-pane')];" +
    "const shown=panes.filter(p=>!p.classList.contains('hidden'));" +
    "const s=document.querySelector('.ag-dlg-mask .ag-mode-select');" +
    "const prov=document.querySelector('.ag-dlg-pane[data-cat=model] .ag-pane:not(.hidden) .ag-input');" +
    "const btns=[...document.querySelectorAll('.ag-dlg-pane[data-cat=model] .ag-pane:not(.hidden) .ag-btn')].map(b=>b.textContent.trim());" +
    "return { mode: s ? s.value : '', paneCount: shown.length," +
    "  providerOptions: prov ? [...prov.options].map(o=>o.value+'|'+o.textContent.trim()) : []," +
    "  buttons: btns," +
    "  navVisible: (()=>{const t=document.querySelector('.ag-dlg-nav');" +
    "    return !!(t && t.offsetParent);})()," +
    "  promptDisabled: (()=>{const f=document.querySelector('.ag-dlg-mask .ag-prompt-settings');" +
    "    return !!(f && f.disabled);})()," +
    "  apiHidden: panes[0] ? panes[0].classList.contains('hidden') : null };})()");
  check('切到网页端登录后只显示网页端面板',
    webPane && webPane.mode === 'web' && webPane.paneCount === 1 && webPane.apiHidden === true,
    JSON.stringify(webPane));
  check('网页端模式下分类导航仍可见', webPane && webPane.navVisible, JSON.stringify(webPane));
  check('网页端模式下角色 / 技能 / 委派置灰禁用',
    webPane && webPane.promptDisabled === true, JSON.stringify(webPane));
  check('网页端面板列出三个服务商',
    webPane && webPane.providerOptions.length === 3
      && webPane.providerOptions.join(',').indexOf('deepseek') >= 0
      && webPane.providerOptions.join(',').indexOf('qwen') >= 0
      && webPane.providerOptions.join(',').indexOf('kimi') >= 0,
    JSON.stringify(webPane && webPane.providerOptions));
  check('网页端面板有登录/检测/退出三个按钮',
    webPane && webPane.buttons.join(',').indexOf('打开网页登录') >= 0
      && webPane.buttons.join(',').indexOf('检测登录状态') >= 0
      && webPane.buttons.join(',').indexOf('退出登录') >= 0,
    JSON.stringify(webPane && webPane.buttons));
  const badgeWeb = await js(badgeJs);
  check('切到网页端后状态标识同步为「网页端」',
    // 徽标会带服务商后缀（如「网页端·千问」），按前缀匹配
    badgeWeb && badgeWeb.text.indexOf('网页端') === 0 && badgeWeb.web && !badgeWeb.apikey,
    JSON.stringify(badgeWeb));
  out.shotWebBadge = path.join(os.tmpdir(), 'mb-diag-agent-web-badge.png');
  try {
    await wait(300);
    const shot = await win.webContents.capturePage();
    fs.writeFileSync(out.shotWebBadge, shot.toPNG());
  } catch (e) {
    out.shotError = String((e && e.message) || e);
  }

  // D. 切回 API Key
  await js("(function(){const s=document.querySelector('.ag-dlg-mask .ag-mode-select');" +
    "s.value='apikey'; s.dispatchEvent(new Event('change')); return true;})()");
  await wait(500);
  const back = await js("(function(){const panes=[...document.querySelectorAll('.ag-dlg-mask .ag-pane')];" +
    "const shown=panes.filter(p=>!p.classList.contains('hidden'));" +
    "const s=document.querySelector('.ag-dlg-mask .ag-mode-select');" +
    "const f=document.querySelector('.ag-dlg-mask .ag-prompt-settings');" +
    "return { mode: s ? s.value : '', paneCount: shown.length," +
    "  promptDisabled: !!(f && f.disabled)," +
    "  hasKey: !!(shown[0] && shown[0].querySelector('input[type=password]')) };})()");
  check('切回 API Key 后恢复原设置内容',
    back && back.mode === 'apikey' && back.paneCount === 1 && back.hasKey === true,
    JSON.stringify(back));
  check('切回 API Key 后角色 / 技能 / 委派恢复可用',
    back && back.promptDisabled === false, JSON.stringify(back));
  const badgeBack = await js(badgeJs);
  check('切回 API Key 后状态标识同步为「API Key」',
    badgeBack && badgeBack.text.indexOf('API Key') === 0 && badgeBack.apikey && !badgeBack.web,
    JSON.stringify(badgeBack));

  // E. 配置落盘
  await js("(function(){const s=document.querySelector('.ag-dlg-mask .ag-mode-select');" +
    "s.value='web'; s.dispatchEvent(new Event('change')); return true;})()");
  await wait(800);
  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(UD, 'agent-config.json'), 'utf8'));
  } catch (e) {
    cfg = null;
  }
  check('登录方式写入配置文件（authMode=web）', cfg && cfg.authMode === 'web', JSON.stringify(cfg));

  // 附加：网页端桥接与纯逻辑模块在渲染层可用
  const bridge = await js("(function(){return {" +
    "  hasProviders: !!(window.MBWebProviders && window.MBWebProviders.listProviders)," +
    "  hostWebChat: !!(window.mbAgentHost && window.mbAgentHost.webChat)," +
    "  providerCount: window.MBWebProviders ? window.MBWebProviders.listProviders().length : 0" +
    "};})()");
  check('渲染层已加载网页端模块与宿主桥接',
    bridge && bridge.hasProviders && bridge.hostWebChat && bridge.providerCount === 3,
    JSON.stringify(bridge));

  finish(out);
}

app.whenReady().then(() => main())
  .catch((e) => finish({ error: String((e && e.stack) || e), fails: ['fatal'] }));
