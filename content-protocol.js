'use strict';
/**
 * mb-view:// 协议处理器（Electron 主进程侧）。
 *
 * 把 content-convert.js 的纯逻辑接到文件系统：
 *   mb-view://<kind>/<编码路径>  → 读文件 → 转换 → 完整 HTML
 *   mb-view://markdown/<编码相对图片路径> → 读兄弟资源 → 原始字节 + MIME
 *
 * kind 目前有：markdown，以及 epub/mobi/azw/azw3/docx/xlsx/pptx/rtf/csv。
 * 后者的源文件是二进制容器或非 UTF-8 文本，按 isBinaryKind() 读原始 Buffer。
 * 文档内部图片由转换器内嵌成 data URI，不走这个协议处理器的资源分支。
 *
 * 相对资源的关键：scheme 注册为 standard，因此 md 文档里的 <img src="a.png">
 * 会解析为 mb-view://markdown/<a.png 的绝对路径>，与本处理器同源。
 * 资源扩展名走白名单，避免该 scheme 被拼成任意本地文件读取通道。
 */

const fs = require('node:fs');
const path = require('node:path');
const contentConvert = require('./content-convert');

const SCHEME = 'mb-view';

/** 必须在 app.whenReady() 之前调用：声明 standard scheme，让相对 URL 正常解析。 */
function registerPrivileges(protocol) {
  if (!protocol || !protocol.registerSchemesAsPrivileged) return;
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,   // 相对路径可解析
        secure: true,     // 不触发 mixed-content 限制
        supportFetchAPI: true,
        stream: true
      }
    }
  ]);
}

/**
 * 注册协议处理。必须在 app.whenReady() 之后调用。
 * 返回 true 表示注册成功。
 */
function registerHandler(protocol) {
  if (!protocol || !protocol.registerBufferProtocol) return false;

  protocol.registerBufferProtocol(SCHEME, (request, callback) => {
    const parsed = contentConvert.parseViewUrl(request.url);
    if (!parsed) {
      return callback({ statusCode: 400, mimeType: 'text/plain', data: Buffer.from('bad mb-view url') });
    }

    let filePath;
    try {
      filePath = path.resolve(parsed.filePath);
    } catch (_) {
      return callback({ statusCode: 400, mimeType: 'text/plain', data: Buffer.from('bad path') });
    }

    const ext = path.extname(filePath).slice(1).toLowerCase();
    const isDocument = contentConvert.kindOf(ext) === parsed.kind;

    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) throw new Error('not a file');

      if (isDocument) {
        // Markdown 等文本格式按 UTF-8 读取；EPUB/DOCX/XLSX/PPTX/MOBI 是二进制
        // 容器（RTF/CSV 还可能含 GBK），必须把原始字节交给转换器自行解码。
        const source = contentConvert.isBinaryKind(parsed.kind)
          ? fs.readFileSync(filePath)
          : fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
        const html = contentConvert.renderDocument(parsed.kind, source, {
          filename: path.basename(filePath),
          filePath
        });
        // 注意：mimeType 不能带 "; charset=utf-8" —— buffer protocol 会把整个串
        // 当 MIME 解析失败并回退成纯文本（页面显示成转义后的 <pre>）。
        // charset 必须作为独立字段传。
        return callback({
          mimeType: 'text/html', charset: 'utf-8', data: Buffer.from(html, 'utf8')
        });
      }

      // 兄弟资源（图片等）：仅放行白名单扩展名。
      if (!contentConvert.isAssetAllowed(ext)) {
        return callback({ statusCode: 403, mimeType: 'text/plain', data: Buffer.from('asset type not allowed') });
      }
      const data = fs.readFileSync(filePath);
      return callback({ mimeType: contentConvert.mimeOf(ext), data });
    } catch (e) {
      const msg = 'mb-view: ' + (e && e.message ? e.message : String(e));
      return callback({ statusCode: 404, mimeType: 'text/plain', charset: 'utf-8', data: Buffer.from(msg, 'utf8') });
    }
  });
  return true;
}

module.exports = { SCHEME, registerPrivileges, registerHandler };
