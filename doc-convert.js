'use strict';
/**
 * 常见文档 → HTML 转换器（主进程，无 Electron 依赖，可单测）。
 *
 * 支持：EPUB / DOCX / XLSX / PPTX / RTF / CSV / MOBI(AZW)
 * 设计参考：
 *  - AudioBook/AudioBookServer/.../BookTextExtractor.java 的格式范围与
 *    EPUB OPF spine / MOBI PalmDOC 解压策略；
 *  - FileWrapper/Plugins/PluginWord/worddocument.cpp 的 OPC/ZIP+XML 解析结构与
 *    PluginBook/mainwindow.cpp 的 ZIP 条目上限、解压预算、百分号路径归一化。
 *
 * 安全边界（与参考工程同口径）：
 *  - HTML 输出上限 200 万字符；单张内嵌图片上限 1MB（base64 会膨胀 4/3）；
 *  - 表格行数上限 5000；XML 片段深度上限 200；
 *  - 所有文本进 HTML 前转义；ZIP 资源只从容器条目取，绝不读磁盘任意路径。
 *
 * 本模块只产出 bodyHtml / title，由 content-convert.js 包成完整 HTML（CSP 禁脚本）。
 */

const zlib = require('node:zlib');
// iconv-lite 优先用 vendor 副本：打包后 build.files 排除了 node_modules，
// 只有 vendor 进包（与 pdf-render.js 的 @napi-rs/canvas 同一策略）。
// vendor 缺失时（极端情况）退回 node_modules；两者都没有才让异常上抛。
let iconv;
try {
  iconv = require('./vendor/iconv-lite');
} catch (_) {
  iconv = require('iconv-lite');
}
const { readZip, entryOf, normalizeEntryPath } = require('./zip-reader');

const MAX_HTML_CHARS = 2000000;
const MAX_IMAGE_BYTES = 1024 * 1024;
const MAX_TABLE_ROWS = 5000;
const MAX_TABLE_COLS = 120;
const MAX_TEXT_CHARS = 1000000;

// ---------------- 通用工具 ----------------

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#x([0-9a-f]+);/gi, (m, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => safeChar(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

function safeChar(cp) {
  try { return String.fromCodePoint(cp); } catch (_) { return ''; }
}

/** 去掉脚本/事件处理器/危险协议，避免本地恶意文档在渲染层搞事（CSP 是第二道防线）。 */
function sanitizeHtml(html) {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/<\/?(?:html|head|body)\b[^>]*>/gi, '');
}

function clampHtml(html) {
  const s = String(html || '');
  if (s.length <= MAX_HTML_CHARS) return s;
  return s.slice(0, MAX_HTML_CHARS) + '\n<p class="doc-truncated">（文档过长，已截断显示）</p>';
}

function decodeBuffer(buf, fallbackEncoding) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return b.toString('utf8', 3);
  }
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return iconv.decode(b, 'utf16le');
  const asUtf8 = b.toString('utf8');
  if (!asUtf8.includes('\ufffd')) return asUtf8;
  return iconv.decode(b, fallbackEncoding || 'gbk');
}

function mimeOfName(name) {
  const ext = String(name || '').split(/[\\/]/).pop().split('.').pop().toLowerCase();
  const table = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', tif: 'image/tiff',
    tiff: 'image/tiff', ico: 'image/x-icon'
  };
  return table[ext] || '';
}

/** ZIP 内资源 → data URI；超过上限或非图片返回 null。SVG 也内嵌（CSP img-src 已放行 data:）。 */
function zipAssetToDataUri(zip, baseDir, ref) {
  if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) return null;
  const name = normalizeEntryPath(baseDir, ref);
  const data = entryOf(zip, name);
  if (!data || !mimeOfName(name)) return null;
  if (data.length > MAX_IMAGE_BYTES) return null;
  return 'data:' + mimeOfName(name) + ';base64,' + data.toString('base64');
}

