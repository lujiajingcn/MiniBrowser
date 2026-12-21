'use strict';
/**
 * 最小 ZIP 写入器（纯 Node，无第三方依赖）。
 *
 * 与 zip-reader.js 配套：读用 readZip 得到 Map<name, Buffer>，改完后用本模块
 * 重新打包成 Buffer。只实现 store(0) —— EPUB/DOCX 里的图片本来就是压缩格式，
 * store 的体积差异可忽略，换来的是实现简单、无 zlib 边界条件。
 *
 * 用于「标注写回副本」：原 ZIP 条目全部保留，只替换被标注修改的那几个 XML。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAGS = 0x0800; // UTF-8 文件名
const VERSION = 20;

/**
 * @param {Map<string, Buffer>|Array<[string, Buffer]>} entries 条目名 → 内容
 * @returns {Buffer} ZIP 字节
 */
function writeZip(entries) {
  const list = entries instanceof Map ? Array.from(entries.entries()) : Array.from(entries || []);
  if (!list.length) throw new Error('ZIP 没有条目');

  const locals = [];
  const centrals = [];
  let offset = 0;
  let count = 0;

  for (const item of list) {
    const name = String(item && item[0] || '');
    if (!name || name.endsWith('/')) continue; // 跳过目录条目（重建时不需要）
    if (name.length > 65535) throw new Error('ZIP 条目名过长：' + name.slice(0, 60));
    const data = Buffer.isBuffer(item[1]) ? item[1] : Buffer.from(item[1] == null ? '' : item[1]);
    if (data.length > 0xffffffff) throw new Error('ZIP 条目过大：' + name);
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(FLAGS, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date: 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE(VERSION, 4);
    central.writeUInt16LE(VERSION, 6);
    central.writeUInt16LE(FLAGS, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
    count++;
    if (count > 4096) throw new Error('ZIP 条目超过 4096，已停止');
  }

  const cdSize = centrals.reduce((a, b) => a + b.length, 0);
  if (offset > 0xffffffff || cdSize > 0xffffffff) throw new Error('ZIP 超过 4GB，暂不支持');

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

module.exports = { writeZip, crc32 };
