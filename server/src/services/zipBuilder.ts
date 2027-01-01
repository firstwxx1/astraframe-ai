import type { BatchItemRow, BatchJobRow } from './batchRunner.js';

export interface ZipFileEntry {
  name: string;
  data: Buffer;
  mtime?: Date;
}

// 标准 IEEE 802.3 CRC-32 查找表（多项式 0xEDB88320）
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 清洗 ZIP 条目文件名，防止 Zip Slip 目录穿越、Windows 非法字符与控制字符注入；
 * 完整保留 UTF-8 中文/英文/数字/点/连字符/下划线。
 */
export function sanitizeZipEntryName(raw: string): string {
  const normalized = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:/g, '');

  const segments = normalized
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');

  let safe = segments.length > 0 ? segments[segments.length - 1] : '';
  safe = safe
    .replace(/\.\.+/g, '.')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');

  if (!safe || safe === '.' || safe === '..') {
    return 'file.bin';
  }

  if (safe.length > 180) {
    const dotIdx = safe.lastIndexOf('.');
    if (dotIdx > 0 && safe.length - dotIdx <= 12) {
      const ext = safe.slice(dotIdx);
      safe = safe.slice(0, 180 - ext.length) + ext;
    } else {
      safe = safe.slice(0, 180);
    }
  }

  return safe;
}

/**
 * 为批量成品生成安全、易辨识且与 manifest.csv 完全一致的 ZIP 文件名（如 `001_北欧抽象油画.png`）
 */
