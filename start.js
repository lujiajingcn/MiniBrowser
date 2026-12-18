'use strict';

/**
 * MiniBrowser 启动器。
 *
 * 解决的问题：某些开发环境（尤其是嵌在别的 Electron 应用里跑、或由
 * CI/IDE 包装过的终端）会在环境里注入 ELECTRON_RUN_AS_NODE=1。
 * 这个变量让 electron.exe **以纯 Node 的方式运行**，于是：
 *   - 不会创建 BrowserWindow，应用窗口根本不出现；
 *   - main.js 里的 require('electron') 拿到的 app/ipcMain 全是 undefined，
 *     直接抛 "Cannot read properties of undefined (reading 'whenReady')"；
 *   - 表现就是「跑起来不像个应用」，而是一堆 Node 报错。
 *
 * 所以这里显式清掉该变量再拉起 electron。
 *
 * 附带作用：让 npm start 在 Windows 上不再弹出黑色控制台窗口。
 * Electron 的 electron.exe 是 GUI 子系统程序，用 detached + windowsHide
 * 拉起时不会附带控制台窗口；stdio 设为 'ignore' 让 console.log 不再
 * 刷屏到控制台（需要看日志时用 npm run start:log）。
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { writeLine, writeErrLine } = require('./console-encoding');

const ROOT = __dirname;
const QUIET = process.env.MB_START_QUIET === '1';

// 定位 electron 可执行文件。优先用 electron 模块自带的路径，
// 这样不依赖 node_modules/.bin 下的 shim（Windows 上那里是 .cmd，
// 经 cmd 启动会再带出一个控制台窗口）。
function resolveElectron() {
  try {
    const p = require(path.join(ROOT, 'node_modules', 'electron'));
    if (typeof p === 'string' && fs.existsSync(p)) return p;
  } catch (_) {
    /* 落到下面的兜底 */
  }
  // 兜底：node_modules/.bin/electron.cmd
  const bin = path.join(
    ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'electron.cmd' : 'electron'
  );
  if (fs.existsSync(bin)) return bin;
  return null;
}

async function main() {
  const electron = resolveElectron();
  if (!electron) {
    writeErrLine('[start] 找不到 electron 可执行文件，请先执行 npm install');
    process.exit(1);
  }
  // 二次校验：路径必须存在**且是一个文件**。
  //
  // 【为什么要加这层】
  // 只判 existsSync 是不够的 —— 如果拿到的是**目录**（比如误把
  // node_modules\\electron 当成可执行文件），existsSync 同样为 true，
  // 而 spawn 一个目录会得到 "Error: spawn ENOENT"，且这个错误发生在
  // 子进程里，只弹一个原生 Error 对话框，终端里什么线索都没有。
  // 这里提前拦下来，并把**实际用的路径**打出来。
  try {
    if (!fs.statSync(electron).isFile()) {
      writeErrLine('[start] electron 路径不是文件，无法执行：', electron);
      writeErrLine('       请执行 npm install 重新安装依赖');
      process.exit(1);
    }
  } catch (e) {
    writeErrLine('[start] electron 可执行文件不可用：', electron, '—', e && e.message);
    writeErrLine('       请执行 npm install 重新安装依赖');
    process.exit(1);
  }
  writeLine('[start] 使用 electron：' + electron);

  // 关键：清掉 ELECTRON_RUN_AS_NODE，否则 electron.exe 会以纯 Node 模式运行
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  // 透传常用参数（如 --disable-gpu）。
  // 注意：只传 Electron 开关（无非开关参数）时必须补上 ROOT——否则 Electron 找不到
  // 应用路径会加载内置 default_app，MiniBrowser 根本不出现；且开关要放在应用路径
  // 之前（与下方 dnsFixArgs 同理），否则会被当作应用参数。
  // 含非开关参数时（如 node start.js diag-qwen-risk.js 把 .js 当应用入口）维持原样透传。
  const extraArgs = process.argv.slice(2);
  const hasAppArg = extraArgs.some((a) => !a.startsWith('-'));
  const args = hasAppArg ? extraArgs : [...extraArgs, ROOT];

  // GitHub DNS 劫持修复：若 github.com 被解析到非官方 IP，追加
  // --host-resolver-rules 强制映射到官方 IP（仅影响本 Electron 进程）。
  // 解析正常或显式关闭（MB_GITHUB_DNS_FIX=0）时不注入任何参数。
  let dnsFixArgs = [];
  try {
    dnsFixArgs = await require('./github-dns-fix').buildHostResolverArgs();
    if (dnsFixArgs.length) {
      // 参数必须在 app 路径（ROOT）之前，否则会被当作应用参数而非 Electron 开关。
      args.unshift(...dnsFixArgs);
      if (!QUIET) {
        writeLine('[start] 检测到 github.com DNS 被劫持，已注入：' + dnsFixArgs[0]);
      }
    }
  } catch (_) {
    /* DNS 检测失败不能阻断启动 */
  }

  const startedAt = Date.now();
  const child = spawn(electron, args, {
    cwd: ROOT,
    env,
    // Windows：隐藏子进程窗口（不弹黑控制台）；其余平台忽略
    windowsHide: true,
    // 分离进程，父进程退出后应用继续运行
    detached: process.platform !== 'win32',
    stdio: QUIET ? 'ignore' : 'inherit',
  });

  child.on('error', (e) => {
    writeErrLine('[start] 启动失败：', e && e.message);
    writeErrLine('       electron 路径：', electron);
    process.exit(1);
  });

  if (process.platform === 'win32') {
    // Windows 上不 unref：让父进程等子进程结束，
    // 这样 npm start 的终端能显示退出码与日志。
    child.on('exit', (code) => {
      // 启动失败时给出可操作的提示。
      // 退出码 0 且启动后极快退出，通常是「已有实例在跑」——
      // main.js 抢不到单实例锁会 exit(0)，那个分支自己会打印说明。
      if (code === 0 && Date.now() - startedAt < 5000) {
        writeLine('[start] 应用已退出（退出码 0）。');
        writeLine('       若窗口没有出现：可能已有实例在运行并接管了，' +
          '可用 node show.js 强制唤起窗口。');
      }
      process.exit(code == null ? 0 : code);
    });
  } else {
    child.unref();
  }
}

main();
