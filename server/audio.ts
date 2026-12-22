export interface NormalizedWav {
  buffer: Buffer;
  durationSec: number;
  sampleRate: number;
  channels: number;
  bitDepth: number;
}

function parseSampleRate(mimeType: string | undefined, fallback = 24000): number {
  if (!mimeType) return fallback;
  const match = mimeType.match(/rate=(\d+)/i);
  if (!match) return fallback;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 8000 && parsed <= 192000 ? parsed : fallback;
}

function isWavBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 44 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  );
}

/**
 * Parses WAV header metadata to compute accurate duration in seconds.
 */
function inspectWavBuffer(buf: Buffer): NormalizedWav {
  const channels = buf.readUInt16LE(22) || 1;
  const sampleRate = buf.readUInt32LE(24) || 24000;
  const bitDepth = buf.readUInt16LE(34) || 16;

  // Locate the "data" subchunk safely (some WAV files include extra chunks before data)
  let dataSize = Math.max(0, buf.length - 44);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === 'data') {
      dataSize = Math.min(chunkSize, buf.length - (offset + 8));
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  const bytesPerSec = sampleRate * channels * (bitDepth / 8);
  const durationSec = bytesPerSec > 0 ? Number((dataSize / bytesPerSec).toFixed(2)) : 0;

  return { buffer: buf, durationSec, sampleRate, channels, bitDepth };
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes in a standard RIFF/WAVE header.
 */
export function wrapPcmAsWav(
  pcmBuffer: Buffer,
  sampleRate = 24000,
  channels = 1,
  bitDepth = 16
): NormalizedWav {
  const byteRate = sampleRate * channels * (bitDepth / 8);
  const blockAlign = channels * (bitDepth / 8);
  const dataSize = pcmBuffer.length;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);

  const buffer = Buffer.concat([header, pcmBuffer]);
  const durationSec = byteRate > 0 ? Number((dataSize / byteRate).toFixed(2)) : 0;

  return { buffer, durationSec, sampleRate, channels, bitDepth };
}

/**
 * Normalizes Gemini TTS output (either audio/wav or raw audio/L16 PCM) into a playable WAV buffer.
 */
export function normalizeGeminiAudioToWav(rawBytes: Buffer, mimeType?: string): NormalizedWav {
  if (isWavBuffer(rawBytes)) {
    return inspectWavBuffer(rawBytes);
  }
  const sampleRate = parseSampleRate(mimeType, 24000);
  return wrapPcmAsWav(rawBytes, sampleRate, 1, 16);
}
