'use strict';

/**
 * 夜间模式对「新打开标签页」的生效情况诊断（Electron）。
 *
 * 用户反馈：夜间模式开着时，有时新打开的标签页没有进入夜间模式（例：知乎）。
 *
 * 做法：加载真实 app 的 index.html（renderer.js 随之运行），在宿主里直接开夜间
 * 总开关并 createTab 打开目标网页；按时间采样三类证据：
 *   1. guest 内 computed filter（走 CSS invert 兜底时的直接证据）；
 *   2. 主进程侧该 guest 的 debugger attach 状态（CDP 自动深色的前提）；
 *   3. 宿主截图平均亮度（页面实际观感：亮 = 夜间化没生效）。
 * 再补一轮 reload 与第二个新标签，复现「有时」的时序依赖。
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron diag-nightmode.js
 * 结果：%TEMP%/mb-nightmode-diag/result.json
 */
const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-nightmode-diag');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
try { fs.rmSync(OUT_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }

app.setPath('userData', path.join(OUT_DIR, 'userdata'));
const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const result = {
  at: new Date().toISOString(),
  events: [],
  samples: [],
  verdict: '',
  pass: null,
  errors: []
};
function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}
setTimeout(() => { result.errors.push('watchdog'); save(); app.exit(1); }, 180000);

