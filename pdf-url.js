'use strict';

/**
 * PDF 阅读器 URL 工具（主进程 / preload 共用，纯函数、不依赖 Electron）。
 *
 * 本地 PDF 不再直接交给 Chromium 内置阅读器，而是通过 mb-view://pdf/ 路由到
 * 项目自带的 pdf.js 阅读器页面：
 *
 *   mb-view://pdf/<encodeURIComponent(绝对路径)>        → 阅读器 HTML
 *   mb-view://pdf/__data__/<encodeURIComponent(路径)>   → PDF 原始字节（同 origin）
 *   mb-view://pdf/__asset__/<固定文件名>               → pdf.js / viewer 静态资源
 *
 * 阅读进度、标注、全文索引、智能体全书工具历史上全部以 file:///...pdf 作为
 * docKey。这里统一提供 docKeyOf()，把阅读器 URL 映射回原 file URL，保证旧数据
 * 继续命中；视图 URL 只作为标签页地址存在。
 */

const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

const HOST = 'pdf';
const DATA_PREFIX = '__data__';
const ASSET_PREFIX = '__asset__';

function isPdfViewUrl(url) {
  return /^mb-view:\/\/pdf\//i.test(String(url || ''));
}

/** 绝对路径 → 阅读器 URL。 */
function buildPdfViewUrl(filePath) {
  const abs = path.resolve(String(filePath || ''));
  return 'mb-view://' + HOST + '/' + encodeURIComponent(abs);
}

/** 绝对路径 → PDF 字节 URL（阅读器页面内部使用）。 */
function buildPdfDataUrl(filePath) {
  const abs = path.resolve(String(filePath || ''));
  return 'mb-view://' + HOST + '/' + DATA_PREFIX + '/' + encodeURIComponent(abs);
}

/** 静态资源 URL（阅读器页面内部使用）。 */
function buildPdfAssetUrl(name) {
  return 'mb-view://' + HOST + '/' + ASSET_PREFIX + '/' + encodeURIComponent(String(name || ''));
}

/**
 * 解析阅读器 URL。
 * 返回 { kind: 'viewer'|'data'|'asset', filePath?, asset? }；非本通道返回 null。
 */
function parsePdfUrl(url) {
  if (!isPdfViewUrl(url)) return null;
  let raw = String(url || '').split('#')[0].split('?')[0];
  raw = raw.replace(/^mb-view:\/\/[^/]+\/?/i, '');
  if (!raw) return null;
  const segs = raw.split('/');
  const head = segs[0];

  if (head === DATA_PREFIX || head === ASSET_PREFIX) {
    const rest = segs.slice(1).join('/');
    let decoded = '';
    try { decoded = decodeURIComponent(rest); } catch (_) { return null; }
    if (head === DATA_PREFIX) {
      if (!/\.pdf$/i.test(decoded)) return null;
      return { kind: 'data', filePath: path.resolve(decoded) };
    }
    return { kind: 'asset', asset: decoded };
  }

  let decoded = '';
  try { decoded = decodeURIComponent(raw); } catch (_) { return null; }
  if (!/\.pdf$/i.test(decoded)) return null;
  return { kind: 'viewer', filePath: path.resolve(decoded) };
}

/** 阅读器 URL → 本地绝对路径；file:///...pdf 也接受；其它返回空串。 */
function filePathOf(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (isPdfViewUrl(s)) {
    const parsed = parsePdfUrl(s);
    return parsed && parsed.filePath ? parsed.filePath : '';
  }
  if (/^file:\/\//i.test(s)) {
    try {
      const p = fileURLToPath(s.split('#')[0].split('?')[0]);
      return /\.pdf$/i.test(p) ? p : '';
    } catch (_) {
      return '';
    }
  }
  return '';
}

/** 阅读器 URL → 原 file:// URL（可用作 docKey）。 */
function fileUrlOf(url) {
  const p = filePathOf(url);
  return p ? pathToFileURL(p).href : '';
}

/** 统一的 docKey：本地 PDF 一律回落到 file:// 形式，兼容历史数据。 */
function docKeyOf(url) {
  const fu = fileUrlOf(url);
  if (fu) return fu;
  return String(url || '').split('#')[0].split('?')[0];
}

module.exports = {
  HOST,
  DATA_PREFIX,
  ASSET_PREFIX,
  isPdfViewUrl,
  buildPdfViewUrl,
  buildPdfDataUrl,
  buildPdfAssetUrl,
  parsePdfUrl,
  filePathOf,
  fileUrlOf,
  docKeyOf
};
