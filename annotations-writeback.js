'use strict';
/**
 * 标注写回副本（Electron 主进程）。
 *
 * 职责：把 Annotations/ 里的「高亮 / 下划线 / 批注 / 书签」翻译回各格式
 * 的原生标记，另存为副本。原文件只读，绝不覆盖。
 *
 * 支持：TXT / MD / HTML / EPUB / DOCX / PDF
 * 不支持：XLSX / PPTX / RTF / CSV / MOBI（标注语义与容器结构不匹配）
 *
 * 关键设计：
 *  - 标注锚点是「渲染层 textContent 的字符偏移」，写回时按 prefix/suffix/text
 *    在原文档文本里重新定位（与 annotation-dom.js:125 anLocateByContext 同口径）；
 *  - 每条标注返回 ok / skipped(定位失败) / error，逐条报告，不静默丢弃；
 *  - PDF 的 rect 由 guest 侧按 DOM 文本层计算后经 UI 传入（见
 *    annotation-dom.js anCollectRectHints），本模块只负责写 PDF 注释对象。
 *
 * 安全边界：
 *  - 渲染层只给 docKey，路径在主进程解析；
 *  - 输入文件上限 120MB，输出上限 200MB；
 *  - 弹保存框写副本，不碰原文件。
 */

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { app, ipcMain, dialog, shell } = require('electron');
const contentConvert = require('./content-convert.js');
const { readZip } = require('./zip-reader.js');
const { writeZip } = require('./zip-writer.js');

let iconv;
try { iconv = require('./vendor/iconv-lite'); } catch (_) { iconv = require('iconv-lite'); }

const MAX_INPUT_BYTES = 120 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 200 * 1024 * 1024;
const TYPES = new Set(['highlight', 'underline', 'comment', 'bookmark']);
const SUPPORTED = new Set(['txt', 'text', 'md', 'markdown', 'html', 'htm', 'epub', 'docx', 'pdf']);
const REJECT_KINDS = new Set(['xlsx', 'pptx', 'rtf', 'csv', 'mobi', 'azw', 'azw3']);

// ---------------- 编码 ----------------

/** BOM 探测 + GBK 回退，口径与 doc-convert.js:77 decodeBuffer 一致。 */
function decodeSource(buf, fallbackEncoding) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return { text: b.toString('utf8', 3), encoding: 'utf8', bom: true };
  }
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
    return { text: iconv.decode(b, 'utf16le'), encoding: 'utf16le', bom: true };
  }
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    return { text: iconv.decode(b, 'utf16be'), encoding: 'utf16be', bom: true };
  }
  const asUtf8 = b.toString('utf8');
  if (!asUtf8.includes('\ufffd')) return { text: asUtf8, encoding: 'utf8', bom: false };
  const enc = fallbackEncoding || 'gbk';
  return { text: iconv.decode(b, enc), encoding: enc, bom: false };
}

function encodeSource(text, enc) {
  if (enc === 'utf8') return Buffer.from(String(text || ''), 'utf8');
  return Buffer.from(iconv.encode(String(text || ''), enc));
}

// ---------------- 文本定位 ----------------

const wsRe = /\s+/g;
function compactOf(s) {
  let text = '';
  const map = [];
  const src = String(s || '');
  for (let i = 0; i < src.length; i++) {
    if (/\s/.test(src[i])) continue;
    text += src[i];
    map.push(i);
  }
  return { text, map };
}

/**
 * 在原文档纯文本里定位一条标注。
 * @returns {{start:number,end:number}|null}
 */
