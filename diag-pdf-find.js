'use strict';
/**
 * 本地 PDF 阅读器「查找跳转到结果位置」端到端诊断（Electron）。
 *
 * 背景：阅读器的文本层是**懒加载**的（idle 调度逐页建），没建文本层的页面里
 * 没有文字，Chromium 的 findInPage 搜不到——书级 PDF 上就表现为「搜索无结果、
 * 也不会跳到结果位置」。修复后由阅读器自己扫文档定位命中页 → 建文本层 →
 * 高亮 + 跳转。
 *
 * 验证：
 *  1. 文本层未建（把 requestIdleCallback 停掉模拟「还没建到那一页」）时，
 *     查找仍能命中未建文本层的页面，并跳到该页、高亮命中文字；
 *  2. 宿主查找栏计数显示命中页码；
 *  3. 不存在的关键词 → 显示「无匹配」；
 *  4. 多个命中时「下一处 / 上一处」能换页；
 *  5. 普通网页的查找仍走 Chromium 的 findInPage（计数为 n / n）；
 *  6. 查找不改变 PDF 正文文本流（标注锚点是字符偏移，不能被污染）。
 *
 * 运行：electron --disable-gpu --no-sandbox diag-pdf-find.js
 * 结果：%TEMP%/mb-pdf-find-diag/result.json
 */

const { app, BrowserWindow, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-pdf-find-diag');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
app.setPath('userData', path.join(OUT_DIR, 'userdata'));

const cp = require('./content-protocol.js');
cp.registerPrivileges(protocol);
const PDFURL = require('./pdf-url.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = { cases: [], fails: [], errors: [] };
function check(name, cond, detail) {
  result.cases.push({ name, ok: !!cond, detail });
  if (!cond) result.fails.push(name + (detail ? ' :: ' + detail : ''));
}
function save() {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2));
  } catch (_) { /* ignore */ }
}
setTimeout(() => { result.errors.push('watchdog'); save(); app.exit(1); }, 180000);

async function makePdf(pages) {
  const body = [];
  for (let i = 1; i <= pages; i++) {
    if (i > 1) body.push('<div style="page-break-before:always"></div>');
    body.push('<h1>第' + i + '章 章节标题</h1><p style="font-size:22px">正文内容关键词标记' + i + '号。</p>');
  }
  const maker = new BrowserWindow({ width: 800, height: 1000, show: false });
  await maker.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<html><body>' + body.join('') + '</body></html>'));
  const buf = await maker.webContents.printToPDF({ printBackground: true });
  maker.destroy();
  return buf;
}