export function buildBatchZipEntryFilename(
  item: Pick<BatchItemRow, 'seq' | 'filename' | 'prompt'>
): string {
  const seqStr = String(Math.max(1, item.seq)).padStart(3, '0');
  const rawFilename = (item.filename || 'image.png').trim();
  const extMatch = /(\.[a-z0-9]{2,6})$/i.exec(rawFilename);
  const ext = extMatch ? extMatch[1].toLowerCase() : '.png';

  const slug = (item.prompt || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|.,;!?\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 28)
    .trim()
    .replace(/\s+/g, '_');

  const candidate = slug ? `${seqStr}_${slug}${ext}` : `${seqStr}_image${ext}`;
  return sanitizeZipEntryName(candidate);
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function deduplicateEntryName(name: string, usedLower: Set<string>): string {
  const lower = name.toLowerCase();
  if (!usedLower.has(lower)) {
    usedLower.add(lower);
    return name;
  }

  const dotIdx = name.lastIndexOf('.');
  const stem = dotIdx > 0 ? name.slice(0, dotIdx) : name;
  const ext = dotIdx > 0 ? name.slice(dotIdx) : '';

  for (let suffix = 2; suffix < 10_000; suffix++) {
    const candidate = `${stem}_${suffix}${ext}`;
    const candLower = candidate.toLowerCase();
    if (!usedLower.has(candLower)) {
      usedLower.add(candLower);
      return candidate;
    }
  }
  const fallback = `${stem}_${Date.now()}${ext}`;
  usedLower.add(fallback.toLowerCase());
  return fallback;
}

/**
 * 零外部依赖 PKWARE 标准 ZIP 打包器：
 * - 采用 Store（压缩方法 0）极速封装，契合已压缩 PNG 图片零额外 CPU 开销；
 * - 置位 General Purpose Bit Flag `0x0800`（UTF-8 文件名），确保 Windows 资源管理器 / macOS / 7-Zip 中文不乱码；
 * - 全量通过 `sanitizeZipEntryName` 防 Zip Slip 并自动去重文件名；
 * - 完整写入 Local File Header + File Data + Central Directory Header + End of Central Directory Record。
 */
export function buildZipBuffer(entries: ZipFileEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  const usedNamesLower = new Set<string>();
  const defaultMtime = new Date();

  let offset = 0;
  let centralSize = 0;

  for (const entry of entries) {
    const safeName = deduplicateEntryName(sanitizeZipEntryName(entry.name), usedNamesLower);
    const nameBuf = Buffer.from(safeName, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = computeCrc32(dataBuf);
    const size = dataBuf.length >>> 0;
    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? defaultMtime);

    // Local File Header (30 bytes)
    const localHeader = Buffer.allocUnsafe(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature (PK\x03\x04)
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // General purpose bit flag: UTF-8 filename
    localHeader.writeUInt16LE(0, 8); // Compression method: 0 (Store)
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18); // Compressed size
    localHeader.writeUInt32LE(size, 22); // Uncompressed size
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localParts.push(localHeader, nameBuf, dataBuf);

    // Central Directory File Header (46 bytes)
    const centralHeader = Buffer.allocUnsafe(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central file header signature (PK\x01\x02)
    centralHeader.writeUInt16LE(20, 4); // Version made by (2.0)
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract (2.0)
    centralHeader.writeUInt16LE(0x0800, 8); // General purpose bit flag: UTF-8 filename
    centralHeader.writeUInt16LE(0, 10); // Compression method: 0 (Store)
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20); // Compressed size
    centralHeader.writeUInt32LE(size, 24); // Uncompressed size
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE(0, 38); // External file attributes
    centralHeader.writeUInt32LE(offset >>> 0, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);

    offset += 30 + nameBuf.length + dataBuf.length;
    centralSize += 46 + nameBuf.length;
  }

  const entryCount = entries.length;
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature (PK\x05\x06)
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(entryCount, 8); // Number of central directory records on this disk
  eocd.writeUInt16LE(entryCount, 10); // Total number of central directory records
  eocd.writeUInt32LE(centralSize >>> 0, 12); // Size of central directory (bytes)
  eocd.writeUInt32LE(offset >>> 0, 16); // Offset of start of central directory
  eocd.writeUInt16LE(0, 20); // ZIP file comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * 严格防 Excel / LibreOffice CSV 公式注入 + RFC 4180 转义：
 * 以 `=`、`+`、`-`、`@`、`\t`、`\r` 开头（含前导空格触发公式）统一加单引号前缀。
 */
function escapeSafeCsvCell(raw: string | number | null | undefined): string {
  let str = raw === null || raw === undefined ? '' : String(raw);
  if (/^[\t\r]|^\s*[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatItemStatusLabel(status: BatchItemRow['status']): string {
  switch (status) {
    case 'succeeded':
      return '已成功';
    case 'failed':
      return '失败(已退费)';
    case 'cancelled':
      return '已取消(未扣费)';
    case 'running':
      return '生成中';
    case 'queued':
    default:
      return '排队中';
  }
}

function formatBillingModeLabel(item: BatchItemRow): string {
  if (item.status !== 'succeeded' || item.billing_mode === 'none') {
    return '未扣费';
  }
  if (item.billing_mode === 'quota') {
    return item.quota_bucket ? `套餐额度(${item.quota_bucket})` : '套餐额度';
  }
  return '账户余额';
}

/**
 * 生成带 UTF-8 BOM 的批量做图清单 `manifest.csv`（所有单元格均经过防 Excel 公式注入处理）
 */
export function buildBatchManifestCsv(
  batch: BatchJobRow,
  items: BatchItemRow[],
  filenameByItemId?: Map<string, string>
): Buffer {
  const headers = [
    '序号',
    '状态',
    '文件名',
    '模型',
    '分辨率',
    '计费方式',
    '实扣金额(元)',
    '实扣额度(张)',
    '提示词',
    '报错说明',
  ];

  const lines: string[] = [headers.map(escapeSafeCsvCell).join(',')];

  for (const item of items) {
    const resolvedFilename =
      item.status === 'succeeded'
        ? (filenameByItemId?.get(item.id) ?? buildBatchZipEntryFilename(item))
        : '';
    const chargedYuan =
      item.status === 'succeeded' && item.cost_cents > 0 ? (item.cost_cents / 100).toFixed(2) : '0.00';
    const quotaUsed = item.status === 'succeeded' ? item.quota_units_used : 0;

    const row = [
      item.seq,
      formatItemStatusLabel(item.status),
      resolvedFilename,
      batch.model_id,
      batch.resolution,
      formatBillingModeLabel(item),
      chargedYuan,
      quotaUsed,
      item.prompt,
      item.error_message ?? '',
    ];
    lines.push(row.map(escapeSafeCsvCell).join(','));
  }

  return Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
}
