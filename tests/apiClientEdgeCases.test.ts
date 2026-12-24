import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { wrapPcmAsWav } from '../server/audio';
import { composeSignals } from '../server/fsUtil';
import { createApp } from '../server/index';
import { createVoiceStabilizer } from '../server/ttsService';
import { DEFAULT_CONTROLS } from '../shared/catalog';
import { DEFAULT_STABILITY } from '../shared/stability';
import type { GenerateTtsRequest } from '../shared/types';
import { removeTempDirs } from './testHelpers';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const makeRequest = (overrides: Partial<GenerateTtsRequest> = {}): GenerateTtsRequest => ({
  presetId: 'p1',
  presetName: 'Preset',
  model: 'gemini-3.8-flash-tts',
  mode: 'single',
  voiceName: 'Kore',
  speakers: [],
  temperature: 0.7,
  useTemperature: true,
  controls: DEFAULT_CONTROLS,
  useManualStyleOverride: false,
  manualStyleOverride: '',
  script: 'テスト',
  saveToHistory: true,
  ...overrides,
});

const makeToneWav = (seconds: number): Buffer =>
  wrapPcmAsWav(Buffer.alloc(24000 * seconds * 2, 0), 24000, 1, 16).buffer;

async function startApp(baseDir: string): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = createApp(baseDir);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind test server');
  }
  const port = address.port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.locals.datasetManager.shutdown();
    },
  };
}

