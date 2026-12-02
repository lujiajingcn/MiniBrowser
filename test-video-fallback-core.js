'use strict';

const assert = require('node:assert/strict');
const {
  assessDrm, planFragmentMerge, concatFragments, regionToCrop, isValidRegion, makeSessionId
} = require('./video-fallback-core');

let pass = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + (e && e.message)); process.exitCode = 1; }
}

console.log('=== video-fallback-core 单测 ===');

t('DRM：无信号 → 非DRM', () => {
  const r = assessDrm({});
  assert.equal(r.drm, false);
  assert.equal(r.confidence, 'low');
});

t('DRM：mediaKeys → 高置信 DRM', () => {
  const r = assessDrm({ mediaKeys: true });
  assert.equal(r.drm, true);
  assert.equal(r.confidence, 'high');
  assert.ok(r.reasons.some((x) => x.includes('mediaKeys')));
});

t('DRM：encrypted 事件 → 高置信', () => {
  assert.equal(assessDrm({ encryptedEvent: true }).confidence, 'high');
});

t('DRM：EME 调用 → 中置信', () => {
  const r = assessDrm({ emeCalls: 2 });
  assert.equal(r.drm, true);
  assert.equal(r.confidence, 'medium');
});

t('DRM：emeCalls=0 不算', () => {
  assert.equal(assessDrm({ emeCalls: 0 }).drm, false);
});

t('DRM：src 协议线索', () => {
  assert.equal(assessDrm({ srcScheme: 'widevine://x' }).drm, true);
  assert.equal(assessDrm({ srcScheme: 'https://x' }).drm, false);
});

function fmp4Box(type, payloadLen) {
  const b = Buffer.alloc(8 + (payloadLen || 0));
  b.writeUInt32BE(b.length, 0);
  b.write(type, 4, 'latin1');
  return b;
}
function tsChunk(n) {
  const b = Buffer.alloc(188 * (n || 1), 0x47);
  return b;
}

t('分片：空数组', () => {
  const r = planFragmentMerge([]);
  assert.equal(r.format, 'unknown');
  assert.equal(r.strategy, 'ffmpeg-probe');
});

t('分片：fMP4 含 init → concat-mp4', () => {
  const chunks = [fmp4Box('ftyp', 8), fmp4Box('moof', 8), fmp4Box('mdat', 4)];
  const r = planFragmentMerge(chunks);
  assert.equal(r.format, 'fmp4');
  assert.equal(r.strategy, 'concat-mp4');
  assert.equal(r.initSegments, 1);
  assert.equal(r.mediaSegments, 2);
});

t('分片：fMP4 缺 init → ffmpeg-probe', () => {
  const r = planFragmentMerge([fmp4Box('moof', 8), fmp4Box('mdat', 4)]);
  assert.equal(r.format, 'fmp4');
  assert.equal(r.strategy, 'ffmpeg-probe');
  assert.equal(r.initSegments, 0);
});

t('分片：TS → concat-ts', () => {
  const r = planFragmentMerge([tsChunk(1), tsChunk(2)]);
  assert.equal(r.format, 'ts');
  assert.equal(r.strategy, 'concat-ts');
});

t('分片：未知二进制 → ffmpeg-probe', () => {
  const r = planFragmentMerge([Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])]);
  assert.equal(r.format, 'unknown');
  assert.equal(r.strategy, 'ffmpeg-probe');
});

t('拼接：顺序与字节完整', () => {
  const out = concatFragments([Buffer.from('ab'), Buffer.from('cd'), Buffer.from('ef')]);
  assert.equal(out.toString(), 'abcdef');
});

t('拼接：过滤空分片', () => {
  assert.equal(concatFragments([Buffer.alloc(0), Buffer.from('x'), null]).toString(), 'x');
});

t('选区：DPR=1 直接换算', () => {
  const r = regionToCrop({ x: 10, y: 20, width: 101, height: 51 }, 1, { width: 1280, height: 720 });
  assert.equal(r.crop, '100:50:10:20');
  assert.equal(r.width, 100);
  assert.equal(r.height, 50);
});

t('选区：DPR=2 放大并偶数化', () => {
  const r = regionToCrop({ x: 10, y: 10, width: 50, height: 50 }, 2, { width: 2560, height: 1440 });
  assert.equal(r.x, 20);
  assert.equal(r.y, 20);
  assert.equal(r.width, 100);
  assert.equal(r.height, 100);
});

t('选区：越界裁剪到帧内', () => {
  const r = regionToCrop({ x: 1200, y: 680, width: 200, height: 200 }, 1, { width: 1280, height: 720 });
  assert.ok(r.x + r.width <= 1280);
  assert.ok(r.y + r.height <= 720);
});

t('选区：DPR 非法按 1 处理', () => {
  const r = regionToCrop({ x: 5, y: 5, width: 40, height: 40 }, 0, { width: 800, height: 600 });
  assert.equal(r.x, 5);
});

t('选区有效性：太小拒绝', () => {
  assert.equal(isValidRegion({ width: 10, height: 10 }), false);
  assert.equal(isValidRegion({ width: 100, height: 100 }), true);
});

t('session id 格式', () => {
  assert.match(makeSessionId(1000, 'abcdefg'), /^cap-[a-z0-9]+-abcdef$/);
});

console.log(`\n通过 ${pass} 项` + (process.exitCode ? '（有失败）' : '，全部通过'));