function locate(full, item) {
  const want = String(item && item.text || '');
  if (!want) return null;
  const a = (item && item.anchor) || {};

  // 1) 保存的偏移仍对得上（允许空白差异）
  if (Number.isFinite(a.start) && Number.isFinite(a.end) && a.end >= a.start) {
    const got = String(full || '').slice(a.start, a.end);
    if (got.replace(wsRe, '') === want.replace(wsRe, '')) return { start: a.start, end: a.end };
  }

  // 2) 前后文定位（与 annotation-dom.js:137 同一优先级）
  const prefix = String(a.prefix || '');
  const suffix = String(a.suffix || '');
  const candidates = [];
  if (prefix && suffix) candidates.push({ needle: prefix + want + suffix, offset: prefix.length });
  if (prefix) candidates.push({ needle: prefix + want, offset: prefix.length });
  if (suffix) candidates.push({ needle: want + suffix, offset: 0 });
  candidates.push({ needle: want, offset: 0 });
  for (const c of candidates) {
    const at = String(full || '').indexOf(c.needle);
    if (at < 0) continue;
    const s = at + c.offset;
    if (String(full).slice(s, s + want.length) === want) return { start: s, end: s + want.length };
  }

  // 3) 空白归一化兜底：在 compact 串里找，再映射回原索引
  const cm = compactOf(full);
  const cw = want.replace(wsRe, '');
  if (cw) {
    const at = cm.text.indexOf(cw);
    if (at >= 0 && cm.map[at + cw.length - 1] !== undefined) {
      return { start: cm.map[at], end: cm.map[at + cw.length - 1] + 1 };
    }
  }
  return null;
}

// ---------------- HTML 文本映射 ----------------

function decodeEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#x([0-9a-f]+);/gi, (m, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => safeChar(parseInt(d, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&');
}
function safeChar(cp) { try { return String.fromCodePoint(cp); } catch (_) { return ''; } }
function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * HTML → 纯文本 + 索引映射。跳过 script/style/标签，文本节点内容做实体解码。
 * @returns {{text:string, map:number[]}} map[i] = 纯文本第 i 字在 html 中的起始索引
 */
function htmlTextMap(html) {
  const src = String(html || '');
  let out = '';
  const map = [];
  const re = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<[^>]*>/gi;
  let last = 0;
  const push = (from, to) => {
    const raw = src.slice(from, to);
    if (!raw) return;
    const dec = decodeEntities(raw);
    // 实体解码后长度可能变化；按字符比例近似映射（够用于定位后插入）
    for (let i = 0; i < dec.length; i++) {
      out += dec[i];
      map.push(from + Math.floor((i / Math.max(1, dec.length)) * raw.length));
    }
  };
  let m;
  while ((m = re.exec(src)) !== null) {
    push(last, m.index);
    last = re.lastIndex;
  }
  push(last, src.length);
  return { text: out, map };
}

function mapStart(map, i) { return map[i] !== undefined ? map[i] : (map.length ? map[map.length - 1] : 0); }
function mapEnd(map, i, fallback) {
  if (map[i] !== undefined) return map[i] + 1;
  return map.length ? map[map.length - 1] + 1 : fallback;
}

// ---------------- docKey → 本地路径 ----------------

function parseSource(docKey) {
  const key = String(docKey || '');
  const parsed = contentConvert.parseViewUrl(key);
  if (parsed) {
    return { filePath: path.resolve(parsed.filePath), ext: path.extname(parsed.filePath).slice(1).toLowerCase() };
  }
  if (/^file:\/\//i.test(key)) {
    let filePath;
    try {
      const u = new URL(key);
      filePath = fileURLToPath(u);
    } catch (_) { return null; }
    return { filePath, ext: path.extname(filePath).slice(1).toLowerCase() };
  }
  return null;
}

// ---------------- TXT / MD / HTML ----------------

function markerFor(item, text, kind, index) {
  const note = String(item.note || '');
  if (kind === 'html') {
    if (item.type === 'highlight') return '<mark data-mb-anno="highlight">' + text + '</mark>';
    if (item.type === 'underline') return '<u data-mb-anno="underline">' + text + '</u>';
    if (item.type === 'comment') return '<span data-mb-anno="comment" title="' + escHtml(note) + '">' + text + '</span>';
    return text + '<a id="mb-bookmark-' + index + '" data-mb-anno="bookmark"></a>';
  }
  if (item.type === 'highlight') return '==' + text + '==';
  if (item.type === 'underline') return '<u>' + text + '</u>';
  if (item.type === 'comment') return text + (note ? ' <!-- 批注：' + note.replace(/-->/g, '-- >') + ' -->' : '');
  return text + ' <!-- 书签 ' + index + ' -->';
}

