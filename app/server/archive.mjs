import zlib from 'node:zlib';
import { AppError } from './util.mjs';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const year = Math.max(1980, d.getFullYear());
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, day };
}

export function assertSafeEntryName(name) {
  if (typeof name !== 'string' || !name || name.length > 500) throw new AppError('ARCHIVE_PATH_INVALID', '压缩包里有不合法的文件路径。');
  if (name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new AppError('ARCHIVE_PATH_INVALID', '压缩包路径不能是绝对路径或包含反斜杠。');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new AppError('ARCHIVE_PATH_INVALID', '压缩包路径包含控制字符。');
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.includes(':'))) throw new AppError('ARCHIVE_PATH_INVALID', '压缩包路径包含非法片段。');
  return name;
}

/**
 * Build a standard ZIP archive. entries: [{ name, data (Buffer|string), mtime? }].
 * Uses UTF-8 names, regular file mode, and DEFLATE (falls back to store when it would grow).
 */
export function buildZip(entries, { now = new Date() } = {}) {
  if (!Array.isArray(entries)) throw new AppError('ARCHIVE_BUILD_FAILED', '打包内容格式不正确。', 500);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const seen = new Set();
  for (const entry of entries) {
    const name = assertSafeEntryName(entry.name);
    if (seen.has(name)) throw new AppError('ARCHIVE_BUILD_FAILED', `打包内容中有重复路径：${name}`, 500);
    seen.add(name);
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    if (data.length > 0xfffffff0) throw new AppError('ARCHIVE_TOO_LARGE', '数据太大，无法生成压缩包（单个文件需小于 4GB）。', 413);
    const crc = crc32(data);
    const mtime = entry.mtime || now;
    const { time, day } = dosDateTime(mtime);
    const deflated = zlib.deflateRawSync(data, { level: 6 });
    let method = 8;
    let payload = deflated;
    if (deflated.length >= data.length) { method = 0; payload = data; }
    const flags = 0x0800; // UTF-8 names
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: Unix, version 3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
    if (offset > 0xfffffff0) throw new AppError('ARCHIVE_TOO_LARGE', '总数据太大，无法生成压缩包（需小于 4GB）。', 413);
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/**
 * Read and validate a ZIP produced by this app (store/deflate, no encryption, no zip64, regular files only).
 * Returns [{ name, data, size, crc }].
 */
export function readZip(buffer, { maxEntries = 50000, maxTotalBytes = 2 * 1024 * 1024 * 1024, maxEntryBytes = 1024 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new AppError('ARCHIVE_INVALID', '这个文件不是有效的 ZIP 压缩包。');
  let eocd = -1;
  const start = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= start; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.length) { eocd = i; break; }
    }
  }
  if (eocd < 0) throw new AppError('ARCHIVE_INVALID', '找不到 ZIP 的结尾信息，文件可能损坏。');
  const diskNo = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (diskNo !== 0 || cdDisk !== 0) throw new AppError('ARCHIVE_INVALID', '不支持分卷 ZIP 压缩包。');
  if (entriesOnDisk !== totalEntries) throw new AppError('ARCHIVE_INVALID', 'ZIP 条目数量不一致。');
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new AppError('ARCHIVE_INVALID', '暂不支持 ZIP64 超大压缩包。');
  if (totalEntries > maxEntries) throw new AppError('ARCHIVE_TOO_MANY', `压缩包文件数量过多（上限 ${maxEntries} 个）。`, 413);
  if (cdOffset + cdSize > eocd) throw new AppError('ARCHIVE_INVALID', 'ZIP 中央目录位置不正确。');

  const entries = [];
  const seen = new Set();
  let totalUncompressed = 0;
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (ptr + 46 > cdOffset + cdSize || buffer.readUInt32LE(ptr) !== 0x02014b50) throw new AppError('ARCHIVE_INVALID', 'ZIP 中央目录损坏。');
    const flags = buffer.readUInt16LE(ptr + 8);
    const method = buffer.readUInt16LE(ptr + 10);
    const crc = buffer.readUInt32LE(ptr + 16);
    const compSize = buffer.readUInt32LE(ptr + 20);
    const uncompSize = buffer.readUInt32LE(ptr + 24);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const extAttrs = buffer.readUInt32LE(ptr + 38);
    const localOffset = buffer.readUInt32LE(ptr + 42);
    if (ptr + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) throw new AppError('ARCHIVE_INVALID', 'ZIP 中央目录条目损坏。');
    if (flags & 0x0001) throw new AppError('ARCHIVE_INVALID', '不支持加密的 ZIP 压缩包。');
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) throw new AppError('ARCHIVE_INVALID', '暂不支持 ZIP64 超大压缩包。');
    if (method !== 0 && method !== 8) throw new AppError('ARCHIVE_INVALID', 'ZIP 使用了不支持的压缩方式。');
    const name = assertSafeEntryName(buffer.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8'));
    if (seen.has(name)) throw new AppError('ARCHIVE_INVALID', `ZIP 里有两个同名文件：${name}`);
    seen.add(name);
    if (name.endsWith('/')) throw new AppError('ARCHIVE_INVALID', '压缩包里不应包含文件夹条目。');
    const mode = (extAttrs >>> 16) & 0xffff;
    if (mode && ((mode & 0xf000) === 0xa000 || (mode & 0xf000) !== 0 && (mode & 0xf000) !== 0x8000)) {
      throw new AppError('ARCHIVE_INVALID', '压缩包中包含符号链接或特殊文件，已拒绝导入。');
    }
    if (uncompSize > maxEntryBytes) throw new AppError('ARCHIVE_TOO_LARGE', 'ZIP 中单个文件过大，已拒绝导入。', 413);
    totalUncompressed += uncompSize;
    if (totalUncompressed > maxTotalBytes) throw new AppError('ARCHIVE_TOO_LARGE', 'ZIP 解压后的总大小超过上限，已拒绝导入。', 413);
    if (localOffset + 30 > cdOffset || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new AppError('ARCHIVE_INVALID', 'ZIP 本地文件头损坏。');
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) throw new AppError('ARCHIVE_INVALID', 'ZIP 文件数据越界。');
    const payload = buffer.subarray(dataStart, dataStart + compSize);
    let data;
    try {
      data = method === 0 ? Buffer.from(payload) : zlib.inflateRawSync(payload, { maxOutputLength: Math.max(1, uncompSize) });
    } catch {
      throw new AppError('ARCHIVE_INVALID', `ZIP 内文件无法解压：${name}`);
    }
    if (data.length !== uncompSize) throw new AppError('ARCHIVE_INVALID', `ZIP 内文件大小不符：${name}`);
    if (crc32(data) !== crc) throw new AppError('ARCHIVE_INVALID', `ZIP 内文件校验失败：${name}`);
    entries.push({ name, data, size: uncompSize, crc });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  if (ptr !== cdOffset + cdSize) throw new AppError('ARCHIVE_INVALID', 'ZIP 中央目录长度不一致。');
  return entries;
}

export function zipEntriesToObject(entries) {
  return Object.fromEntries(entries.map((e) => [e.name, e.data]));
}
