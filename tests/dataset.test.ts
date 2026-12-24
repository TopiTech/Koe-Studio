import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  concatWavsWithSilence,
  detectFfmpeg,
  extractPcmFromWav,
  postProcessDatasetWav,
  resampleWavWithFfmpeg,
  wrapPcmAsWav,
} from '../server/audio';
import { DatasetJobManager } from '../server/datasetJob';
import { GeminiApiError, parseGeminiErrorResponse } from '../server/gemini';
import { createApp } from '../server/index';
import { LocalStore } from '../server/store';
import { createVoiceStabilizer } from '../server/ttsService';
import { createZipBuffer } from '../server/zip';
import {
  ITA_CORPUS,
  ITA_EMOTION_CORPUS,
  ITA_RECITATION_CORPUS,
  isValidCorpusPresetId,
  parseCustomCorpusLines,
  resolveCorpusEntries,
} from '../shared/corpus/ita';
import {
  buildCoeiroinkTranscripts,
  buildDatasetManifest,
  buildDatasetReadme,
  buildGptSovitsRewriteScript,
  buildGptSovitsTrainList,
  buildLjspeech3MetadataCsv,
  buildPiperMetadataCsv,
  buildSbv2EsdList,
  buildTranscriptsJsonl,
  sanitizeListText,
  sanitizeSpeakerSlug,
} from '../shared/datasetFormats';
import type { DatasetUtterance } from '../shared/types';

const execFileAsync = promisify(execFile);

function makeSineWav(params: {
  sampleRate?: number;
  durationSec: number;
  amplitude: number;
  freqHz?: number;
  leadingSilenceSec?: number;
  trailingSilenceSec?: number;
}): Buffer {
  const sampleRate = params.sampleRate ?? 24000;
  const freq = params.freqHz ?? 440;
  const lead = Math.round(sampleRate * (params.leadingSilenceSec ?? 0));
  const body = Math.round(sampleRate * params.durationSec);
  const trail = Math.round(sampleRate * (params.trailingSilenceSec ?? 0));
  const total = lead + body + trail;
  const pcm = Buffer.alloc(total * 2);

  for (let i = 0; i < body; i++) {
    const t = i / sampleRate;
    const raw = Math.round(Math.sin(2 * Math.PI * freq * t) * params.amplitude);
    const clamped = Math.max(-32768, Math.min(32767, raw));
    pcm.writeInt16LE(clamped, (lead + i) * 2);
  }
  return wrapPcmAsWav(pcm, sampleRate, 1, 16).buffer;
}

async function expandZip(zipPath: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  await execFileAsync('pwsh', [
    '-NoProfile',
    '-Command',
    `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
  ]);
}

describe('ITA corpus & custom corpus parsing', () => {
  it('contains exact ITA counts and unique IDs', () => {
    expect(ITA_EMOTION_CORPUS).toHaveLength(100);
    expect(ITA_RECITATION_CORPUS).toHaveLength(324);
    expect(ITA_CORPUS).toHaveLength(424);
    expect(new Set(ITA_CORPUS.map((e) => e.id)).size).toBe(424);
    expect(ITA_EMOTION_CORPUS[0].id).toBe('EMOTION100_001');
    expect(ITA_RECITATION_CORPUS[0].id).toBe('RECITATION324_001');
    expect(ITA_EMOTION_CORPUS[0].kana).toBeTruthy();
  });

  it('resolves presets and parses custom lines with deduplicated IDs', () => {
    expect(resolveCorpusEntries('ita-sample-20')).toHaveLength(20);
    const custom = parseCustomCorpusLines(
      ['# comment', '', 'A01:おはよう', 'A01:重複テスト', '自動IDの文です。'].join('\n')
    );
    expect(custom.map((e) => e.id)).toEqual(['A01', 'A01_2', 'CUSTOM_001']);
    expect(custom[2].text).toBe('自動IDの文です。');

    const appended = resolveCorpusEntries('ita-sample-20', 'EMOTION100_001:追加文', true);
    expect(appended).toHaveLength(21);
    expect(appended[20].id).toBe('EMOTION100_001_2');
  });

  it('strips UTF-8 BOM, caps long IDs, escapes Windows reserved names, and validates corpus presets', () => {
    const longId = 'A'.repeat(80);
    const parsed = parseCustomCorpusLines(
      `\uFEFF# BOM付きコメント\nCON:予約語テスト1\nnul:予約語テスト2\n${longId}:長大IDテスト`
    );
    expect(parsed.map((e) => e.id)).toEqual(['utt_CON', 'utt_nul', 'A'.repeat(64)]);
    expect(isValidCorpusPresetId('ita-all-424')).toBe(true);
    expect(isValidCorpusPresetId('custom')).toBe(true);
    expect(isValidCorpusPresetId('invalid-corpus')).toBe(false);

    // Case-insensitive collisions (Windows FS) and standalone CR line endings
    const crAndCase = parseCustomCorpusLines('A01:最初\ra01:小文字衝突\rB01:三行目');
    expect(crAndCase.map((e) => e.id)).toEqual(['A01', 'a01_2', 'B01']);
    expect(crAndCase.map((e) => e.text)).toEqual(['最初', '小文字衝突', '三行目']);

    // Embedded BOM from concatenated .txt files is stripped per line
    const embeddedBom = parseCustomCorpusLines('A01:一行目\n\uFEFFB01:二行目\n\uFEFF# コメント');
    expect(embeddedBom.map((e) => e.id)).toEqual(['A01', 'B01']);
    expect(embeddedBom.map((e) => e.text)).toEqual(['一行目', '二行目']);
  });
});