function writeTextLike(buffer, kind, items, encoding) {
  const decoded = decodeSource(buffer, encoding);
  const isHtml = kind === 'html';
  const tm = isHtml ? htmlTextMap(decoded.text) : null;
  const full = isHtml ? tm.text : decoded.text;
  const edits = [];
  const report = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const pos = locate(full, item);
    if (!pos) {
      report.push({ id: item.id, type: item.type, status: 'skipped', reason: '未能在原文档定位' });
      continue;
    }
    // 重叠保护：按 start 排序后跳过与已接受区间相交的标注
    if (edits.some((e) => pos.start < e.end && pos.end > e.start)) {
      report.push({ id: item.id, type: item.type, status: 'skipped', reason: '与已写入标注重叠' });
      continue;
    }
    const s = isHtml ? mapStart(tm.map, pos.start) : pos.start;
    const e = isHtml ? mapEnd(tm.map, pos.end - 1, decoded.text.length) : pos.end;
    const original = decoded.text.slice(s, e);
    edits.push({ start: s, end: e, text: markerFor(item, original, kind, i + 1) });
    report.push({ id: item.id, type: item.type, status: 'ok' });
  }

  edits.sort((a, b) => b.start - a.start);
  let out = decoded.text;
  for (const ed of edits) out = out.slice(0, ed.start) + ed.text + out.slice(ed.end);
  return { buffer: encodeSource(out, decoded.encoding), report };
}

// ---------------- EPUB ----------------

function epubParts(zip) {
  const container = zip.get('META-INF/container.xml');
  if (!container) throw new Error('EPUB 缺少 META-INF/container.xml');
  const opfPath = (/(?:full-path\s*=\s*["'])([^"']+)(?:["'])/i.exec(container.toString('utf8')) || [])[1];
  if (!opfPath) throw new Error('EPUB container.xml 里没有 full-path');
  const opf = zip.get(opfPath);
  if (!opf) throw new Error('EPUB 缺少 OPF：' + opfPath);
  const opfText = opf.toString('utf8');
  const manifest = new Map();
  for (const m of opfText.matchAll(/<item\b([^>]*)>/gi)) {
    const id = (/\bid\s*=\s*["']([^"']+)["']/i.exec(m[1]) || [])[1];
    const href = (/\bhref\s*=\s*["']([^"']+)["']/i.exec(m[1]) || [])[1];
    if (id && href) manifest.set(id, href);
  }
  const base = path.posix.dirname(opfPath);
  const files = [];
  for (const m of opfText.matchAll(/<itemref\b([^>]*)>/gi)) {
    const idref = (/\bidref\s*=\s*["']([^"']+)["']/i.exec(m[1]) || [])[1];
    const href = manifest.get(idref);
    if (!href) continue;
    const name = path.posix.join(base, decodeURIComponent(href.split('#')[0]));
    if (zip.has(name)) files.push(name);
  }
  if (!files.length) {
    for (const [id, href] of manifest) {
      if (/\.x?html?$/i.test(href)) files.push(path.posix.join(base, decodeURIComponent(href.split('#')[0])));
    }
  }
  return { files: Array.from(new Set(files)) };
}

function writeEpub(buffer, items) {
  const zip = readZip(buffer).entries;
  const { files } = epubParts(zip);
  const report = [];
  const pending = new Set(items.map((x) => x.id));

  for (const name of files) {
    const raw = zip.get(name);
    const decoded = decodeSource(raw, 'utf8');
    const tm = htmlTextMap(decoded.text);
    const edits = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!pending.has(item.id)) continue;
      const pos = locate(tm.text, item);
      if (!pos) continue;
      const s = mapStart(tm.map, pos.start);
      const e = mapEnd(tm.map, pos.end - 1, decoded.text.length);
      const original = decoded.text.slice(s, e);
      edits.push({ start: s, end: e, text: markerFor(item, original, 'html', i + 1) });
      report.push({ id: item.id, type: item.type, status: 'ok', file: name });
      pending.delete(item.id);
    }
    if (!edits.length) continue;
    edits.sort((a, b) => b.start - a.start);
    let out = decoded.text;
    for (const ed of edits) out = out.slice(0, ed.start) + ed.text + out.slice(ed.end);
    zip.set(name, encodeSource(out, decoded.encoding));
  }
  for (const item of items) {
    if (pending.has(item.id)) report.push({ id: item.id, type: item.type, status: 'skipped', reason: '未能在 EPUB 正文定位' });
  }
  return { buffer: writeZip(zip), report };
}

