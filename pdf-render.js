'use strict';
/**
 * PDF 页面渲染成 PNG 位图（供 OCR 识别扫描版 / 图片页）。
 *
 * 【为什么单独一个模块】
 * pdf.js 在 Node（Electron utility process）里渲染需要 canvas 实现。
 * 它只认 require('canvas')，而原生 canvas 模块需要针对 Node 20/22 分别编译，
 * 打包很麻烦。这里改用 @napi-rs/canvas（N-API 预编译，跨 ABI），做法：
 *   1) 在 require pdf.js 之前把 DOMMatrix / Path2D / CanvasRenderingContext2D
 *      注入 globalThis，让 pdf.js 的 polyfill 检查直接跳过（不再 require canvas）；
 *   2) 给 getDocument / page.render 传自定义 canvasFactory，用它创建画布。
 *
 * 【必须留在子进程】
 * 渲染大 PDF 的页面很吃 CPU 和内存。跟文本提取一样放在 pdf-parser 子进程里，
 * 绝不能在主进程做——否则会拖垮 Chromium 的 PDF 阅读器（见 pdf-text.js 顶部说明）。
 *
 * 【可选依赖】
 * @napi-rs/canvas 缺失或加载失败时，available() 返回 false，
 * 调用方据此跳过 OCR，不影响原有的文本提取行为。
 */

const fs = require('node:fs');
const path = require('node:path');

let nc = null;
let loadError = '';

/**
 * 定位原生 .node 二进制。
 * 开发模式：node_modules/@napi-rs/canvas-win32-x64-msvc/skia.*.node
 * 打包模式：extraResources 放到 resources/napi-native/ 下（见 package.json build.extraResources）。
 * @napi-rs/canvas 的 js-binding 支持 NAPI_RS_NATIVE_LIBRARY_PATH 环境变量，
 * 优先级最高，因此只要指过去就能加载，无需改 vendor 的 JS。
 */
function nativeBindingPath() {
  const candidates = [];
  try {
    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'napi-native', 'skia.win32-x64-msvc.node'));
    }
  } catch (_) { /* ignore */ }
  candidates.push(path.join(__dirname, 'vendor', 'napi-canvas-native', 'skia.win32-x64-msvc.node'));
  try {
    candidates.push(require.resolve('@napi-rs/canvas-win32-x64-msvc'));
  } catch (_) { /* ignore */ }
  for (const p of candidates) {
    try { if (p && fs.existsSync(p)) return p; } catch (_) { /* ignore */ }
  }
  return '';
}

const nativePath = nativeBindingPath();
if (nativePath && !process.env.NAPI_RS_NATIVE_LIBRARY_PATH) {
  process.env.NAPI_RS_NATIVE_LIBRARY_PATH = nativePath;
}

try {
  // 优先用 vendor 副本（打包后 node_modules 不存在），开发时 vendor 也在，统一走它。
  nc = require('./vendor/napi-canvas/index.js');
} catch (e) {
  loadError = String((e && e.message) || e);
  // vendor 缺失时退回 node_modules（极端情况）
  try {
    nc = require('@napi-rs/canvas');
    loadError = '';
  } catch (_) { /* 保留 vendor 的错误信息 */ }
}

/** 是否已经把 pdf.js 需要的 DOM 类注入过 */
let patched = false;

/** 渲染 DPI 缩放：2 倍约 144 DPI，OCR 精度与耗时的平衡点。 */
const DEFAULT_SCALE = 2;
/** 单页最长边像素上限，防止超大页面撑爆内存。 */
const MAX_DIM = 4000;
/** base64 PNG 返回上限（字节），超过则拒绝，避免 IPC 传输过大。 */
const MAX_PNG_BYTES = 12 * 1024 * 1024;

function available() {
  return !!nc && typeof nc.createCanvas === 'function';
}

function unavailableReason() {
  return loadError || '未安装 @napi-rs/canvas';
}

