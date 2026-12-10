'use strict';

/**
 * 验证：注入 --host-resolver-rules 后，Electron 真实加载 github.com 的结果。
 *
 * 用法：
 *   env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox \
 *     --host-resolver-rules="MAP github.com 140.82.112.3" \
 *     diag-github-verify.js
 * 输出：diag-github-verify.json
 */
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'diag-github-verify.json');
process.env.MB_USER_DATA_DIR = path.join(os.tmpdir(), 'minibrowser-diag-github-verify');
process.env.MB_SHOW_PORT = '39330';

const URL_TARGET = 'https://github.com/';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const report = {
  at: new Date().toISOString(),
  hostResolverRules: app.commandLine.getSwitchValue('host-resolver-rules'),
  responses: [],
  final: {}
};
function dump() { fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf-8'); }
dump();

app.whenReady().then(async () => {
  const ses = session.defaultSession;
  ses.webRequest.onHeadersReceived({ urls: ['https://github.com/*'] }, (details, callback) => {
    if (details.resourceType === 'mainFrame' || details.url === URL_TARGET) {
      report.responses.push({
        url: details.url,
        statusCode: details.statusCode,
        server: details.responseHeaders['server'] || details.responseHeaders['Server'] || ''
      });
      dump();
    }
    callback({});
  });

  const win = new BrowserWindow({
    width: 900, height: 600, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true }
  });
  let settled = false;
  const finish = async () => {
    if (settled) return;
    settled = true;
    try {
      report.final = await win.webContents.executeJavaScript(`(function(){
        var body = document.body ? (document.body.innerText || '') : '';
        return {
          title: document.title,
          url: location.href,
          restricted: /Access to this site has been restricted/i.test(body),
          bodyHead: body.slice(0, 160)
        };
      })()`, true);
    } catch (e) {
      report.final = { error: (e && e.message) || String(e) };
    }
    dump();
    setTimeout(() => app.quit(), 200);
  };
  win.webContents.on('did-finish-load', () => setTimeout(finish, 800));
  win.webContents.on('did-fail-load', (e, code, desc) => {
    report.final = { didFailLoad: true, code, desc };
    dump();
    finish();
  });
  win.loadURL(URL_TARGET);
  setTimeout(finish, 20000);
});
