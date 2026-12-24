import type { Writable } from 'node:stream';
import zlib from 'node:zlib';

export type ZipEntryInput =
  | {
      name: string;
      data: Buffer;
      mtime?: Date;
    }
  | {
      name: string;
      size: number;
      crc: number;
      chunks: () => AsyncIterable<Buffer>;
      mtime?: Date;
    };

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
// 0xFFFFFFFF and 0xFFFF are reserved ZIP64 sentinel values per PKWARE APPNOTE.
const MAX_ZIP_BYTES = 0xfffffffe;
const MAX_ZIP_ENTRIES = 0xfffe;

function normalizeEntryName(name: string): string {
  if (CONTROL_CHAR_RE.test(name)) {
    throw new Error('Invalid control character in ZIP entry name');
  }
  const normalized = name.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error('Invalid ZIP entry name');
  }
  const parts = normalized.split('/');
  if (parts.some((p) => p === '.' || p === '..' || p === '')) {
    throw new Error('Invalid ZIP entry path segment');
  }
  if (Buffer.byteLength(normalized, 'utf8') > 0xffff) {
    throw new Error('ZIP entry name exceeds 65535 bytes');
  }
  return normalized;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const safeDate =
    date instanceof Date && Number.isFinite(date.getTime())
      ? date
      : new Date(1980, 0, 1, 0, 0, 0);
  const year = Math.max(1980, Math.min(2107, safeDate.getFullYear()));
  const month = safeDate.getMonth() + 1;
  const day = safeDate.getDate();
  const hours = safeDate.getHours();
  const minutes = safeDate.getMinutes();
  const seconds = Math.floor(safeDate.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

async function writeChunk(
  output: Writable,
  chunk: Buffer,
  getError: () => Error | null
): Promise<void> {
  if (chunk.length === 0) return;
  const existingError = getError() ?? output.errored;
  if (existingError) throw existingError;
  if (output.destroyed || output.writableEnded) {
    throw new Error('ZIP output stream closed unexpectedly');
  }
  if (output.write(chunk)) {
    const writeError = getError();
    if (writeError) throw writeError;
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      output.off('drain', onDrain);
      output.off('close', onClose);
      output.off('finish', onFinish);
      output.off('error', onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(getError() ?? new Error('ZIP output stream closed while waiting for drain'));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    output.once('drain', onDrain);
    output.once('close', onClose);
    output.once('finish', onFinish);
    output.once('error', onError);
  });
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
 * Uses Node.js built-in zlib.crc32 and UTF-8 filename flags (0x0800).
 * Entry sizes and CRCs are known upfront, avoiding data descriptor incompatibilities.
 */
export async function writeZipToStream(
  entries: AsyncIterable<ZipEntryInput> | Iterable<ZipEntryInput>,
  output: Writable
): Promise<void> {
  let streamError: Error | null = null;
  const onStreamError = (err: Error) => {
    streamError = err;
  };
  const cleanupListeners = () => {
    output.off('error', onStreamError);
    output.off('close', cleanupListeners);
  };
  output.on('error', onStreamError);
  output.once('close', cleanupListeners);
  const getError = () => streamError;

  const records: CentralRecord[] = [];
  const seenNames = new Set<string>();
  let offset = 0;

  try {
    for await (const entry of entries) {
      if (records.length >= MAX_ZIP_ENTRIES) {
        throw new Error('ZIP64 is not supported for archives exceeding 65534 entries');
      }
      const safeName = normalizeEntryName(entry.name);
      const lowerName = safeName.toLowerCase();
      if (seenNames.has(lowerName)) {
        throw new Error('Duplicate ZIP entry name');
      }
      seenNames.add(lowerName);
      const nameBytes = Buffer.from(safeName, 'utf8');
      const isBuffered = 'data' in entry;
      const size = isBuffered ? entry.data.length : entry.size;
      const crc = (isBuffered ? zlib.crc32(entry.data) : entry.crc) >>> 0;
      const { dosTime, dosDate } = toDosTimeDate(entry.mtime ?? new Date());

      const projectedOffset = offset + 30 + nameBytes.length + size;
      if (size > MAX_ZIP_BYTES || projectedOffset > MAX_ZIP_BYTES) {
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

      await writeChunk(output, localHeader, getError);
      await writeChunk(output, nameBytes, getError);
      if (isBuffered) {
        await writeChunk(output, entry.data, getError);
      } else {
        let written = 0;
        for await (const chunk of entry.chunks()) {
          written += chunk.length;
          if (written > size) {
            throw new Error('Streaming ZIP entry exceeded declared size');
          }
          await writeChunk(output, chunk, getError);
        }
        if (written !== size) {
          throw new Error('Streaming ZIP entry byte length mismatch');
        }
      }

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

      await writeChunk(output, centralHeader, getError);
      await writeChunk(output, rec.nameBytes, getError);
      centralDirSize += centralHeader.length + rec.nameBytes.length;
    }

    if (centralDirStart + centralDirSize + 22 > MAX_ZIP_BYTES) {
      throw new Error('ZIP64 is not supported for archives exceeding 4GB');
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

    await writeChunk(output, eocd, getError);
  } finally {
    if (!output.destroyed && !output.writableEnded) {
      cleanupListeners();
    }
  }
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

  try {
    await writeZipToStream(entries, stream);
    stream.end();
    return await collected;
  } catch (err) {
    stream.destroy(err instanceof Error ? err : new Error(String(err)));
    await collected.catch(() => undefined);
    throw err;
  }
}