describe('datasetFormats', () => {
  const sampleUtterances: DatasetUtterance[] = [
    {
      id: 'EMOTION100_001',
      subset: 'emotion',
      text: 'こんにちは|世界\nテスト',
      kana: 'コンニチワ',
      status: 'done',
      attempts: 1,
      durationSec: 2.3,
      rmsDb: -16.5,
      peakDb: -1.0,
      clippingRatio: 0,
      flags: [],
    },
  ];

  it('sanitizes speaker slugs and list text delimiters', () => {
    expect(sanitizeSpeakerSlug('日本語プリセット', 'Kore')).toBe('Kore');
    expect(sanitizeSpeakerSlug('My Voice!! 01', 'Kore')).toBe('My_Voice_01');
    expect(sanitizeSpeakerSlug('日本語のみ', '日本語のみ')).toBe('speaker');
    expect(sanitizeSpeakerSlug('CON', 'Kore')).toBe('spk_CON');
    expect(sanitizeSpeakerSlug('nul', 'Kore')).toBe('spk_nul');
    expect(sanitizeSpeakerSlug('COM1', 'Kore')).toBe('spk_COM1');
    expect(sanitizeListText('a|b\nc\td')).toBe('a｜b c d');
    expect(sanitizeListText('a\x00b\u2028c\u2029d\u0085e')).toBe('ab c d e');
  });

  it('builds valid list strings for all text-based formats', () => {
    expect(buildSbv2EsdList(sampleUtterances, 'my_spk')).toBe(
      'raw/EMOTION100_001.wav|my_spk|JP|こんにちは｜世界 テスト\n'
    );
    expect(buildGptSovitsTrainList(sampleUtterances, 'my_spk')).toBe(
      'wavs/EMOTION100_001.wav|my_spk|ja|こんにちは｜世界 テスト\n'
    );
    expect(buildPiperMetadataCsv(sampleUtterances)).toBe(
      'EMOTION100_001|こんにちは｜世界 テスト\n'
    );
    expect(buildLjspeech3MetadataCsv(sampleUtterances)).toBe(
      'EMOTION100_001|こんにちは｜世界 テスト|こんにちは｜世界 テスト\n'
    );
    expect(buildCoeiroinkTranscripts(sampleUtterances)).toBe(
      'EMOTION100_001:こんにちは｜世界 テスト\n'
    );

    const jsonl = JSON.parse(buildTranscriptsJsonl(sampleUtterances).trim());
    expect(jsonl.id).toBe('EMOTION100_001');
    expect(jsonl.durationSec).toBe(2.3);
  });

  it('builds manifest JSON and README with attribution & terms notice', () => {
    const fakeJob = {
      id: 'ds-1-abc',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      status: 'completed' as const,
      preset: {
        id: 'p1',
        name: 'Test',
        model: 'gemini-3.8-flash-tts',
        mode: 'single' as const,
        voiceName: 'Kore',
        temperature: 0.7,
        useTemperature: true,
        controls: {
          pace: 0,
          pitchTone: 0,
          energy: 0,
          expressiveness: 0,
          intimacy: 0,
          emotions: [],
          role: '',
          accent: '',
          customStyle: '',
        },
        useManualStyleOverride: false,
        manualStyleOverride: '',
        compiledStyle: 'natural',
      },
      options: {
        speakerSlug: 'test_spk',
        formats: ['sbv2', 'rvc'] as const,
        corpusPreset: 'ita-sample-20' as const,
        concurrency: 1,
        minIntervalMs: 1000,
        sbv2SampleRate: 24000 as const,
        rvcSampleRate: 24000 as const,
        maxQualityRetries: 2,
      },
      stats: {
        total: 1,
        done: 1,
        failed: 0,
        pending: 0,
        running: 0,
        flagged: 0,
        totalDurationSec: 2.3,
        avgLatencyMs: 100,
        etaSec: null,
      },
    };
    const manifest = JSON.parse(
      buildDatasetManifest(
        { ...fakeJob, options: { ...fakeJob.options, formats: ['sbv2', 'rvc'] } },
        ['sbv2', 'rvc'],
        sampleUtterances
      )
    );
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.stats.includedCount).toBe(1);
    expect(manifest.corpusAttribution.name).toContain('ITA Corpus');

    const readme = buildDatasetReadme(
      { ...fakeJob, options: { ...fakeJob.options, formats: ['sbv2', 'rvc'] } },
      ['sbv2', 'rvc'],
      'test_spk'
    );
    expect(readme).toContain('Style-Bert-VITS2');
    expect(readme).toContain('RVC');
    expect(readme).toContain('mmorise/ita-corpus');
    expect(readme).toContain('競合するモデル');

    // README reports effective temperature when stability cap applies
    const cappedReadme = buildDatasetReadme(
      {
        ...fakeJob,
        preset: {
          ...fakeJob.preset,
          temperature: 0.9,
          stability: {
            enabled: true,
            seed: null,
            candidates: 1,
            temperatureCap: 0.3,
            loudnessNormalize: true,
            driftGuard: true,
            maxDrift: 0.35,
            anchorFingerprint: null,
          },
        },
        options: { ...fakeJob.options, formats: ['sbv2'] },
      },
      ['sbv2'],
      'test_spk'
    );
    expect(cappedReadme).toContain('Temperature:   0.30');
  });
});

