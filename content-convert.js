'use strict';
/**
 * 内容转换通道（纯逻辑 + 渲染模板，不依赖 Electron API，便于单测）。
 *
 * 背景：项目原先是「白名单 + 直接 file:// 丢给渲染引擎」，没有内容转换层，
 * 所以浏览器不认识的格式（Markdown 只会被当纯文本显示源码）只能加库重写。
 * 本模块提供统一通道：主进程读文件 → 按 kind 转换 → 交给 mb-view:// 标签渲染。
 * EPUB / CSV 等后续格式只需 registerConverter()，无需再动 main.js 的加载链路。
 *
 * URL 形态：mb-view://<kind>/<encodeURIComponent(绝对路径)>
 * 注册为 standard scheme，因此 Markdown 里的相对图片会解析为同目录下的
 * mb-view://<kind>/<编码后的兄弟文件路径>，由协议处理器直接读盘返回。
 */

const { marked } = require('./vendor/marked.js');

/** 需要走转换通道的扩展名（这些扩展名本身仍在 TAB_EXTENSIONS 白名单里）。 */
const CONVERT_EXTENSIONS = new Set([
  'md', 'markdown',
  'epub', 'mobi', 'azw', 'azw3', 'docx', 'xlsx', 'pptx', 'rtf', 'csv',
  'cbz', 'fb2'
]);

/** 扩展名 → 转换种类。新增格式在这里加一行即可。 */
const EXT_TO_KIND = {
  md: 'markdown', markdown: 'markdown',
  epub: 'epub', mobi: 'mobi', azw: 'azw', azw3: 'azw3',
  docx: 'docx', xlsx: 'xlsx', pptx: 'pptx', rtf: 'rtf', csv: 'csv',
  cbz: 'cbz', fb2: 'fb2'
};

/** 需要按二进制读取的 kind（ZIP/PDB 容器或含非 UTF-8 编码的文本格式）。 */
const BINARY_KINDS = new Set([
  'epub', 'mobi', 'azw', 'azw3', 'docx', 'xlsx', 'pptx', 'rtf', 'csv',
  'cbz', 'fb2'
]);

function isBinaryKind(kind) {
  return BINARY_KINDS.has(String(kind || '').toLowerCase());
}

/** 转换器注册表：kind → (source, ctx) => { bodyHtml, title? } */
const converters = new Map();

function registerConverter(kind, fn) {
  if (typeof kind !== 'string' || !kind) throw new Error('[content-convert] kind 不能为空');
  if (typeof fn !== 'function') throw new Error('[content-convert] 转换器必须是函数');
  converters.set(kind, fn);
}

function kindOf(ext) {
  return EXT_TO_KIND[String(ext || '').toLowerCase()] || null;
}

function isConvertible(ext) {
  return CONVERT_EXTENSIONS.has(String(ext || '').toLowerCase());
}

/** 把本地文件绝对路径编码成 mb-view URL。 */
function buildViewUrl(kind, filePath) {
  return 'mb-view://' + kind + '/' + encodeURIComponent(String(filePath || ''));
}

