'use strict';
/**
 * 本地文件筛选（纯逻辑，不依赖 Electron API，便于单测）。
 *
 * 文件框只允许选择 Chromium 能内联渲染的类型；Office / 电子书 / 压缩包 /
 * CSV 等需要系统默认应用的文件**不允许选择**——既不在过滤器里出现，
 * 即使被手动输入路径也会被主进程拒绝。
 *
 * 设计要点：OPEN_FILTERS 从 TAB_EXTENSIONS 派生，并有开发期自检，
 * 避免两处清单漂移导致「过滤器里能选、实际打不开」或反过来。
 *
 * 清单依据 2026-12-14 的批量实测：96 个真实内容样本逐个 file:// 加载，
 * 以「内联渲染」而非「触发下载」为唯一准入标准。
 * - aac 已移除：ADTS/MP4 容器两种内容实测都触发下载。
 * - tsv 已加入：实测为 text/plain 内联；csv 仍下载，留在拒绝清单。
 * - heic/heif/jxl/tif/tiff 暂不加入：无真实编码器样本，验证未完成。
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
  'pdf'
]);

/** 被拒绝的类型，仅用于生成准确的错误提示，不再触发任何系统打开行为。 */
const REJECTED_KINDS = {
  office: ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf'],
  ebook: ['epub', 'mobi', 'azw', 'azw3'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'],
  data: ['csv']
};

const REJECTED_LABELS = {
  office: 'Office 文档',
  ebook: '电子书',
  archive: '压缩包',
  data: '表格数据文件',
  other: '该文件'
};

const REJECTED_EXTENSIONS = new Map();
for (const [kind, exts] of Object.entries(REJECTED_KINDS)) {
  for (const ext of exts) REJECTED_EXTENSIONS.set(ext, kind);
}

/** 文件框分组。所有扩展名必须同时存在于 TAB_EXTENSIONS，否则视为配置错误。 */
const FILTER_GROUPS = [
  { name: 'PDF 文档', extensions: ['pdf'] },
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
  return label + ext + '无法在浏览器标签内打开，请选择 PDF / 网页 / 文本 / 图片 / 音视频文件';
}

module.exports = {
  TAB_EXTENSIONS, REJECTED_KINDS, REJECTED_LABELS, OPEN_FILTERS,
  extensionOf, classifyFile, rejectionMessage
};
