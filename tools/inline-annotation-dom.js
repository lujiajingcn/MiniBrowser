'use strict';

/**
 * 把 annotation-dom.js 的逻辑内联进 webview-preload.js。
 *
 * 【为什么必须内联】见 tools/inline-video-detect.js 的同名说明：
 * <webview> 的 preload 运行在完全沙箱化的 guest 渲染进程里，无法 require
 * 任何外部模块；不内联会导致整个 preload 加载失败、页内能力全部失效。
 *
 * annotation-dom.js 是唯一真源（Node 单测直接 require 它），本脚本把它的
 * 函数体原样嵌入 webview-preload.js 的标记块，并生成 `const anDom = {...}`。
 *
 * 用法：node tools/inline-annotation-dom.js [--check]
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'annotation-dom.js');
const TARGET = path.join(ROOT, 'webview-preload.js');

const BEGIN = '// >>> BEGIN INLINED annotation-dom.js (由 tools/inline-annotation-dom.js 生成，请勿手改) >>>';
const END = '// <<< END INLINED annotation-dom.js <<<';
const OBJ_NAME = 'anDom';

/** 从 module.exports = { a, b, c } 里提取简写导出的名字。 */
function extractExportNames(src) {
  const idx = src.indexOf('module.exports');
  if (idx < 0) throw new Error('annotation-dom.js 里找不到 module.exports');
  const objStart = src.indexOf('{', idx);
  if (objStart < 0) throw new Error('无法定位 module.exports 的对象字面量');
  let depth = 0, objEnd = -1;
  for (let i = objStart; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) { objEnd = i; break; }
    }
  }
  if (objEnd < 0) throw new Error('module.exports 的对象字面量未闭合');
  const inner = src.slice(objStart + 1, objEnd);
  // 导出是简写形式（a, b, c），一行可能有多个名字，不能用 ^ 行首锚定。
  // 只匹配「标识符后紧跟逗号或结束括号」，跳过注释与字符串里的字样。
  const stripped = inner
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  // inner 不含结尾的 }，末位成员后面也没有逗号 —— 补一个 } 才能让末位被正则捕获。
  const withEnd = stripped + '\n}';
  const names = [];
  for (const m of withEnd.matchAll(/(?:^|[\s,])([A-Za-z_$][\w$]*)\s*(?=,|\})/gm)) {
    names.push(m[1]);
  }
  if (!names.length) throw new Error('annotation-dom.js 没有导出任何成员');
  return names;
}

function buildInlineBlock() {
  const src = fs.readFileSync(SRC, 'utf8');
  const exportIdx = src.indexOf('module.exports');
  const body = src.slice(0, exportIdx);
  const names = extractExportNames(src);
  return [
    BEGIN,
    '// 本段由 tools/inline-annotation-dom.js 从 annotation-dom.js 自动生成。',
    '// 理由见该脚本注释：guest preload 沙箱无法 require 外部模块。',
    '// 请修改 annotation-dom.js 后重新运行 node tools/inline-annotation-dom.js',
    '//',
    '// 注意：这里刻意不套 IIFE —— 内联的函数需要对外可见，',
    '// 供下方 webview-preload 的标注消息处理器调用。',
    body.replace(/^'use strict';\s*/m, ''),
    'const ' + OBJ_NAME + ' = { ' + names.join(', ') + ' };',
    END
  ].join('\n');
}

/** 检查内联块声明的名字是否在 webview-preload.js 其余部分被重复声明（函数提升会覆盖）。 */
function findNameCollisions(target) {
  const startIdx = target.indexOf(BEGIN);
  const endIdx = target.indexOf(END);
  if (startIdx < 0 || endIdx < 0) return [];
  const inline = target.slice(startIdx + BEGIN.length, endIdx);
  const rest = target.slice(endIdx + END.length);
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

  const collisions = findNameCollisions(target);
  if (collisions.length) {
    console.error('[inline-anno] ★ 名字在 webview-preload.js 其余部分被重新声明：' + collisions.join(', '));
    process.exit(1);
  }

  const startIdx = target.indexOf(BEGIN);
  const endIdx = target.indexOf(END);

  if (startIdx < 0 || endIdx < 0) {
    if (checkOnly) {
      console.error('[inline-anno] webview-preload.js 里找不到标注内联标记块');
      process.exit(1);
    }
    // 插到 video-detect 内联块结束标记之后
    const anchor = '// <<< END INLINED video-detect.js <<<';
    const idx = target.indexOf(anchor);
    if (idx < 0) {
      console.error('[inline-anno] 找不到 video-detect 结束标记，无法确定插入位置');
      process.exit(1);
    }
    const insertAt = idx + anchor.length;
    const next = target.slice(0, insertAt) + '\n\n' + block + target.slice(insertAt);
    fs.writeFileSync(TARGET, target.includes('\r\n') ? next.replace(/\r?\n/g, '\r\n') : next, 'utf8');
    console.log('[inline-anno] 已插入内联块');
    return;
  }

  const current = target.slice(startIdx, endIdx + END.length);
  const normalizeEol = (s) => s.replace(/\r\n/g, '\n');
  if (normalizeEol(current) === normalizeEol(block)) {
    console.log('[inline-anno] 已同步，无需改动');
    return;
  }
  if (checkOnly) {
    console.error('[inline-anno] 内联块与 annotation-dom.js 不同步 —— 请运行 node tools/inline-annotation-dom.js');
    process.exit(1);
  }
  const next = target.slice(0, startIdx) + block + target.slice(endIdx + END.length);
  fs.writeFileSync(TARGET, target.includes('\r\n') ? next.replace(/\r?\n/g, '\r\n') : next, 'utf8');
  console.log('[inline-anno] 已更新内联块');
}

main();