/** 解析 mb-view URL，返回 { kind, filePath }；非本通道 URL 返回 null。 */
function parseViewUrl(url) {
  if (typeof url !== 'string') return null;
  const m = /^mb-view:\/\/([a-z][a-z0-9]*)\/([^?#]*)/i.exec(url);
  if (!m) return null;
  let filePath;
  try {
    filePath = decodeURIComponent(m[2]);
  } catch (_) {
    return null; // 非法百分号编码
  }
  if (!filePath) return null;
  return { kind: m[1].toLowerCase(), filePath };
}

/** 兄弟资源（相对图片等）的 MIME。覆盖常见静态资源，未知返回 octet-stream。 */
function mimeOf(ext) {
  const e = String(ext || '').toLowerCase();
  const table = {
    png: 'image/png', apng: 'image/apng', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    jfif: 'image/jpeg', pjpeg: 'image/jpeg', pjp: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
    svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
    flac: 'audio/flac', opus: 'audio/ogg',
    mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', m4v: 'video/x-m4v',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
    txt: 'text/plain', css: 'text/css', json: 'application/json', xml: 'application/xml',
    pdf: 'application/pdf'
  };
  return table[e] || 'application/octet-stream';
}

/** 资源文件白名单：防止 mb-view:// 被拼成任意本地文件读取通道。 */
const ASSET_EXTENSIONS = new Set([
  'png', 'apng', 'jpg', 'jpeg', 'jfif', 'pjpeg', 'pjp', 'gif', 'webp', 'bmp',
  'ico', 'avif', 'svg', 'tif', 'tiff',
  'mp3', 'wav', 'ogg', 'm4a', 'flac', 'opus', 'mp4', 'webm', 'ogv', 'm4v',
  'woff', 'woff2', 'ttf', 'otf'
]);

function isAssetAllowed(ext) {
  return ASSET_EXTENSIONS.has(String(ext || '').toLowerCase());
}

// ---------------- Markdown 转换器 ----------------
marked.setOptions({ gfm: true, breaks: false });

/** 从 Markdown 源码里猜一个标题：首个 H1，去掉行内标记。 */
function guessTitle(source, fallback) {
  const m = /^\s*#\s+(.+?)\s*#*\s*$/m.exec(source || '');
  if (!m) return fallback || '';
  return m[1]
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim() || (fallback || '');
}

registerConverter('markdown', (source, ctx) => {
  const body = marked.parse(source || '');
  return { bodyHtml: body, title: guessTitle(source, ctx && ctx.filename) };
});

// 常见文档格式：EPUB / MOBI / DOCX / XLSX / PPTX / RTF / CSV。
// 转换器是纯逻辑，source 为 Buffer（二进制容器或待探测编码的文本）。
const DOC_CONVERTERS = require('./doc-convert.js').CONVERTERS;
for (const [kind, fn] of Object.entries(DOC_CONVERTERS)) registerConverter(kind, fn);

/**
 * 把转换后的 HTML 里的相对资源 URL 改写成完整的 mb-view URL。
 *
 * 为什么不用 <base>：buildViewUrl 把整个绝对路径编码成单个 URL path segment，
 * 里面没有真正的 "/" 分隔符。浏览器按标准 URL 解析相对路径时，会把
 * "pic.png" 替换掉最后一个 segment，得到 mb-view://markdown/pic.png（丢掉目录）。
 * 所以直接在 HTML 文本上做重写最可控 —— 相对路径基于源文件目录 resolve 成绝对路径，
 * 再编码成 mb-view URL，协议处理器解码即可读盘。
 *
 * 只改 src/href 属性值；外链（http/https/data/mailto/锚点）保持不动。
 */
function rewriteRelativeUrls(bodyHtml, kind, ctx) {
  if (!ctx || !ctx.filePath) return bodyHtml;
  const dir = String(ctx.filePath).replace(/[\\/][^\\/]*$/, '');
  const sep = /\\/.test(String(ctx.filePath)) ? '\\' : '/';
  const absolute = {
    'img': 'src', 'video': 'src', 'audio': 'src', 'source': 'src', 'a': 'href'
  };
  // <a> 必须进名单：注释承诺「只改 src/href」，但相对链接（多文件 MD/EPUB 的
  // 章节互链很常见）此前从不改写，按 mb-view:// 根解析会丢掉源目录 → 点击 404。
  // \b 保证不会误伤 <abbr>/<article> 等同前缀标签；外链/锚点/data 仍由下方跳过。
  return bodyHtml.replace(/<(img|video|audio|source|a)\b([^>]*)>/gi, (full, tag, attrs) => {
    const attr = absolute[tag.toLowerCase()];
    const re = new RegExp('(\\b' + attr + '\\s*=\\s*)(["\'])([^"\']*)\\2', 'i');
    return full.replace(re, (m, prefix, quote, value) => {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:)/i.test(value)) return m; // 外链/锚点/data 不动
      const normalized = value.replace(/^\.\//, '');
      const target = dir + sep + normalized;
      return prefix + quote + buildViewUrl(kind, target) + quote;
    });
  });
}

/** 渲染成完整 HTML 文档。CSP 禁用脚本：本地 md 里若夹带 <script> 也不会执行。 */
function renderDocument(kind, source, ctx) {
  const converter = converters.get(kind);
  if (!converter) throw new Error('[content-convert] 未注册的转换种类: ' + kind);
  const result = converter(source, ctx || {}) || {};
  const title = String(result.title || (ctx && ctx.filename) || kind)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = rewriteRelativeUrls(result.bodyHtml || '', kind, ctx);
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'self\' mb-view: data:; ',
    'img-src mb-view: data: https: http:; media-src mb-view: data: https: http:; ',
    'font-src mb-view: data:; style-src \'unsafe-inline\'; script-src \'none\'">',
    '<title>' + title + '</title>',
    '<style>' + DOC_STYLE + '</style></head>',
    '<body><main class="md-body">' + body + '</main></body></html>'
  ].join('');
}