// ---------------- DOCX ----------------

function docxRunMap(xml) {
  const runRe = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/gi;
  const runs = [];
  let full = '';
  const map = [];
  let m;
  while ((m = runRe.exec(xml)) !== null) {
    const whole = m[0];
    let text = '';
    for (const tm of m[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/gi)) text += decodeEntities(tm[1]);
    if (!text) continue;
    const start = full.length;
    full += text;
    for (let i = 0; i < text.length; i++) map.push({ run: runs.length, offset: i });
    runs.push({ start: m.index, end: reLastIndex(runRe), whole, text, fullStart: start, fullEnd: full.length });
  }
  return { runs, full, map };
}
function reLastIndex(re) { return re.lastIndex; }

function runWithMark(whole, text, type, id, note) {
  const rPrMatch = /<w:rPr>([\s\S]*?)<\/w:rPr>/i.exec(whole);
  const prefix = (whole.match(/^<w:r(?:\s[^>]*)?>/i) || ['<w:r>'])[0];
  let rPr = rPrMatch ? rPrMatch[1] : '';
  if (type === 'highlight') rPr += '<w:highlight w:val="yellow"/>';
  if (type === 'underline') rPr += '<w:u w:val="single"/>';
  const body = '<w:t xml:space="preserve">' + escHtml(text) + '</w:t>';
  return prefix + '<w:rPr>' + rPr + '</w:rPr>' + body + '</w:r>';
}
function runPlain(whole, text) {
  const prefix = (whole.match(/^<w:r(?:\s[^>]*)?>/i) || ['<w:r>'])[0];
  const rPr = (/<w:rPr>[\s\S]*?<\/w:rPr>/i.exec(whole) || [''])[0];
  return prefix + rPr + '<w:t xml:space="preserve">' + escHtml(text) + '</w:t></w:r>';
}

