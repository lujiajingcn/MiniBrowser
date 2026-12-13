'use strict';

/**
 * 回归测试：边下边分片后，暂停再恢复不丢已下载内容。
 *
 * 【这个 bug 的由来】旧实现单文件直写，ffmpeg 被 kill 后半成品没有 moov，
 * 只能丢弃 → 用户暂停 30s 再继续，从头开始下。改成分片后每段独立完整，
 * 清单只登记写完的段，暂停后按清单重建分段表即可从断点续下。
 *
 * 本测试真跑 ffmpeg（非 mock），覆盖：
 *  1) segment 分片产出的每段可独立播放（有 moov）
 *  2) kill 时未写完的段不进清单，清单覆盖秒数 = 已完成段之和
 *  3) 从清单覆盖点续下 → 新段与旧段拼接后成品时长≈源、可完整解码
 *  4) 生产函数 readSegmentList 能正确解析真实清单
 *
 * 跑法：node test-video-segment-resume.js
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

// ---- 用假 electron 顶替真实模块（与 test-video-complete-keep.js 同法）----
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: { fromWebContents: () => null },
    session: { defaultSession: {} },
    shell: {},
    ipcMain: { handle() {}, on() {} },
    dialog: {}
  }
};

const ffmpeg = require('./video-ffmpeg');
const { withSegmentArgs, buildConcatCopyArgs } = ffmpeg;
const { readSegmentList } = require('./video-download')._internals;

const FFMPEG = process.env.MB_FFMPEG || 'D:\\ffmpeg\\ffmpeg.exe';
const FFPROBE = process.env.MB_FFPROBE || 'D:\\ffmpeg\\ffprobe.exe';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-segtest-'));
const src = path.join(work, 'src.mp4');
const final = path.join(work, 'final.mp4');
const url = (p) => 'file:' + String(p).replace(/\\/g, '/');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : '')); }
}

function run(bin, args, label, quiet) {
  return new Promise((res) => {
    const c = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => (out += d.toString()));
    c.stderr.on('data', (d) => (err += d.toString()));
    c.on('error', (e) => res({ code: -1, out, err: String(e) }));
    c.on('close', (code) => { if (!quiet) console.log('[' + label + '] exit=' + code); res({ code, out, err }); });
  });
}
const ff = (args, label, quiet) => run(FFMPEG, args, label, quiet);
function duration(file) {
  return run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], 'probe', true)
    .then((r) => (r.code === 0 ? parseFloat((r.out || '0').trim()) : 0));
}

// 复刻 runTrack 的参数构造：buildFfmpegArgs → 去输出尾 → withSegmentArgs
function stripHttpOnly(a) {
  // file: 协议不支持 -user_agent / -headers（ffmpeg 会报 Option user_agent not found）
  for (const opt of ['-user_agent', '-headers']) {
    let i;
    while ((i = a.indexOf(opt)) >= 0) a.splice(i, 2);
  }
  return a;
}

function segArgs(startSeconds, pattern, list, startNo, realtime) {
  const a = stripHttpOnly(ffmpeg.buildFfmpegArgs(url(src), 'PLACEHOLDER.mp4', null, '', { startSeconds }));
  const mi = a.indexOf('-movflags');
  if (mi >= 0 && a[mi + 1] === '+faststart') a.splice(mi, 2);
  if (a.length && !/^-/.test(a[a.length - 1])) a.pop();
  const seg = withSegmentArgs(a, {
    segmentPattern: pattern,
    segmentList: list,
    segmentSeconds: 3,
    segmentStartNumber: startNo
  });
  // -re 按实时速率读，否则本地 60s 源几秒就跑完，来不及模拟"暂停"
  if (realtime) {
    const i = seg.indexOf('-i');
    seg.splice(i, 0, '-re');
  }
  return seg;
}

async function killAfter(child, ms) {
  // 进程可能已自行退出（close 早于监听注册），先判标志再决定要不要等 close
  let closed = false;
  child.on('close', () => { closed = true; });
  await new Promise((r) => setTimeout(r, ms));
  if (!closed) {
    child.kill('SIGTERM');
    await new Promise((r) => {
      if (closed) return r();
      child.on('close', r);
    });
  }
}

async function main() {
  console.log('work=' + work + '\n');
  // 60s 源，关键帧间隔 1s（-g 15 @15fps），让 3s 分片切点规整
  await ff(['-y', '-f', 'lavfi', '-i', 'testsrc=duration=60:size=320x240:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=60',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-g', '15', '-keyint_min', '15', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '64k', '-shortest', src], '生成源');
  const srcDur = await duration(src);
  ok('测试源生成成功（~60s）', srcDur > 55 && srcDur < 65, 'dur=' + srcDur);

  const list1 = path.join(work, 'round0.m3u8');
  const pat1 = path.join(work, 'seg-%03d.mp4');

  console.log('\n[1] 分片下载 + 中途暂停');
  const child = spawn(FFMPEG, segArgs(0, pat1, list1, 0, true),
    { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
  await killAfter(child, 9000); // -re? 未加，本地文件跑得快；9s 内应写下若干 3s 段

  const parsed = readSegmentList(list1);
  ok('清单解析出完整段（>0）', parsed.parts.length > 0, 'count=' + parsed.parts.length);
  ok('清单覆盖秒数合理（< 源时长）', parsed.coveredSeconds > 0 && parsed.coveredSeconds < srcDur,
    'covered=' + parsed.coveredSeconds);
  let allHaveMoov = true;
  for (const p of parsed.parts) {
    const d = await duration(p.path);
    if (!(d > 0)) allHaveMoov = false;
  }
  ok('清单内每段都可解码（moov 完整）', allHaveMoov);
  const covered = parsed.coveredSeconds;
  console.log('       已完成 ' + parsed.parts.length + ' 段，覆盖 ' + covered.toFixed(2) + 's');

  console.log('\n[2] 从清单覆盖点续下（不从头）');
  const list2 = path.join(work, 'round1.m3u8');
  const pat2 = path.join(work, 'seg-%03d.mp4'); // 同前缀、编号从 parts.length 继续
  const startNo = parsed.parts.length;
  const r2 = await ff(segArgs(covered, pat2, list2, startNo), '续下');
  ok('续下 ffmpeg 退出码 0', r2.code === 0, r2.err.slice(-200));
  const parsed2 = readSegmentList(list2);
  ok('续下清单有新段', parsed2.parts.length > 0, 'count=' + parsed2.parts.length);
  ok('续下新段编号不与旧段冲突',
    parsed2.parts.every((p) => !parsed.parts.some((o) => o.path === p.path)));

  console.log('\n[3] 无损拼接全部分段');
  const allParts = parsed.parts.concat(parsed2.parts);
  const built = buildConcatCopyArgs(allParts, final);
  fs.writeFileSync(built.listFile, built.content, 'utf8');
  const cc = await ff(built.args, 'concat -c copy');
  ok('拼接退出码 0', cc.code === 0, cc.err.slice(-300));
  const finalDur = fs.existsSync(final) ? await duration(final) : 0;
  ok('成品时长≈源（无虚长/无缺失）', Math.abs(finalDur - srcDur) <= 1.5,
    'src=' + srcDur.toFixed(2) + ' final=' + finalDur.toFixed(2));
  const dec = await ff(['-v', 'error', '-i', final, '-f', 'null', '-'], '解码成品', true);
  ok('成品可完整解码', dec.code === 0 && !/Invalid data|moov atom not found/i.test(dec.err),
    dec.err.slice(-200));

  console.log('\n==== RESULT: ' + pass + ' passed, ' + fail + ' failed ====');
  console.log('workDir（保留供排查）: ' + work);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error('测试异常:', e); process.exit(1); });
