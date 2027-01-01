'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const contentConvert = require('./content-convert.js');
const PDFURL = require('./pdf-url.js');

/**
 * 本地文件筛选（纯逻辑，不依赖 Electron API，便于单测）。
 *
 * 文件框只允许选择 MiniBrowser 能打开的类型，分两类：
 *  1. Chromium 内联渲染：网页 / 文本 / 图片 / 音视频 / PDF；
 *  2. 内容转换通道（mb-view://）：Markdown，以及常见文档格式
 *     EPUB / MOBI / AZW / DOCX / XLSX / PPTX / RTF / CSV
 *     ——由 doc-convert.js 解析容器后渲染成 HTML，不再交给系统默认应用。
 * 压缩包、老式 Office 二进制格式（doc/xls/ppt 等）仍不允许选择，
 * 既不在过滤器里出现，即使被手动输入路径也会被主进程拒绝。
 *
 * 设计要点：OPEN_FILTERS 从 TAB_EXTENSIONS 派生，并有开发期自检，
 * 避免两处清单漂移导致「过滤器里能选、实际打不开」或反过来。
 *
 * 清单依据：
 * - 2026-12-14 的 96 个真实内容样本 file:// 批量实测（内联渲染准入）。
 * - 2026-12-16 新增文档格式：解析范围参考 AudioBook/BookTextExtractor 与
 *   FileWrapper/PluginBook、PluginWord；用两侧工程的真实样本逐个验证。
 * - aac 已移除（实测触发下载）；heic/heif/jxl/tif/tiff 暂不加入。
 */

/** 可内嵌扩展名 —— 唯一事实来源。 */
const TAB_EXTENSIONS = new Set([
  // 网页 / 文档文本（含 2026-12-14 实测通过的各类源码与配置文本）
  'html', 'htm', 'mhtml', 'txt', 'text', 'md', 'markdown', 'json', 'xml', 'log',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties',
  'sql', 'rst', 'tex', 'jsonl', 'ndjson', 'srt', 'vtt',
  'css', 'js', 'ts', 'py', 'sh', 'c', 'cpp', 'java', 'go', 'rs', 'kt',
  'php', 'rb', 'lua', 'tsv',
  // 图片（apng / jfif / pjpeg / pjp 实测内联；heic/heif/jxl/tif/tiff 待验证）
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif',
  'apng', 'jfif', 'pjpeg', 'pjp',
  // 音频（Chromium 媒体播放器；aac 实测触发下载，已移除）
  'mp3', 'wav', 'ogg', 'm4a', 'flac', 'opus',
  // 视频（Electron 官方构建带 H.264/AAC，mp4/webm 可播；mkv/avi 容器不支持）
  'mp4', 'webm', 'ogv', 'm4v',
  // PDF（Chromium 内置 viewer）
  'pdf',
  // 电子书（doc-convert 解析 PDB/ZIP 容器；cbz=漫画压缩包，fb2=FictionBook XML）
  'epub', 'mobi', 'azw', 'azw3', 'cbz', 'fb2',
  // Office Open XML（doc-convert 解析 OPC/ZIP + XML）
  'docx', 'xlsx', 'pptx',
  // 文本型表格 / 富文本（doc-convert 直接转 HTML）
  'rtf', 'csv'
]);

/** 被拒绝的类型，仅用于生成准确的错误提示，不再触发任何系统打开行为。 */
const REJECTED_KINDS = {
  // 老式 Office 二进制格式与 ODF：没有对应的本地解析器，提示用户另存为新格式。
  office: ['doc', 'xls', 'ppt', 'odt', 'ods', 'odp'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz']
};

const REJECTED_LABELS = {
  office: '旧版 Office / ODF 文档（请使用 docx / xlsx / pptx）',
  archive: '压缩包',
  other: '该文件'
};

const REJECTED_EXTENSIONS = new Map();
for (const [kind, exts] of Object.entries(REJECTED_KINDS)) {
  for (const ext of exts) REJECTED_EXTENSIONS.set(ext, kind);
}

/** 文件框分组。所有扩展名必须同时存在于 TAB_EXTENSIONS，否则视为配置错误。 */
const FILTER_GROUPS = [
  { name: '文档与电子书', extensions: ['pdf', 'epub', 'mobi', 'azw', 'azw3', 'cbz', 'fb2', 'docx', 'xlsx', 'pptx', 'rtf', 'csv'] },
  { name: '网页与文本', extensions: ['html', 'htm', 'mhtml', 'txt', 'text', 'md', 'markdown', 'json', 'xml', 'log',
    'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties', 'sql', 'rst', 'tex',
    'jsonl', 'ndjson', 'srt', 'vtt', 'css', 'js', 'ts', 'py', 'sh', 'c', 'cpp', 'java',
    'go', 'rs', 'kt', 'php', 'rb', 'lua', 'tsv'] },
  { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif',
    'apng', 'jfif', 'pjpeg', 'pjp'] },
  { name: '音频', extensions: ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'opus'] },
  { name: '视频', extensions: ['mp4', 'webm', 'ogv', 'm4v'] }
];