function writeDocx(buffer, items) {
  const zip = readZip(buffer).entries;
  const xmlBuf = zip.get('word/document.xml');
  if (!xmlBuf) throw new Error('DOCX 缺少 word/document.xml');
  let xml = xmlBuf.toString('utf8');
  const dm = docxRunMap(xml);
  const report = [];
  const located = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const pos = locate(dm.full, item);
    if (!pos) {
      report.push({ id: item.id, type: item.type, status: 'skipped', reason: '未能在 DOCX 正文定位' });
      continue;
    }
    if (located.some((l) => pos.start < l.end && pos.end > l.start)) {
      report.push({ id: item.id, type: item.type, status: 'skipped', reason: '与已写入标注重叠' });
      continue;
    }
    const first = dm.map[pos.start];
    const last = dm.map[pos.end - 1];
    if (!first || !last) {
      report.push({ id: item.id, type: item.type, status: 'skipped', reason: '文本节点映射失败' });
      continue;
    }
    located.push({ item, id: i + 1, start: pos.start, end: pos.end, ri: first.run, rj: last.run });
    report.push({ id: item.id, type: item.type, status: 'ok' });
  }

  // 按 run 合并所有标注区间：同一 run 只能整体替换一次，
  // 否则两条标注各生成一份完整 run，XML 会出现重复片段。
  const byRun = new Map();
  for (const loc of located) {
    for (let r = loc.ri; r <= loc.rj; r++) {
      const run = dm.runs[r];
      if (!run) continue;
      const os = Math.max(loc.start, run.fullStart) - run.fullStart;
      const oe = Math.min(loc.end, run.fullEnd) - run.fullStart;
      if (!byRun.has(r)) byRun.set(r, []);
      byRun.get(r).push({ start: os, end: oe, type: loc.item.type });
    }
  }

  const edits = [];
  for (const [ri, spans] of byRun) {
    const run = dm.runs[ri];
    const cuts = new Set([0, run.text.length]);
    for (const sp of spans) { cuts.add(sp.start); cuts.add(sp.end); }
    const points = Array.from(cuts).sort((a, b) => a - b);
    let rep = '';
    for (let k = 0; k < points.length - 1; k++) {
      const s = points[k], e = points[k + 1];
      if (e <= s) continue;
      const covering = spans.filter((x) => x.start <= s && x.end >= e);
      const seg = run.text.slice(s, e);
      const mark = covering.find((x) => x.type === 'highlight') || covering.find((x) => x.type === 'underline');
      rep += mark ? runWithMark(run.whole, seg, mark.type, 0, '') : runPlain(run.whole, seg);
    }
    edits.push({ start: run.start, end: run.end, text: rep });
  }

  // 批注 / 书签的区间标记（插在 run 边界）
  for (const loc of located) {
    if (loc.item.type !== 'comment' && loc.item.type !== 'bookmark') continue;
    const head = dm.runs[loc.ri] ? dm.runs[loc.ri].start : 0;
    const tail = dm.runs[loc.rj] ? dm.runs[loc.rj].end : head;
    if (loc.item.type === 'comment') {
      edits.push({ start: head, end: head, text: '<w:commentRangeStart w:id="' + loc.id + '"/>' });
      edits.push({ start: tail, end: tail, text: '<w:commentRangeEnd w:id="' + loc.id + '"/><w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="' + loc.id + '"/></w:r>' });
    } else {
      edits.push({ start: head, end: head, text: '<w:bookmarkStart w:id="' + loc.id + '" w:name="mb_bookmark_' + loc.id + '"/>' });
      edits.push({ start: tail, end: tail, text: '<w:bookmarkEnd w:id="' + loc.id + '"/>' });
    }
  }

  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  for (const ed of edits) xml = xml.slice(0, ed.start) + ed.text + xml.slice(ed.end);
  zip.set('word/document.xml', Buffer.from(xml, 'utf8'));

  // 批注正文写入 word/comments.xml + 关系 + Content_Types
  const comments = items.filter((x, i) => x.type === 'comment' && report.some((r) => r.id === x.id && r.status === 'ok'));
  if (comments.length) {
    let cx = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">';
    comments.forEach((c, idx) => {
      cx += '<w:comment w:id="' + (items.indexOf(c) + 1) + '" w:author="MiniBrowser" w:date="' + new Date().toISOString() + '"><w:p><w:r><w:t>' + escHtml(c.note || c.text || '批注') + '</w:t></w:r></w:p></w:comment>';
    });
    cx += '</w:comments>';
    zip.set('word/comments.xml', Buffer.from(cx, 'utf8'));

    const relsName = 'word/_rels/document.xml.rels';
    let rels = zip.get(relsName) ? zip.get(relsName).toString('utf8') : '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>';
    if (!/comments\.xml/i.test(rels)) {
      const rid = 'rIdMbCmt' + Date.now().toString(36);
      const rel = '<Relationship Id="' + rid + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>';
      if (/<\/Relationships>/i.test(rels)) rels = rels.replace(/<\/Relationships>/i, rel + '</Relationships>');
      else rels = rels.replace(/<Relationships\b([^>]*)\/>/i, '<Relationships$1>' + rel + '</Relationships>');
      zip.set(relsName, Buffer.from(rels, 'utf8'));
    }
    const ctName = '[Content_Types].xml';
    let ct = zip.get(ctName) ? zip.get(ctName).toString('utf8') : '';
    if (ct && !/comments\.xml/i.test(ct)) {
      const ov = '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>';
      if (/<\/Types>/i.test(ct)) ct = ct.replace(/<\/Types>/i, ov + '</Types>');
      else ct = ct.replace(/<Types\b([^>]*)\/>/i, '<Types$1>' + ov + '</Types>');
      zip.set(ctName, Buffer.from(ct, 'utf8'));
    }
  }

  return { buffer: writeZip(zip), report };
}