describe('audio post-processing, concat, and ffmpeg resampling', () => {
  it('trims silence leaving ~100ms padding and peak-normalizes to -1 dBFS', () => {
    const raw = makeSineWav({
      durationSec: 1.0,
      amplitude: 8000,
      leadingSilenceSec: 0.6,
      trailingSilenceSec: 0.6,
    });
    const res = postProcessDatasetWav(raw, 10);

    // Expect ~1.0s body + ~0.1s lead + ~0.1s trail = ~1.2s
    expect(res.wav.durationSec).toBeGreaterThan(1.15);
    expect(res.wav.durationSec).toBeLessThan(1.25);
    expect(res.flags).toEqual([]);

    const { pcm } = extractPcmFromWav(res.wav.buffer);
    let maxPeak = 0;
    for (let i = 0; i < pcm.length / 2; i++) {
      maxPeak = Math.max(maxPeak, Math.abs(pcm.readInt16LE(i * 2)));
    }
    const targetPeak = Math.round(32767 * 10 ** (-1 / 20)); // ~29204
    expect(Math.abs(maxPeak - targetPeak)).toBeLessThan(20);
  });

  it('detects clipping BEFORE normalization and detects silence', () => {
    const clipped = makeSineWav({
      durationSec: 1.0,
      amplitude: 40000,
    });
    const clippedRes = postProcessDatasetWav(clipped, 10);
    expect(clippedRes.flags).toContain('clipping');
    expect(clippedRes.clippingRatio).toBeGreaterThan(0.005);

    const silent = wrapPcmAsWav(Buffer.alloc(24000 * 2, 0), 24000, 1, 16).buffer;
    const silentRes = postProcessDatasetWav(silent, 10);
    expect(silentRes.flags).toContain('near_silent');
  });

  it('concatenates WAV buffers with exact silence gap', () => {
    const a = makeSineWav({ durationSec: 0.5, amplitude: 10000 });
    const b = makeSineWav({ durationSec: 0.5, amplitude: 10000 });
    const combined = concatWavsWithSilence([a, b], 0.3, 24000);
    expect(combined.durationSec).toBe(1.3);
    expect(combined.sampleRate).toBe(24000);
  });

  it('resamples WAV cleanly via ffmpeg when available', async () => {
    const hasFfmpeg = await detectFfmpeg();
    expect(hasFfmpeg).toBe(true);

    const src = makeSineWav({ sampleRate: 24000, durationSec: 1.0, amplitude: 12000 });
    const wav22 = await resampleWavWithFfmpeg(src, 22050);
    const meta22 = extractPcmFromWav(wav22);
    expect(meta22.sampleRate).toBe(22050);
    expect(meta22.channels).toBe(1);
    expect(meta22.bitDepth).toBe(16);
    expect(wav22.readUInt32LE(4)).toBe(wav22.length - 8);
    expect(wav22.readUInt32LE(40)).toBe(meta22.pcm.length);
    const dur22 = meta22.pcm.length / (22050 * 2);
    expect(dur22).toBeGreaterThan(0.95);
    expect(dur22).toBeLessThan(1.05);

    const wav44 = await resampleWavWithFfmpeg(src, 44100);
    const meta44 = extractPcmFromWav(wav44);
    expect(meta44.sampleRate).toBe(44100);
    expect(wav44.readUInt32LE(4)).toBe(wav44.length - 8);
  });

  it('inspects WAV with extra chunk before fmt and validates resample args/abort', async () => {
    const junkBody = Buffer.alloc(10, 0);
    const junkChunk = Buffer.alloc(8 + junkBody.length);
    junkChunk.write('JUNK', 0, 'ascii');
    junkChunk.writeUInt32LE(junkBody.length, 4);
    junkBody.copy(junkChunk, 8);

    const baseWav = makeSineWav({ sampleRate: 16000, durationSec: 0.5, amplitude: 8000 });
    const restChunks = baseWav.subarray(12);
    const customWav = Buffer.concat([Buffer.alloc(12), junkChunk, restChunks]);
    customWav.write('RIFF', 0, 'ascii');
    customWav.writeUInt32LE(customWav.length - 8, 4);
    customWav.write('WAVE', 8, 'ascii');

    const extracted = extractPcmFromWav(customWav);
    expect(extracted.sampleRate).toBe(16000);
    expect(extracted.channels).toBe(1);
    expect(extracted.bitDepth).toBe(16);

    const { normalizeGeminiAudioToWav } = await import('../server/audio');
    const inspected = normalizeGeminiAudioToWav(customWav, 'audio/wav');
    expect(inspected.sampleRate).toBe(16000);
    expect(inspected.durationSec).toBe(0.5);

    await expect(resampleWavWithFfmpeg(baseWav, 0)).rejects.toThrow();
    const ac = new AbortController();
    ac.abort();
    await expect(resampleWavWithFfmpeg(baseWav, 24000, ac.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });

    // Handles data chunk before fmt chunk accurately
    const dataChunkBody = Buffer.alloc(16000 * 2, 0);
    const dataChunk = Buffer.alloc(8 + dataChunkBody.length);
    dataChunk.write('data', 0, 'ascii');
    dataChunk.writeUInt32LE(dataChunkBody.length, 4);
    const fmtChunk = Buffer.alloc(24);
    fmtChunk.write('fmt ', 0, 'ascii');
    fmtChunk.writeUInt32LE(16, 4);
    fmtChunk.writeUInt16LE(1, 8);
    fmtChunk.writeUInt16LE(1, 10);
    fmtChunk.writeUInt32LE(16000, 12);
    fmtChunk.writeUInt32LE(32000, 16);
    fmtChunk.writeUInt16LE(2, 20);
    fmtChunk.writeUInt16LE(16, 22);
    const dataFirst = Buffer.concat([Buffer.alloc(12), dataChunk, fmtChunk]);
    dataFirst.write('RIFF', 0, 'ascii');
    dataFirst.writeUInt32LE(dataFirst.length - 8, 4);
    dataFirst.write('WAVE', 8, 'ascii');
    const parsedDataFirst = extractPcmFromWav(dataFirst);
    expect(parsedDataFirst.sampleRate).toBe(16000);
    expect(parsedDataFirst.audioFormat).toBe(1);
    expect(parsedDataFirst.pcm.length).toBe(dataChunkBody.length);
    expect(normalizeGeminiAudioToWav(dataFirst, 'audio/wav').durationSec).toBe(1);

    // Non-PCM WAV (audioFormat = 3 IEEE float) is not mangled by postProcessDatasetWav
    const floatFmt = Buffer.from(fmtChunk);
    floatFmt.writeUInt16LE(3, 8);
    const floatWav = Buffer.concat([Buffer.alloc(12), floatFmt, dataChunk]);
    floatWav.write('RIFF', 0, 'ascii');
    floatWav.writeUInt32LE(floatWav.length - 8, 4);
    floatWav.write('WAVE', 8, 'ascii');
    expect(postProcessDatasetWav(floatWav, 5).flags).toEqual([]);
  });
});

describe('parseGeminiErrorResponse', () => {
  it('classifies RPM 429 with retryDelay and Retry-After as retryable', () => {
    const err = parseGeminiErrorResponse(429, '12', {
      error: {
        message: 'Quota exceeded for quota metric Requests per minute',
        status: 'RESOURCE_EXHAUSTED',
        details: [{ retryDelay: '15.5s' }],
      },
    });
    expect(err.status).toBe(429);
    expect(err.quotaKind).toBe('rpm');
    expect(err.retryable).toBe(true);
    expect(err.retryAfterMs).toBe(15500);
  });

  it('classifies RPD 429 QuotaFailure as non-retryable rpd', () => {
    const err = parseGeminiErrorResponse(429, null, {
      error: {
        message: 'You exceeded your current quota',
        status: 'RESOURCE_EXHAUSTED',
        details: [
          {
            violations: [
              {
                quotaId: 'GenerateRequestsPerDayPerProjectPerModel',
                quotaMetric: 'generativelanguage.googleapis.com/generate_requests_per_day',
              },
            ],
          },
        ],
      },
    });
    expect(err.quotaKind).toBe('rpd');
    expect(err.retryable).toBe(false);
  });
});

describe('zip writer', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const d of tempDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true });
    }
  });

  it('creates a valid ZIP readable by Expand-Archive with UTF-8 names and exact bytes', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-zip-test-'));
    tempDirs.push(tmp);

    const wav = makeSineWav({ durationSec: 0.25, amplitude: 12000 });
    const textBytes = Buffer.from('こんにちは|テスト\n', 'utf8');
    const zipBuf = await createZipBuffer([
      { name: 'dataset/テスト.txt', data: textBytes },
      { name: 'dataset/wavs/001.wav', data: wav },
    ]);

    const zipPath = path.join(tmp, 'out.zip');
    const extractDir = path.join(tmp, 'extracted');
    await fs.writeFile(zipPath, zipBuf);
    await expandZip(zipPath, extractDir);

    const gotText = await fs.readFile(path.join(extractDir, 'dataset', 'テスト.txt'));
    const gotWav = await fs.readFile(path.join(extractDir, 'dataset', 'wavs', '001.wav'));
    expect(gotText.equals(textBytes)).toBe(true);
    expect(gotWav.equals(wav)).toBe(true);
  });

  it('rejects invalid ZIP entry names and fails promptly when output stream closes', async () => {
    await expect(
      createZipBuffer([{ name: './bad.txt', data: Buffer.from('x') }])
    ).rejects.toThrow();
    await expect(
      createZipBuffer([{ name: '../bad.txt', data: Buffer.from('x') }])
    ).rejects.toThrow();
    await expect(
      createZipBuffer([{ name: '/abs.txt', data: Buffer.from('x') }])
    ).rejects.toThrow();
    await expect(
      createZipBuffer([{ name: 'C:/windows/system.txt', data: Buffer.from('x') }])
    ).rejects.toThrow();
    await expect(
      createZipBuffer([{ name: 'bad\x00name.txt', data: Buffer.from('x') }])
    ).rejects.toThrow();
    await expect(
      createZipBuffer([
        { name: 'wavs/A01.wav', data: Buffer.from('a') },
        { name: 'wavs/a01.wav', data: Buffer.from('b') },
      ])
    ).rejects.toThrow('Duplicate ZIP entry name');
    const invalidDateZip = await createZipBuffer([
      { name: 'safe.txt', data: Buffer.from('ok'), mtime: new Date('invalid') },
    ]);
    expect(invalidDateZip.length).toBeGreaterThan(22);

    const { Writable } = await import('node:stream');
    const { writeZipToStream } = await import('../server/zip');
    const sink = new Writable({
      highWaterMark: 1,
      write(_chunk, _enc, _cb) {
        // Never call _cb so backpressure triggers; destroy shortly after
      },
    });
    setTimeout(() => sink.destroy(new Error('client disconnected')), 20);
    await expect(
      writeZipToStream([{ name: 'big.bin', data: Buffer.alloc(1024) }], sink)
    ).rejects.toThrow();
  });
});

