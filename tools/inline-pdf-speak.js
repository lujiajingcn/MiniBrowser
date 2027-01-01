'use strict';

/**
 * 把 pdf-speak-core.js 的朗读纯逻辑内联进 vendor/pdfjs/viewer/pdf-viewer.js。
 *
 * 【为什么必须内联】
 * PDF 阅读器页面由 content-protocol 以 mb-view:// 自定义 scheme 提供，
 * CSP 是 script-src 'self'（见 pdf-viewer.html），页面内不能 require
 * 任何外部模块 —— 朗读引擎要用的切句/定位纯逻辑必须随 pdf-viewer.js
 * 一起以普通脚本形式加载。
 *
 * 【如何避免两份代码漂移】
 * pdf-speak-core.js 仍是唯一真源：Node 单测（test-pdf-speak-core.js）直接
 * require 它。改动真源后运行本脚本同步；--check 只检查是否已同步。
 *
 * 用法：node tools/inline-pdf-speak.js [--check]
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'pdf-speak-core.js');
const TARGET = path.join(ROOT, 'vendor', 'pdfjs', 'viewer', 'pdf-viewer.js');

const BEGIN = '// >>> BEGIN INLINED pdf-speak-core.js (由 tools/inline-pdf-speak.js 生成，请勿手改) >>>';
const END = '// <<< END INLINED pdf-speak-core.js <<<';
// 首次插入锚点：IIFE 开头的防重复执行守卫之后（永远稳定存在于文件顶部）。
const ANCHOR = 'if (window.__mbPdfViewer) return;';

function buildInlineBlock() {
  const src = fs.readFileSync(SRC, 'utf8');
  const exportIdx = src.indexOf('module.exports');
  if (exportIdx < 0) throw new Error('pdf-speak-core.js 里找不到 module.exports');
  const body = src.slice(0, exportIdx);
  const exportsObj = src.slice(exportIdx);

  // 用括号配对定位对象字面量的结束位置（与 inline-point-read.js 同款做法）。
  const objStart = exportsObj.indexOf('{');
  if (objStart < 0) throw new Error('无法定位 module.exports 的对象字面量');
  let depth = 0;
  let objEnd = -1;
  for (let i = objStart; i < exportsObj.length; i++) {
    const ch = exportsObj[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) { objEnd = i; break; }
    }
  }
  if (objEnd < 0) throw new Error('module.exports 的对象字面量未闭合');

  const inner = exportsObj.slice(objStart + 1, objEnd);
  const names = [];
  // 注意 lookahead 必须含 $：最后一项没有尾逗号时，inner 已被切掉收尾的 '}'，
  // 名字后面只剩换行 —— (?=:|,|\}) 会漏掉它（曾导致 psc 缺 isCjkDominant，
  // viewer 里 psc.isCjkDominant 抛 TypeError 被兜底吃掉，朗读整篇秒完）。
  for (const m of inner.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*(?=:|,|\}|$)/gm)) {
    names.push(m[1]);
  }
  if (!names.length) throw new Error('pdf-speak-core.js 没有导出任何成员');

  return [
    BEGIN,
    '// 本段由 tools/inline-pdf-speak.js 从 pdf-speak-core.js 自动生成。',
    '// PDF 阅读器页面（mb-view:// 自定义 scheme，CSP script-src self）不能 require，',
    '// 不内联朗读纯逻辑就进不了阅读器。改 pdf-speak-core.js 后重新运行',
    '// node tools/inline-pdf-speak.js 同步；单测直接 require 真源。',
    body.replace(/^'use strict';\s*/m, ''),
    'const psc = { ' + names.join(', ') + ' };',
    END,
  ].join('\n');
}

/**
 * 检查：内联块声明的顶层名字，是否在 pdf-viewer.js 的其余部分被重新声明。
 * 函数声明会提升，同名会静默覆盖 —— 静态拦下来（与 inline-point-read.js 同款检查）。
 */
function findNameCollisions(target) {
  const startIdx = target.indexOf(BEGIN);
  const endIdx = target.indexOf(END);
  if (startIdx < 0 || endIdx < 0) return [];
  const inline = target.slice(startIdx + BEGIN.length, endIdx);
  const rest = target.slice(0, startIdx) + target.slice(endIdx + END.length);

  const names = new Set();
  const declRe = /^(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = declRe.exec(inline)) !== null) names.add(m[1]);

  const collisions = [];
  for (const n of names) {
    const re = new RegExp('^(?:function|const|let|var|class)\\s+' + n.replace(/\$/g, '\\$') + '\\b', 'm');
    if (re.test(rest)) collisions.push(n);
  }
  return collisions;
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const block = buildInlineBlock();

  const target = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, 'utf8') : '';
  if (!target) {
    console.error('[inline-pdf-speak] 读不到目标文件：' + TARGET);
    process.exit(1);
  }

  const collisions = findNameCollisions(target);
  if (collisions.length) {
    console.error('[inline-pdf-speak] ★ 内联块的名字在 pdf-viewer.js 其余部分被重新声明：' +
      collisions.join(', '));
    console.error('[inline-pdf-speak]   函数声明提升会让后者覆盖前者，朗读逻辑会静默变成另一套。');
    process.exit(1);
  }

  const startIdx = target.indexOf(BEGIN);
  const endIdx = target.indexOf(END);

  if (startIdx < 0 || endIdx < 0) {
    if (checkOnly) {
      console.error('[inline-pdf-speak] pdf-viewer.js 里找不到内联标记块');
      process.exit(1);
    }
    const anchorIdx = target.indexOf(ANCHOR);
    if (anchorIdx < 0) {
      console.error('[inline-pdf-speak] 找不到锚点：' + ANCHOR);
      process.exit(1);
    }
    console.log('[inline-pdf-speak] 插入内联块...');
    const insertAt = target.indexOf('\n', anchorIdx);
    const next = target.slice(0, insertAt + 1) + block + '\n' + target.slice(insertAt + 1);
    fs.writeFileSync(TARGET, next, 'utf8');
    console.log('[inline-pdf-speak] 已插入内联块');
    return;
  }

  const current = target.slice(startIdx, endIdx + END.length);
  // 比较时归一化行尾：本机 git core.autocrlf 可能把工作区写成 CRLF。
  const normalizeEol = (s) => s.replace(/\r\n/g, '\n');
  if (normalizeEol(current) === normalizeEol(block)) {
    console.log('[inline-pdf-speak] 已同步，无需改动');
    return;
  }
  if (checkOnly) {
    console.error('[inline-pdf-speak] 内联块与 pdf-speak-core.js 不同步 —— 请运行 node tools/inline-pdf-speak.js');
    process.exit(1);
  }
  console.log('[inline-pdf-speak] 更新内联块...');
  const next = target.slice(0, startIdx) + block + target.slice(endIdx + END.length);
  fs.writeFileSync(TARGET, target.includes('\r\n') ? next.replace(/\r?\n/g, '\r\n') : next, 'utf8');
  console.log('[inline-pdf-speak] 已更新');
}

main();