// ---------------- PDF ----------------

let pdfLib = null;
function getPdfLib() {
  if (pdfLib) return pdfLib;
  try {
    pdfLib = require('./vendor/pdf-lib/pdf-lib.min.js');
  } catch (_) {
    pdfLib = require('pdf-lib');
  }
  return pdfLib;
}

function writePdf(buffer, items, hints) {
  const lib = getPdfLib();
  return Promise.resolve(lib.PDFDocument.load(buffer, { ignoreEncryption: true })).then((doc) => {
    const hintMap = new Map();
    for (const h of (Array.isArray(hints) ? hints : [])) {
      if (h && h.id) hintMap.set(String(h.id), h);
    }
    const report = [];
    for (const item of items) {
      const h = hintMap.get(String(item.id));
      if (!h || !Array.isArray(h.quads) || !h.quads.length) {
        report.push({ id: item.id, type: item.type, status: 'skipped', reason: 'PDF 文本层未定位到坐标' });
        continue;
      }
      const pageNo = Number(h.page) || 1;
      if (pageNo < 1 || pageNo > doc.getPageCount()) {
        report.push({ id: item.id, type: item.type, status: 'skipped', reason: '页码超出范围' });
        continue;
      }
      const page = doc.getPage(pageNo - 1);
      try {
        // 四类标注都写成原生「文本标记」注释，保留用户选中的文字范围。
        // 旧实现把批注/书签写成 /Text 便利贴：每行 quad 一枚图标，浏览器里
        // 看到的是散落在行中/词中的小图标，选区文字无从体现。改为
        // /Highlight + QuadPoints，颜色对齐页面样式，Contents 保留批注正文。
        const style = {
          highlight: { sub: 'Highlight', c: [1, 214 / 255, 10 / 255], ca: 0.45 },
          underline: { sub: 'Underline', c: [229 / 255, 72 / 255, 77 / 255], ca: 1 },
          comment: { sub: 'Highlight', c: [59 / 255, 130 / 255, 246 / 255], ca: 0.25 },
          bookmark: { sub: 'Highlight', c: [139 / 255, 92 / 255, 246 / 255], ca: 0.22 }
        }[item.type] || { sub: 'Highlight', c: [1, 0.86, 0.25], ca: 0.4 };
        // 一条标注 = 一个 PDF 注释：跨 N 行的 quad 全部合并进同一个 /QuadPoints。
        // 之前按 quad 逐行生成注释，浏览器会给每个带 /Contents 的注释画一枚
        // 图标，一条跨 7 行的书签就冒出 7 枚小图标散落在正文中（用户反馈）。
        const valid = (h.quads || []).filter((q) => Array.isArray(q) && q.length >= 8);
        if (!valid.length) {
          report.push({ id: item.id, type: item.type, status: 'skipped', reason: '坐标无效' });
          continue;
        }
        const quadPoints = [];
        for (const q of valid) for (const v of q) quadPoints.push(v);
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        for (const q of valid) {
          x1 = Math.min(x1, q[0], q[2], q[4], q[6]);
          y1 = Math.min(y1, q[1], q[3], q[5], q[7]);
          x2 = Math.max(x2, q[0], q[2], q[4], q[6]);
          y2 = Math.max(y2, q[1], q[3], q[5], q[7]);
        }
        const dict = {
          Type: 'Annot',
          Subtype: style.sub,
          Rect: [x1, y1, x2, y2],
          F: 4,
          C: style.c,
          CA: style.ca,
          QuadPoints: quadPoints,
          T: lib.PDFHexString.fromText('MiniBrowser'),
          // 书签不带 Contents：它只是跳转锚点，写入正文反而触发浏览器图标。
          // 批注保留 Contents，浏览器只在选区首端显示一枚图标用于展开批注。
          Contents: lib.PDFHexString.fromText(
            item.type === 'comment' ? String(item.note || item.text || '批注') : ''
          )
        };
        const ref = doc.context.register(doc.context.obj(dict));
        page.node.addAnnot(ref);
        report.push({ id: item.id, type: item.type, status: 'ok', page: pageNo });
      } catch (e) {
        report.push({ id: item.id, type: item.type, status: 'error', reason: (e && e.message) || String(e) });
      }
    }
    return doc.save({ useObjectStreams: false }).then((bytes) => ({ buffer: Buffer.from(bytes), report }));
  });
}