describe('DatasetJobManager', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const d of tempDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true });
    }
  });

  it('retries RPM 429 and completes', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-rpm-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const preset = await store.createPreset({ name: 'Single', mode: 'single', voiceName: 'Kore' });

    let calls = 0;
    const manager = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: async () => {
        calls += 1;
        if (calls === 1) {
          throw new GeminiApiError('Too many requests', {
            status: 429,
            retryable: true,
            quotaKind: 'rpm',
            retryAfterMs: 10,
          });
        }
        return {
          wav: {
            buffer: makeSineWav({ durationSec: 1.0, amplitude: 12000 }),
            durationSec: 1.0,
            sampleRate: 24000,
            channels: 1,
            bitDepth: 16,
          },
          compiledStyle: 'natural',
          latencyMs: 50,
        };
      },
    });

    const created = await manager.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: 'テスト文です。',
      minIntervalMs: 0,
    });

    const finished = await manager.waitForJob(created.id);
    expect(finished?.status).toBe('completed');
    expect(finished?.stats.done).toBe(1);
    expect(calls).toBe(2);
  });

  it('pauses on RPD exhaustion with clear pauseReason', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-rpd-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const preset = await store.createPreset({ name: 'Single', mode: 'single', voiceName: 'Kore' });

    const manager = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: async () => {
        throw new GeminiApiError('Daily limit reached', {
          status: 429,
          retryable: false,
          quotaKind: 'rpd',
        });
      },
    });

    const created = await manager.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: '一行目\n二行目',
      minIntervalMs: 0,
    });

    const paused = await manager.waitForJob(created.id);
    expect(paused?.status).toBe('paused');
    expect(paused?.pauseReason).toContain('RPD');
    expect(paused?.stats.pending).toBe(2);
  });

  it('recovers running job as paused on restart and skips already-done utterances', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-restart-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const preset = await store.createPreset({ name: 'Single', mode: 'single', voiceName: 'Kore' });

    const manager1 = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: async (req) => {
        if (req.script.includes('二行目')) {
          throw new GeminiApiError('RPD', { status: 429, retryable: false, quotaKind: 'rpd' });
        }
        return {
          wav: {
            buffer: makeSineWav({ durationSec: 1.0, amplitude: 12000 }),
            durationSec: 1.0,
            sampleRate: 24000,
            channels: 1,
            bitDepth: 16,
          },
          compiledStyle: 'natural',
          latencyMs: 30,
        };
      },
    });

    const created = await manager1.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: '一行目\n二行目',
      minIntervalMs: 0,
    });
    const paused = await manager1.waitForJob(created.id);
    expect(paused?.status).toBe('paused');
    expect(paused?.stats.done).toBe(1);

    // Simulate a server restart where job.json was left as 'running'
    const jobJsonPath = path.join(tmp, 'data', 'datasets', created.id, 'job.json');
    const diskJob = JSON.parse(await fs.readFile(jobJsonPath, 'utf8'));
    diskJob.status = 'running';
    await fs.writeFile(jobJsonPath, JSON.stringify(diskJob, null, 2), 'utf8');

    const resumedScripts: string[] = [];
    const manager2 = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: async (req) => {
        resumedScripts.push(req.script);
        return {
          wav: {
            buffer: makeSineWav({ durationSec: 1.0, amplitude: 12000 }),
            durationSec: 1.0,
            sampleRate: 24000,
            channels: 1,
            bitDepth: 16,
          },
          compiledStyle: 'natural',
          latencyMs: 30,
        };
      },
    });
    await manager2.initialize();

    const recovered = manager2.getJob(created.id);
    expect(recovered?.status).toBe('paused');
    expect(recovered?.pauseReason).toContain('再起動');

    await manager2.resumeJob(created.id);
    const done = await manager2.waitForJob(created.id);
    expect(done?.status).toBe('completed');
    expect(done?.stats.done).toBe(2);
    expect(resumedScripts).toEqual(['二行目']);
  });

  it('retries flagged silent output, supports retryJob(failed), and supports cancelJob', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-retry-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const preset = await store.createPreset({ name: 'Single', mode: 'single', voiceName: 'Kore' });

    let attemptForA = 0;
    let failB = true;
    const manager = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: async (req) => {
        if (req.script === '発話A') {
          attemptForA += 1;
          // First attempt silent (flagged), second attempt clean
          const amp = attemptForA === 1 ? 0 : 12000;
          return {
            wav: {
              buffer: makeSineWav({ durationSec: 1.0, amplitude: amp }),
              durationSec: 1.0,
              sampleRate: 24000,
              channels: 1,
              bitDepth: 16,
            },
            compiledStyle: 'natural',
            latencyMs: 20,
          };
        }
        if (failB) {
          throw new GeminiApiError('Bad request', { status: 400, retryable: false });
        }
        return {
          wav: {
            buffer: makeSineWav({ durationSec: 1.0, amplitude: 12000 }),
            durationSec: 1.0,
            sampleRate: 24000,
            channels: 1,
            bitDepth: 16,
          },
          compiledStyle: 'natural',
          latencyMs: 20,
        };
      },
    });

    const job = await manager.createJob({
      presetId: preset.id,
      formats: ['gpt-sovits'],
      corpusPreset: 'custom',
      customText: '発話A\n発話B',
      minIntervalMs: 0,
    });
    const afterFirst = await manager.waitForJob(job.id);
    expect(attemptForA).toBe(2);
    expect(afterFirst?.stats.done).toBe(1);
    expect(afterFirst?.stats.failed).toBe(1);

    failB = false;
    await manager.retryJob(job.id, 'failed');
    const afterRetry = await manager.waitForJob(job.id);
    expect(afterRetry?.status).toBe('completed');
    expect(afterRetry?.stats.done).toBe(2);
    expect(afterRetry?.stats.failed).toBe(0);

    // Cancel test with slow mock
    const managerCancel = new DatasetJobManager(tmp, store, {
      generate: async (_req, opts) =>
        new Promise((_, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    const slowJob = await managerCancel.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: '遅い発話',
      minIntervalMs: 0,
    });
    const cancelled = await managerCancel.cancelJob(slowJob.id);
    expect(cancelled.status).toBe('cancelled');
    await managerCancel.waitForJob(slowJob.id);
    expect(managerCancel.getJob(slowJob.id)?.status).toBe('cancelled');
  });

  it('handles corrupt WAV from generator without crashing, rejects retry on cancelled job, and prevents delete resurrection', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-hardening-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const preset = await store.createPreset({ name: 'Single', mode: 'single', voiceName: 'Kore' });

    const badWavManager = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: async () => ({
        wav: {
          buffer: Buffer.from('not-a-valid-wav'),
          durationSec: 0,
          sampleRate: 24000,
          channels: 1,
          bitDepth: 16,
        },
        compiledStyle: 'natural',
        latencyMs: 10,
      }),
    });

    const badJob = await badWavManager.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: '壊れた音声',
      minIntervalMs: 0,
    });
    const badResult = await badWavManager.waitForJob(badJob.id);
    expect(badResult?.status).toBe('failed');
    expect(badResult?.stats.failed).toBe(1);

    await badWavManager.cancelJob(badJob.id);
    await expect(badWavManager.retryJob(badJob.id, 'failed')).rejects.toThrow('中止されたジョブ');

    const slowManager = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: async (_req, opts) =>
        new Promise((_, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    const toDelete = await slowManager.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: '削除対象',
      minIntervalMs: 0,
    });
    const [deleted] = await Promise.all([
      slowManager.deleteJob(toDelete.id),
      slowManager.pauseJob(toDelete.id).catch(() => null),
    ]);
    expect(deleted).toBe(true);
    expect(slowManager.getJob(toDelete.id)).toBeNull();
    const jobDirExists = await fs
      .access(path.join(tmp, 'data', 'datasets', toDelete.id))
      .then(() => true)
      .catch(() => false);
    expect(jobDirExists).toBe(false);
  });

  it('shifts seed on quality retries to bypass stabilizer cache and locks anchor only after valid audio', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-stability-retry-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const preset = await store.createPreset({
      name: 'Stabilized Dataset',
      mode: 'single',
      voiceName: 'Kore',
      stability: {
        enabled: true,
        seed: 12345,
        candidates: 1,
        temperatureCap: 0.3,
        loudnessNormalize: true,
        driftGuard: true,
        maxDrift: 0.35,
        anchorFingerprint: null,
      },
    });

    const seenSeeds: Array<number | null | undefined> = [];
    let rawCalls = 0;
    const stabilizer = createVoiceStabilizer({
      generate: async (req) => {
        rawCalls += 1;
        seenSeeds.push(req.stability?.seed);
        // First call returns near-silent audio (flagged); second call returns healthy speech
        const amp = rawCalls === 1 ? 0 : 12000;
        return {
          wav: {
            buffer: makeSineWav({ durationSec: 1.0, amplitude: amp, freqHz: 220 }),
            durationSec: 1.0,
            sampleRate: 24000,
            channels: 1,
            bitDepth: 16,
          },
          compiledStyle: 'natural',
          latencyMs: 15,
        };
      },
    });

    const manager = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: (req, opts) => stabilizer.generateStabilized(req, opts),
    });

    const created = await manager.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: 'テスト発話です。',
      minIntervalMs: 0,
      stabilityCandidates: 1,
    });

    const finished = await manager.waitForJob(created.id);
    expect(finished?.status).toBe('completed');
    expect(finished?.stats.done).toBe(1);
    expect(finished?.stats.flagged).toBe(0);
    // Must have called underlying generator twice with distinct seeds (not a cache hit on silent audio)
    expect(rawCalls).toBe(2);
    expect(seenSeeds[0]).toBe(12345);
    expect(seenSeeds[1]).not.toBe(12345);
    // Anchor must be locked to the valid second take (non-silent), NOT the silent first attempt
    expect(finished?.anchorFingerprint).not.toBeNull();
    expect(finished?.anchorFingerprint?.rmsDb).toBeGreaterThan(-30);
  });

  it('preserves clipping detection when stability mastering is enabled and pauses on huge Retry-After', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-clip-retry-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const preset = await store.createPreset({
      name: 'Clipped Stability',
      mode: 'single',
      voiceName: 'Kore',
      stability: {
        enabled: true,
        seed: 55,
        candidates: 1,
        temperatureCap: 0.3,
        loudnessNormalize: true,
        driftGuard: true,
        maxDrift: 0.35,
        anchorFingerprint: null,
      },
    });

    const stabilizer = createVoiceStabilizer({
      generate: async () => ({
        wav: {
          buffer: makeSineWav({ durationSec: 1.0, amplitude: 40000, freqHz: 240 }),
          durationSec: 1.0,
          sampleRate: 24000,
          channels: 1,
          bitDepth: 16,
        },
        compiledStyle: 'natural',
        latencyMs: 10,
      }),
    });

    const clipManager = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: (req, opts) => stabilizer.generateStabilized(req, opts),
    });

    const clipJob = await clipManager.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: '音割れ検知のテスト文です。',
      minIntervalMs: 0,
      stabilityCandidates: 1,
    });
    const clipDone = await clipManager.waitForJob(clipJob.id);
    expect(clipDone?.utterances[0].flags).toContain('clipping');
    expect(clipDone?.utterances[0].clippingRatio).toBeGreaterThan(0.005);

    // Reject invalid formats in createJob
    const invalidFormatReq: Record<string, unknown> = {
      presetId: preset.id,
      formats: ['sbv2', 'unknown-fmt'],
      corpusPreset: 'custom',
      customText: 'テスト',
    };
    await expect(clipManager.createJob(invalidFormatReq)).rejects.toThrow('不正な出力形式');

    // Huge Retry-After pauses job cleanly instead of hanging/overflowing setTimeout
    const pauseManager = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: async () => {
        throw new GeminiApiError('Retry much later', {
          status: 429,
          retryable: true,
          quotaKind: 'rpm',
          retryAfterMs: 3_600_000,
        });
      },
    });
    const pauseJob = await pauseManager.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: '長時間待機テスト',
      minIntervalMs: 0,
    });
    const pausedResult = await pauseManager.waitForJob(pauseJob.id);
    expect(pausedResult?.status).toBe('paused');
    expect(pausedResult?.pauseReason).toContain('長時間の待機');
  });

  it('keeps deterministic seed across 429 RPM retries, rate-limits Best-of-N candidates, and blocks delete/retry during ZIP streaming', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-rev67-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const preset = await store.createPreset({
      name: 'Rate & Lock Test',
      mode: 'single',
      voiceName: 'Kore',
      stability: {
        enabled: true,
        seed: 7777,
        candidates: 3,
        temperatureCap: 0.3,
        loudnessNormalize: true,
        driftGuard: true,
        maxDrift: 0.35,
        anchorFingerprint: null,
      },
    });

    // 1. Transient 429 must NOT shift seed; Best-of-N must acquire slots for candidates 2..N
    const seenSeeds: Array<number | null | undefined> = [];
    let attemptPhase = 0;
    const sleepCalls: number[] = [];
    const stabilizer = createVoiceStabilizer({
      generate: async (req) => {
        seenSeeds.push(req.stability?.seed);
        // Fail both candidates on the first utterance attempt with 429 RPM so processUtterance retries
        if (attemptPhase < 2) {
          attemptPhase += 1;
          throw new GeminiApiError('RPM', {
            status: 429,
            retryable: true,
            quotaKind: 'rpm',
            retryAfterMs: 5,
          });
        }
        return {
          wav: {
            buffer: makeSineWav({ durationSec: 1.0, amplitude: 12000, freqHz: 220 }),
            durationSec: 1.0,
            sampleRate: 24000,
            channels: 1,
            bitDepth: 16,
          },
          compiledStyle: 'natural',
          latencyMs: 10,
        };
      },
    });

    const manager = new DatasetJobManager(tmp, store, {
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      generate: (req, opts) => stabilizer.generateStabilized(req, opts),
    });

    const job = await manager.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: 'シード維持とスロット制御テストです。',
      minIntervalMs: 100,
      stabilityCandidates: 2,
    });
    const done = await manager.waitForJob(job.id);
    expect(done?.status).toBe('completed');
    // After 429 RPM retry, the second attempt MUST still start from initial seed 7777 (no seed drift)
    expect(seenSeeds[0]).toBe(7777);
    expect(seenSeeds[2]).toBe(7777);
    expect(sleepCalls.length).toBeGreaterThanOrEqual(2);

    // 2. Active ZIP stream blocks deleteJob with 409 and releases lock after stream completes
    const prepared = await manager.prepareDatasetZip(job.id, { formats: ['sbv2'] });

    // Slot is reserved while holding the prepare lock: delete is blocked even
    // before streamDatasetZip starts (the TOCTOU window this guard closes).
    await expect(manager.deleteJob(job.id)).rejects.toMatchObject({ status: 409 });

    // Releasing an unstreamed preparation is idempotent and frees the slot cleanly
    const tempPrepared = await manager.prepareDatasetZip(job.id, { formats: ['sbv2'] });
    manager.releaseDatasetZip(tempPrepared);
    manager.releaseDatasetZip(tempPrepared);
    await expect(manager.deleteJob(job.id)).rejects.toMatchObject({ status: 409 });

    const { Writable } = await import('node:stream');
    const gate: { release: (() => void) | null } = { release: null };
    let enteredWriteResolve: (() => void) | null = null;
    const enteredWrite = new Promise<void>((resolve) => {
      enteredWriteResolve = resolve;
    });
    const pausedSink = new Writable({
      highWaterMark: 1,
      write(_chunk, _enc, cb) {
        if (enteredWriteResolve) {
          const r = enteredWriteResolve;
          enteredWriteResolve = null;
          r();
          gate.release = () => cb();
        } else {
          cb();
        }
      },
    });

    const streamPromise = manager.streamDatasetZip(prepared, pausedSink);
    await enteredWrite;

    await expect(manager.deleteJob(job.id)).rejects.toMatchObject({ status: 409 });

    gate.release?.();
    await streamPromise;
    expect(await manager.deleteJob(job.id)).toBe(true);
  });

  it('normalizes corrupted job.json anchorFingerprint/controls/options and cleans tmp files on initialize', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-normalize-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const jobId = 'ds-1-corrupt';
    const jobDir = path.join(tmp, 'data', 'datasets', jobId);
    await fs.mkdir(path.join(jobDir, 'wavs'), { recursive: true });
    await fs.writeFile(path.join(jobDir, 'job.json.deadbeef.tmp'), 'stale', 'utf8');
    await fs.writeFile(
      path.join(jobDir, 'job.json'),
      JSON.stringify({
        id: jobId,
        createdAt: 'not-a-date',
        updatedAt: 'also-bad',
        status: 'unknown-status',
        anchorFingerprint: { version: 1, bandEnergies: 'broken' },
        preset: {
          id: 123,
          name: '  ',
          model: '',
          mode: 'multi',
          voiceName: '',
          temperature: 9,
          useTemperature: 'yes',
          controls: { pace: 99 },
          useManualStyleOverride: 'no',
          manualStyleOverride: 42,
          compiledStyle: null,
        },
        options: {
          speakerSlug: '../bad',
          formats: ['sbv2', 'invalid-fmt'],
          corpusPreset: 'invalid-corpus',
          temperatureOverride: 9,
          stabilityCandidates: 99,
          concurrency: 99,
          minIntervalMs: -50,
          sbv2SampleRate: 99999,
          rvcSampleRate: 99999,
          maxQualityRetries: 99,
        },
        utterances: [
          {
            id: 'U1',
            subset: 'bogus',
            text: 'テスト',
            status: 'done',
            attempts: -3,
            durationSec: '1.5',
            latencyMs: -10,
            flags: [],
          },
          { id: 'u1', subset: 'custom', text: '重複', status: 'pending', attempts: 0, flags: [] },
        ],
      }),
      'utf8'
    );

    // Mismatched directory name vs job.id must be ignored
    const mismatchDir = path.join(tmp, 'data', 'datasets', 'ds-dir-a');
    await fs.mkdir(mismatchDir, { recursive: true });
    await fs.writeFile(
      path.join(mismatchDir, 'job.json'),
      JSON.stringify({
        id: 'ds-1-corrupt',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        status: 'completed',
        preset: { name: 'ShouldBeIgnored' },
        options: {},
        utterances: [],
      }),
      'utf8'
    );

    const manager = new DatasetJobManager(tmp, store);
    await manager.initialize();
    const loaded = manager.getJob(jobId);
    expect(loaded).not.toBeNull();
    expect(loaded?.status).toBe('paused');
    expect(Number.isNaN(Date.parse(loaded?.createdAt ?? ''))).toBe(false);
    expect(loaded?.preset.id).toBe('');
    expect(loaded?.preset.name).toBe('保存済みジョブ');
    expect(loaded?.preset.model).toBe('gemini-3.8-flash-tts');
    expect(loaded?.preset.mode).toBe('single');
    expect(loaded?.preset.voiceName).toBe('Kore');
    expect(loaded?.preset.temperature).toBe(2);
    expect(loaded?.preset.useTemperature).toBe(true);
    expect(loaded?.anchorFingerprint).toBeNull();
    expect(loaded?.preset.controls.pace).toBe(2);
    expect(loaded?.preset.controls.emotions).toEqual(['calm']);
    expect(loaded?.options.formats).toEqual(['sbv2']);
    expect(loaded?.options.corpusPreset).toBe('custom');
    expect(loaded?.options.temperatureOverride).toBe(2);
    expect(loaded?.options.stabilityCandidates).toBe(4);
    expect(loaded?.options.concurrency).toBe(3);
    expect(loaded?.options.minIntervalMs).toBe(0);
    expect(loaded?.options.sbv2SampleRate).toBe(24000);
    expect(loaded?.options.rvcSampleRate).toBe(24000);
    expect(loaded?.utterances).toHaveLength(1);
    expect(loaded?.utterances[0].subset).toBe('custom');
    expect(loaded?.utterances[0].attempts).toBe(0);
    expect(loaded?.utterances[0].durationSec).toBeUndefined();
    expect(loaded?.utterances[0].latencyMs).toBeUndefined();
    expect(loaded?.stats.totalDurationSec).toBe(0);
    expect(manager.getJob('ds-dir-a')).toBeNull();

    const files = await fs.readdir(jobDir);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
  });

  it('preserves job.lastError set by an aborting sibling worker during parallel execution', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-lasterr-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const preset = await store.createPreset({ name: 'Parallel', mode: 'single', voiceName: 'Kore' });

    let finishFirst: (() => void) | null = null;
    let firstStartedResolve: (() => void) | null = null;
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve;
    });
    let callCount = 0;

    const manager = new DatasetJobManager(tmp, store, {
      sleep: async () => undefined,
      generate: async () => {
        callCount += 1;
        if (callCount === 1) {
          firstStartedResolve?.();
          await new Promise<void>((resolve) => {
            finishFirst = resolve;
          });
          return {
            wav: {
              buffer: makeSineWav({ durationSec: 1.0, amplitude: 12000 }),
              durationSec: 1.0,
              sampleRate: 24000,
              channels: 1,
              bitDepth: 16,
            },
            compiledStyle: 'natural',
            latencyMs: 10,
          };
        }
        await firstStarted;
        queueMicrotask(() => finishFirst?.());
        throw new GeminiApiError('Daily quota exhausted', {
          status: 429,
          retryable: false,
          quotaKind: 'rpd',
        });
      },
    });

    const created = await manager.createJob({
      presetId: preset.id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: '並列一文目\n並列二文目',
      concurrency: 2,
      minIntervalMs: 0,
    });
    const finished = await manager.waitForJob(created.id);
    expect(finished?.status).toBe('paused');
    expect(finished?.lastError).toContain('Daily quota exhausted');
  });
});

