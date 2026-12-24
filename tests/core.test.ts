import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeGeminiAudioToWav, wrapPcmAsWav } from '../server/audio';
import {
  createDesignedVoice,
  generateGeminiTts,
  listCustomVoices,
  parseGeminiErrorResponse,
} from '../server/gemini';
import { LocalStore, StoreValidationError } from '../server/store';
import { DEFAULT_CONTROLS } from '../shared/catalog';
import {
  buildGeminiTtsPayload,
  clampSlider,
  compileStyleInstruction,
  isGemini38Family,
  parseDialogueScript,
} from '../shared/promptCompiler';

describe('promptCompiler', () => {
  it('compiles intuitive controls into a structured style instruction', () => {
    const style = compileStyleInstruction({
      ...DEFAULT_CONTROLS,
      pace: 1,
      pitchTone: -1,
      energy: -2,
      expressiveness: 2,
      intimacy: -1,
      emotions: ['whisper', 'calm'],
      role: 'radio',
      accent: '関西風',
      customStyle: '語尾を柔らかく',
    });

    expect(style).toContain('late-night radio host');
    expect(style).toContain('whispered');
    expect(style).toContain('close-mic');
    expect(style).toContain('関西風');
    expect(style).toContain('語尾を柔らかく');
  });

  it('uses manual style override when enabled', () => {
    const style = compileStyleInstruction(DEFAULT_CONTROLS, true, 'Custom direct prompt');
    expect(style).toBe('Custom direct prompt');
  });

  it('builds Gemini 3.8 multi-speaker payload with speechMetadata.speaker per turn', () => {
    const payload = buildGeminiTtsPayload({
      model: 'gemini-3.8-flash-tts',
      mode: 'multi',
      voiceName: 'Kore',
      speakers: [
        { id: 's1', label: 'ミナ', voiceName: 'Aoede', styleNote: '明るく' },
        { id: 's2', label: 'ケンジ', voiceName: 'Puck', styleNote: '軽快に' },
      ],
      temperature: 0.8,
      useTemperature: true,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: 'ミナ：こんにちは！\nケンジ: やあ、元気？',
    });

    const parts = payload.contents[0].parts;
    expect(parts).toHaveLength(2);
    expect(parts[0].speechMetadata?.speaker).toBe('ミナ');
    expect(parts[0].speechMetadata?.style).toContain('明るく');
    expect(parts[1].speechMetadata?.speaker).toBe('ケンジ');
    expect(parts[1].text).toBe('やあ、元気？');
    expect(payload.generationConfig.temperature).toBe(0.8);
  });

  it('builds Gemini 2.5 single-speaker payload with Director Notes framing', () => {
    const payload = buildGeminiTtsPayload({
      model: 'gemini-2.5-flash-preview-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [],
      temperature: 0.6,
      useTemperature: false,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: 'テストです。',
    });

    const part = payload.contents[0].parts[0];
    expect(part.speechMetadata).toBeUndefined();
    expect(part.text).toContain('### DIRECTOR NOTES');
    expect(part.text).toContain('### TRANSCRIPT');
    expect(part.text).toContain('テストです。');
    expect(payload.generationConfig.temperature).toBeUndefined();
  });

  it('parses continuation lines into previous speaker turn', () => {
    const lines = parseDialogueScript('A: 一行目\n二行目もA\nB: 次はB', [
      { id: '1', label: 'A', voiceName: 'Kore', styleNote: '' },
      { id: '2', label: 'B', voiceName: 'Puck', styleNote: '' },
    ]);
    expect(lines).toEqual([
      { speaker: 'A', text: '一行目\n二行目もA' },
      { speaker: 'B', text: '次はB' },
    ]);
  });

  it('handles NaN/Infinity in clampSlider and missing fields in compileStyleInstruction', () => {
    expect(clampSlider(Number.NaN, -2, 2)).toBe(0);
    expect(clampSlider(Number.POSITIVE_INFINITY, -2, 2)).toBe(0);
    expect(clampSlider(Number.NaN, 1, 3)).toBe(1);
    expect(clampSlider(99, -2, 2)).toBe(2);

    const style = compileStyleInstruction({
      ...DEFAULT_CONTROLS,
      pace: Number.NaN,
      emotions: ['calm', 'unknown-emotion'],
    });
    expect(style).toContain('Pace: natural conversational pacing');
    expect(style).toContain('Mood: calm, reassuring, steady');
  });

  it('prevents false speaker switching on colons inside dialogue and handles empty speaker labels', () => {
    const speakers = [
      { id: 's1', label: 'ミナ', voiceName: 'Aoede', styleNote: '' },
      { id: 's2', label: 'ケンジ', voiceName: 'Puck', styleNote: '' },
    ];
    const lines = parseDialogueScript('ミナ: 時刻は12:30です\n注意: 確認してください\nケンジ: 了解！', speakers);
    expect(lines).toEqual([
      { speaker: 'ミナ', text: '時刻は12:30です\n注意: 確認してください' },
      { speaker: 'ケンジ', text: '了解！' },
    ]);

    const emptyLabelPayload = buildGeminiTtsPayload({
      model: 'gemini-3.8-flash-tts',
      mode: 'multi',
      voiceName: 'Kore',
      speakers: [
        { id: 's1', label: '  ', voiceName: ' Aoede ', styleNote: '' },
        { id: 's2', label: '', voiceName: ' Puck ', styleNote: '' },
      ],
      temperature: Number.NaN,
      useTemperature: true,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: 'こんにちは',
    });
    expect(emptyLabelPayload.generationConfig.temperature).toBeUndefined();
    expect(emptyLabelPayload.generationConfig.speechConfig).toEqual({
      multiSpeakerVoiceConfig: {
        speakerVoiceConfigs: [
          { speaker: 's1', voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Aoede' } } },
          { speaker: 's2', voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
        ],
      },
    });
    expect(emptyLabelPayload.contents[0].parts[0].speechMetadata?.speaker).toBe('s1');
  });

  it('uses flat voice field for custom Voice Design IDs (voice_...)', () => {
    const single = buildGeminiTtsPayload({
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'voice_custom_a',
      speakers: [],
      temperature: 0.5,
      useTemperature: true,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: 'テスト',
    });
    expect(single.generationConfig.speechConfig).toEqual({
      voiceConfig: { voice: 'voice_custom_a' },
    });

    const multi = buildGeminiTtsPayload({
      model: 'gemini-3.8-flash-tts',
      mode: 'multi',
      voiceName: 'voice_custom_a',
      speakers: [
        { id: 's1', label: '話者A', voiceName: 'voice_custom_a', styleNote: '' },
        { id: 's2', label: '話者B', voiceName: 'voice_custom_b', styleNote: '' },
      ],
      temperature: 0.75,
      useTemperature: true,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: '話者A: こんにちは\n話者B: やあ',
    });
    expect(multi.generationConfig.speechConfig).toEqual({
      multiSpeakerVoiceConfig: {
        speakerVoiceConfigs: [
          { speaker: '話者A', voiceConfig: { voice: 'voice_custom_a' } },
          { speaker: '話者B', voiceConfig: { voice: 'voice_custom_b' } },
        ],
      },
    });
  });

  it('matches Gemini 3.8/3.1 family case-insensitively and rejects traversal model IDs', async () => {
    expect(isGemini38Family('GEMINI-3.8-flash-tts')).toBe(true);
    expect(isGemini38Family('gemini-3.1-flash-tts-preview')).toBe(true);
    expect(isGemini38Family('gemini-2.5-flash-preview-tts')).toBe(false);

    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'dummy-key';
    try {
      await expect(
        generateGeminiTts({
          model: '../models',
          mode: 'single',
          voiceName: 'Kore',
          speakers: [],
          temperature: 0.5,
          useTemperature: true,
          controls: DEFAULT_CONTROLS,
          useManualStyleOverride: false,
          manualStyleOverride: '',
          script: 'テスト',
        })
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        generateGeminiTts({
          model: '..',
          mode: 'single',
          voiceName: 'Kore',
          speakers: [],
          temperature: 0.5,
          useTemperature: true,
          controls: DEFAULT_CONTROLS,
          useManualStyleOverride: false,
          manualStyleOverride: '',
          script: 'テスト',
        })
      ).rejects.toMatchObject({ status: 400 });
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }

    const arrayErr = parseGeminiErrorResponse(500, null, ['not-an-object']);
    expect(arrayErr.status).toBe(500);
    expect(arrayErr.retryable).toBe(true);

    const malformedDetailsErr = parseGeminiErrorResponse(429, null, {
      error: {
        message: 12345,
        status: 999,
        details: [
          null,
          'bad',
          {
            retryDelay: 500,
            violations: [null, { quotaId: 'RequestsPerDayPerProject' }],
          },
        ],
      },
    });
    expect(malformedDetailsErr.quotaKind).toBe('rpd');
    expect(malformedDetailsErr.retryable).toBe(false);
    expect(malformedDetailsErr.apiStatus).toBeUndefined();
    expect(malformedDetailsErr.message).toContain('HTTP 429');
  });

  it('rejects non-audio inlineData mimeType from generateGeminiTts', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    const prevFetch = globalThis.fetch;
    process.env.GEMINI_API_KEY = 'dummy-key';
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'text/plain',
                      data: Buffer.from('not-audio').toString('base64'),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    try {
      await expect(
        generateGeminiTts({
          model: 'gemini-3.8-flash-tts',
          mode: 'single',
          voiceName: 'Kore',
          speakers: [],
          temperature: 0.5,
          useTemperature: true,
          controls: DEFAULT_CONTROLS,
          useManualStyleOverride: false,
          manualStyleOverride: '',
          script: 'テスト',
        })
      ).rejects.toMatchObject({ status: 502, retryable: true });

      // Malformed parts array (null entries) returns 502 instead of TypeError
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [null] } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      await expect(
        generateGeminiTts({
          model: 'gemini-3.8-flash-tts',
          mode: 'single',
          voiceName: 'Kore',
          speakers: [],
          temperature: 0.5,
          useTemperature: true,
          controls: DEFAULT_CONTROLS,
          useManualStyleOverride: false,
          manualStyleOverride: '',
          script: 'テスト',
        })
      ).rejects.toMatchObject({ status: 502, retryable: true });

      // Picks valid audio part even if a non-audio inlineData part precedes it
      const validWav = wrapPcmAsWav(Buffer.alloc(4800, 1), 24000, 1, 16).buffer.toString('base64');
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { inlineData: { mimeType: 'text/plain', data: Buffer.from('skip').toString('base64') } },
                    { inlineData: { mimeType: 'audio/wav', data: validWav } },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      const picked = await generateGeminiTts({
        model: 'gemini-3.8-flash-tts',
        mode: 'single',
        voiceName: 'Kore',
        speakers: [],
        temperature: 0.5,
        useTemperature: true,
        controls: DEFAULT_CONTROLS,
        useManualStyleOverride: false,
        manualStyleOverride: '',
        script: 'テスト',
      });
      expect(picked.wav.durationSec).toBe(0.1);

      // createDesignedVoice ignores non-audio sample_audio mime_type while keeping the created voice
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            id: 'voice_safe_sample',
            display_name: 'SampleGuard',
            sample_audio: {
              mime_type: 'text/html',
              data: Buffer.from('<script>alert(1)</script>').toString('base64'),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      const designed = await createDesignedVoice({ displayName: 'SampleGuard', prompt: 'calm' });
      expect(designed.voice.id).toBe('voice_safe_sample');
      expect(designed.sampleAudioUrl).toBeUndefined();
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });

  it('propagates AbortError instead of swallowing it during response body parsing', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    const prevFetch = globalThis.fetch;
    process.env.GEMINI_API_KEY = 'dummy-key';
    const controller = new AbortController();
    globalThis.fetch = async (_input, init) =>
      new Response(
        new ReadableStream({
          start(streamController) {
            const abortStream = () => {
              const err = new Error('aborted during body read');
              err.name = 'AbortError';
              streamController.error(err);
            };
            if (init?.signal?.aborted) {
              abortStream();
            } else {
              init?.signal?.addEventListener('abort', abortStream, { once: true });
              queueMicrotask(() => controller.abort());
            }
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    try {
      await expect(
        generateGeminiTts(
          {
            model: 'gemini-3.8-flash-tts',
            mode: 'single',
            voiceName: 'Kore',
            speakers: [],
            temperature: 0.5,
            useTemperature: true,
            controls: DEFAULT_CONTROLS,
            useManualStyleOverride: false,
            manualStyleOverride: '',
            script: 'テスト',
          },
          { signal: controller.signal }
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });
});

describe('audio normalization', () => {
  it('wraps raw 24kHz PCM into a valid RIFF/WAVE header with accurate duration', () => {
    // 1 second of 24kHz 16-bit mono PCM = 48,000 bytes
    const pcm = Buffer.alloc(48000, 0);
    const wav = normalizeGeminiAudioToWav(pcm, 'audio/L16;codec=pcm;rate=24000');

    expect(wav.buffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.buffer.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.buffer.length).toBe(48044);
    expect(wav.sampleRate).toBe(24000);
    expect(wav.durationSec).toBe(1);
  });

  it('preserves already-wrapped WAV buffers without double headers', () => {
    const original = wrapPcmAsWav(Buffer.alloc(24000, 1), 24000, 1, 16).buffer;
    const normalized = normalizeGeminiAudioToWav(original, 'audio/wav');

    expect(normalized.buffer.length).toBe(original.length);
    expect(normalized.durationSec).toBe(0.5);
  });

  it('aligns odd-length raw 16-bit PCM buffers to even byte length', () => {
    const oddPcm = Buffer.alloc(4801, 0);
    const wav = normalizeGeminiAudioToWav(oddPcm, 'audio/L16;codec=pcm;rate=24000');

    expect(wav.buffer.length).toBe(44 + 4800);
    expect(wav.buffer.readUInt32LE(40)).toBe(4800);
    expect(wav.durationSec).toBe(0.1);
  });
});

describe('LocalStore', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('seeds starter presets and supports full CRUD + take audio persistence', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-studio-test-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);

    const starters = await store.listPresets();
    expect(starters.length).toBeGreaterThanOrEqual(5);

    const created = await store.createPreset({ name: '独自プリセット', voiceName: 'Zephyr' });
    expect(created.name).toBe('独自プリセット');

    const updated = await store.updatePreset(created.id, { favorite: true, temperature: 0.9 });
    expect(updated?.favorite).toBe(true);
    expect(updated?.temperature).toBe(0.9);

    const wav = wrapPcmAsWav(Buffer.alloc(4800), 24000, 1, 16).buffer;
    const take = await store.saveTake(
      {
        presetId: created.id,
        presetName: created.name,
        model: 'gemini-3.8-flash-tts',
        mode: 'single',
        voiceSummary: 'Zephyr',
        temperature: 0.9,
        script: 'テスト',
        compiledStyle: 'Calm',
        durationSec: 0.1,
        latencyMs: 500,
      },
      wav
    );

    const resolved = store.resolveAudioPath(path.basename(take.audioUrl));
    expect(resolved).not.toBeNull();
    expect(store.resolveAudioPath('../presets.json')).toBeNull();

    const deletedTake = await store.deleteTake(take.id);
    expect(deletedTake).toBe(true);

    const deletedPreset = await store.deletePreset(created.id);
    expect(deletedPreset).toBe(true);
  });

  it('serializes concurrent initialization and mutations without temp file leaks or lost updates', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-race-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);

    const [presetsInit, takesInit] = await Promise.all([store.listPresets(), store.listTakes()]);
    expect(presetsInit.length).toBeGreaterThanOrEqual(5);
    expect(takesInit).toEqual([]);

    const createdList = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.createPreset({ id: 'dup-id', name: `並列-${i}`, temperature: i * 0.5 })
      )
    );
    const afterCreates = await store.listPresets();
    expect(afterCreates).toHaveLength(presetsInit.length + 8);
    expect(new Set(createdList.map((p) => p.id)).size).toBe(8);

    const targetId = createdList[0].id;
    await Promise.all([
      store.updatePreset(targetId, { favorite: true, temperature: 99 }),
      store.updatePreset(targetId, { description: 'updated-desc', controls: { ...DEFAULT_CONTROLS, pace: 99 } }),
    ]);
    const updated = (await store.listPresets()).find((p) => p.id === targetId);
    expect(updated?.favorite).toBe(true);
    expect(updated?.temperature).toBe(2);
    expect(updated?.description).toBe('updated-desc');
    expect(updated?.controls.pace).toBe(2);

    // Strip unknown properties on update
    const withExtra = await store.updatePreset(targetId, {
      name: 'Clean',
      extraProp: 'should-not-persist',
    });
    expect(withExtra && 'extraProp' in withExtra).toBe(false);

    const dataFiles = await fs.readdir(path.join(tmp, 'data'));
    expect(dataFiles.filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('normalizes malformed legacy store files, sanitizes unsafe IDs/dates, and throws StoreValidationError', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-malformed-'));
    tempDirs.push(tmp);
    await fs.mkdir(path.join(tmp, 'data'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'data', 'presets.json'),
      JSON.stringify([
        null,
        'bad-entry',
        {
          id: '../unsafe',
          createdAt: 'not-a-date',
          updatedAt: 'also-invalid',
        },
      ]),
      'utf8'
    );
    await fs.writeFile(
      path.join(tmp, 'data', 'history.json'),
      JSON.stringify([null, { id: 'broken' }]),
      'utf8'
    );

    const store = new LocalStore(tmp);
    const presets = await store.listPresets();
    expect(presets).toHaveLength(1);
    expect(presets[0].id).toMatch(/^preset-/);
    expect(presets[0].name).toBe('保存済みプリセット');
    expect(typeof presets[0].sampleText).toBe('string');
    expect(Number.isNaN(Date.parse(presets[0].updatedAt))).toBe(false);
    expect(await store.listTakes()).toEqual([]);

    const unsafeCreated = await store.createPreset({ id: 'a/b', name: 'SafeId' });
    expect(unsafeCreated.id).toMatch(/^preset-/);
    expect(unsafeCreated.customTunings).toEqual([]);
    await expect(store.createPreset('not-an-object')).rejects.toBeInstanceOf(StoreValidationError);
    await expect(store.importPresets(['bad'])).rejects.toBeInstanceOf(StoreValidationError);
  });

  it('drops unsafe take URLs/invalid metrics and deduplicates preset and take IDs on load', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-sanitize-'));
    tempDirs.push(tmp);
    await fs.mkdir(path.join(tmp, 'data'), { recursive: true });
    const nowIso = '2026-01-01T00:00:00.000Z';
    await fs.writeFile(
      path.join(tmp, 'data', 'presets.json'),
      JSON.stringify([
        { id: 'dup-preset', name: 'First' },
        { id: 'dup-preset', name: 'Second' },
      ]),
      'utf8'
    );
    const validTake = {
      id: 'take-good-1',
      createdAt: nowIso,
      presetId: 'dup-preset',
      presetName: 'Test',
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceSummary: 'Kore',
      temperature: 0.5,
      script: 'hello',
      compiledStyle: 'natural',
      audioUrl: '/api/audio/take-good-1.wav',
      byteLength: 100,
      durationSec: 1.2,
      latencyMs: 50,
    };
    await fs.writeFile(
      path.join(tmp, 'data', 'history.json'),
      JSON.stringify([
        { ...validTake, id: 'take-xss', audioUrl: 'javascript:alert(1)' },
        { ...validTake, id: 'take-ext', audioUrl: 'https://evil.example/a.wav' },
        { ...validTake, id: 'take-neg', durationSec: -1 },
        { ...validTake, id: 'take-bad-date', createdAt: 'invalid-date' },
        { ...validTake, id: '../bad', audioUrl: '/api/audio/take-good-1.wav' },
        validTake,
        { ...validTake, script: 'duplicate-should-drop' },
      ]),
      'utf8'
    );

    const store = new LocalStore(tmp);
    const presets = await store.listPresets();
    expect(presets).toHaveLength(2);
    expect(new Set(presets.map((p) => p.id)).size).toBe(2);

    // Re-assigned duplicate ID is persisted so subsequent reload/update/delete use the same ID
    const reloaded = await store.listPresets();
    expect(reloaded.map((p) => p.id)).toEqual(presets.map((p) => p.id));
    const renamed = await store.updatePreset(presets[1].id, { name: 'Second Updated' });
    expect(renamed?.name).toBe('Second Updated');
    expect(await store.deletePreset(presets[1].id)).toBe(true);

    const takes = await store.listTakes();
    expect(takes).toHaveLength(1);
    expect(takes[0].id).toBe('take-good-1');
    expect(takes[0].script).toBe('hello');
    const reloadedTakes = await store.listTakes();
    expect(reloadedTakes).toHaveLength(1);
  });

  it('persists and sanitizes per-preset customTunings across create, update, and import', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-tunings-'));
    tempDirs.push(tmp);
    const store = new LocalStore(tmp);

    const created = await store.createPreset({
      name: 'チューニングテスト',
      customTunings: [
        null,
        {
          id: '../bad',
          name: '  バトル  ',
          controls: { pace: 9, pitchTone: -1, energy: 2, emotions: ['serious', 123] },
          temperature: 0.556,
          useTemperature: true,
        },
        {
          id: 'dup-id',
          name: '一回目',
          controls: { pace: 0 },
        },
        {
          id: 'dup-id',
          name: '二回目',
          controls: { pace: -1 },
        },
      ],
    });

    expect(created.customTunings).toHaveLength(3);
    expect(created.customTunings[0].id).toMatch(/^tuning-/);
    expect(created.customTunings[0].name).toBe('バトル');
    expect(created.customTunings[0].controls.pace).toBe(2);
    expect(created.customTunings[0].controls.emotions).toEqual(['serious']);
    expect(created.customTunings[0].temperature).toBe(0.56);
    expect(created.customTunings[1].id).toBe('dup-id');
    expect(created.customTunings[2].id).toMatch(/^tuning-/);

    const updated = await store.updatePreset(created.id, {
      customTunings: [
        ...created.customTunings,
        {
          id: 'whisper',
          name: 'ささやき',
          controls: { energy: -2, intimacy: -1, emotions: ['whisper'] },
          useManualStyleOverride: true,
          manualStyleOverride: 'Soft whisper',
        },
      ],
    });
    expect(updated?.customTunings).toHaveLength(4);
    expect(updated?.customTunings[3].manualStyleOverride).toBe('Soft whisper');

    // Unrelated update preserves existing customTunings
    const favUpdated = await store.updatePreset(created.id, { favorite: true });
    expect(favUpdated?.customTunings).toHaveLength(4);

    // Reload from disk verifies persistence
    const reloaded = (await store.listPresets()).find((p) => p.id === created.id);
    expect(reloaded?.customTunings).toHaveLength(4);
  });

  it('recovers from corrupted JSON files, sanitizes malformed take fingerprints, and cleans orphaned tmp files', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-corrupt-'));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, 'data');
    await fs.mkdir(path.join(dataDir, 'audio'), { recursive: true });

    // Seed corrupted presets.json, history.json with broken fingerprint, and an orphaned .tmp file
    await fs.writeFile(path.join(dataDir, 'presets.json'), '{broken json', 'utf8');
    await fs.writeFile(
      path.join(dataDir, 'history.json'),
      JSON.stringify([
        {
          id: 'take-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          presetId: 'p1',
          presetName: 'Test',
          model: 'gemini-3.8-flash-tts',
          mode: 'single',
          voiceSummary: 'Kore',
          temperature: 0.5,
          script: 'hello',
          compiledStyle: 'natural',
          audioUrl: '/api/audio/take-1.wav',
          byteLength: 100,
          durationSec: 1,
          latencyMs: 50,
          fingerprint: { version: 1, bandEnergies: 'not-an-array' },
        },
      ]),
      'utf8'
    );
    await fs.writeFile(path.join(dataDir, 'history.json.2cbba8e1.tmp'), 'stale', 'utf8');

    const store = new LocalStore(tmp);
    const presets = await store.listPresets();
    expect(presets.length).toBeGreaterThanOrEqual(5);

    const takes = await store.listTakes();
    expect(takes).toHaveLength(1);
    expect(takes[0].fingerprint).toBeNull();

    const files = await fs.readdir(dataDir);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
    expect(files.some((f) => f.startsWith('presets.json.corrupt.'))).toBe(true);

    // Corrupted history.json also recovers cleanly
    await fs.writeFile(path.join(dataDir, 'history.json'), 'not valid json', 'utf8');
    expect(await store.listTakes()).toEqual([]);
    await store.flush();
  });

  it('re-seeds missing data files at runtime without restarting the store', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-enoent-'));
    tempDirs.push(tmp);

    const store = new LocalStore(tmp);
    expect((await store.listPresets()).length).toBeGreaterThanOrEqual(5);
    expect(await store.listTakes()).toEqual([]);

    // Files disappear after successful boot (external cleanup/AV, or a failed
    // corruption-recovery rename). The same store instance must self-heal.
    await fs.rm(path.join(tmp, 'data', 'presets.json'), { force: true });
    await fs.rm(path.join(tmp, 'data', 'history.json'), { force: true });

    const reseededPresets = await store.listPresets();
    expect(reseededPresets.length).toBeGreaterThanOrEqual(5);
    expect(await store.listTakes()).toEqual([]);

    await fs.access(path.join(tmp, 'data', 'presets.json'));
    await fs.access(path.join(tmp, 'data', 'history.json'));
    await store.flush();
  });

  it('surfaces Gemini API errors from listCustomVoices and reports seedApplied=false on seed fallback', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    const prevFetch = globalThis.fetch;
    process.env.GEMINI_API_KEY = 'dummy-key';
    try {
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: { message: 'API key invalid' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      await expect(listCustomVoices()).rejects.toMatchObject({ status: 401 });

      // Filters malformed entries without crashing
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            voices: [
              null,
              { id: 123, type: 'prompted' },
              { id: 'voice_ok', display_name: '有効ボイス', type: 'prompted' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      const voices = await listCustomVoices();
      expect(voices).toHaveLength(1);
      expect(voices[0].id).toBe('voice_ok');

      let callNum = 0;
      const wavBytes = wrapPcmAsWav(Buffer.alloc(4800, 1), 24000, 1, 16).buffer.toString('base64');
      globalThis.fetch = async () => {
        callNum += 1;
        if (callNum === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'Unknown name "seed" in generationConfig' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wavBytes } }] } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await generateGeminiTts({
        model: 'gemini-3.8-flash-seed-fallback-test',
        mode: 'single',
        voiceName: 'Kore',
        speakers: [],
        temperature: 0.3,
        useTemperature: true,
        controls: DEFAULT_CONTROLS,
        useManualStyleOverride: false,
        manualStyleOverride: '',
        script: 'テスト',
        stability: {
          enabled: true,
          seed: 42,
          candidates: 1,
          temperatureCap: 0.3,
          loudnessNormalize: false,
          driftGuard: false,
          maxDrift: 0.35,
          anchorFingerprint: null,
        },
      });
      expect(callNum).toBe(2);
      expect(res.seedApplied).toBe(false);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });

  it('surfaces promptFeedback safety blocks as non-retryable 400 errors', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    const prevFetch = globalThis.fetch;
    process.env.GEMINI_API_KEY = 'dummy-key';
    try {
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });

      await expect(
        generateGeminiTts({
          model: 'gemini-3.8-flash-tts',
          mode: 'single',
          voiceName: 'Kore',
          speakers: [],
          temperature: 0.3,
          useTemperature: true,
          controls: DEFAULT_CONTROLS,
          useManualStyleOverride: false,
          manualStyleOverride: '',
          script: 'ブロックされる可能性のあるテキスト',
          stability: {
            enabled: true,
            seed: 42,
            candidates: 1,
            temperatureCap: 0.3,
            loudnessNormalize: false,
            driftGuard: false,
            maxDrift: 0.35,
            anchorFingerprint: null,
          },
        })
      ).rejects.toMatchObject({ retryable: false, status: 400 });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });
});
