import { spawn } from 'node:child_process';
import type { QualityFlag } from '../shared/types';

export interface NormalizedWav {
  buffer: Buffer;
  durationSec: number;
  sampleRate: number;
  channels: number;
  bitDepth: number;
}

export interface ExtractedWav {
  pcm: Buffer;
  sampleRate: number;
  channels: number;
  bitDepth: number;
}

export interface ProcessedDatasetWav {
  wav: NormalizedWav;
  rmsDb: number;
  peakDb: number;
  clippingRatio: number;
  flags: QualityFlag[];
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
 * Parses WAV header metadata by walking RIFF/WAVE subchunks to compute accurate duration.
 * Handles extra chunks before "fmt " or "data" as well as 0xFFFFFFFF streaming chunk sizes.
 */
function inspectWavBuffer(buf: Buffer): NormalizedWav {
  let channels = 1;
  let sampleRate = 24000;
  let bitDepth = 16;
  let dataSize = Math.max(0, buf.length - 44);
  let foundData = false;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (chunkId === 'fmt ' && dataStart + 16 <= buf.length) {
      channels = buf.readUInt16LE(dataStart + 2) || 1;
      sampleRate = buf.readUInt32LE(dataStart + 4) || 24000;
      bitDepth = buf.readUInt16LE(dataStart + 14) || 16;
    } else if (chunkId === 'data') {
      const available = Math.max(0, buf.length - dataStart);
      dataSize = chunkSize === 0xffffffff || chunkSize > available ? available : chunkSize;
      foundData = true;
      break;
    }

    if (chunkSize === 0xffffffff) {
      break;
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  if (!foundData) {
    dataSize = 0;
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
  if (dataSize > 0xffffffff - 36) {
    throw new Error('WAV データサイズが 4GB 上限を超えています。');
  }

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

/**
 * Extracts raw PCM data and format metadata by walking RIFF/WAVE subchunks.
 * Handles WAV files with extra chunks (e.g. LIST, fact) and streaming headers
 * where chunk sizes may be 0xFFFFFFFF (such as ffmpeg pipe:1 output).
 */
export function extractPcmFromWav(wavBuffer: Buffer): ExtractedWav {
  if (!isWavBuffer(wavBuffer)) {
    throw new Error('有効な RIFF/WAVE バッファではありません。');
  }

  let sampleRate = 24000;
  let channels = 1;
  let bitDepth = 16;
  let pcm: Buffer | null = null;

  let offset = 12;
  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (chunkId === 'fmt ' && dataStart + 16 <= wavBuffer.length) {
      channels = wavBuffer.readUInt16LE(dataStart + 2) || 1;
      sampleRate = wavBuffer.readUInt32LE(dataStart + 4) || 24000;
      bitDepth = wavBuffer.readUInt16LE(dataStart + 14) || 16;
    } else if (chunkId === 'data') {
      const available = Math.max(0, wavBuffer.length - dataStart);
      const effectiveSize = chunkSize === 0xffffffff || chunkSize > available ? available : chunkSize;
      pcm = wavBuffer.subarray(dataStart, dataStart + effectiveSize);
      break;
    }

    if (chunkSize === 0xffffffff) {
      break;
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  if (!pcm) {
    throw new Error('WAV 内に data チャンクが見つかりませんでした。');
  }

  // Ensure even byte length for 16-bit PCM
  const alignedLength = bitDepth === 16 ? pcm.length - (pcm.length % 2) : pcm.length;
  return {
    pcm: pcm.subarray(0, alignedLength),
    sampleRate,
    channels,
    bitDepth,
  };
}

function linearToDb(value: number): number {
  if (value <= 0) return -96;
  return Number((20 * Math.log10(value)).toFixed(2));
}

/**
 * Post-processes a 16-bit mono dataset utterance WAV:
 * 1. Measures raw RMS, peak, and clipping ratio BEFORE normalization.
 * 2. Trims leading/trailing silence (10ms RMS > -45 dBFS) leaving ~100ms padding.
 * 3. Peak-normalizes non-silent audio to -1 dBFS.
 * 4. Emits quality flags for downstream retry/review.
 */
export function postProcessDatasetWav(wavBuffer: Buffer, textLength: number): ProcessedDatasetWav {
  const { pcm, sampleRate, channels, bitDepth } = extractPcmFromWav(wavBuffer);
  if (bitDepth !== 16 || channels !== 1) {
    const inspected = inspectWavBuffer(wavBuffer);
    return {
      wav: inspected,
      rmsDb: -96,
      peakDb: -96,
      clippingRatio: 0,
      flags: [],
    };
  }

  const totalSamples = Math.floor(pcm.length / 2);
  if (totalSamples === 0) {
    return {
      wav: wrapPcmAsWav(Buffer.alloc(0), sampleRate, 1, 16),
      rmsDb: -96,
      peakDb: -96,
      clippingRatio: 0,
      flags: ['near_silent', 'too_short'],
    };
  }

  // Step 1: Measure raw signal stats BEFORE normalization
  let sumSq = 0;
  let rawPeak = 0;
  let clippedCount = 0;
  for (let i = 0; i < totalSamples; i++) {
    const sample = pcm.readInt16LE(i * 2);
    const abs = Math.abs(sample);
    if (abs > rawPeak) rawPeak = abs;
    if (abs >= 32760) clippedCount += 1;
    sumSq += sample * sample;
  }

  const rawRms = Math.sqrt(sumSq / totalSamples) / 32768;
  const rawPeakNorm = rawPeak / 32768;
  const rmsDb = linearToDb(rawRms);
  const peakDb = linearToDb(rawPeakNorm);
  const clippingRatio = Number((clippedCount / totalSamples).toFixed(6));

  // Step 2: Trim leading/trailing silence using 10ms RMS windows (-45 dBFS threshold)
  const windowSamples = Math.max(1, Math.round(sampleRate * 0.01));
  const paddingSamples = Math.round(sampleRate * 0.1);
  const silenceThreshold = 32768 * 10 ** (-45 / 20); // ~184

  const frameCount = Math.ceil(totalSamples / windowSamples);
  let firstActiveFrame = -1;
  let lastActiveFrame = -1;

  for (let f = 0; f < frameCount; f++) {
    const start = f * windowSamples;
    const end = Math.min(totalSamples, start + windowSamples);
    let fSumSq = 0;
    for (let i = start; i < end; i++) {
      const s = pcm.readInt16LE(i * 2);
      fSumSq += s * s;
    }
    const fRms = Math.sqrt(fSumSq / (end - start));
    if (fRms > silenceThreshold) {
      if (firstActiveFrame === -1) firstActiveFrame = f;
      lastActiveFrame = f;
    }
  }

  let trimStart = 0;
  let trimEnd = totalSamples;
  if (firstActiveFrame !== -1 && lastActiveFrame !== -1) {
    trimStart = Math.max(0, firstActiveFrame * windowSamples - paddingSamples);
    trimEnd = Math.min(totalSamples, (lastActiveFrame + 1) * windowSamples + paddingSamples);
  }

  const outSamples = Math.max(0, trimEnd - trimStart);
  const outPcm = Buffer.alloc(outSamples * 2);

  // Step 3: Peak-normalize non-silent audio to -1 dBFS
  const isSilent = rmsDb < -48 || peakDb < -35;
  let trimmedPeak = 0;
  for (let i = 0; i < outSamples; i++) {
    const abs = Math.abs(pcm.readInt16LE((trimStart + i) * 2));
    if (abs > trimmedPeak) trimmedPeak = abs;
  }

  const targetPeak = Math.round(32767 * 10 ** (-1 / 20)); // ~29204 (-1 dBFS)
  const gain = !isSilent && trimmedPeak > 0 ? targetPeak / trimmedPeak : 1;

  for (let i = 0; i < outSamples; i++) {
    const s = pcm.readInt16LE((trimStart + i) * 2);
    const scaled = Math.round(s * gain);
    const clamped = Math.max(-32768, Math.min(32767, scaled));
    outPcm.writeInt16LE(clamped, i * 2);
  }

  const wav = wrapPcmAsWav(outPcm, sampleRate, 1, 16);

  // Step 4: Emit quality flags
  const flags: QualityFlag[] = [];
  if (isSilent) flags.push('near_silent');
  if (clippingRatio > 0.005) flags.push('clipping');
  if (wav.durationSec < Math.max(0.4, textLength * 0.04)) flags.push('too_short');
  if (wav.durationSec > Math.max(8, textLength * 0.45 + 3)) flags.push('too_long');

  return { wav, rmsDb, peakDb, clippingRatio, flags };
}

/**
 * Concatenates multiple mono 16-bit WAV buffers with silence gaps (e.g. for RVC training).
 */
export function concatWavsWithSilence(
  wavBuffers: Buffer[],
  silenceSec = 0.3,
  sampleRate = 24000
): NormalizedWav {
  const silenceBytes = Math.round(sampleRate * Math.max(0, silenceSec)) * 2;
  const silenceBuf = Buffer.alloc(silenceBytes, 0);
  const parts: Buffer[] = [];

  for (let i = 0; i < wavBuffers.length; i++) {
    const extracted = extractPcmFromWav(wavBuffers[i]);
    if (extracted.sampleRate !== sampleRate || extracted.channels !== 1 || extracted.bitDepth !== 16) {
      throw new Error(
        `結合対象のWAV形式が一致しません (${extracted.sampleRate}Hz/${extracted.channels}ch/${extracted.bitDepth}bit != ${sampleRate}Hz/1ch/16bit)`
      );
    }
    if (i > 0 && silenceBytes > 0) {
      parts.push(silenceBuf);
    }
    parts.push(extracted.pcm);
  }

  return wrapPcmAsWav(Buffer.concat(parts), sampleRate, 1, 16);
}

let cachedHasFfmpeg: boolean | null = null;

/**
 * Detects whether ffmpeg is available on PATH. Cached for the process lifetime.
 */
export async function detectFfmpeg(): Promise<boolean> {
  if (cachedHasFfmpeg !== null) {
    return cachedHasFfmpeg;
  }

  cachedHasFfmpeg = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    try {
      const child = spawn('ffmpeg', ['-version'], { stdio: 'ignore' });
      const timer = setTimeout(() => {
        child.kill();
        finish(false);
      }, 3000);
      child.on('error', () => {
        clearTimeout(timer);
        finish(false);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        finish(code === 0);
      });
    } catch {
      finish(false);
    }
  });

  return cachedHasFfmpeg;
}

function createAbortError(message = '処理が中断されました。'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Resamples a WAV buffer to a mono 16-bit PCM WAV at targetSampleRate via ffmpeg.
 * Rewrites the RIFF/WAVE header cleanly to avoid 0xFFFFFFFF streaming chunk sizes.
 */
export async function resampleWavWithFfmpeg(
  wavBuffer: Buffer,
  targetSampleRate: number,
  signal?: AbortSignal
): Promise<Buffer> {
  if (!Number.isInteger(targetSampleRate) || targetSampleRate < 8000 || targetSampleRate > 192000) {
    throw new Error(`不正なサンプルレートです: ${String(targetSampleRate)}`);
  }
  if (signal?.aborted) {
    throw createAbortError();
  }

  const src = extractPcmFromWav(wavBuffer);
  if (src.sampleRate === targetSampleRate && src.channels === 1 && src.bitDepth === 16) {
    return wavBuffer;
  }

  const rawOut = await new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'wav',
        '-i',
        'pipe:0',
        '-ar',
        String(targetSampleRate),
        '-ac',
        '1',
        '-c:a',
        'pcm_s16le',
        '-f',
        'wav',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (buf: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buf);
    };

    const onAbort = () => {
      child.kill();
      fail(createAbortError());
    };

    timer = setTimeout(() => {
      child.kill();
      fail(new Error('ffmpeg リサンプリングがタイムアウトしました。'));
    }, 30000);

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.stdin.on('error', () => {
      // Ignore EPIPE when ffmpeg exits early; close handler reports stderr
    });
    child.on('error', (err) => {
      fail(new Error(`ffmpeg 起動エラー: ${err.message}`));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim();
        fail(new Error(`ffmpeg リサンプリング失敗 (exit ${code}): ${stderr || 'unknown error'}`));
        return;
      }
      succeed(Buffer.concat(outChunks));
    });

    child.stdin.end(wavBuffer);
  });

  const extracted = extractPcmFromWav(rawOut);
  return wrapPcmAsWav(extracted.pcm, targetSampleRate, 1, 16).buffer;
}