/**
 * 把 pdf.js 需要的 DOM 类注入 globalThis。
 * 必须在 require(pdf.js) 之前调用。
 */
function patchPdfjsGlobals() {
  if (patched || !available()) return;
  if (nc.DOMMatrix) globalThis.DOMMatrix = nc.DOMMatrix;
  if (nc.Path2D) globalThis.Path2D = nc.Path2D;
  if (nc.ImageData) globalThis.ImageData = nc.ImageData;
  if (nc.CanvasRenderingContext2D) globalThis.CanvasRenderingContext2D = nc.CanvasRenderingContext2D;
  if (nc.Image) globalThis.Image = nc.Image;
  patched = true;
}

/** pdf.js 的 canvasFactory：用 @napi-rs/canvas 创建/重置/销毁画布。 */
const canvasFactory = {
  create(width, height) {
    const w = Math.max(1, Math.min(MAX_DIM, Math.floor(width) || 1));
    const h = Math.max(1, Math.min(MAX_DIM, Math.floor(height) || 1));
    const canvas = nc.createCanvas(w, h);
    return { canvas, context: canvas.getContext('2d') };
  },
  reset(factory, width, height) {
    const w = Math.max(1, Math.min(MAX_DIM, Math.floor(width) || 1));
    const h = Math.max(1, Math.min(MAX_DIM, Math.floor(height) || 1));
    factory.canvas.width = w;
    factory.canvas.height = h;
    factory.context = factory.canvas.getContext('2d');
  },
  destroy(factory) {
    try {
      factory.canvas.width = 0;
      factory.canvas.height = 0;
    } catch (_) { /* ignore */ }
  }
};

/** 返回给 pdfjs.getDocument 的加载参数（调用方 merge 进自己的 options）。 */
function documentOptions() {
  return { canvasFactory };
}

/**
 * 把 pdf.js 的某一页渲染成 PNG Buffer。
 *
 * @param {object} pdfjs 已加载的 pdf.js 命名空间
 * @param {object} doc pdf.js 的 PDFDocumentProxy
 * @param {number} page 页码（1 起）
 * @param {object} opts { scale?:number }
 * @returns {Promise<{png:Buffer, width:number, height:number}>}
 */
async function renderPagePng(pdfjs, doc, page, opts) {
  if (!available()) throw new Error('PDF 渲染不可用：' + unavailableReason());
  const o = opts || {};
  let scale = Number(o.scale) || DEFAULT_SCALE;
  if (scale < 1) scale = 1;
  if (scale > 4) scale = 4;
  const total = doc.numPages;
  let p = Number(page) || 1;
  if (p < 1) p = 1;
  if (p > total) p = total;
  const pdfPage = await doc.getPage(p);
  let viewport = pdfPage.getViewport({ scale });
  // 页面物理尺寸过大时按比例降采样，保证最长边不超过 MAX_DIM。
  const longest = Math.max(viewport.width, viewport.height);
  if (longest > MAX_DIM) {
    viewport = pdfPage.getViewport({ scale: scale * (MAX_DIM / longest) });
  }
  const factory = canvasFactory.create(viewport.width, viewport.height);
  const ctx = factory.context;
  // 白色背景：透明 PNG 在 OCR 里会被当成黑色，必须填白。
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, factory.canvas.width, factory.canvas.height);
  try {
    await pdfPage.render({
      canvasContext: ctx,
      viewport,
      canvasFactory
    }).promise;
    const png = factory.canvas.toBuffer('image/png');
    if (!png || !png.length) throw new Error('渲染结果为空');
    if (png.length > MAX_PNG_BYTES) throw new Error('渲染图片过大（' + png.length + ' 字节）');
    return { png, width: factory.canvas.width, height: factory.canvas.height };
  } finally {
    canvasFactory.destroy(factory);
  }
}

module.exports = {
  available,
  unavailableReason,
  patchPdfjsGlobals,
  documentOptions,
  canvasFactory,
  renderPagePng,
  DEFAULT_SCALE,
  MAX_DIM
};