const DOC_STYLE = [
  ':root{color-scheme:light dark}',
  '*{box-sizing:border-box}',
  'html,body{margin:0;padding:0;background:#fff;color:#1f2328;}',
  '@media(prefers-color-scheme:dark){html,body{background:#0d1117;color:#e6edf3}}',
  'body{font:16px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}',
  '.md-body{max-width:860px;margin:0 auto;padding:32px 28px 80px}',
  '.md-body h1,.md-body h2,.md-body h3,.md-body h4{line-height:1.3;margin:1.6em 0 .6em;}',
  '.md-body h1{font-size:2em;border-bottom:1px solid #d0d7de;padding-bottom:.3em}',
  '.md-body h2{font-size:1.5em;border-bottom:1px solid #d0d7de;padding-bottom:.3em}',
  '.md-body p,.md-body ul,.md-body ol,.md-body blockquote{margin:.8em 0}',
  '.md-body a{color:#0969da;text-decoration:none}.md-body a:hover{text-decoration:underline}',
  '.md-body img{max-width:100%;height:auto}',
  '.md-body blockquote{margin-left:0;padding:0 1em;color:#57606a;border-left:4px solid #d0d7de}',
  '.md-body code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em;}',
  '.md-body pre{background:#f6f8fa;border-radius:6px;padding:16px;overflow:auto;line-height:1.5}',
  '.md-body pre code{background:none;padding:0}',
  '.md-body table{border-collapse:collapse;display:block;overflow:auto;max-width:100%}',
  '.md-body th,.md-body td{border:1px solid #d0d7de;padding:6px 13px}',
  '.md-body th{background:#f6f8fa}',
  '.md-body hr{border:0;border-top:1px solid #d0d7de;margin:24px 0}',
  '@media(prefers-color-scheme:dark){',
  '.md-body h1,.md-body h2{border-color:#30363d}',
  '.md-body a{color:#58a6ff}',
  '.md-body blockquote{color:#8b949e;border-color:#30363d}',
  '.md-body code{background:#161b22}',
  '.md-body pre{background:#161b22}',
  '.md-body th{background:#161b22}.md-body th,.md-body td{border-color:#30363d}',
  '.md-body hr{border-color:#30363d}}',
  // 「夜间阅读」显式深色：宿主给 <html> 挂 data-mb-dark 即黑底白字，
  // 不依赖系统主题（配色与上面 prefers-color-scheme:dark 一组，改色两处同改）。
  // 选择器带 html[data-mb-dark] 前缀，优先级高于基础规则，晚于基础规则书写。
  'html[data-mb-dark]{color-scheme:dark}',
  'html[data-mb-dark],html[data-mb-dark] body{background:#0d1117;color:#e6edf3}',
  'html[data-mb-dark] .md-body h1,html[data-mb-dark] .md-body h2{border-color:#30363d}',
  'html[data-mb-dark] .md-body a{color:#58a6ff}',
  'html[data-mb-dark] .md-body blockquote{color:#8b949e;border-color:#30363d}',
  'html[data-mb-dark] .md-body code{background:#161b22}',
  'html[data-mb-dark] .md-body pre{background:#161b22}',
  'html[data-mb-dark] .md-body th{background:#161b22}',
  'html[data-mb-dark] .md-body th,html[data-mb-dark] .md-body td{border-color:#30363d}',
  'html[data-mb-dark] .md-body hr{border-color:#30363d}'
].join('');

module.exports = {
  CONVERT_EXTENSIONS, EXT_TO_KIND, ASSET_EXTENSIONS, BINARY_KINDS,
  registerConverter, kindOf, isConvertible, isBinaryKind,
  buildViewUrl, parseViewUrl, mimeOf, isAssetAllowed,
  guessTitle, renderDocument, DOC_STYLE
};
