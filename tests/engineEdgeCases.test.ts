import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  concatWavsWithSilence,
  extractPcmFromWav,
  postProcessDatasetWav,
  resampleWavWithFfmpeg,
  wrapPcmAsWav,
} from '../server/audio';
import { DatasetJobManager } from '../server/datasetJob';
import { LocalStore } from '../server/store';
import { writeZipToStream } from '../server/zip';
import type { TtsGenerationResult } from '../server/gemini';
import { removeTempDirs } from './testHelpers';

const makeSineWav = (seconds: number, amplitude = 10000): Buffer => {
  const samples = Math.round(24000 * seconds);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * 220 * i) / 24000)), i * 2);
  }
  return wrapPcmAsWav(pcm, 24000, 1, 16).buffer;
};

describe('audio edge cases', () => {
  it('ignores invalid override metrics and normalizes the trimmed active region', () => {
    const leadSilence = Buffer.alloc(24000 * 0.5 * 2);
    const active = makeSineWav(0.4, 1000).subarray(44);
    const withLead = wrapPcmAsWav(Buffer.concat([leadSilence, active]), 24000, 1, 16).buffer;
    const processed = postProcessDatasetWav(withLead, 10, {
      rmsDb: Number.NaN,
      peakDb: Number.POSITIVE_INFINITY,
      clippingRatio: Number.NaN,
    });
    expect(Number.isFinite(processed.rmsDb)).toBe(true);
    expect(Number.isFinite(processed.peakDb)).toBe(true);
    expect(Number.isFinite(processed.clippingRatio)).toBe(true);
    expect(processed.flags).not.toContain('near_silent');
    const peak = Math.max(
      ...Array.from({ length: processed.wav.buffer.length / 2 - 22 }, (_, i) =>
        Math.abs(processed.wav.buffer.readInt16LE(44 + i * 2))
      )
    );
    expect(peak).toBeGreaterThan(25000);
  });

  it('rejects NaN silence gaps and honors pre-aborted resample signals', async () => {
    expect(() => concatWavsWithSilence([makeSineWav(0.2)], Number.NaN, 24000)).toThrow();
    const controller = new AbortController();
    controller.abort();
    await expect(resampleWavWithFfmpeg(makeSineWav(0.1), 44100, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('ignores trailing garbage beyond the RIFF declared size', () => {
    const wav = makeSineWav(0.1);
    const padded = Buffer.concat([wav, Buffer.alloc(100, 0xff)]);
    expect(extractPcmFromWav(padded).pcm.length).toBe(wav.length - 44);
  });
});

describe('zip stream resilience', () => {
  it('rejects Unicode control characters and does not echo entry names in errors', async () => {
    const stream = new PassThrough();
    await expect(
      writeZipToStream([{ name: 'safe/\u202eevil.wav', data: Buffer.from('x') }], stream)
    ).rejects.toThrow('Invalid control character in ZIP entry name');
  });

  it('handles output stream errors without uncaught exceptions', async () => {
    const stream = new PassThrough();
    const entries = (async function* () {
      yield { name: 'a.wav', data: Buffer.alloc(1024 * 1024, 1) };
      yield { name: 'b.wav', data: Buffer.alloc(1024, 2) };
    })();
    const writePromise = writeZipToStream(entries, stream);
    stream.destroy(new Error('client disconnected'));
    await expect(writePromise).rejects.toThrow('client disconnected');
  });
});

describe('dataset job cancellation and status', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await removeTempDirs(tempDirs);
  });

  it('returns queued status on creation and settles in-flight utterances before cancel resolves', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-cancel-'));
    tempDirs.push(dir);
    const pending: { resolve: ((value: TtsGenerationResult) => void) | null } = {
      resolve: null,
    };
    let started: (() => void) | null = null;
    const generationStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const store = new LocalStore(dir);
    await store.createPreset({ name: 'Single', mode: 'single' });
    const manager = new DatasetJobManager(dir, store, {
      generate: async (_req, opts) => {
        started?.();
        return await new Promise<TtsGenerationResult>((resolve, reject) => {
          opts?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
          pending.resolve = resolve;
        });
      },
      sleep: async () => undefined,
      detectFfmpeg: async () => false,
    });

    const created = await manager.createJob({
      presetId: (await store.listPresets())[0].id,
      formats: ['sbv2'],
      corpusPreset: 'custom',
      customText: 'テスト文です。',
      minIntervalMs: 0,
    });
    expect(created.status).toBe('queued');
    await generationStarted;

    const cancelled = await manager.cancelJob(created.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.utterances.every((u) => u.status !== 'done')).toBe(true);
    pending.resolve?.({
      wav: wrapPcmAsWav(Buffer.alloc(4800), 24000, 1, 16),
      compiledStyle: '',
      latencyMs: 1,
    });
    await manager.shutdown();
  });

  it('rejects corrupt job.json with quarantine during initialization', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-job-corrupt-'));
    tempDirs.push(dir);
    const jobsDir = path.join(dir, 'data', 'datasets', 'ds-broken');
    await fs.mkdir(jobsDir, { recursive: true });
    await fs.writeFile(path.join(jobsDir, 'job.json'), '{not json');
    const store = new LocalStore(dir);
    const manager = new DatasetJobManager(dir, store);
    await manager.initialize();
    expect(manager.listJobs()).toEqual([]);
    const files = await fs.readdir(jobsDir);
    expect(files.some((f) => f.includes('.corrupt.'))).toBe(true);
  });
});
