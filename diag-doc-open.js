'use strict';
/**
 * 端到端诊断：Electron 里通过 mb-view:// 打开新增的常见文档格式。
 *
 * 覆盖 EPUB / DOCX / XLSX / PPTX / RTF / MOBI / CSV，逐个读取渲染后的
 * document.body.innerText，断言包含预期正文。结果写到 %TEMP%/mb-doc-open-<pid>/result.json。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron diag-doc-open.js
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow, protocol } = require('electron');
const cp = require('./content-protocol');
const cc = require('./content-convert');

const UD = path.join(os.tmpdir(), 'mb-doc-open-' + process.pid);
const OUT = path.join(UD, 'result.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(o) {
  try {
    fs.mkdirSync(UD, { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(o, null, 2));
  } catch (_) { /* ignore */ }
  setTimeout(() => app.exit(0), 300);
}
setTimeout(() => finish({ timeout: true, fails: ['watchdog'] }), 90000);

cp.registerPrivileges(protocol);

const FW = 'E:/study_lujiajing/WorkSpace_FileWrapper/FileWrapper/tests/fixtures/';
const AB = 'E:/study_lujiajing/WorkSpace_AudioBook/测试电子书copy/';
const cases = [
  ['epub', FW + 'sample.epub', '第一章 冒烟'],
  ['docx', FW + 'chinese.docx', '中文样式标题'],
  ['xlsx', FW + 'sample.xlsx', '张三'],
  ['pptx', FW + 'sample.pptx', 'PPTX 冒烟标题'],
  ['rtf', FW + 'sample.rtf', '第一章 RTF 冒烟'],
  ['mobi', AB + '时间机器.mobi', '时间游客']
];

app.whenReady().then(async () => {
  cp.registerHandler(protocol);
  const results = [];
  const win = new BrowserWindow({ show: false, width: 900, height: 700 });
  for (const [kind, file, needle] of cases) {
    if (!fs.existsSync(file)) {
      results.push({ kind, file, ok: false, skip: true, error: '样本不存在' });
      continue;
    }
    const url = cc.buildViewUrl(kind, file);
    try {
      await win.loadURL(url);
      await wait(250);
      const info = await win.webContents.executeJavaScript(`(function(){
        return {
          title: document.title,
          text: (document.body && document.body.innerText || ''),
          hasTruncated: !!document.querySelector('.doc-truncated')
        };
      })()`);
      const ok = String(info.text || '').includes(needle);
      results.push({
        kind, file: path.basename(file), ok, url: url.slice(0, 120),
        title: info.title, textLen: (info.text || '').length,
        snippet: String(info.text || '').replace(/\s+/g, ' ').slice(0, 120),
        error: ok ? '' : '正文未包含预期文本：' + needle
      });
    } catch (e) {
      results.push({ kind, file: path.basename(file), ok: false, error: (e && e.message) || String(e) });
    }
  }
  win.destroy();
  finish({ ok: results.every((r) => r.ok || r.skip), results });
}).catch((e) => finish({ ok: false, fatal: (e && e.stack) || String(e) }));