// 开发期自检：过滤器里出现「选得到但打不开」的扩展名时立刻抛错，
// 而不是等用户选了之后才在运行时失败。
for (const group of FILTER_GROUPS) {
  for (const ext of group.extensions) {
    if (!TAB_EXTENSIONS.has(ext)) {
      throw new Error('[local-file] 过滤器 "' + group.name + '" 含不可内嵌扩展名: ' + ext);
    }
  }
}

/** 文件选择框的过滤器；顺序即界面显示顺序。刻意不提供「所有文件」。 */
const OPEN_FILTERS = FILTER_GROUPS.map((g) => ({ name: g.name, extensions: g.extensions.slice() }));

function extensionOf(filePath) {
  const name = String(filePath || '').split(/[\\/]/).pop() || '';
  const idx = name.lastIndexOf('.');
  if (idx <= 0 || idx === name.length - 1) return '';
  return name.slice(idx + 1).toLowerCase();
}

/**
 * @returns {{mode:'tab'|'rejected', kind:string, ext:string}}
 *          mode='rejected' 表示不允许选择，kind 用于生成错误提示。
 */
function classifyFile(filePath) {
  const ext = extensionOf(filePath);
  if (TAB_EXTENSIONS.has(ext)) {
    return { mode: 'tab', kind: ext === 'pdf' ? 'pdf' : 'browser', ext };
  }
  return {
    mode: 'rejected',
    kind: REJECTED_EXTENSIONS.get(ext) || 'other',
    ext
  };
}

/** 给用户的拒绝提示文案。 */
function rejectionMessage(result) {
  const label = REJECTED_LABELS[result.kind] || '该文件';
  const ext = result.ext ? '（.' + result.ext + '）' : '';
  return label + ext + '暂不支持，请选择 PDF / EPUB / MOBI / Word(docx) / Excel(xlsx) / PPT(pptx) / RTF / CSV / 网页 / 文本 / 图片 / 音视频文件';
}

/**
 * 本地文件绝对路径 → 可在标签页打开的 URL。
 * 与「打开文件」对话框共用同一套判定（分类 → 内容转换通道 / 自带 PDF 阅读器 /
 * file:// 内嵌），避免对话框与智能体 open_file 两处逻辑漂移。
 * 调用方需先确认文件存在（fs.statSync）。
 * @returns {{ok:true, url:string, name:string, kind:string, converted:boolean, filePath:string}}
 *          | {{ok:false, error:string}}
 */
function resolveLocalPathToTab(filePath) {
  const abs = path.resolve(String(filePath || ''));
  const name = path.basename(abs);
  const kind = classifyFile(abs);
  if (kind.mode !== 'tab') {
    return { ok: false, error: rejectionMessage(kind) };
  }
  // Markdown 等需要内容转换的格式走 mb-view:// 通道（渲染后的 HTML），
  // 其余仍直接 file:// 交给 Chromium 原生渲染。
  if (contentConvert.isConvertible(kind.ext)) {
    const viewKind = contentConvert.kindOf(kind.ext);
    return {
      ok: true, converted: true, kind: viewKind, name, filePath: abs,
      url: contentConvert.buildViewUrl(viewKind, abs)
    };
  }
  // 本地 PDF 走自带 pdf.js 阅读器（文本层可划词/标注）；MVB 可关闭回退 Chromium。
  if (kind.kind === 'pdf' && process.env.MB_PDF_VIEWER !== '0') {
    return {
      ok: true, converted: true, kind: 'pdf', name, filePath: abs,
      url: PDFURL.buildPdfViewUrl(abs)
    };
  }
  return {
    ok: true, converted: false, kind: kind.kind, name, filePath: abs,
    url: pathToFileURL(abs).href
  };
}

module.exports = {
  TAB_EXTENSIONS, REJECTED_KINDS, REJECTED_LABELS, OPEN_FILTERS,
  extensionOf, classifyFile, rejectionMessage, resolveLocalPathToTab
};
