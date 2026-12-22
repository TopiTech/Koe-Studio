import { once } from 'node:events';
import type { Writable } from 'node:stream';
import zlib from 'node:zlib';

export interface ZipEntryInput {
  name: string;
  data: Buffer;
  mtime?: Date;
}

function normalizeEntryName(name: string): string {
  const normalized = name.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/')) {
    throw new Error(`Invalid ZIP entry name: ${name}`);
  }
  const parts = normalized.split('/');
  if (parts.some((p) => p === '..' || p === '')) {
    throw new Error(`Invalid ZIP entry path segment: ${name}`);
  }
  return normalized;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

async function writeChunk(output: Writable, chunk: Buffer): Promise<void> {
  if (chunk.length === 0) return;
  if (!output.write(chunk)) {
    await once(output, 'drain');
  }
}

interface CentralRecord {
  nameBytes: Buffer;
  crc: number;
  size: number;
  offset: number;
  dosTime: number;
  dosDate: number;
}

/**
 * Writes an uncompressed (STORE) ZIP archive directly to a Writable stream.
 * Uses Node.js v24 built-in zlib.crc32 and UTF-8 filename flags (0x0800).
 * Entry sizes and CRCs are known upfront, avoiding data descriptor incompatibilities.
 */
export async function writeZipToStream(
  entries: AsyncIterable<ZipEntryInput> | Iterable<ZipEntryInput>,
  output: Writable
): Promise<void> {
  const records: CentralRecord[] = [];
  let offset = 0;

  for await (const entry of entries) {
    const safeName = normalizeEntryName(entry.name);
    const nameBytes = Buffer.from(safeName, 'utf8');
    const data = entry.data;
    const size = data.length;
    const crc = zlib.crc32(data) >>> 0;
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime ?? new Date());

    if (size > 0xffffffff || offset > 0xffffffff) {
      throw new Error('ZIP64 is not supported for archives exceeding 4GB');
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // General purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(0, 8); // Compression method (0 = STORE)
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18); // Compressed size
    localHeader.writeUInt32LE(size, 22); // Uncompressed size
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    await writeChunk(output, localHeader);
    await writeChunk(output, nameBytes);
    await writeChunk(output, data);

    records.push({ nameBytes, crc, size, offset, dosTime, dosDate });
    offset += localHeader.length + nameBytes.length + size;
  }

  const centralDirStart = offset;
  let centralDirSize = 0;

  for (const rec of records) {
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory header signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8); // General purpose bit flag (UTF-8)
    centralHeader.writeUInt16LE(0, 10); // Compression method (0 = STORE)
    centralHeader.writeUInt16LE(rec.dosTime, 12);
    centralHeader.writeUInt16LE(rec.dosDate, 14);
    centralHeader.writeUInt32LE(rec.crc, 16);
    centralHeader.writeUInt32LE(rec.size, 20);
    centralHeader.writeUInt32LE(rec.size, 24);
    centralHeader.writeUInt16LE(rec.nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE(0, 38); // External file attributes
    centralHeader.writeUInt32LE(rec.offset, 42); // Relative offset of local header

    await writeChunk(output, centralHeader);
    await writeChunk(output, rec.nameBytes);
    centralDirSize += centralHeader.length + rec.nameBytes.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(records.length, 8); // Entries on this disk
  eocd.writeUInt16LE(records.length, 10); // Total entries
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(centralDirStart, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  await writeChunk(output, eocd);
}

export async function createZipBuffer(entries: Iterable<ZipEntryInput>): Promise<Buffer> {
  const { PassThrough } = await import('node:stream');
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  const collected = new Promise<Buffer>((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });

  await writeZipToStream(entries, stream);
  stream.end();
  return collected;
}