describe('API integration (/api/datasets)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const d of tempDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true });
    }
  });

  it('rejects multi-speaker presets, prevents path traversal, and streams full 5-tool ZIP', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-api-ds-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);
    const singlePreset = await store.createPreset({
      name: 'API Single',
      mode: 'single',
      voiceName: 'Kore',
    });
    const multiPreset = await store.createPreset({
      name: 'API Multi',
      mode: 'multi',
      voiceName: 'Kore',
      speakers: [
        { id: 's1', label: 'A', voiceName: 'Kore', styleNote: '' },
        { id: 's2', label: 'B', voiceName: 'Puck', styleNote: '' },
      ],
    });

    const app = createApp(tmp, {
      datasetDeps: {
        sleep: async () => undefined,
        generate: async () => ({
          wav: {
            buffer: makeSineWav({ durationSec: 1.0, amplitude: 12000 }),
            durationSec: 1.0,
            sampleRate: 24000,
            channels: 1,
            bitDepth: 16,
          },
          compiledStyle: 'natural',
          latencyMs: 25,
        }),
      },
    });
    await app.locals.datasetReady;

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      const health = (await healthRes.json()) as { hasFfmpeg: boolean };
      expect(health.hasFfmpeg).toBe(true);

      // Multi-speaker must be rejected with 400
      const multiRes = await fetch(`${baseUrl}/api/datasets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          presetId: multiPreset.id,
          formats: ['sbv2'],
          corpusPreset: 'custom',
          customText: 'テスト',
        }),
      });
      expect(multiRes.status).toBe(400);

      // Invalid job ID must be rejected with 400
      const badIdRes = await fetch(`${baseUrl}/api/datasets/..%2Fpresets.json`);
      expect(badIdRes.status).toBe(400);

      // Create valid single-speaker job
      const createRes = await fetch(`${baseUrl}/api/datasets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          presetId: singlePreset.id,
          speakerSlug: 'api_voice',
          formats: ['sbv2', 'gpt-sovits', 'piper', 'coeiroink', 'rvc'],
          corpusPreset: 'custom',
          customText: '一つ目のテスト文です。\n二つ目のテスト文です。',
          minIntervalMs: 0,
        }),
      });
      expect(createRes.status).toBe(201);
      const { job } = (await createRes.json()) as { job: { id: string } };

      await app.locals.datasetManager.waitForJob(job.id);

      // Download ZIP with all 5 formats
      const dlRes = await fetch(
        `${baseUrl}/api/datasets/${job.id}/download?formats=sbv2,gpt-sovits,piper,coeiroink,rvc&sbv2Rate=24000&rvcRate=24000`
      );
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get('content-type')).toContain('application/zip');
      const zipBuffer = Buffer.from(await dlRes.arrayBuffer());

      const zipPath = path.join(tmp, 'dataset.zip');
      const outDir = path.join(tmp, 'unzipped');
      await fs.writeFile(zipPath, zipBuffer);
      await expandZip(zipPath, outDir);

      const roots = await fs.readdir(outDir);
      expect(roots).toHaveLength(1);
      const root = path.join(outDir, roots[0]);

      // Verify lists
      const esdLines = (
        await fs.readFile(path.join(root, 'style-bert-vits2/Data/api_voice/esd.list'), 'utf8')
      )
        .trim()
        .split('\n');
      expect(esdLines).toHaveLength(2);
      expect(esdLines[0]).toMatch(/^raw\/CUSTOM_001\.wav\|api_voice\|JP\|/);

      const gsvLines = (await fs.readFile(path.join(root, 'gpt-sovits/train.list'), 'utf8'))
        .trim()
        .split('\n');
      expect(gsvLines).toHaveLength(2);
      expect(gsvLines[0]).toMatch(/^wavs\/CUSTOM_001\.wav\|api_voice\|ja\|/);

      const piperLines = (await fs.readFile(path.join(root, 'piper/metadata.csv'), 'utf8'))
        .trim()
        .split('\n');
      expect(piperLines).toHaveLength(2);

      const coeLines = (
        await fs.readFile(path.join(root, 'coeiroink/transcripts_utf8.txt'), 'utf8')
      )
        .trim()
        .split('\n');
      expect(coeLines).toHaveLength(2);

      // Verify sample rates
      const piperWav = await fs.readFile(path.join(root, 'piper/wavs/CUSTOM_001.wav'));
      expect(extractPcmFromWav(piperWav).sampleRate).toBe(22050);

      const coeWav = await fs.readFile(path.join(root, 'coeiroink/wavs/CUSTOM_001.wav'));
      expect(extractPcmFromWav(coeWav).sampleRate).toBe(44100);

      const rvcFullWav = await fs.readFile(path.join(root, 'rvc/api_voice_full.wav'));
      const rvcMeta = extractPcmFromWav(rvcFullWav);
      expect(rvcMeta.sampleRate).toBe(24000);
      // 2 clips (~1.0s each) + 0.3s silence gap = ~2.3s
      expect(rvcMeta.pcm.length / (24000 * 2)).toBeGreaterThan(2.1);

      // Verify manifest & README
      const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
      expect(manifest.stats.includedCount).toBe(2);
      expect(manifest.selectedFormats).toEqual(['sbv2', 'gpt-sovits', 'piper', 'coeiroink', 'rvc']);

      // Invalid JSON body returns JSON 400 without HTML stack trace
      const badJsonRes = await fetch(`${baseUrl}/api/datasets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid json',
      });
      expect(badJsonRes.status).toBe(400);
      expect(badJsonRes.headers.get('content-type')).toContain('application/json');
      expect(badJsonRes.headers.get('x-content-type-options')).toBe('nosniff');

      // Unknown API route returns JSON 404
      const notFoundRes = await fetch(`${baseUrl}/api/nonexistent`);
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers.get('content-type')).toContain('application/json');

      // Invalid corpusPreset rejected with 400
      const badCorpusRes = await fetch(`${baseUrl}/api/datasets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          presetId: singlePreset.id,
          formats: ['sbv2'],
          corpusPreset: 'unknown-corpus',
        }),
      });
      expect(badCorpusRes.status).toBe(400);

      // Invalid retry scope rejected with 400
      const badScopeRes = await fetch(`${baseUrl}/api/datasets/${job.id}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'all' }),
      });
      expect(badScopeRes.status).toBe(400);

      // Invalid download format rejected with 400
      const badFormatDl = await fetch(`${baseUrl}/api/datasets/${job.id}/download?formats=invalid`);
      expect(badFormatDl.status).toBe(400);

      // Cancelled job cannot be retried via API
      const cancelRes = await fetch(`${baseUrl}/api/datasets/${job.id}/cancel`, { method: 'POST' });
      expect(cancelRes.status).toBe(200);
      const retryCancelledRes = await fetch(`${baseUrl}/api/datasets/${job.id}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'failed' }),
      });
      expect(retryCancelledRes.status).toBe(400);

      // Dataset utterance WAV disables stale browser caching
      const wavRes = await fetch(`${baseUrl}/api/datasets/${job.id}/wav/CUSTOM_001`);
      expect(wavRes.status).toBe(200);
      expect(wavRes.headers.get('cache-control')).toBe('no-store');

      // Repeated formats array and invalid rates return 400
      const arrayFmtRes = await fetch(`${baseUrl}/api/datasets/${job.id}/download?formats=sbv2&formats=piper`);
      expect(arrayFmtRes.status).toBe(400);
      const badRateRes = await fetch(`${baseUrl}/api/datasets/${job.id}/download?sbv2Rate=12345`);
      expect(badRateRes.status).toBe(400);

      // importPresets rejects non-boolean replace ("false" must not wipe presets)
      const badReplaceRes = await fetch(`${baseUrl}/api/presets/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ presets: [], replace: 'false' }),
      });
      expect(badReplaceRes.status).toBe(400);

      // Duplicate speaker labels rejected in multi mode
      const dupSpeakerRes = await fetch(`${baseUrl}/api/tts/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.8-flash-tts',
          mode: 'multi',
          voiceName: 'Kore',
          speakers: [
            { id: 's1', label: '話者', voiceName: 'Kore', styleNote: '' },
            { id: 's2', label: '話者', voiceName: 'Puck', styleNote: '' },
          ],
          controls: { pace: 0 },
          script: '話者: テスト',
        }),
      });
      expect(dupSpeakerRes.status).toBe(400);

      // Multi-speaker mode requires at least two valid speakers
      const fewSpeakersRes = await fetch(`${baseUrl}/api/tts/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.8-flash-tts',
          mode: 'multi',
          voiceName: 'Kore',
          speakers: [{ id: 's1', label: '話者A', voiceName: 'Kore', styleNote: '' }],
          controls: { pace: 0 },
          script: '話者A: テスト',
        }),
      });
      expect(fewSpeakersRes.status).toBe(400);
      const fewSpeakersText = await fewSpeakersRes.text();
      expect(fewSpeakersText).toContain('2話者');

      // Cross-origin state-changing request is blocked with 403; loopback Origin is allowed
      const evilOriginRes = await fetch(`${baseUrl}/api/datasets/${job.id}/cancel`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      });
      expect(evilOriginRes.status).toBe(403);
      const localOriginRes = await fetch(`${baseUrl}/api/datasets/${job.id}/cancel`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:5173' },
      });
      expect(localOriginRes.status).toBe(200);

      // Non-loopback Host header and userinfo spoof are rejected with 403 (DNS rebinding guard)
      const sendRawHost = (host: string) =>
        new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port,
              path: '/api/health',
              method: 'GET',
              headers: { Host: host },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            }
          );
          req.on('error', reject);
          req.end();
        });
      expect(await sendRawHost('attacker.example')).toBe(403);
      expect(await sendRawHost('evil.example@localhost:3456')).toBe(403);

      // Non-http(s) Origin protocol is rejected with 403
      const fileOriginRes = await fetch(`${baseUrl}/api/datasets/${job.id}/cancel`, {
        method: 'POST',
        headers: { Origin: 'file://localhost/evil.html' },
      });
      expect(fileOriginRes.status).toBe(403);

      // Missing audio file returns JSON 404 without immutable cache or audio/wav Content-Type
      const missingAudioRes = await fetch(`${baseUrl}/api/audio/take-nonexistent.wav`);
      expect(missingAudioRes.status).toBe(404);
      expect(missingAudioRes.headers.get('content-type')).toContain('application/json');
      expect(missingAudioRes.headers.get('cache-control') ?? '').not.toContain('immutable');

      // sendAudioFile error callback clears Content-Type and Cache-Control when sendFile fails
      const dirAsWav = path.join(tmp, 'data', 'audio', 'take-is-dir.wav');
      await fs.mkdir(dirAsWav, { recursive: true });
      const sendErrRes = await fetch(`${baseUrl}/api/audio/take-is-dir.wav`);
      expect(sendErrRes.status).toBe(500);
      expect(sendErrRes.headers.get('content-type')).toContain('application/json');
      expect(sendErrRes.headers.get('cache-control') ?? '').not.toContain('immutable');
    } finally {
      await app.locals.datasetManager.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('GPT-SoVITS rewrite_paths.py generation', () => {
  it('uses the portable open() newline form instead of Path.write_text newline=', () => {
    const script = buildGptSovitsRewriteScript('my_voice');
    expect(script).toContain('with open(dst, "w"');
    expect(script).toContain('encoding="utf-8"');
    expect(script).toContain('newline=');
    expect(script).not.toContain('write_text');
    expect(script).toContain('train.list');
    expect(script).toContain('train_abs.list');
  });
});
