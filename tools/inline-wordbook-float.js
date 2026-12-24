'use strict';

/**
 * 把 wordbook-float-core.js 的悬浮释义匹配逻辑内联进 webview-preload.js。
 *
 * 【为什么必须内联】
 * <webview> 的 preload 运行在**完全沙箱化**的 guest 渲染进程里，
 * 它无法 require 任何外部模块（相对路径 / 绝对路径 / file:// URL 一律
 * "module not found"），连 __dirname 与 require.resolve 都没有。
 * 后果很严重：**整个 preload 加载失败**，于是 preload 里注册的所有能力
 * 全部失效 —— 右键菜单、下载页面视频、保存网页、页内查找、阅读进度上报、
 * 点读取词、标注锚点统统失灵。
 *
 * 【如何避免两份代码漂移】
 * wordbook-float-core.js 仍是**唯一真源**：Node 单测（test-wordbook-float.js）
 * 直接 require 它。本脚本把它内联进 webview-preload.js，改动真源后重新运行
 * 本脚本即可（lint 里的 --check 会在不同步时报错）。
 *
 * 用法：node tools/inline-wordbook-float.js [--check]
 *   --check 只检查是否已同步（不修改），用于 CI/测试前校验
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'wordbook-float-core.js');
const TARGET = path.join(ROOT, 'webview-preload.js');

const BEGIN = '// >>> BEGIN INLINED wordbook-float-core.js (由 tools/inline-wordbook-float.js 生成，请勿手改) >>>';
const END = '// <<< END INLINED wordbook-float-core.js <<<';
// 插入锚点：annotation-dom 内联块的结尾（其上已有三个内联块，顺序稳定）
const ANCHOR = '// <<< END INLINED annotation-dom.js <<<';

function buildInlineBlock() {
  const src = fs.readFileSync(SRC, 'utf8');
  const exportIdx = src.indexOf('module.exports');
  if (exportIdx < 0) throw new Error('wordbook-float-core.js 里找不到 module.exports');
  const body = src.slice(0, exportIdx);
  const exportsObj = src.slice(exportIdx);

  // 用括号配对定位对象字面量的结束位置，避免依赖具体缩进/换行格式。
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
  for (const m of inner.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*(?=:|,|\})/gm)) {
    names.push(m[1]);
  }
  if (!names.length) throw new Error('wordbook-float-core.js 没有导出任何成员');

  return [
    BEGIN,
    '// 本段由 tools/inline-wordbook-float.js 从 wordbook-float-core.js 自动生成。',
    '// 理由见该脚本注释：<webview> 的 preload 沙箱无法 require 外部模块，',
    '// 不内联会导致整个 preload 加载失败、页内能力全部失效。',
    '// 请修改 wordbook-float-core.js 后重新运行 node tools/inline-wordbook-float.js',
    '//',
    '// 注意：这里刻意**不套 IIFE** —— 内联的函数与 const wbf 需要对外可见，',
    '// 供下方 webview-preload 的悬浮释义段使用。',
    body.replace(/^'use strict';\s*/m, ''),
    'const wbf = { ' + names.join(', ') + ' };',
    END,
  ].join('\n');
}

/**
 * 检查：内联块声明的顶层名字，是否在 webview-preload.js 的**其余部分**被重新声明。
 *
 * 【为什么必须查】JS 的函数声明会**提升**到作用域顶部，同一作用域里两个同名
 * 函数声明，后者覆盖前者。内联块里的 wbfFindMatches 若与 preload 自己定义的
 * 同名函数撞名，wbf.wbfFindMatches 实际指向后者 —— 匹配规则会静默变成另一套。
 * 这类冲突在运行时才暴露，所以静态拦下来。
 */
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

  // 命名冲突检查（与内容是否同步无关，任何时候都该成立）
  const collisions = findNameCollisions(target);
  if (collisions.length) {
    console.error('[inline] ★ 内联块的名字在 webview-preload.js 其余部分被重新声明：' +
      collisions.join(', '));
    console.error('[inline]   函数声明提升会让后者覆盖前者，匹配规则会静默变成另一套。');
    process.exit(1);
  }

  const startIdx = target.indexOf(BEGIN);
  const endIdx = target.indexOf(END);

  if (startIdx < 0 || endIdx < 0) {
    if (checkOnly) {
      console.error('[inline] webview-preload.js 里找不到内联标记块');
      process.exit(1);
    }
    const anchorIdx = target.indexOf(ANCHOR);
    if (anchorIdx < 0) {
      console.error('[inline] 找不到锚点 ' + ANCHOR + ' —— 请先手动确认 webview-preload.js 的当前形态');
      process.exit(1);
    }
    console.log('[inline] 插入内联块...');
    const insertAt = anchorIdx + ANCHOR.length;
    const next = target.slice(0, insertAt) + '\n' + block + target.slice(insertAt);
    fs.writeFileSync(TARGET, next, 'utf8');
    console.log('[inline] 已插入内联块');
    return;
  }

  const current = target.slice(startIdx, endIdx + END.length);

  // 比较时归一化行尾：仓库里存的是 LF，但本机 git core.autocrlf=true，
  // checkout 时工作区文件会变成 CRLF —— 严格比较会误判「不同步」。
  const normalizeEol = (s) => s.replace(/\r\n/g, '\n');
  if (normalizeEol(current) === normalizeEol(block)) {
    console.log('[inline] 已同步，无需改动');
    return;
  }
  if (checkOnly) {
    console.error('[inline] 内联块与 wordbook-float-core.js 不同步 —— 请运行 node tools/inline-wordbook-float.js');
    process.exit(1);
  }
  console.log('[inline] 更新内联块...');
  const next = target.slice(0, startIdx) + block + target.slice(endIdx + END.length);
  // 写入时沿用目标文件当前的行尾风格，避免同一文件里混着 LF 和 CRLF。
  fs.writeFileSync(TARGET, target.includes('\r\n') ? next.replace(/\r?\n/g, '\r\n') : next, 'utf8');
  console.log('[inline] 已更新');
}

main();