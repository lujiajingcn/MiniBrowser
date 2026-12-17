'use strict';

/**
 * 全文视野端到端诊断（Electron 主进程，无需窗口）。
 *
 * 用真实的 C++ Primer PDF 走完整链路：
 *  1. 后台构建索引（utility process 里的 pdf.js 全文提取，空文本页只标记不 OCR）
 *  2. 目录 / 全书页数 / 图片页数量
 *  3. 关键词检索（中文 + 英文）
 *  4. 按页范围分段读取
 *  5. 索引复用与 IPC 注册（status / search / outline / read-pages）
 *
 * 同时量化耗时，验证「全文索引不慢、打开阅读器不受影响」。
 *
 * 运行：electron --no-sandbox diag-book-index.js
 * 结果：%TEMP%/mb-book-diag/result.json
 */

const { app } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = __dirname;
const OUT_DIR = path.join(os.tmpdir(), 'mb-book-diag');
const STORE_DIR = path.join(OUT_DIR, 'store');
const RESULT_FILE = path.join(OUT_DIR, 'result.json');
const PDF_FILE = 'E:/Downloads/C++Primer中文版第5版-重制文字版.pdf';

process.env.MB_BOOK_INDEX_DIR = STORE_DIR;

const B = require('./book-index.js');
const P = require('./agent-protocol.js');

const result = {
  at: new Date().toISOString(),
  pdfExists: false,
  build: null,
  outline: null,
  searchCn: null,
  searchEn: null,
  readPages: null,
  reload: null,
  toolSchema: null,
  errors: [],
  pass: false
};

function saveResult() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(RESULT_FILE, JSON.stringify(result, null, 2), 'utf8');
}

app.whenReady().then(async () => {
  try {
    result.pdfExists = fs.existsSync(PDF_FILE);
    if (!result.pdfExists) {
      result.errors.push('测试 PDF 不存在：' + PDF_FILE);
    } else {
      const url = pathToFileURL(PDF_FILE).href;
      const docKey = B.computeDocKey(url);

      // 1. 构建（真实 utility process）
      const t0 = Date.now();
      const built = await B.buildIndex({ url, docKey, filePath: PDF_FILE, title: 'C++ Primer 中文版' });
      const buildMs = Date.now() - t0;
      if (!built.ok) result.errors.push('构建失败：' + built.error);
      result.build = Object.assign({ elapsedMs: buildMs }, built);

      // 2. 目录
      const outline = B.bookOutline(docKey);
      result.outline = outline.ok
        ? { totalPages: outline.totalPages, chars: outline.chars, imagePages: outline.imagePages, outlineCount: outline.outline.length, first: outline.outline.slice(0, 5) }
        : { error: outline.error };
      if (!outline.ok) result.errors.push('目录失败：' + outline.error);

      // 3. 检索（中文 + 英文）
      const s1 = B.searchBook(docKey, '指针', 5);
      result.searchCn = s1.ok ? { totalHits: s1.totalHits, top: s1.results.slice(0, 3).map((r) => ({ page: r.page, snippet: r.snippet.slice(0, 80) })) } : { error: s1.error };
      if (!s1.ok) result.errors.push('中文检索失败：' + s1.error);
      const s2 = B.searchBook(docKey, 'class template', 5);
      result.searchEn = s2.ok ? { totalHits: s2.totalHits, top: s2.results.slice(0, 3).map((r) => ({ page: r.page })) } : { error: s2.error };
      if (!s2.ok) result.errors.push('英文检索失败：' + s2.error);

      // 4. 分段读取（取目录里的前几页或 1~5 页）
      const rd = B.readBookPages(docKey, 1, 5);
      result.readPages = rd.ok ? { start: rd.start, end: rd.end, textLen: rd.text.length, imagePages: rd.imagePages } : { error: rd.error };
      if (!rd.ok) result.errors.push('分段读取失败：' + rd.error);

      // 5. 复用：文件未变应命中缓存，不重复提取
      const t1 = Date.now();
      const again = await B.buildIndex({ url, docKey, filePath: PDF_FILE });
      result.reload = { cached: !!again.cached, elapsedMs: Date.now() - t1 };
      if (!again.cached) result.errors.push('索引复用失败：文件未变却重新构建');

      // 6. 工具 schema / 参数校验
      const names = P.TOOL_DEFINITIONS.map((t) => t.function.name);
      const need = ['search_book', 'read_book_pages', 'book_outline'];
      result.toolSchema = {
        defined: need.every((n) => names.includes(n)),
        allowed: need.every((n) => P.ALLOWED_TOOLS.has(n)),
        safe: need.every((n) => P.toolNeedsApproval(n) === false),
        parseQuery: P.parseToolArguments('search_book', JSON.stringify({ query: '指针' })),
        rejectLongRead: P.parseToolArguments('read_book_pages', JSON.stringify({ start: 1, end: 100 }))
      };
      if (!result.toolSchema.defined) result.errors.push('三个工具未注册到工具清单');
      if (!result.toolSchema.allowed) result.errors.push('三个工具未进白名单');
      if (!result.toolSchema.safe) result.errors.push('三个工具不是只读');
      if (result.toolSchema.rejectLongRead.ok !== false) result.errors.push('read_book_pages 未拦截超过 40 页的请求');
    }
  } catch (e) {
    result.errors.push('主流程：' + ((e && e.stack) || String(e)));
  } finally {
    result.pass =
      result.pdfExists &&
      !!result.build && result.build.ok === true &&
      result.build.totalPages > 100 &&
      !!result.outline && result.outline.totalPages > 100 &&
      !!result.searchCn && result.searchCn.totalHits > 0 &&
      !!result.searchEn && result.searchEn.totalHits > 0 &&
      !!result.readPages && result.readPages.textLen > 0 &&
      !!result.reload && result.reload.cached === true &&
      !!result.toolSchema && result.toolSchema.defined && result.toolSchema.allowed &&
      result.errors.length === 0;
    saveResult();
    console.log('DIAG_BOOK_RESULT ' + JSON.stringify({
      pass: result.pass,
      build: result.build,
      outline: result.outline,
      searchCn: result.searchCn,
      searchEn: result.searchEn,
      readPagesOk: !!(result.readPages && result.readPages.textLen > 0),
      reload: result.reload,
      toolSchema: result.toolSchema,
      errors: result.errors
    }));
    try { app.quit(); } catch (_) { /* ignore */ }
  }
});
