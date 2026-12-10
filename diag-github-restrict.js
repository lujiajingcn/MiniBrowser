'use strict';

/**
 * 诊断：MiniBrowser 访问 github.com 返回 "Access to this site has been restricted."
 *
 * 【目的】在真实 Electron 31.7.7 环境里加载 github.com，对比三种出口配置：
 *   A DIRECT（Electron 默认，不读环境变量代理）
 *   B 环境变量里的代理（HTTP_PROXY / HTTPS_PROXY）
 *   C 显式指定 GitHub 官方 IP + Host（绕过 DNS，仅参考）
 * 每种记录：resolveProxy、请求头、响应状态码、页面 title / 是否限制页。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron --disable-gpu --no-sandbox diag-github-restrict.js
 * 输出：diag-github-restrict.json
 */

const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'diag-github-restrict.json');
process.env.MB_USER_DATA_DIR = path.join(os.tmpdir(), 'minibrowser-diag-github-restrict');
process.env.MB_SHOW_PORT = '39329';

const URL_TARGET = 'https://github.com/';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
const report = {
  at: new Date().toISOString(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  envProxy,
  cases: {}
};

function dump() {
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf-8');
}

async function probe(label, proxyConfig) {
  const ses = session.fromPartition('diag-' + label);
  const rec = { resolveProxy: '', requests: [], responses: [], final: {} };
  report.cases[label] = rec;
  dump();

  // 设置代理
  if (proxyConfig) {
    try {
      await ses.setProxy(proxyConfig);
    } catch (e) {
      rec.proxyError = (e && e.message) || String(e);
      dump();
    }
  }

  try {
    rec.resolveProxy = await ses.resolveProxy(URL_TARGET);
  } catch (e) {
    rec.resolveProxy = 'ERR: ' + (e && e.message ? e.message : String(e));
  }
  dump();

  ses.webRequest.onBeforeSendHeaders({ urls: ['https://github.com/*'] }, (details, callback) => {
    if (details.resourceType === 'mainFrame' || details.url === URL_TARGET) {
      rec.requests.push({
        url: details.url,
        method: details.method,
        'User-Agent': details.requestHeaders['User-Agent'] ||
          details.requestHeaders['user-agent'] || '',
        'Accept-Language': details.requestHeaders['Accept-Language'] ||
          details.requestHeaders['accept-language'] || '',
        'Sec-Fetch-Mode': details.requestHeaders['Sec-Fetch-Mode'] || ''
      });
      dump();
    }
    callback({ requestHeaders: details.requestHeaders });
  });

  ses.webRequest.onHeadersReceived({ urls: ['https://github.com/*'] }, (details, callback) => {
    if (details.resourceType === 'mainFrame' || details.url === URL_TARGET) {
      rec.responses.push({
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
    webPreferences: { nodeIntegration: false, contextIsolation: true, session: ses }
  });

  let settled = false;
  const finish = async () => {
    if (settled) return;
    settled = true;
    try {
      rec.final = await win.webContents.executeJavaScript(`(function(){
        var body = document.body ? (document.body.innerText || '') : '';
        return {
          title: document.title,
          url: location.href,
          bodyHead: body.slice(0, 240),
          restricted: /Access to this site has been restricted/i.test(body)
        };
      })()`, true);
    } catch (e) {
      rec.final = { error: (e && e.message) || String(e) };
    }
    dump();
    win.destroy();
    await wait(200);
  };

  win.webContents.on('did-finish-load', () => setTimeout(finish, 600));
  win.webContents.on('did-fail-load', (e, code, desc) => {
    rec.final = { didFailLoad: true, code, desc };
    dump();
    finish();
  });
  win.loadURL(URL_TARGET);
  setTimeout(finish, 15000);
  await wait(16000);
}

app.whenReady().then(async () => {
  await probe('A_direct', { mode: 'direct' });

  if (envProxy) {
    let host = envProxy.replace(/^https?:\/\//, '').replace(/\/$/, '');
    await probe('B_envproxy', { mode: 'fixed_servers', rules: { proxy: host } });
  }

  report.done = true;
  dump();
  app.quit();
});
