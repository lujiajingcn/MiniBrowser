'use strict';
/**
 * 最小 ZIP 读取器（纯 Node，无第三方依赖）。
 *
 * 用途：EPUB / DOCX / XLSX / PPTX 都是 ZIP（OPC）容器，MiniBrowser 只按条目名
 * 取内容并在渲染层展示，不需要写回，所以只实现「读取」这一半。
 *
 * 设计参考 FileWrapper/Plugins/PluginBook/mainwindow.cpp 的 expandZipEntries：
 *  - 条目数上限，防中央目录被灌入海量条目；
 *  - 单条目解压上限 + 累计解压预算，防 ZIP bomb；
 *  - 只展开文件条目，跳过目录条目。
 * 另外本模块不把任何条目写到磁盘，只返回内存 Buffer，因此没有路径穿越风险。
 *
 * 支持：store(0) / deflate(8)；不支持 ZIP64（超过 4GB 的条目直接报错）。
 */

const zlib = require('node:zlib');

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const MAX_ENTRIES = 4096;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * 找 End Of Central Directory。签名可能在注释里出现，从尾部倒着找并对字段做校验。
 */
function findEocd(buf) {
  const min = Math.max(0, buf.length - (65535 + 22));
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) !== SIG_EOCD) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen <= buf.length) return i;
  }
  return -1;
}

/**
 * @param {Buffer} buffer ZIP 文件字节
 * @returns {{entries: Map<string, Buffer>, names: string[]}}
 */
function readZip(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  if (buf.length < 22) throw new Error('文件太小，不是有效的 ZIP 容器');

  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 ZIP 容器（找不到中央目录结束标记）');

  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);

  // ZIP64： EOCD 里会是 0xffff / 0xffffffff，MiniBrowser 的文档场景不需要。
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 容器（超过 4GB 的文档）');
  }
  if (count > MAX_ENTRIES) {
    throw new Error('ZIP 条目过多（上限 ' + MAX_ENTRIES + '），已停止展开');
  }
  if (cdOffset + cdSize > buf.length) throw new Error('ZIP 中央目录越界');

  const entries = new Map();
  let total = 0;
  let pos = cdOffset;

  for (let i = 0; i < count; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== SIG_CENTRAL) {
      throw new Error('ZIP 中央目录条目损坏（第 ' + (i + 1) + ' 项）');
    }

    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const rawSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const nameEnd = pos + 46 + nameLen;
    if (nameEnd > buf.length) throw new Error('ZIP 条目名越界');
    const name = buf.toString('utf8', pos + 46, nameEnd);
    pos = nameEnd + extraLen + commentLen;
    if (pos > buf.length) throw new Error('ZIP 中央目录越界');

    if (!name || name.endsWith('/')) continue; // 目录条目
    if (rawSize > MAX_ENTRY_BYTES) {
      throw new Error('ZIP 条目解压后超过 ' + Math.round(MAX_ENTRY_BYTES / 1048576) + 'MB：' + name);
    }
    total += rawSize;
    if (total > MAX_TOTAL_BYTES) {
      throw new Error('ZIP 累计解压后超过 ' + Math.round(MAX_TOTAL_BYTES / 1048576) + 'MB，已停止展开');
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== SIG_LOCAL) {
      throw new Error('ZIP 本地文件头损坏：' + name);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new Error('ZIP 条目数据越界：' + name);

    let data = buf.subarray(dataStart, dataEnd);
    if (method === 8) {
      try {
        // 上面的预算校验用的是中央目录声明的 rawSize（攻击者可控），解压本身必须
        // 另有硬上限：伪造 ZIP（声明 1MB、实际展开 10GB）会先分配完内存、展开完
        // 才被大小不符检查拦下。带上限后 inflate 直接抛错，走下方失败分支。
        data = zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
      } catch (e) {
        throw new Error('ZIP 条目解压失败：' + name + '（' + ((e && e.message) || String(e)) + '）');
      }
    } else if (method !== 0) {
      throw new Error('不支持的 ZIP 压缩方法 ' + method + '：' + name);
    }
    if (data.length !== rawSize) {
      throw new Error('ZIP 条目大小不符：' + name + '（预期 ' + rawSize + '，实际 ' + data.length + '）');
    }
    entries.set(name, data);
  }

  return { entries, names: Array.from(entries.keys()) };
}

/** 按名字取条目，找不到返回 null。 */
function entryOf(zip, name) {
  if (!zip || !zip.entries || !name) return null;
  const direct = zip.entries.get(name);
  if (direct) return direct;
  // 有些 OPC 条目名首字母大小写与 rels 里写的不一致，做一次不区分大小写的兜底。
  const lower = String(name).toLowerCase();
  for (const [k, v] of zip.entries) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

/** 条目名做百分号解码 + '.'/'..' 归一，返回容器内的相对路径。 */
function normalizeEntryPath(base, rel) {
  let decoded = String(rel || '').split('#')[0].split('?')[0];
  try { decoded = decodeURIComponent(decoded); } catch (_) { /* 保留原样 */ }
  const parts = [];
  for (const p of String(base || '').split('/')) {
    if (p && p !== '.' && p !== '..') parts.push(p);
  }
  for (const p of decoded.split(/[\\/]/)) {
    if (!p || p === '.') continue;
    if (p === '..') { parts.pop(); continue; }
    parts.push(p);
  }
  return parts.join('/');
}

module.exports = {
  readZip, entryOf, normalizeEntryPath,
  MAX_ENTRIES, MAX_ENTRY_BYTES, MAX_TOTAL_BYTES
};