// 所有 webview guest 的事件留痕
app.on('web-contents-created', (_e, wc) => {
  if (wc.getType() !== 'webview') return;
  const tag = () => {
    try { const u = wc.getURL(); return u.replace(/^https?:\/\//, '').slice(0, 60); } catch (_) { return '?'; }
  };
  wc.on('did-navigate', (_ev, url) => result.events.push({ t: Date.now(), who: tag(), ev: 'did-navigate', url: String(url || '').slice(0, 90) }));
  wc.on('did-navigate-in-page', (_ev, url) => result.events.push({ t: Date.now(), who: tag(), ev: 'in-page', url: String(url || '').slice(0, 90) }));
  wc.on('console-message', (ev) => {
    const m = String(ev.message || '');
    if (m) result.events.push({ t: Date.now(), who: tag(), ev: 'console', msg: m.slice(0, 120) });
  });
});

function avgLuminance(nativeImage) {
  try {
    const size = nativeImage.getSize();
    const buf = nativeImage.toBitmap();
    const w = size.width, h = size.height;
    // 只取中部区域（避开工具栏/地址栏），步进取样
    let sum = 0, n = 0;
    const y0 = Math.floor(h * 0.35), y1 = Math.floor(h * 0.85);
    const x0 = Math.floor(w * 0.1), x1 = Math.floor(w * 0.9);
    for (let y = y0; y < y1; y += 4) {
      for (let x = x0; x < x1; x += 4) {
        const i = (y * w + x) * 4;
        sum += 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2];
        n++;
      }
    }
    return n ? Math.round(sum / n) : -1;
  } catch (e) {
    return -1;
  }
}

app.whenReady().then(async () => {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    cp.registerHandler(protocol);
    // 对齐真实 app：注册 CDP 自动深色的 IPC（不注册的话渲染层永远走 CSS 兜底）
    require('./web-dark.js').setupWebDark();

    const win = new BrowserWindow({
      width: Number(process.env.MB_DIAG_WIN_W || 1200),
      height: 900,
      show: false,
      webPreferences: {
        webviewTag: true,
        preload: path.join(ROOT, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });
    win.webContents.on('console-message', (ev) => {
      const m = String(ev.message || '');
      if (m && /error|Error|uncaught|未捕获/i.test(m)) {
        result.events.push({ t: Date.now(), ev: 'host-console', msg: m.slice(0, 200) });
        console.log('[diag][host-console] ' + m.slice(0, 180));
      }
    });
    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(2200); // 等 app 启动完成
    const js = async (code) => {
      try { return await win.webContents.executeJavaScript(code); }
      catch (e) {
        result.errors.push('hostJS: ' + String(e.message).slice(0, 200));
        console.log('[diag] hostJS 失败: ' + String(e.message).slice(0, 160));
        throw e;
      }
    };

    // 开夜间总开关 + 打开知乎（真实用户操作序列）
    for (const probe of ['1+1', 'typeof window.electronAPI', 'typeof settings', 'typeof createTab']) {
      try {
        const v = await win.webContents.executeJavaScript(probe);
        console.log('[diag] probe ' + probe + ' = ' + JSON.stringify(v));
        result.events.push({ t: Date.now(), ev: 'probe', probe, v: String(v) });
      } catch (e) {
        console.log('[diag] probe ' + probe + ' 抛错: ' + String(e.message).slice(0, 120));
        result.events.push({ t: Date.now(), ev: 'probe-throw', probe, err: String(e.message).slice(0, 120) });
      }
    }
    for (const step of ['settings.docDark = true', 'updateNightModeButton()', 'applyDocDarkToAllTabs(false)']) {
      try {
        await win.webContents.executeJavaScript(step + '; true');
        console.log('[diag] step OK: ' + step);
      } catch (e) {
        console.log('[diag] step 抛错: ' + step + ' :: ' + String(e.message).slice(0, 140));
        result.events.push({ t: Date.now(), ev: 'step-throw', step, err: String(e.message).slice(0, 140) });
      }
    }
    // 记录每一次 webDark IPC 的真实返回（判定每张标签走的是 CDP 还是 CSS 兜底）
    try {
      await js([
        'window.__nmLog = [];',
        'window.electronAPI.webDark && window.electronAPI.__webDarkWrapped === undefined && (function() {',
        '  try {',
        '    const orig = window.electronAPI.webDark;',
        '    window.electronAPI.webDark = function(id, on) {',
        '      const p = orig(id, on);',
        '      p.then(function(r) { window.__nmLog.push({ id: id, on: on, ok: r && r.ok }); }).catch(function() {});',
        '      return p;',
        '    };',
        '  } catch (_) { /* contextBridge 只读，拦截不了 */ }',
        '})();',
        'true'
      ].join('\n'));
    } catch (_) { /* ignore */ }

    await js("createTab('https://zhihu.com/', true); true");
    result.events.push({ t: Date.now(), ev: 'night-on + createTab(zhihu)' });

    const guestOf = () => {
      const list = require('electron').webContents.getAllWebContents()
        .filter((wc) => wc.getType() === 'webview' && wc.getURL().indexOf('zhihu') >= 0);
      return list.length ? list[list.length - 1] : null;
    };

    async function sample(label) {
      const wc = guestOf();
      const s = { label, t: new Date().toISOString().slice(11, 19) };
      if (!wc) { s.guest = 'missing'; }
      else {
        try {
          s.url = String(wc.getURL()).slice(0, 60);
          s.filterCss = await wc.executeJavaScript(
            'getComputedStyle(document.documentElement).filter'
          );
          s.darkAttr = await wc.executeJavaScript(
            "document.documentElement.getAttribute('data-mb-dark') || ''"
          );
        } catch (e) { s.guestErr = String(e.message).slice(0, 80); }
        try { s.debuggerAttached = wc.debugger.isAttached(); } catch (_) { s.debuggerAttached = '?'; }
      }
      try {
        const img = await win.webContents.capturePage();
        s.luminance = avgLuminance(img);
      } catch (e) { s.shotErr = String(e.message).slice(0, 80); }
      result.samples.push(s);
      console.log('[diag] ' + label + ' -> ' + JSON.stringify(s));
      return s;
    }

    for (const wait of [3000, 4000, 4000, 4000]) { await sleep(wait); await sample('open'); }

    // 复现路径 2：reload 后夜间化是否还在
    await js("(function(){var wv=document.querySelector('webview.active');if(wv)wv.reload();return true;})()");
    result.events.push({ t: Date.now(), ev: 'reload' });
    for (const wait of [2500, 3500, 4000]) { await sleep(wait); await sample('reload'); }

    // 复现路径 3：再开一个新标签（同站）
    await js("createTab('https://www.zhihu.com/explore', true); true");
    result.events.push({ t: Date.now(), ev: 'createTab(explore)' });
    for (const wait of [3000, 4000, 4000]) { await sleep(wait); await sample('tab2'); }

    // 压力路径：连续快速开 4 个标签（前台/后台交替），模拟「有时」的时序竞争
    for (let i = 0; i < 4; i++) {
      const bg = i % 2 === 1;
      await js("createTab('https://www.zhihu.com/explore', " + (!bg) + "); true");
      result.events.push({ t: Date.now(), ev: 'stress-tab' + i, bg });
      await sleep(150);
    }
    for (const wait of [4000, 4000, 5000]) { await sleep(wait); await sample('stress'); }

    // 把每个 stress 标签逐个切到前台截图，检验后台标签的夜间化在显示时是否生效
    const tabUrls = await js("[...document.querySelectorAll('webview')].map(function(wv){return wv.getWebContentsId();})");
    result.guestIds = tabUrls;
    for (const gid of tabUrls) {
      await js("(function(){var wv=[...document.querySelectorAll('webview')].find(function(w){return w.getWebContentsId()===" + gid + "});if(wv)wv.className='webview active';return true;})()");
      await sleep(1800);
      await sample('switch-' + gid);
    }

    // webDark 调用记录（contextBridge 对象不可覆写，改为记录调用次数与结果摘要）
    try {
      result.nmLog = 'contextBridge 不可拦截，改由 debuggerAttached/filterCss 判定路径';
    } catch (e) { result.nmLog = String(e.message); }

    // 场景 A：带 referrer（about:blank 占位，window.open 转发的真实路径）
    await js("createTab('https://www.zhihu.com/explore', true, {referrer:'https://zhihu.com/'}); true");
    result.events.push({ t: Date.now(), ev: 'referrer-tab' });
    for (const wait of [2000, 3000, 4000]) { await sleep(wait); await sample('referrer'); }

    // 场景 B：页面还在加载中途才打开夜间开关（toggle-during-load）
    await js('settings.docDark = false; applyDocDarkToAllTabs(false); true');
    await js("createTab('https://www.zhihu.com/explore', true); true");
    result.events.push({ t: Date.now(), ev: 'dark-off-tab-created' });
    await sleep(700); // 页面仍在加载中
    await js('settings.docDark = true; applyDocDarkToAllTabs(false); true');
    result.events.push({ t: Date.now(), ev: 'night-on-mid-load' });
    for (const wait of [2500, 3500, 4000]) { await sleep(wait); await sample('midload'); }

    // 场景 C：跨站重定向链（http → https → 主域）
    await js("createTab('http://github.com/', true); true");
    result.events.push({ t: Date.now(), ev: 'redirect-chain-tab' });
    for (const wait of [3000, 4000, 4000]) { await sleep(wait); await sample('redirect'); }

    const light = result.samples.filter((s) => typeof s.luminance === 'number' && s.luminance > 170);
    const dark = result.samples.filter((s) => typeof s.luminance === 'number' && s.luminance <= 170);
    result.verdict = '亮样本 ' + light.length + ' / 暗样本 ' + dark.length +
      (light.length ? '；亮样本阶段: ' + light.map((s) => s.label + '(' + s.luminance + ',css=' + (s.filterCss || '?').slice(0, 30) + ',cdp=' + s.debuggerAttached + ')').join(' | ') : '（全程夜间化生效）');
    result.pass = light.length === 0;
    console.log('[diag] ' + result.verdict);
    save();
    // 用正常退出路径（will-quit 触发 web-dark 轨迹落盘），验证轨迹功能本身
    win.destroy();
    app.quit();
  } catch (e) {
    result.errors.push(String((e && e.stack) || e));
    save();
    console.error('[diag] FAILED: ' + String((e && e.message) || e));
    app.exit(1);
  }
});