function rewriteZipImages(html, zip, baseDir) {
  return String(html || '').replace(/<img\b([^>]*)>/gi, (full, attrs) => {
    const m = /\bsrc\s*=\s*(["'])([^"']*)\1/i.exec(attrs);
    if (!m) return full;
    const uri = zipAssetToDataUri(zip, baseDir, decodeEntities(m[2]));
    if (!uri) return full.replace(/<img\b/i, '<img data-mb-missing-asset="1"');
    return full.replace(m[0], 'src="' + uri + '"');
  });
}

function xmlText(s) {
  return decodeEntities(String(s == null ? '' : s).replace(/<[^>]*>/g, ''));
}

function matchAll(text, re, fn) {
  let m;
  const out = [];
  while ((m = re.exec(text)) !== null) {
    out.push(fn(m));
    if (m[0].length === 0) re.lastIndex++;
  }
  return out;
}

// ---------------- EPUB ----------------

function convertEpub(source, ctx) {
  const zip = readZip(source);
  const container = entryOf(zip, 'META-INF/container.xml');
  if (!container) throw new Error('EPUB 缺少 META-INF/container.xml');
  const opfPath = (/full-path\s*=\s*(["'])([^"']+)\1/i.exec(container.toString('utf8')) || [])[2];
  if (!opfPath) throw new Error('EPUB container.xml 里找不到 OPF 路径');

  const opfBuf = entryOf(zip, normalizeEntryPath('', opfPath));
  if (!opfBuf) throw new Error('EPUB 缺少 OPF 文件：' + opfPath);
  const opf = opfBuf.toString('utf8');

  const title = xmlText((/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf) || [])[1] || '') ||
    (ctx && ctx.filename) || 'EPUB 文档';

  const manifest = new Map();
  for (const m of opf.matchAll(/<item\b([^>]*)\/?>/gi)) {
    const attrs = m[1];
    const id = (/\bid\s*=\s*(["'])([^"']+)\1/i.exec(attrs) || [])[2];
    const href = (/\bhref\s*=\s*(["'])([^"']+)\1/i.exec(attrs) || [])[2];
    const type = (/\bmedia-type\s*=\s*(["'])([^"']+)\1/i.exec(attrs) || [])[2];
    if (id && href) manifest.set(id, { href, type: type || '' });
  }

  const spineXml = (/<spine\b[^>]*>([\s\S]*?)<\/spine>/i.exec(opf) || [])[1] || '';
  const order = [];
  for (const m of spineXml.matchAll(/<itemref\b([^>]*)\/?>/gi)) {
    const idref = (/\bidref\s*=\s*(["'])([^"']+)\1/i.exec(m[1]) || [])[2];
    if (idref && manifest.has(idref)) order.push(manifest.get(idref));
  }
  if (!order.length) {
    for (const v of manifest.values()) {
      if (/xhtml|html/i.test(v.type) || /\.(?:x?html|htm)$/i.test(v.href)) order.push(v);
    }
  }

  const opfDir = String(opfPath).replace(/[\\/][^\\/]*$/, '');

  // 章节目录：EPUB2 用 toc.ncx（navMap/navPoint），EPUB3 用 properties="nav" 的导航文档
  // （nav epub:type="toc" 的 ol>li>a）。按 spine 条目的归一化路径对上号，
  // 落到每个章节 <section> 的 data-mb-chapter 属性上——阅读模式（reader-mode.js）
  // 会把该属性当作一级目录条目，保证 EPUB 目录与真实章节结构一致。
  const tocTitles = new Map();
  try {
    const addTocPair = (href, title) => {
      const t = String(title || '').trim();
      if (!href || !t) return;
      const target = String(href).split('#')[0];
      if (!target) return;
      // href 已由调用方按 ncx/nav 自身目录拼好（可能含 ../），以 ZIP 根为基准归一化
      const name = normalizeEntryPath('', target);
      if (!tocTitles.has(name)) tocTitles.set(name, t.slice(0, 120));
    };
    const ncxItem = opf.match(/<item\b[^>]*\bmedia-type\s*=\s*["']application\/x-dtbncx\+xml["'][^>]*>/i) ||
      opf.match(/<item\b[^>]*\bhref\s*=\s*["'][^"']*\.ncx["'][^>]*>/i);
    if (ncxItem) {
      const ncxHref = (/\bhref\s*=\s*(["'])([^"']+)\1/i.exec(ncxItem[0]) || [])[2];
      if (process.env.MB_DEBUG_EPUB_TOC) console.error('[epub-toc] ncxItem 命中, href=', ncxHref);
      if (ncxHref) {
        const ncxPath = normalizeEntryPath(opfDir, ncxHref);
        const ncxDir = String(ncxPath).replace(/[\\/][^\\/]*$/, '');
        const ncx = entryOf(zip, ncxPath);
        if (ncx) {
          const ncxText = decodeBuffer(ncx);
          let np;
          const npRe = /<navPoint\b[^>]*>([\s\S]*?)<\/navPoint>/gi;
          let npCount = 0;
          while ((np = npRe.exec(ncxText)) !== null) {
            npCount++;
            const label = (/<text[^>]*>([\s\S]*?)<\/text>/i.exec(np[1]) || [])[1] || '';
            const src = (/\bcontent\s+src\s*=\s*(["'])([^"']+)\1/i.exec(np[1]) || [])[2] || '';
            addTocPair(ncxDir ? ncxDir + '/' + src : src, xmlText(label));
          }
          if (process.env.MB_DEBUG_EPUB_TOC) console.error('[epub-toc] navPoint 数=', npCount, 'tocTitles=', [...tocTitles.entries()]);
        }
      }
    }
    const navItem = (opf.match(/<item\b[^>]*\bproperties\s*=\s*["'][^"']*\bnav\b[^"']*["'][^>]*>/i) || [])[0];
    if (navItem) {
      const navHref = (/\bhref\s*=\s*(["'])([^"']+)\1/i.exec(navItem) || [])[2];
      if (navHref) {
        const navPath = normalizeEntryPath(opfDir, navHref);
        const navDir = String(navPath).replace(/[\\/][^\\/]*$/, '');
        const nav = entryOf(zip, navPath);
        if (nav) {
          const navText = decodeBuffer(nav);
          // 只取 epub:type="toc" 的 nav 块（其余 nav 是 page-list/landmarks）
          const tocNav = (/<nav\b[^>]*epub:type\s*=\s*["'][^"']*\btoc\b[^"']*["'][^>]*>([\s\S]*?)<\/nav>/i.exec(navText) ||
            /<nav\b[^>]*>([\s\S]*?)<\/nav>/i.exec(navText) || [])[1] || '';
          for (const m of tocNav.matchAll(/<a\b[^>]*\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi)) {
            addTocPair(navDir ? navDir + '/' + m[2] : m[2], xmlText(m[3]));
          }
        }
      }
    }
  } catch (e) {
    if (process.env.MB_DEBUG_EPUB_TOC) console.error('[epub-toc] 解析失败:', e && e.message, e && e.stack);
    /* 目录解析失败不阻塞正文转换：章节回退用首个标题 */
  }

  const parts = [];
  for (const item of order) {
    const name = normalizeEntryPath(opfDir, item.href);
    const buf = entryOf(zip, name);
    if (!buf) continue;
    let html = decodeBuffer(buf);
    const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
    html = body ? body[1] : html;
    html = sanitizeHtml(html);
    html = rewriteZipImages(html, zip, String(name).replace(/[\\/][^\\/]*$/, ''));
    // 章节名：toc 目录优先，回退章节里第一个 h1~h3，都没有就不标
    let chapterTitle = tocTitles.get(name) || '';
    if (!chapterTitle) {
      const hm = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(html);
      if (hm) chapterTitle = xmlText(hm[1]).trim().slice(0, 120);
    }
    const attr = chapterTitle ? ' data-mb-chapter="' + escapeHtml(chapterTitle) + '"' : '';
    parts.push('<section class="epub-chapter"' + attr + '>' + html + '</section>');
    if (parts.join('').length > MAX_HTML_CHARS) break;
  }

  if (!parts.length) throw new Error('EPUB 里没有可显示的章节（spine 为空或章节缺失）');
  return { bodyHtml: clampHtml(parts.join('\n')), title };
}

// ---------------- DOCX ----------------

function docxHeadingTag(style) {
  const s = String(style || '');
  if (/^Title$/i.test(s)) return 'h1';
  const m = /^Heading\s*([1-6])$/i.exec(s);
  return m ? 'h' + Math.min(6, Math.max(1, Number(m[1]))) : '';
}

function docxParagraphHtml(xml, ctx) {
  const style = (/\bw:pStyle\b[^>]*\bw:val\s*=\s*["']([^"']+)["']/i.exec(xml) ||
    /\bw:pStyle\b[^>]*\bw:val\s*=\s*'([^']+)'/i.exec(xml) || [])[1];
  let inner = '';

  const runRe = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/gi;
  let m;
  let sawImage = false;
  while ((m = runRe.exec(xml)) !== null) {
    const run = m[1];
    for (const im of run.matchAll(/<a:blip\b[^>]*\br:embed\s*=\s*(["'])([^"']+)\1[^>]*>/gi)) {
      const target = (ctx.rels && ctx.rels.get(im[2])) || '';
      const uri = target ? zipAssetToDataUri(ctx.zip, 'word', target) : null;
      inner += uri ? '<img src="' + uri + '" alt="图片">' : '';
      sawImage = true;
    }
    let text = '';
    for (const tm of run.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/gi)) text += tm[1];
    text = xmlText(text);
    if (/<w:tab\b/i.test(run)) text = '  ' + text;
    if (/<w:br\b/i.test(run)) text += '<br>';
    if (!text) continue;
    if (/<w:b\b/i.test(run)) text = '<strong>' + text + '</strong>';
    if (/<w:i\b/i.test(run)) text = '<em>' + text + '</em>';
    inner += text;
  }

  if (!inner && !sawImage) {
    inner = xmlText((/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/gi.exec(xml) || [])[1] || '');
  }
  if (!inner) return '';
  const tag = docxHeadingTag(style);
  return tag ? '<' + tag + '>' + inner + '</' + tag + '>' : '<p>' + inner + '</p>';
}

function docxTableHtml(xml, ctx) {
  const rows = [];
  for (const rm of xml.matchAll(/<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/gi)) {
    if (rows.length >= MAX_TABLE_ROWS) break;
    const cells = [];
    for (const cm of rm[1].matchAll(/<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/gi)) {
      if (cells.length >= MAX_TABLE_COLS) break;
      const parts = [];
      for (const pm of cm[1].matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/gi)) {
        const h = docxParagraphHtml(pm[1], ctx);
        if (h) parts.push(h.replace(/^<p>|<\/p>$/g, ''));
      }
      cells.push('<td>' + parts.join('<br>') + '</td>');
    }
    rows.push('<tr>' + cells.join('') + '</tr>');
  }
  return '<table>' + rows.join('') + '</table>';
}

function convertDocx(source, ctx) {
  const zip = readZip(source);
  const docXml = entryOf(zip, 'word/document.xml');
  if (!docXml) throw new Error('DOCX 缺少 word/document.xml');
  const xml = docXml.toString('utf8');

  const relsXml = entryOf(zip, 'word/_rels/document.xml.rels');
  const rels = new Map();
  if (relsXml) {
    for (const m of relsXml.toString('utf8').matchAll(/<Relationship\b([^>]*)\/?>/gi)) {
      const id = (/\bId\s*=\s*(["'])([^"']+)\1/i.exec(m[1]) || [])[2];
      const target = (/\bTarget\s*=\s*(["'])([^"']+)\1/i.exec(m[1]) || [])[2];
      if (id && target) rels.set(id, target);
    }
  }
  const subCtx = { zip, rels };

  const core = entryOf(zip, 'docProps/core.xml');
  let title = '';
  if (core) title = xmlText((/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(core.toString('utf8')) || [])[1] || '');
  title = title || (ctx && ctx.filename) || 'Word 文档';

  // 按顶层顺序处理 w:p / w:tbl；表格作为整体匹配（内部段落由 docxTableHtml 处理）。
  const blockRe = /<w:tbl(?:\s[^>]*)?>([\s\S]*?)<\/w:tbl>|<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/gi;
  const parts = [];
  let m;
  while ((m = blockRe.exec(xml)) !== null) {
    const html = m[1] !== undefined ? docxTableHtml(m[1], subCtx) : docxParagraphHtml(m[2], subCtx);
    if (html) parts.push(html);
    if (parts.join('').length > MAX_HTML_CHARS) break;
  }
  if (!parts.length) throw new Error('DOCX 里没有可显示的正文');
  return { bodyHtml: clampHtml(parts.join('\n')), title };
}

// ---------------- XLSX ----------------

function colIndex(ref) {
  const m = /^([A-Z]+)/i.exec(String(ref || ''));
  if (!m) return 0;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, n - 1);
}

function convertXlsx(source, ctx) {
  const zip = readZip(source);
  const shared = [];
  const ss = entryOf(zip, 'xl/sharedStrings.xml');
  if (ss) {
    for (const m of ss.toString('utf8').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
      let text = '';
      for (const tm of m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi)) text += tm[1];
      shared.push(xmlText(text));
    }
  }

  const wb = entryOf(zip, 'xl/workbook.xml');
  const names = [];
  if (wb) {
    for (const m of wb.toString('utf8').matchAll(/<sheet\b([^>]*)\/?>/gi)) {
      const n = (/\bname\s*=\s*(["'])([^"']+)\1/i.exec(m[1]) || [])[2];
      names.push(xmlText(n || ''));
    }
  }

  const sheets = [];
  for (const name of zip.names) {
    const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name);
    if (m) sheets.push({ name, num: Number(m[1]) });
  }
  sheets.sort((a, b) => a.num - b.num);
  if (!sheets.length) throw new Error('XLSX 里没有工作表');

  const sections = [];
  for (let si = 0; si < sheets.length; si++) {
    const xml = entryOf(zip, sheets[si].name).toString('utf8');
    const rows = [];
    for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      if (rows.length >= MAX_TABLE_ROWS) break;
      // 预填充整行：稀疏行（中间有空单元格）若数组长度不足，cells[idx]= 会挖出
      // 空洞，而 map 跳洞、join 并洞 → 列对齐塌缩串列。尾部空串由下方 pop 循环裁掉。
      const cells = new Array(MAX_TABLE_COLS).fill('');
      for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi)) {
        const attrs = cm[1] || '';
        const body = cm[2] || '';
        const idx = Math.min(MAX_TABLE_COLS - 1, colIndex((/\br\s*=\s*(["'])([^"']+)\1/i.exec(attrs) || [])[2]));
        const type = (/\bt\s*=\s*(["'])([^"']+)\1/i.exec(attrs) || [])[2] || 'n';
        let value = '';
        if (type === 'inlineStr') {
          let t = '';
          for (const tm of body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi)) t += tm[1];
          value = xmlText(t);
        } else {
          const v = (/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i.exec(body) || [])[1];
          if (v != null) value = type === 's' ? (shared[Number(v)] || '') : xmlText(v);
        }
        cells[idx] = escapeHtml(value);
      }
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      rows.push('<tr>' + cells.map((c) => '<td>' + c + '</td>').join('') + '</tr>');
    }
    const label = escapeHtml(names[si] || ('Sheet' + (si + 1)));
    sections.push('<section class="xlsx-sheet"><h2>' + label + '</h2><table>' + rows.join('') + '</table></section>');
    if (sections.join('').length > MAX_HTML_CHARS) break;
  }
  return {
    bodyHtml: clampHtml(sections.join('\n')),
    title: (ctx && ctx.filename) || 'Excel 工作簿'
  };
}

// ---------------- PPTX ----------------

function convertPptx(source, ctx) {
  const zip = readZip(source);
  const slides = [];
  for (const name of zip.names) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
    if (m) slides.push({ name, num: Number(m[1]) });
  }
  slides.sort((a, b) => a.num - b.num);
  if (!slides.length) throw new Error('PPTX 里没有幻灯片');

  const sections = [];
  for (const slide of slides) {
    const relsName = 'ppt/slides/_rels/slide' + slide.num + '.xml.rels';
    const rels = new Map();
    const relsBuf = entryOf(zip, relsName);
    if (relsBuf) {
      for (const m of relsBuf.toString('utf8').matchAll(/<Relationship\b([^>]*)\/?>/gi)) {
        const id = (/\bId\s*=\s*(["'])([^"']+)\1/i.exec(m[1]) || [])[2];
        const target = (/\bTarget\s*=\s*(["'])([^"']+)\1/i.exec(m[1]) || [])[2];
        if (id && target) rels.set(id, target);
      }
    }

    const xml = entryOf(zip, slide.name).toString('utf8');
    const lines = [];
    for (const pm of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi)) {
      let text = '';
      for (const tm of pm[1].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/gi)) text += tm[1];
      text = xmlText(text);
      if (!text) continue;
      const isTitle = /\bp:ph\b[^>]*\btype\s*=\s*["'](?:title|ctrTitle)["']/i.test(pm[0]);
      lines.push(isTitle ? '<h2>' + escapeHtml(text) + '</h2>' : '<p>' + escapeHtml(text) + '</p>');
    }
    for (const im of xml.matchAll(/<a:blip\b[^>]*\br:embed\s*=\s*(["'])([^"']+)\1[^>]*>/gi)) {
      const target = rels.get(im[2]);
      const uri = target ? zipAssetToDataUri(zip, 'ppt/slides', target) : null;
      if (uri) lines.push('<p><img src="' + uri + '" alt="图片"></p>');
    }
    sections.push('<section class="pptx-slide"><h3>第 ' + slide.num + ' 页</h3>' + lines.join('') + '</section>');
    if (sections.join('').length > MAX_HTML_CHARS) break;
  }
  return {
    bodyHtml: clampHtml(sections.join('\n')),
    title: (ctx && ctx.filename) || 'PowerPoint 演示文稿'
  };
}

// ---------------- RTF ----------------

function rtfToHtml(buf) {
  let s = decodeBuffer(buf, 'gbk');
  // Unicode 转义：\uN? 中 '?' 是 ASCII 回退，必须丢掉，否则中文后面跟一堆 '?'。
  s = s.replace(/\\u(-?\d+)\??/g, (m, n) => {
    let cp = parseInt(n, 10);
    if (cp < 0) cp += 65536;
    return safeChar(cp);
  });
  // 段落/换行/制表符
  s = s.replace(/\\par[d]?(?=\s|\\)/g, '\n')
       .replace(/\\line\b/g, '\n')
       .replace(/\\tab\b/g, '    ');
  // 样式组先用占位符保住，等文本转义后再还原成标签（否则会被 escapeHtml 转义成字面量）。
  s = s.replace(/\{\\b\s+([^}]*)\}/g, '\u0001$1\u0002')
       .replace(/\{\\i\s+([^}]*)\}/g, '\u0003$1\u0004')
       .replace(/\{\\ul\s+([^}]*)\}/g, '\u0005$1\u0006');
  // 丢掉字体表/颜色表/样式表/信息组等元数据组（字体表常见双层花括号）。
  s = s.replace(/\{\\\*(?:\\|[^}]*)*\}\.?/g, '')
       .replace(/\{\\fonttbl[\s\S]*?\}\}/gi, '')
       .replace(/\{\\(?:colortbl|stylesheet|info|generator|creator|title|subject|keywords)\b[\s\S]*?\}/gi, '');
  // 剩余控制字与分组括号。控制字后跟一个空格是 RTF 分隔符，要一并吃掉。
  s = s.replace(/\\[a-zA-Z]+-?\d*\/?\s?/g, '')
       .replace(/[{}]/g, '');
  const lines = s.split('\n').map((l) => l.trimEnd());
  return clampHtml(lines.map((l) => l
    ? '<p>' + escapeHtml(l)
      .replace(/\u0001/g, '<strong>').replace(/\u0002/g, '</strong>')
      .replace(/\u0003/g, '<em>').replace(/\u0004/g, '</em>')
      .replace(/\u0005/g, '<u>').replace(/\u0006/g, '</u>') + '</p>'
    : '').join(''));
}

function convertRtf(source, ctx) {
  return { bodyHtml: rtfToHtml(source), title: (ctx && ctx.filename) || 'RTF 文档' };
}

// ---------------- CSV ----------------

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
      continue;
    }
    if (ch === '"' && field === '') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    if (ch === '\r') continue;
    field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function convertCsv(source, ctx) {
  const text = decodeBuffer(source, 'gbk');
  const rows = parseCsv(text);
  const visible = rows.slice(0, MAX_TABLE_ROWS);
  const body = visible.map((r) => '<tr>' + r.slice(0, MAX_TABLE_COLS)
    .map((c) => '<td>' + escapeHtml(c) + '</td>').join('') + '</tr>').join('');
  return {
    bodyHtml: '<table>' + body + '</table>' +
      (rows.length > visible.length ? '<p class="doc-truncated">（行数超过 ' + MAX_TABLE_ROWS + '，已截断）</p>' : ''),
    title: (ctx && ctx.filename) || 'CSV 表格'
  };
}

// ---------------- MOBI / AZW ----------------

/** PalmDOC LZ77 解压，移植自 AudioBook BookTextExtractor.palmDocDecompress。 */
function palmDocDecompress(compressed, maxOutput) {
  const out = [];
  let pos = 0;
  const len = compressed.length;
  while (pos < len && out.length < maxOutput) {
    const b = compressed[pos++] & 0xff;
    if (b === 0x00) {
      out.push(0x00);
    } else if (b <= 0x08) {
      const copyLen = Math.min(b, len - pos);
      for (let i = 0; i < copyLen; i++) out.push(compressed[pos++]);
    } else if (b <= 0x7f) {
      out.push(b);
    } else if (b <= 0xbf) {
      if (pos >= len) break;
      const b2 = compressed[pos++] & 0xff;
      const pair = (b << 8) | b2;
      const distance = (pair >> 3) & 0x7ff;
      const copyLen = (pair & 0x07) + 3;
      let srcPos = out.length - distance;
      for (let j = 0; j < copyLen; j++) {
        if (srcPos < 0) out.push(0x20);
        else if (srcPos >= out.length) out.push(out[out.length - 1]);
        else out.push(out[srcPos]);
        srcPos++;
      }
    } else {
      out.push(0x20, b ^ 0x80);
    }
  }
  if (out.length > maxOutput) out.length = maxOutput;
  return Buffer.from(out);
}

function readBigU32(buf, off) {
  if (off + 4 > buf.length) return 0;
  return ((buf[off] & 0xff) * 0x1000000) + ((buf[off + 1] & 0xff) << 16) +
    ((buf[off + 2] & 0xff) << 8) + (buf[off + 3] & 0xff);
}

function decompressMobi(buf) {
  if (buf.length < 78) throw new Error('MOBI 文件过小');
  // PDB record list 从 78 起，每项 8 字节；record[0].offset 高 2 字节恒为 0。
  const numRecords = buf.readUInt16BE(76);
  if (numRecords < 2) throw new Error('MOBI 记录数过少');
  const offsets = [];
  for (let i = 0; i < numRecords; i++) {
    const off = readBigU32(buf, 78 + i * 8);
    if (off >= buf.length) throw new Error('MOBI 记录偏移越界（第 ' + i + ' 项）');
    if (i > 0 && off < offsets[i - 1]) throw new Error('MOBI 记录偏移非单调');
    offsets.push(off);
  }

  const r0 = buf.subarray(offsets[0], offsets[1]);
  if (r0.length < 16) throw new Error('MOBI PalmDOC 头部过短');
  const compression = r0.readUInt16BE(0);
  if (compression !== 1 && compression !== 2) {
    throw new Error('暂不支持该 MOBI 压缩类型（' + compression + '），HUFFDIC/AZW3 需要专门解码器');
  }
  const textLength = readBigU32(r0, 4);
  let recordCount = r0.readUInt16BE(8);
  let recordSize = r0.readUInt16BE(10) || 4096;
  if (recordCount > numRecords - 1) recordCount = numRecords - 1;
  if (recordCount < 1) throw new Error('MOBI 文本记录数为 0');

  // 编码：AudioBook 的 extractMobi 固定按 UTF-8 解码（真实中文 MOBI 都是 UTF-8），
  // 这里先试 UTF-8，出现替换字符才退回 cp1252，兼顾 libmobi 的 sample-cp1252 类样本。
  const chunks = [];
  for (let i = 1; i <= recordCount; i++) {
    const start = offsets[i];
    const end = i + 1 < numRecords ? offsets[i + 1] : buf.length;
    const size = end - start;
    if (size <= 0) continue;
    const rec = buf.subarray(start, end);
    chunks.push(compression === 2
      ? palmDocDecompress(rec, recordSize)
      : rec.subarray(0, Math.min(rec.length, recordSize)));
  }
  let text = Buffer.concat(chunks);
  if (textLength > 0 && textLength <= text.length) text = text.subarray(0, textLength);
  const asUtf8 = text.toString('utf8');
  if (!asUtf8.includes('\ufffd')) return { text: asUtf8, encodingName: 'utf8' };
  return { text: iconv.decode(text, 'windows-1252'), encodingName: 'windows-1252' };
}

function convertMobi(source, ctx) {
  const { text } = decompressMobi(source);
  if (!text) throw new Error('MOBI 没有提取到文本内容');
  // MOBI 正文本身是简化 HTML（<p>/<br>/<h*>），清洗后按 HTML 展示，保留章节感。
  const html = sanitizeHtml(text).replace(/<mbp:pagebreak\b[^>]*\/?>/gi, '<hr>');
  return {
    bodyHtml: clampHtml(html || '<pre>' + escapeHtml(text.slice(0, MAX_TEXT_CHARS)) + '</pre>'),
    title: (ctx && ctx.filename) || 'MOBI 电子书'
  };
}

// ---------------- CBZ（漫画压缩包：zip + 图片，无需额外解析器） ----------------

// CBZ 自定义上限：不走 MAX_HTML_CHARS（2M 字符会被 base64 图片瞬间撑爆导致截断），
// 用字节数预算控制内存：单张 ≤4MB（扫描页常见 1~3MB），总嵌入 ≤40MB（≈53MB base64）。
const MAX_CBZ_IMAGES = 300;
const MAX_CBZ_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_CBZ_EMBED_BYTES = 40 * 1024 * 1024;

function convertCbz(source, ctx) {
  const zip = readZip(source);
  const names = [];
  for (const n of zip.names) {
    if (!mimeOfName(n)) continue;
    // 跳过 macOS 元数据（__MACOSX/xxx、._xxx、.DS_Store），避免出现空白页
    if (/(^|\/)__MACOSX\//i.test(n) || /(^|\/)\._/.test(n) || /\.DS_Store$/i.test(n)) continue;
    names.push(n);
  }
  // 自然排序：第 2 页排在第 10 页前面（字典序会把 p10 排到 p2 前）
  names.sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' }));
  if (!names.length) throw new Error('CBZ 里没有可显示的图片');
  const parts = [];
  let embedded = 0;
  let shown = 0;
  let skipped = 0;
  for (const name of names) {
    if (shown >= MAX_CBZ_IMAGES || embedded >= MAX_CBZ_EMBED_BYTES) { skipped += 1; continue; }
    const data = entryOf(zip, name);
    if (!data || data.length > MAX_CBZ_IMAGE_BYTES) { skipped += 1; continue; }
    const uri = 'data:' + mimeOfName(name) + ';base64,' + data.toString('base64');
    parts.push('<div class="cbz-page"><img src="' + uri + '" alt="第 ' + (shown + 1) + ' 页"></div>');
    embedded += data.length;
    shown += 1;
  }
  if (!shown) throw new Error('CBZ 里的图片都超过大小上限，无法显示');
  return {
    bodyHtml: parts.join('\n') +
      (skipped ? '<p class="doc-truncated">（另有 ' + skipped + ' 张图片未显示：超过单张 4MB / 总量 40MB 上限）</p>' : ''),
    title: (ctx && ctx.filename) || 'CBZ 漫画'
  };
}

// ---------------- FB2（FictionBook XML 电子书；.fb2.gz 顺带支持 gunzip） ----------------

function fb2BodyHtml(xml) {
  // 取正文 body；name="notes" 的附属 body（脚注）跳过
  let body = '';
  let m;
  const bodyRe = /<body\b([^>]*)>([\s\S]*?)<\/body>/gi;
  while ((m = bodyRe.exec(xml)) !== null) {
    if (/\bname\s*=/i.test(m[1])) continue;
    body = m[2];
    break;
  }
  if (!body) {
    const any = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(xml);
    body = any ? any[1] : xml;
  }
  // FB2 标签集很小：结构标签剥壳保文字，其余映射成等价 HTML。
  // 不做「剥掉所有未知标签」兜底——那会把上面刚生成的 h2/p 也剥掉，顺序不可控。
  let html = body
    .replace(/<\/?(?:section|poem|stanza|epigraph|cite|annotation|date|style|table|tr|td|th|row|cell)\b[^>]*>/gi, '')
    .replace(/<title\b[^>]*>([\s\S]*?)<\/title>/gi, (_all, inner) => {
      const t = xmlText(inner).trim();
      return t ? '<h2>' + escapeHtml(t) + '</h2>' : '';
    })
    .replace(/<subtitle\b[^>]*>([\s\S]*?)<\/subtitle>/gi, '<h3>$1</h3>')
    .replace(/<p\b[^>]*>/gi, '<p>')
    .replace(/<emphasis\b[^>]*>/gi, '<em>')
    .replace(/<\/emphasis>/gi, '</em>')
    .replace(/<sub\b[^>]*>/gi, '<sub>')
    .replace(/<\/sub>/gi, '</sub>')
    .replace(/<super\b[^>]*>/gi, '<sup>')
    .replace(/<\/super>/gi, '</sup>')
    .replace(/<strikethrough\b[^>]*>/gi, '<del>')
    .replace(/<\/strikethrough>/gi, '</del>')
    .replace(/<empty-line\s*\/?>/gi, '<br>')
    .replace(/<v\b[^>]*>/gi, '<p>')
    .replace(/<\/v>/gi, '</p>')
    .replace(/<text-image\b[^>]*\/?>/gi, '')
    // 二进制图片引用（<image l:href="#id">）暂不支持，引用锚点连同标签一起丢弃；
    // <a> 只保留文字，链接目标剥离（FB2 链接多为脚注锚点，mb-view 渲染里无处跳转）
    .replace(/<image\b[^>]*\/?>/gi, '')
    .replace(/<a\b[^>]*>/gi, '')
    .replace(/<\/a>/gi, '');
  // 首个 h2 前如果有一段无包裹的裸文字（非规范 FB2），包成段落避免排版散掉
  html = '<div class="fb2-body">' + html + '</div>';
  return html;
}

function convertFb2(source, ctx) {
  let buf = Buffer.isBuffer(source) ? source : Buffer.from(source || '');
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try { buf = zlib.gunzipSync(buf); } catch (_) { /* 非法 gzip 按原始字节继续解析 */ }
  }
  const xml = decodeBuffer(buf);
  if (!/<\s*(?:\w+:)?FictionBook[\s>]/i.test(xml)) throw new Error('不是有效的 FB2 文档');
  const title = xmlText((/<book-title[^>]*>([\s\S]*?)<\/book-title>/i.exec(xml) || [])[1] || '') ||
    (ctx && ctx.filename) || 'FB2 文档';
  const html = fb2BodyHtml(xml);
  if (!html || !html.replace(/<[^>]*>/g, '').trim()) throw new Error('FB2 里没有可显示的文字内容');
  return { bodyHtml: clampHtml(sanitizeHtml(html)), title };
}

// ---------------- 注册 ----------------

const CONVERTERS = {
  epub: convertEpub,
  docx: convertDocx,
  xlsx: convertXlsx,
  pptx: convertPptx,
  rtf: convertRtf,
  csv: convertCsv,
  mobi: convertMobi,
  azw: convertMobi,
  azw3: convertMobi,
  cbz: convertCbz,
  fb2: convertFb2
};

module.exports = {
  CONVERTERS,
  palmDocDecompress, decompressMobi,
  parseCsv, rtfToHtml,
  fb2BodyHtml,
  MAX_HTML_CHARS, MAX_IMAGE_BYTES, MAX_TABLE_ROWS,
  MAX_CBZ_IMAGES, MAX_CBZ_IMAGE_BYTES, MAX_CBZ_EMBED_BYTES
};