// ---------------- 入口 ----------------

function isSupportedSource(src) {
  if (!src) return { ok: false, error: '该文档不是本地文件，无法写回' };
  if (REJECT_KINDS.has(src.ext)) {
    return { ok: false, error: '暂不支持 ' + src.ext.toUpperCase() + ' 写回，请使用「导出」' };
  }
  if (!SUPPORTED.has(src.ext)) {
    return { ok: false, error: '暂不支持 .' + src.ext + ' 写回' };
  }
  return { ok: true };
}

async function writeback(payload) {
  const p = payload || {};
  const src = parseSource(p.docKey);
  const supported = isSupportedSource(src);
  if (!supported.ok) return supported;

  const items = (Array.isArray(p.items) ? p.items : []).filter((x) => x && TYPES.has(x.type) && x.text);
  if (!items.length) return { ok: false, error: '本文档还没有可写回的标注' };

  let input;
  try {
    input = fs.readFileSync(src.filePath);
  } catch (e) {
    return { ok: false, error: '读取原文档失败：' + ((e && e.message) || String(e)) };
  }
  if (input.length > MAX_INPUT_BYTES) return { ok: false, error: '原文档超过 120MB，未处理' };

  let result;
  try {
    if (src.ext === 'pdf') {
      result = await writePdf(input, items, p.rectHints);
    } else if (src.ext === 'epub') {
      result = writeEpub(input, items);
    } else if (src.ext === 'docx') {
      result = writeDocx(input, items);
    } else {
      result = writeTextLike(input, src.ext, items, p.encoding);
    }
  } catch (e) {
    return { ok: false, error: '生成带标注副本失败：' + ((e && e.message) || String(e)) };
  }
  if (!result || !result.buffer || result.buffer.length > MAX_OUTPUT_BYTES) {
    return { ok: false, error: '生成结果异常或超过 200MB，未写盘' };
  }

  const base = path.basename(src.filePath, path.extname(src.filePath));
  const ext = path.extname(src.filePath);
  const save = await dialog.showSaveDialog({
    title: '保存带标注副本（原文件不会被修改）',
    defaultPath: path.join(path.dirname(src.filePath), base + '.annotated' + ext),
    filters: [{ name: '带标注副本', extensions: [ext.slice(1)] }]
  });
  if (save.canceled || !save.filePath) return { ok: false, canceled: true };

  try {
    fs.mkdirSync(path.dirname(save.filePath), { recursive: true });
    fs.writeFileSync(save.filePath, result.buffer);
  } catch (e) {
    return { ok: false, error: '保存副本失败：' + ((e && e.message) || String(e)) };
  }
  const okCount = result.report.filter((r) => r.status === 'ok').length;
  return {
    ok: true,
    file: save.filePath,
    source: src.filePath,
    total: items.length,
    written: okCount,
    failed: items.length - okCount,
    report: result.report
  };
}

function setupWriteback() {
  ipcMain.handle('mb-anno-writeback', (_e, payload) => writeback(payload));
  ipcMain.handle('mb-anno-reveal-file', (_e, filePath) => {
    try {
      const p = String(filePath || '');
      if (!p || !fs.existsSync(p)) return { ok: false, error: '文件不存在' };
      if (shell && shell.showItemInFolder) shell.showItemInFolder(p);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
}

module.exports = {
  setupWriteback,
  writeback,
  parseSource,
  decodeSource,
  encodeSource,
  locate,
  htmlTextMap,
  writeTextLike,
  writeEpub,
  writeDocx,
  writePdf,
  isSupportedSource
};