describe('composeSignals and stabilizer concurrency', () => {
  it('detaches listeners from long-lived parent signals on cleanup', () => {
    const parent = new AbortController();
    const timeout = new AbortController();
    const composed = composeSignals(parent.signal, timeout.signal);
    expect(composed.signal.aborted).toBe(false);
    composed.cleanup();
    parent.abort();
    expect(composed.signal.aborted).toBe(false);
  });

  it('coalesces concurrent identical requests into a single generation and honors pre-aborted signals', async () => {
    let calls = 0;
    const wav = makeToneWav(0.2);
    const stabilizer = createVoiceStabilizer({
      generate: async () => {
        calls += 1;
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        return { wav: wrapPcmAsWav(wav.subarray(44), 24000, 1, 16), compiledStyle: '', latencyMs: 1 };
      },
    });
    const req = makeRequest({
      stability: { ...DEFAULT_STABILITY, seed: 123, candidates: 1 },
    });
    const [a, b] = await Promise.all([stabilizer.generateStabilized(req), stabilizer.generateStabilized(req)]);
    expect(calls).toBe(1);
    expect(a.stability.cacheHit).toBe(false);
    expect(b.stability.cacheHit).toBe(true);

    const aborted = new AbortController();
    aborted.abort();
    await expect(stabilizer.generateStabilized(req, { signal: aborted.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('cancels shared in-flight generation when the only caller aborts', async () => {
    let generatorAborted = false;
    const stabilizer = createVoiceStabilizer({
      generate: async (_req, opts) =>
        await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener(
            'abort',
            () => {
              generatorAborted = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        }),
    });
    const controller = new AbortController();
    const promise = stabilizer.generateStabilized(
      makeRequest({ stability: { ...DEFAULT_STABILITY, seed: 456, candidates: 1 } }),
      { signal: controller.signal }
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(generatorAborted).toBe(true);
  });
});

describe('HTTP API error and validation boundaries', () => {
  const tempDirs: string[] = [];
  const originalApiKey = process.env.GEMINI_API_KEY;
  const originalFetch = globalThis.fetch;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalApiKey;
    await removeTempDirs(tempDirs);
  });

  it('maps bad URL encoding and unsupported charset to 4xx, and rejects hex sample rates', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-api-errors-'));
    tempDirs.push(dir);
    const { baseUrl, close } = await startApp(dir);
    try {
      const badEncoding = await fetch(`${baseUrl}/api/presets/%E0%A4%A`, { method: 'DELETE' });
      expect(badEncoding.status).toBe(400);
      const errorBody: unknown = await badEncoding.json();
      expect(errorBody).toEqual({ error: '不正なリクエストです' });

      const badCharset = await fetch(`${baseUrl}/api/presets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=iso-8859-1' },
        body: '{}',
      });
      expect(badCharset.status).toBe(415);

      const badRate = await fetch(`${baseUrl}/api/datasets/ds-1/download?sbv2Rate=0x5DC0`);
      expect(badRate.status).toBe(400);

      const retryArray = await fetch(`${baseUrl}/api/datasets/ds-1/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '[]',
      });
      expect(retryArray.status).toBe(400);
    } finally {
      await close();
    }
  });

  it('respects explicit stability:null while falling back to preset stability when omitted', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-api-stability-'));
    tempDirs.push(dir);
    process.env.GEMINI_API_KEY = 'test-key';
    const requests: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (!url.startsWith('https://generativelanguage.googleapis.com/')) {
        return originalFetch(input, init);
      }
      if (url.includes('/models?pageSize=')) {
        return new Response(JSON.stringify({ models: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const body: unknown = JSON.parse(String(init?.body));
      if (!isRecord(body)) throw new Error('Invalid Gemini request body');
      requests.push(body);
      const audioBase64 = makeToneWav(0.2).toString('base64');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'audio/wav', data: audioBase64 } }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const { baseUrl, close } = await startApp(dir);
    try {
      const createRes = await fetch(`${baseUrl}/api/presets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Test',
          temperature: 0.7,
          useTemperature: true,
          stability: { ...DEFAULT_STABILITY, candidates: 1 },
        }),
      });
      const createdBody: unknown = await createRes.json();
      if (!isRecord(createdBody) || !isRecord(createdBody.preset)) {
        throw new Error('Invalid preset creation response');
      }
      const presetId = createdBody.preset.id;
      if (typeof presetId !== 'string') throw new Error('Invalid preset id');

      const baseBody = {
        presetId,
        model: 'gemini-3.8-flash-tts',
        mode: 'single',
        voiceName: 'Kore',
        speakers: [],
        temperature: 0.7,
        useTemperature: true,
        controls: DEFAULT_CONTROLS,
        useManualStyleOverride: false,
        manualStyleOverride: '',
        script: 'テスト',
        saveToHistory: false,
      };

      const explicitRes = await fetch(`${baseUrl}/api/tts/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...baseBody, stability: null }),
      });
      expect(explicitRes.status).toBe(200);

      const omittedRes = await fetch(`${baseUrl}/api/tts/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(baseBody),
      });
      expect(omittedRes.status).toBe(200);

      expect(requests).toHaveLength(2);
      const cfgExplicit = requests[0].generationConfig;
      const cfgOmitted = requests[1].generationConfig;
      expect(cfgExplicit).toMatchObject({ temperature: 0.7, responseModalities: ['AUDIO'] });
      expect(cfgExplicit).not.toHaveProperty('seed');
      expect(cfgOmitted).toEqual(
        expect.objectContaining({ seed: expect.any(Number), temperature: 0.3 })
      );
    } finally {
      await close();
    }
  });

  it('rejects oversized generate payloads with 400', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-api-limits-'));
    tempDirs.push(dir);
    const { baseUrl, close } = await startApp(dir);
    try {
      const res = await fetch(`${baseUrl}/api/tts/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.8-flash-tts',
          mode: 'single',
          voiceName: 'Kore',
          speakers: [],
          controls: DEFAULT_CONTROLS,
          script: 'あ'.repeat(100001),
        }),
      });
      expect(res.status).toBe(400);
    } finally {
      await close();
    }
  });

  it('rejects unsupported compressed audio MIME types from Gemini instead of wrapping as PCM', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-api-mime-'));
    tempDirs.push(dir);
    process.env.GEMINI_API_KEY = 'test-key';
    globalThis.fetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (!url.startsWith('https://generativelanguage.googleapis.com/')) {
        return originalFetch(input, init);
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'audio/mpeg',
                      data: Buffer.from('not-pcm-mp3-bytes').toString('base64'),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const { baseUrl, close } = await startApp(dir);
    try {
      const res = await fetch(`${baseUrl}/api/tts/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.8-flash-tts',
          mode: 'single',
          voiceName: 'Kore',
          speakers: [],
          controls: DEFAULT_CONTROLS,
          script: 'テスト',
          saveToHistory: false,
          stability: null,
        }),
      });
      expect(res.status).toBe(502);
    } finally {
      await close();
    }
  });
});