app.whenReady().then(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  cp.registerHandler(protocol);

  const win = new BrowserWindow({
    width: 1200, height: 850, show: false,
    webPreferences: {
      webviewTag: true,
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  const js = (code) => win.webContents.executeJavaScript(code);

  try {
    await win.loadFile(path.join(ROOT, 'index.html'));
    await sleep(1500);

    // ---- 20 页 PDF ----
    const pdfPath = path.join(OUT_DIR, 'find.pdf');
    fs.writeFileSync(pdfPath, await makePdf(20));
    const viewerUrl = PDFURL.buildPdfViewUrl(pdfPath);

    await js(`(() => {
      window.__pdfFind = { found: [] };
      createTab(${JSON.stringify(viewerUrl)});
      const wvs = document.querySelectorAll('webview');
      const wv = wvs[wvs.length - 1];
      // 停掉阅读器的 idle 文本层构建 → 模拟「还没建到那一页」的长文档场景
      wv.addEventListener('dom-ready', () => {
        try {
          wv.executeJavaScript('window.requestIdleCallback = function(){ return 0; }; true');
        } catch (_) { /* ignore */ }
      });
      wv.addEventListener('found-in-page', (e) => {
        window.__pdfFind.found.push(JSON.parse(JSON.stringify(e.result || {})));
      });
      return true;
    })()`);

    // 等阅读器骨架就绪（页数已知）
    let state = null;
    for (let i = 0; i < 60; i++) {
      await sleep(300);
      const st = await js(`(async () => {
        const wvs = document.querySelectorAll('webview');
        const wv = wvs[wvs.length - 1];
        if (!wv) return null;
        return wv.executeJavaScript('window.__mbPdfViewer && window.__mbPdfViewer.getState ? JSON.stringify(window.__mbPdfViewer.getState()) : null');
      })()`).catch(() => null);
      if (st) {
        try { state = JSON.parse(st); } catch (_) { state = null; }
        if (state && state.total === 20) break;
      }
    }
    check('阅读器就绪（20 页）', !!(state && state.total === 20), JSON.stringify(state));

    // 确认文本层确实没建（否则测不到「未建页面也能搜到」这条）
    const builtLayers = await js(`(async () => {
      const wvs = document.querySelectorAll('webview');
      return wvs[wvs.length - 1].executeJavaScript('document.querySelectorAll(".textLayer span").length');
    })()`).catch(() => -1);
    check('诊断前置：文本层尚未构建', builtLayers === 0, 'spans=' + builtLayers);

    const textBefore = await js(`(async () => {
      const wvs = document.querySelectorAll('webview');
      return wvs[wvs.length - 1].executeJavaScript('[document.body.textContent.length, Array.from(document.querySelectorAll(".textLayer")).reduce((n, l) => n + (l.textContent || "").length, 0)].join(",")');
    })()`).catch(() => '');
    const bodyBefore = Number(String(textBefore).split(',')[0]) || 0;
    const layerBefore = Number(String(textBefore).split(',')[1]) || 0;

    // ---- 1) 查找未建文本层的页面 → 命中并跳转 ----
    await js(`(() => {
      const inp = document.getElementById('find-input');
      inp.value = '关键词标记15';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(3000);

    const hit = await js(`(async () => {
      const wvs = document.querySelectorAll('webview');
      const wv = wvs[wvs.length - 1];
      const g = await wv.executeJavaScript(\`JSON.stringify({
        scrollY: Math.round(window.scrollY),
        page: window.__mbPdfViewer.getState().page,
        marks: document.querySelectorAll('.textLayer span.mb-find-hit').length,
        spans: document.querySelectorAll('.textLayer span').length,
        layers: document.querySelectorAll('.textLayer').length,
        bodyLen: document.body.textContent.length,
        layerLen: Array.from(document.querySelectorAll('.textLayer')).reduce((n, l) => n + (l.textContent || '').length, 0)
      })\`);
      const count = document.getElementById('find-count');
      return { guest: JSON.parse(g), count: count ? count.textContent : '' };
    })()`).catch(() => null);

    check('未建文本层的页面也能查到并跳转', !!(hit && hit.guest.page >= 14 && hit.guest.page <= 16),
      JSON.stringify(hit));
    check('跳到命中页（页面滚动到位）', !!(hit && hit.guest.scrollY > 0), JSON.stringify(hit));
    check('命中处有高亮', !!(hit && hit.guest.marks >= 1), JSON.stringify(hit));
    check('宿主查找栏显示命中页码', !!(hit && /15/.test(hit.count || '')), JSON.stringify(hit));
    // 查找只允许带来「命中页自己的正文」（文本层被建好），不得插入任何额外文本：
    // 正文增长必须与文本层增长完全一致。
    const bodyGrow = hit ? hit.guest.bodyLen - bodyBefore : -1;
    const layerGrow = hit ? hit.guest.layerLen - layerBefore : -1;
    check('查找不插入额外文本（正文增长 = 文本层增长）', bodyGrow === layerGrow && bodyGrow >= 0,
      'bodyGrow=' + bodyGrow + ' layerGrow=' + layerGrow);
    check('命中页文本层已建好（页数不变，仅新增该页文本）',
      !!(hit && hit.guest.layers === 20 && hit.guest.spans > 0), JSON.stringify(hit));

    // ---- 2) 不存在的关键词 → 无匹配 ----
    await js(`(() => {
      const inp = document.getElementById('find-input');
      inp.value = '这个词肯定不存在xyzzy';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(2500);
    const noHit = await js(`(() => {
      const count = document.getElementById('find-count');
      return { count: count ? count.textContent : '', empty: count ? count.classList.contains('empty') : false };
    })()`).catch(() => null);
    check('不存在的关键词显示无匹配', !!(noHit && /无匹配/.test(noHit.count || '')), JSON.stringify(noHit));

    // ---- 3) 多个命中：下一处 / 上一处能换页 ----
    await js(`(() => {
      const inp = document.getElementById('find-input');
      inp.value = '正文内容';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(2500);
    const first = await js(`(async () => {
      const wvs = document.querySelectorAll('webview');
      return wvs[wvs.length - 1].executeJavaScript('window.__mbPdfViewer.getState().page');
    })()`).catch(() => -1);
    await js("document.getElementById('find-next').click(); true");
    await sleep(2500);
    const second = await js(`(async () => {
      const wvs = document.querySelectorAll('webview');
      return wvs[wvs.length - 1].executeJavaScript('window.__mbPdfViewer.getState().page');
    })()`).catch(() => -1);
    check('下一处能换到另一页', second > first, 'first=' + first + ' second=' + second);
    await js("document.getElementById('find-prev').click(); true");
    await sleep(2500);
    const back = await js(`(async () => {
      const wvs = document.querySelectorAll('webview');
      return wvs[wvs.length - 1].executeJavaScript('window.__mbPdfViewer.getState().page');
    })()`).catch(() => -1);
    check('上一处能退回原页', back === first, 'back=' + back + ' first=' + first);

    // ---- 4) 查找提前建好文本层后，后台构建不得重复渲染（正文不能出现两遍）----
    const pdf60Path = path.join(OUT_DIR, 'find60.pdf');
    fs.writeFileSync(pdf60Path, await makePdf(60));
    const viewerUrl60 = PDFURL.buildPdfViewUrl(pdf60Path);
    await js(`(() => {
      createTab(${JSON.stringify(viewerUrl60)});
      return true;
    })()`);
    // 等骨架就绪（页数已知），不等文本层建完
    for (let i = 0; i < 60; i++) {
      await sleep(200);
      const st = await js(`(async () => {
        const wvs = document.querySelectorAll('webview');
        const wv = wvs[wvs.length - 1];
        if (!wv) return null;
        return wv.executeJavaScript('window.__mbPdfViewer && window.__mbPdfViewer.getState ? JSON.stringify(window.__mbPdfViewer.getState()) : null');
      })()`).catch(() => null);
      if (st) {
        try { const o = JSON.parse(st); if (o && o.total === 60) break; } catch (_) { /* ignore */ }
      }
    }
    // 暂停后台的 idle 文本层构建：让「查找」先建命中页的文本层，
    // 之后恢复构建——这样才能确定性地验证构建不会把该页再渲染一遍。
    await js(`(async () => {
      const wvs = document.querySelectorAll('webview');
      const wv = wvs[wvs.length - 1];
      return wv.executeJavaScript(\`(() => {
        if (window.__realRIC) return 'already';
        window.__realRIC = window.requestIdleCallback;
        window.__idleQueue = [];
        window.requestIdleCallback = function (fn) { window.__idleQueue.push(fn); return 0; };
        window.__resumeIdle = function () {
          const q = window.__idleQueue || [];
          window.__idleQueue = [];
          window.requestIdleCallback = window.__realRIC;
          for (const fn of q) { try { window.__realRIC(fn); } catch (e) { /* ignore */ } }
          return true;
        };
        return 'paused';
      })()\`).then(String);
    })()`);
    await sleep(300);
    // 查找第 50 页的关键词（后台构建此刻停着，该页文本层只能由查找来建）
    await js(`(() => {
      const inp = document.getElementById('find-input');
      inp.value = '关键词标记50';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(2500);
    const midState = await js(`(async () => {
      const wvs = document.querySelectorAll('webview');
      const wv = wvs[wvs.length - 1];
      const g = await wv.executeJavaScript(\`(() => {
        const t = document.body.textContent;
        const count = (s, sub) => { let n = 0, i = 0; while ((i = s.indexOf(sub, i)) >= 0) { n++; i += sub.length; } return n; };
        const p50 = document.querySelectorAll('.page')[49];
        return JSON.stringify({
          titles: count(t, '章节标题'),
          spans50: p50 ? p50.querySelectorAll('.textLayer span').length : -1,
          marks: document.querySelectorAll('.textLayer span.mb-find-hit').length,
          page: window.__mbPdfViewer.getState().page
        });
      })()\`);
      const count = document.getElementById('find-count');
      return { guest: JSON.parse(g), count: count ? count.textContent : '' };
    })()`).catch(() => null);
    check('查找命中第 50 页（阶段中间态）',
      !!(midState && midState.guest.page >= 49 && midState.guest.page <= 51 && midState.guest.marks >= 1),
      JSON.stringify(midState));
    // 恢复后台构建，让它走完剩下的页（应当跳过已建好的第 50 页）
    await js(`(async () => {
      const wvs = document.querySelectorAll('webview');
      const wv = wvs[wvs.length - 1];
      return wv.executeJavaScript('window.__resumeIdle ? window.__resumeIdle() : false');
    })()`);
    await sleep(500);
    // 等全部文本层建完
    for (let i = 0; i < 90; i++) {
      await sleep(500);
      const ready = await js(`(async () => {
        const wvs = document.querySelectorAll('webview');
        const wv = wvs[wvs.length - 1];
        return wv.executeJavaScript('window.__mbPdfViewer && window.__mbPdfViewer.getState ? window.__mbPdfViewer.getState().ready : false');
      })()`).catch(() => false);
      if (ready === true) break;
    }
    const dupProbe = "(() => { const t = document.body.textContent;" +
      " const count = (s, sub) => { let n = 0, i = 0; while ((i = s.indexOf(sub, i)) >= 0) { n++; i += sub.length; } return n; };" +
      " const p50 = document.querySelectorAll('.page')[49];" +
      " return JSON.stringify({ titles: count(t, '章节标题'), mark50: count(t, '关键词标记50')," +
      " spans50: p50 ? p50.querySelectorAll('.textLayer span').length : -1," +
      " ready: window.__mbPdfViewer.getState().ready }); })()";
    const dup = await js("(async () => { const wvs = document.querySelectorAll('webview'); const v = wvs[wvs.length - 1]; return v.executeJavaScript(" + JSON.stringify(dupProbe) + ").then(JSON.parse); })()").catch(() => null);
    check('查找提前建文本层后，后台构建不重复渲染（每页正文只出现一次）',
      !!(dup && dup.titles === 60 && dup.mark50 === 1), JSON.stringify(dup));

    // ---- 5) 普通网页仍走 Chromium 的 findInPage ----
    const plainUrl = 'data:text/html;charset=utf-8,' +
      encodeURIComponent('<html><body><p>zzqqxx 唯一词</p></body></html>');
    await js(`(() => {
      window.__pdfFind.found = [];
      createTab(${JSON.stringify(plainUrl)});
      return true;
    })()`);
    await sleep(2500);
    await js(`(() => {
      const inp = document.getElementById('find-input');
      inp.value = 'zzqqxx';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(2000);
    let webFind = null;
    try {
      webFind = await js(`(() => {
        const wv = document.querySelector('webview.active');
        return {
          url: wv && wv.getURL ? String(wv.getURL()) : '',
          count: (document.getElementById('find-count') || {}).textContent || '',
          found: window.__pdfFind.found
        };
      })()`);
    } catch (e) {
      webFind = { error: String((e && e.message) || e) };
    }
    check('普通网页查找仍由 Chromium 完成（计数 n / n）',
      !!(webFind && /1\s*\/\s*1/.test(webFind.count || '')), JSON.stringify(webFind));
  } catch (e) {
    result.errors.push((e && e.stack) || String(e));
  } finally {
    result.pass = result.fails.length === 0 && result.errors.length === 0;
    save();
    console.log('DIAG_PDF_FIND ' + JSON.stringify(result.fails));
    try { if (win) win.destroy(); } catch (_) { /* ignore */ }
    app.quit();
  }
}).catch((e) => {
  result.errors.push((e && e.stack) || String(e));
  save();
  console.error(e);
  app.exit(1);
});
