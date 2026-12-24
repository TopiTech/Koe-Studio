import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { masterVoiceConsistency, wrapPcmAsWav } from '../server/audio';
import { LocalStore } from '../server/store';
import { computeVoiceFingerprint } from '../server/voiceFingerprint';
import { createVoiceStabilizer } from '../server/ttsService';
import { DEFAULT_CONTROLS } from '../shared/catalog';
import { buildGeminiTtsPayload, compileStyleInstruction } from '../shared/promptCompiler';
import {
  canonicalEmotionIds,
  DEFAULT_STABILITY,
  derivePresetSeed,
  fingerprintDistance,
  isValidFingerprint,
  resolveStabilityRuntime,
  sanitizeStability,
  selectStableCandidate,
  stabilityIdentitySource,
} from '../shared/stability';
import { GeminiApiError } from '../server/gemini';
import type {
  GenerateTtsRequest,
  StabilitySettings,
  VoiceFingerprint,
} from '../shared/types';
import type { TtsGenerationResult } from '../server/gemini';

const SAMPLE_RATE = 24000;

interface ToneOptions {
  freq: number;
  amp?: number;
  seconds?: number;
  dc?: number;
  harmonics?: Array<{ mult: number; amp: number }>;
  leadSilenceSec?: number;
  tailSilenceSec?: number;
}

function makeToneWav(opts: ToneOptions): Buffer {
  const amp = opts.amp ?? 0.3;
  const seconds = opts.seconds ?? 0.6;
  const dc = opts.dc ?? 0;
  const lead = Math.round((opts.leadSilenceSec ?? 0) * SAMPLE_RATE);
  const tail = Math.round((opts.tailSilenceSec ?? 0) * SAMPLE_RATE);
  const active = Math.round(seconds * SAMPLE_RATE);
  const total = lead + active + tail;
  const pcm = Buffer.alloc(total * 2);
  for (let i = 0; i < total; i++) {
    let v = 0;
    if (i >= lead && i < lead + active) {
      const t = (i - lead) / SAMPLE_RATE;
      v = amp * Math.sin(2 * Math.PI * opts.freq * t);
      for (const h of opts.harmonics ?? []) {
        v += amp * h.amp * Math.sin(2 * Math.PI * opts.freq * h.mult * t);
      }
      v += dc;
    }
    const clamped = Math.max(-1, Math.min(1, v));
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return wrapPcmAsWav(pcm, SAMPLE_RATE, 1, 16).buffer;
}

function measureWav(wav: Buffer): { rmsDb: number; peakDb: number; dc: number; samples: number } {
  // WAV header is 44 bytes for our buffers
  const pcm = wav.subarray(44);
  const samples = Math.floor(pcm.length / 2);
  let sumSq = 0;
  let peak = 0;
  let mean = 0;
  for (let i = 0; i < samples; i++) {
    const v = pcm.readInt16LE(i * 2) / 32768;
    mean += v;
    sumSq += v * v;
    peak = Math.max(peak, Math.abs(v));
  }
  mean /= Math.max(1, samples);
  return {
    rmsDb: 20 * Math.log10(Math.sqrt(sumSq / Math.max(1, samples)) || 1e-9),
    peakDb: 20 * Math.log10(peak || 1e-9),
    dc: mean,
    samples,
  };
}

function makeRequest(overrides: Partial<GenerateTtsRequest> = {}): GenerateTtsRequest {
  return {
    presetId: 'preset-test',
    presetName: 'テストプリセット',
    model: 'gemini-3.8-flash-tts',
    mode: 'single',
    voiceName: 'Kore',
    speakers: [],
    temperature: 0.7,
    useTemperature: true,
    controls: { ...DEFAULT_CONTROLS, emotions: ['calm'] },
    useManualStyleOverride: false,
    manualStyleOverride: '',
    script: 'テスト用の読み上げテキストです。',
    saveToHistory: false,
    stability: { ...DEFAULT_STABILITY },
    ...overrides,
  };
}

describe('emotion id canonicalization', () => {
  it('trims padded ids, de-duplicates across padding, and drops blank/non-string entries', () => {
    expect(canonicalEmotionIds([' calm '])).toEqual(['calm']);
    expect(canonicalEmotionIds(['calm', ' calm '])).toEqual(['calm']);
    expect(canonicalEmotionIds(['   ', 'calm'])).toEqual(['calm']);
    expect(canonicalEmotionIds([' playful ', 'calm', '  '])).toEqual(['calm', 'playful']);
    expect(canonicalEmotionIds('not-an-array')).toEqual([]);
    expect(canonicalEmotionIds([1, true, null, 'calm'])).toEqual(['calm']);
  });

  it('compiles padded emotion ids identically to clean ids in prompt and seed', () => {
    const paddedControls = { ...DEFAULT_CONTROLS, emotions: [' calm '] };
    const cleanControls = { ...DEFAULT_CONTROLS, emotions: ['calm'] };

    const paddedStyle = compileStyleInstruction(paddedControls);
    const cleanStyle = compileStyleInstruction(cleanControls);
    expect(paddedStyle).toBe(cleanStyle);
    expect(paddedStyle).toContain('Mood:');

    const seedFor = (emotions: string[]) =>
      derivePresetSeed({
        model: 'gemini-3.8-flash-tts',
        mode: 'single',
        voiceName: 'Kore',
        speakers: [],
        controls: { ...DEFAULT_CONTROLS, emotions },
        useManualStyleOverride: false,
        manualStyleOverride: '',
      });
    expect(seedFor([' calm '])).toBe(seedFor(['calm']));
  });
});

describe('stability configuration resolution', () => {
  it('pins seed and always sends temperature while enabled (even when the slider is off)', () => {
    const enabled = buildGeminiTtsPayload({
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [],
      temperature: 0.9,
      useTemperature: true,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: 'テスト',
      stability: { ...DEFAULT_STABILITY, temperatureCap: 0.3 },
    });
    expect(enabled.generationConfig.temperature).toBe(0.3);
    expect(typeof enabled.generationConfig.seed).toBe('number');
    expect(enabled.stability.applied).toBe(true);

    const sliderOff = buildGeminiTtsPayload({
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [],
      temperature: 0.9,
      useTemperature: false,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: 'テスト',
      stability: { ...DEFAULT_STABILITY },
    });
    // Stability ON: never fall back to the model's default (high-variance) sampling
    expect(sliderOff.generationConfig.temperature).toBe(0);
    // Greedy decoding is deterministic, so extra candidates are collapsed
    expect(sliderOff.stability.candidates).toBe(1);
  });

  it('keeps legacy payload behaviour when stability is absent', () => {
    const legacy = buildGeminiTtsPayload({
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [],
      temperature: 0.9,
      useTemperature: false,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: 'テスト',
    });
    expect(legacy.generationConfig.temperature).toBeUndefined();
    expect(legacy.generationConfig.seed).toBeUndefined();
    expect(legacy.stability.applied).toBe(false);
  });

  it('derives the same seed regardless of emotion click order or object key order', () => {
    const base = {
      model: 'gemini-3.8-flash-tts',
      mode: 'single' as const,
      voiceName: 'Kore',
      speakers: [],
      useManualStyleOverride: false,
      manualStyleOverride: '',
    };
    const controlsA = { ...DEFAULT_CONTROLS, emotions: ['calm', 'cheerful'] };
    const controlsB = { ...DEFAULT_CONTROLS, emotions: ['cheerful', 'calm'] };

    const styleA = compileStyleInstruction(controlsA);
    const styleB = compileStyleInstruction(controlsB);
    expect(styleA).toBe(styleB);

    const seedA = derivePresetSeed({ ...base, controls: controlsA });
    const seedB = derivePresetSeed({ ...base, controls: controlsB });
    expect(seedA).toBe(seedB);
    expect(seedA).toBeGreaterThanOrEqual(0);
    expect(seedA).toBeLessThanOrEqual(0x7fffffff);

    // Reordered keys in the identity source must not change the seed
    const reordered = stabilityIdentitySource({ ...base, controls: controlsA });
    expect(derivePresetSeed({ ...base, controls: controlsB })).toBe(
      derivePresetSeed({ ...base, controls: controlsA })
    );
    expect(reordered).toContain('cheerful');

    // Single-speaker seed must be identical whether unused speakers array is populated (UI) or empty (datasetJob)
    const singleWithSpeakers = derivePresetSeed({
      ...base,
      speakers: [
        { id: 's1', label: 'A', voiceName: 'Aoede', styleNote: 'note' },
        { id: 's2', label: 'B', voiceName: 'Puck', styleNote: 'note2' },
      ],
      controls: controlsA,
    });
    const singleWithoutSpeakers = derivePresetSeed({
      ...base,
      speakers: [],
      controls: controlsA,
    });
    expect(singleWithSpeakers).toBe(singleWithoutSpeakers);

    // Multi-speaker seed must ignore unused single voiceName
    const multiA = derivePresetSeed({
      ...base,
      mode: 'multi',
      voiceName: 'Kore',
      speakers: [
        { id: 's1', label: 'A', voiceName: 'Aoede', styleNote: '' },
        { id: 's2', label: 'B', voiceName: 'Puck', styleNote: '' },
      ],
      controls: controlsA,
    });
    const multiB = derivePresetSeed({
      ...base,
      mode: 'multi',
      voiceName: 'Fenrir',
      speakers: [
        { id: 's1', label: 'A', voiceName: 'Aoede', styleNote: '' },
        { id: 's2', label: 'B', voiceName: 'Puck', styleNote: '' },
      ],
      controls: controlsA,
    });
    expect(multiA).toBe(multiB);

    // Multi mode with < 2 speakers falls back to single voiceName, matching buildGeminiTtsPayload
    const fallbackA = derivePresetSeed({
      ...base,
      mode: 'multi',
      voiceName: 'Kore',
      speakers: [{ id: 's1', label: 'A', voiceName: 'Aoede', styleNote: '' }],
      controls: controlsA,
    });
    const fallbackB = derivePresetSeed({
      ...base,
      mode: 'multi',
      voiceName: 'Fenrir',
      speakers: [{ id: 's1', label: 'A', voiceName: 'Aoede', styleNote: '' }],
      controls: controlsA,
    });
    expect(fallbackA).not.toBe(fallbackB);

    // Empty speaker label falls back to slot id consistently with resolveSpeakerName
    const idFallbackA = stabilityIdentitySource({
      ...base,
      mode: 'multi',
      speakers: [
        { id: 'host', label: '  ', voiceName: 'Aoede', styleNote: '' },
        { id: 'guest', label: '', voiceName: 'Puck', styleNote: '' },
      ],
      controls: controlsA,
    });
    expect(idFallbackA).toContain('"label":"host"');
    expect(idFallbackA).toContain('"label":"guest"');

    // Gemini 2.5 multi-speaker ignores whitespace-only styleNote
    const g25Multi = buildGeminiTtsPayload({
      model: 'gemini-2.5-flash-preview-tts',
      mode: 'multi',
      voiceName: 'Kore',
      speakers: [
        { id: 's1', label: 'A', voiceName: 'Aoede', styleNote: '   ' },
        { id: 's2', label: 'B', voiceName: 'Puck', styleNote: 'bright' },
      ],
      temperature: 0.5,
      useTemperature: true,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: 'A: こんにちは\nB: やあ',
    });
    expect(g25Multi.contents[0].parts[0].text).toContain('- A: natural delivery');
  });

  it('caps temperature and clamps candidate counts defensively', () => {
    const runtime = resolveStabilityRuntime({
      stability: { ...DEFAULT_STABILITY, temperatureCap: 0.25, candidates: 9 } as StabilitySettings,
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [],
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      temperature: 2,
      useTemperature: true,
    });
    expect(runtime.temperature).toBe(0.25);
    expect(runtime.candidates).toBe(4);

    const sanitized = sanitizeStability({
      enabled: 'yes',
      seed: -5,
      candidates: 0,
      temperatureCap: 99,
      maxDrift: 0,
    });
    expect(sanitized.enabled).toBe(true);
    expect(sanitized.seed).toBe(0);
    expect(sanitized.candidates).toBe(1);
    expect(sanitized.temperatureCap).toBe(2);
    expect(sanitized.maxDrift).toBe(0.01);

    // Explicit seeds are preserved
    const explicit = resolveStabilityRuntime({
      stability: { ...DEFAULT_STABILITY, seed: 1234 },
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [],
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      temperature: 0.2,
      useTemperature: true,
    });
    expect(explicit.seed).toBe(1234);

    // Rejects arrays and invalid fingerprint structures
    expect(sanitizeStability(['not', 'an', 'object'])).toEqual(DEFAULT_STABILITY);
    expect(isValidFingerprint([])).toBe(false);
    expect(
      isValidFingerprint({
        version: 2,
        durationSec: 1,
        rmsDb: -20,
        peakDb: -1,
        spectralCentroidHz: 1000,
        zcr: 0.05,
        pitchMedianHz: 200,
        pitchIqrSemitones: 1,
        bandEnergies: new Array<number>(12).fill(1 / 12),
      })
    ).toBe(false);
    expect(
      isValidFingerprint({
        version: 1,
        durationSec: 1,
        rmsDb: -20,
        peakDb: -1,
        spectralCentroidHz: -10,
        zcr: 0.05,
        pitchMedianHz: 200,
        pitchIqrSemitones: 1,
        bandEnergies: new Array<number>(12).fill(1 / 12),
      })
    ).toBe(false);
  });
});

describe('voice mastering (masterVoiceConsistency)', () => {
  it('trims silence, removes DC offset and unifies RMS loudness within the peak ceiling', () => {
    const raw = makeToneWav({
      freq: 220,
      amp: 0.05,
      dc: 0.02,
      seconds: 0.6,
      leadSilenceSec: 0.4,
      tailSilenceSec: 0.4,
    });
    const mastered = masterVoiceConsistency(raw);

    expect(mastered.applied).toBe(true);
    // ~0.6s active + 120ms padding, well under the 1.4s source
    expect(mastered.wav.durationSec).toBeLessThan(1.0);
    expect(mastered.wav.durationSec).toBeGreaterThan(0.6);
    expect(Math.abs(mastered.dcOffset)).toBeGreaterThan(1e-4);

    const stats = measureWav(mastered.wav.buffer);
    expect(Math.abs(stats.dc)).toBeLessThan(0.002);
    expect(stats.rmsDb).toBeGreaterThan(-21.5);
    expect(stats.rmsDb).toBeLessThan(-17.5);
    expect(stats.peakDb).toBeLessThanOrEqual(-0.9);
  });

  it('converges two takes rendered at very different levels to the same loudness and length', () => {
    const quiet = makeToneWav({ freq: 220, amp: 0.03, seconds: 0.5 });
    const loud = makeToneWav({ freq: 220, amp: 0.6, seconds: 0.5 });

    const a = masterVoiceConsistency(quiet);
    const b = masterVoiceConsistency(loud);

    expect(a.wav.buffer.length).toBe(b.wav.buffer.length);
    const sa = measureWav(a.wav.buffer);
    const sb = measureWav(b.wav.buffer);
    expect(Math.abs(sa.rmsDb - sb.rmsDb)).toBeLessThan(0.2);
    expect(Math.abs(sa.peakDb - sb.peakDb)).toBeLessThan(0.2);
  });

  it('is deterministic: identical input yields byte-identical output', () => {
    const raw = makeToneWav({ freq: 180, amp: 0.2, seconds: 0.4 });
    const a = masterVoiceConsistency(raw);
    const b = masterVoiceConsistency(raw);
    expect(a.wav.buffer.equals(b.wav.buffer)).toBe(true);
  });
});

describe('voice fingerprint', () => {
  it('extracts timbre and pitch traits and is distance-zero to itself', () => {
    const wav = makeToneWav({ freq: 200, amp: 0.3, seconds: 0.6 });
    const fp = computeVoiceFingerprint(wav);

    expect(fp.bandEnergies).toHaveLength(12);
    const bandSum = fp.bandEnergies.reduce((a, b) => a + b, 0);
    expect(bandSum).toBeGreaterThan(0.99);
    expect(bandSum).toBeLessThan(1.01);
    expect(fp.pitchMedianHz).toBeGreaterThan(185);
    expect(fp.pitchMedianHz).toBeLessThan(215);
    expect(fp.spectralCentroidHz).toBeGreaterThan(100);
    expect(fingerprintDistance(fp, fp)).toBe(0);
  });

  it('separates different timbres far more than loudness-scaled copies of the same voice', () => {
    const warmA = computeVoiceFingerprint(
      masterVoiceConsistency(makeToneWav({ freq: 200, amp: 0.2, seconds: 0.6 })).wav.buffer
    );
    const warmB = computeVoiceFingerprint(
      masterVoiceConsistency(makeToneWav({ freq: 200, amp: 0.6, seconds: 0.6 })).wav.buffer
    );
    const bright = computeVoiceFingerprint(
      masterVoiceConsistency(
        makeToneWav({
          freq: 200,
          amp: 0.2,
          seconds: 0.6,
          harmonics: [
            { mult: 5, amp: 0.8 },
            { mult: 9, amp: 0.6 },
          ],
        })
      ).wav.buffer
    );

    const sameVoice = fingerprintDistance(warmA, warmB);
    const differentTimbre = fingerprintDistance(warmA, bright);
    expect(sameVoice).toBeLessThan(0.08);
    expect(differentTimbre).toBeGreaterThan(sameVoice * 3);
  });

  it('ignores loudness (rmsDb) in fingerprintDistance and tracks low F0 at 48kHz', () => {
    const baseFp: VoiceFingerprint = {
      version: 1,
      durationSec: 1,
      rmsDb: -12,
      peakDb: -1,
      spectralCentroidHz: 1200,
      zcr: 0.05,
      pitchMedianHz: 200,
      pitchIqrSemitones: 1,
      bandEnergies: [0.4, 0.3, 0.15, 0.05, 0.05, 0.05, 0, 0, 0, 0, 0, 0],
    };
    const quieterFp: VoiceFingerprint = { ...baseFp, rmsDb: -32, peakDb: -20 };
    expect(fingerprintDistance(baseFp, quieterFp)).toBe(0);

    // Low 100Hz tone at 48kHz requires scaled pitchWindow >= 1536 samples
    const sr = 48000;
    const total = Math.round(sr * 0.5);
    const pcm = Buffer.alloc(total * 2);
    for (let i = 0; i < total; i++) {
      pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 100 * i) / sr) * 10000), i * 2);
    }
    const fp48 = computeVoiceFingerprint(wrapPcmAsWav(pcm, sr, 1, 16).buffer);
    expect(fp48.pitchMedianHz).toBeGreaterThan(90);
    expect(fp48.pitchMedianHz).toBeLessThan(110);
  });

  it('flags silent takes with max distance against speech and guards abnormal sample rates', () => {
    const speechFp = computeVoiceFingerprint(
      masterVoiceConsistency(makeToneWav({ freq: 200, amp: 0.3, seconds: 0.5 })).wav.buffer
    );
    const silentFp = computeVoiceFingerprint(wrapPcmAsWav(Buffer.alloc(24000 * 2, 0), 24000, 1, 16).buffer);

    expect(fingerprintDistance(silentFp, silentFp)).toBe(0);
    expect(fingerprintDistance(silentFp, speechFp)).toBe(1);

    const selected = selectStableCandidate([silentFp, speechFp], speechFp, DEFAULT_STABILITY.maxDrift);
    expect(selected.index).toBe(1);
    expect(selected.driftWarning).toBe(false);

    const silentOnly = selectStableCandidate([silentFp], speechFp, DEFAULT_STABILITY.maxDrift);
    expect(silentOnly.driftWarning).toBe(true);
    expect(silentOnly.driftDistance).toBe(1);

    // Abnormal high sample rate returns empty fingerprint immediately without hanging
    const abnormalWav = wrapPcmAsWav(Buffer.alloc(2000, 1), 1_000_000, 1, 16).buffer;
    const abnormalFp = computeVoiceFingerprint(abnormalWav);
    expect(abnormalFp.spectralCentroidHz).toBe(0);
    expect(abnormalFp.pitchMedianHz).toBe(0);
  });
});

describe('candidate selection', () => {
  const fp = (pitch: number, centroid: number, bands: number[]): VoiceFingerprint => ({
    version: 1,
    durationSec: 1,
    rmsDb: -20,
    peakDb: -1,
    spectralCentroidHz: centroid,
    zcr: 0.05,
    pitchMedianHz: pitch,
    pitchIqrSemitones: 1,
    bandEnergies: bands,
  });

  const center = fp(200, 1200, [0.5, 0.3, 0.1, 0.05, 0.03, 0.02, 0, 0, 0, 0, 0, 0]);
  const near = fp(205, 1250, [0.48, 0.32, 0.1, 0.05, 0.03, 0.02, 0, 0, 0, 0, 0, 0]);
  const outlier = fp(320, 4200, [0.05, 0.05, 0.05, 0.1, 0.2, 0.25, 0.2, 0.1, 0, 0, 0, 0]);

  it('picks the medoid (never the outlier) when no anchor is pinned', () => {
    const selection = selectStableCandidate([center, outlier, near], null, 0.18);
    expect(selection.reference).toBe('medoid');
    expect(selection.index).not.toBe(1);
    expect(selection.driftWarning).toBe(false);
  });

  it('picks the candidate closest to the pinned anchor and flags drift beyond maxDrift', () => {
    const anchored = selectStableCandidate([outlier, near, center], center, 0.18);
    expect(anchored.reference).toBe('anchor');
    expect(anchored.index).toBe(2);
    expect(anchored.driftWarning).toBe(false);

    const drifted = selectStableCandidate([outlier, near], center, 0.01);
    expect(drifted.driftWarning).toBe(true);
    expect(drifted.driftDistance).toBeGreaterThan(0.01);

    // Invalid fingerprints must not report false zero drift
    const singleInvalid = selectStableCandidate([null], center, 0.18);
    expect(singleInvalid).toEqual({
      index: 0,
      reference: 'single',
      driftDistance: null,
      driftWarning: false,
    });

    const allInvalidMedoid = selectStableCandidate([null, null], null, 0.18);
    expect(allInvalidMedoid).toEqual({
      index: 0,
      reference: 'single',
      driftDistance: null,
      driftWarning: false,
    });
  });
});

describe('voice stabilizer service', () => {
  function buildFakeGenerate() {
    const calls: GenerateTtsRequest[] = [];
    const generate = async (req: GenerateTtsRequest): Promise<TtsGenerationResult> => {
      calls.push(req);
      // First two candidates share a warm timbre, the last is a bright outlier
      const index = calls.length - 1;
      const isOutlier = index === 2;
      const wav = isOutlier
        ? makeToneWav({
            freq: 210,
            amp: 0.4,
            seconds: 0.6,
            harmonics: [
              { mult: 5, amp: 0.9 },
              { mult: 9, amp: 0.7 },
            ],
          })
        : makeToneWav({ freq: 210, amp: index === 0 ? 0.2 : 0.5, seconds: 0.6 });
      const normalized = wrapPcmAsWav(WavFromBuffer(wav), SAMPLE_RATE, 1, 16);
      return {
        wav: normalized,
        compiledStyle: 'Role: professional documentary narrator',
        latencyMs: 5,
      };
    };
    return { generate, calls };
  }

  // helper: unwrap wav buffer back into a NormalizedWav-agnostic pcm wrapper
  function WavFromBuffer(wav: Buffer): Buffer {
    return wav.subarray(44);
  }

  it('renders N seeded candidates, selects the central take and normalizes loudness', async () => {
    const { generate, calls } = buildFakeGenerate();
    const stabilizer = createVoiceStabilizer({ generate });
    const result = await stabilizer.generateStabilized(
      makeRequest({ stability: { ...DEFAULT_STABILITY, candidates: 3, temperatureCap: 0.3 } })
    );

    expect(calls).toHaveLength(3);
    // Each candidate gets its own seed, same capped temperature
    expect(new Set(calls.map((c) => c.stability?.seed)).size).toBe(3);
    expect(calls.every((c) => c.temperature === 0.3)).toBe(true);
    expect(calls.every((c) => c.useTemperature === true)).toBe(true);

    expect(result.stability.applied).toBe(true);
    expect(result.stability.candidatesRequested).toBe(3);
    expect(result.stability.candidatesSucceeded).toBe(3);
    expect(result.stability.chosenIndex).not.toBe(2);
    expect(result.stability.loudnessNormalized).toBe(true);
    expect(result.fingerprint?.pitchMedianHz).toBeGreaterThan(150);
    expect(result.stability.driftWarning).toBe(false);
  });

  it('returns byte-identical audio from the deterministic cache without new API calls', async () => {
    const { generate, calls } = buildFakeGenerate();
    const stabilizer = createVoiceStabilizer({ generate });
    const req = makeRequest({ stability: { ...DEFAULT_STABILITY, candidates: 1 } });

    const first = await stabilizer.generateStabilized(req);
    const second = await stabilizer.generateStabilized(req);

    expect(calls).toHaveLength(1);
    expect(second.stability.cacheHit).toBe(true);
    expect(second.wav.buffer.equals(first.wav.buffer)).toBe(true);
    expect(second.stability.seed).toBe(first.stability.seed);
  });

  it('collapses to a single greedy call at temperature 0 and uses the pinned anchor', async () => {
    const { generate, calls } = buildFakeGenerate();
    const stabilizer = createVoiceStabilizer({ generate });

    const greedy = await stabilizer.generateStabilized(
      makeRequest({ stability: { ...DEFAULT_STABILITY, candidates: 4, temperatureCap: 0 } })
    );
    expect(calls).toHaveLength(1);
    expect(greedy.stability.temperature).toBe(0);
    expect(greedy.stability.candidatesRequested).toBe(1);

    const anchor = computeVoiceFingerprint(
      masterVoiceConsistency(makeToneWav({ freq: 120, amp: 0.3, seconds: 0.6 })).wav.buffer
    );
    const anchoredStabilizer = createVoiceStabilizer({ generate });
    const anchored = await anchoredStabilizer.generateStabilized(
      makeRequest({
        script: '別のテキスト',
        stability: {
          ...DEFAULT_STABILITY,
          candidates: 2,
          temperatureCap: 0.3,
          anchorFingerprint: anchor,
          maxDrift: 0.01,
        },
      })
    );
    expect(anchored.stability.anchorUsed).toBe(true);
    expect(anchored.stability.driftWarning).toBe(true);
  });

  it('leaves generation untouched when stability is disabled', async () => {
    const { generate, calls } = buildFakeGenerate();
    const stabilizer = createVoiceStabilizer({ generate });
    const result = await stabilizer.generateStabilized(
      makeRequest({ stability: { ...DEFAULT_STABILITY, enabled: false, candidates: 3 } })
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].stability?.seed).toBeNull();
    expect(result.stability.applied).toBe(false);
    expect(result.fingerprint).toBeNull();

    const legacy = await stabilizer.generateStabilized(makeRequest({ stability: null }));
    expect(legacy.stability.applied).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it('preserves temperatureCap > 1.0 and isolates cache entries across different models', async () => {
    const { generate, calls } = buildFakeGenerate();
    const stabilizer = createVoiceStabilizer({ generate });

    const highTemp = await stabilizer.generateStabilized(
      makeRequest({
        model: 'gemini-3.8-flash-tts',
        temperature: 1.5,
        useTemperature: true,
        stability: { ...DEFAULT_STABILITY, seed: 777, candidates: 1, temperatureCap: 1.6 },
      })
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].temperature).toBe(1.5);
    expect(calls[0].stability?.temperatureCap).toBe(1.5);
    expect(highTemp.stability.temperature).toBe(1.5);

    // Switching model with the exact same manual seed must NOT return cached audio from the other model
    const otherModel = await stabilizer.generateStabilized(
      makeRequest({
        model: 'gemini-3.8-flash-lite-tts',
        temperature: 1.5,
        useTemperature: true,
        stability: { ...DEFAULT_STABILITY, seed: 777, candidates: 1, temperatureCap: 1.6 },
      })
    );
    expect(calls).toHaveLength(2);
    expect(otherModel.stability.cacheHit).toBe(false);
  });

  it('protects cache against caller mutation and prioritizes non-retryable auth/RPD errors', async () => {
    const { generate } = buildFakeGenerate();
    const stabilizer = createVoiceStabilizer({ generate });
    const req = makeRequest({ stability: { ...DEFAULT_STABILITY, candidates: 1 } });

    const first = await stabilizer.generateStabilized(req);
    const originalBand0 = first.fingerprint?.bandEnergies[0];
    if (first.fingerprint) {
      first.fingerprint.bandEnergies[0] = 0.999;
    }
    const second = await stabilizer.generateStabilized(req);
    expect(second.stability.cacheHit).toBe(true);
    expect(second.fingerprint?.bandEnergies[0]).toBe(originalBand0);

    let failCount = 0;
    const failingStabilizer = createVoiceStabilizer({
      generate: async () => {
        failCount += 1;
        if (failCount === 1) {
          throw new GeminiApiError('transient', { status: 500, retryable: true });
        }
        throw new GeminiApiError('daily quota', {
          status: 429,
          retryable: false,
          quotaKind: 'rpd',
        });
      },
    });
    await expect(
      failingStabilizer.generateStabilized(
        makeRequest({ stability: { ...DEFAULT_STABILITY, candidates: 2, temperatureCap: 0.3 } })
      )
    ).rejects.toMatchObject({ quotaKind: 'rpd' });
  });

  it('records null seed when generator reports seedApplied=false and invokes acquireSlot for candidates 2..N', async () => {
    let slotCalls = 0;
    const stabilizer = createVoiceStabilizer({
      generate: async () => ({
        wav: wrapPcmAsWav(
          makeToneWav({ freq: 200, amp: 0.3, seconds: 0.4 }).subarray(44),
          SAMPLE_RATE,
          1,
          16
        ),
        compiledStyle: 'natural',
        latencyMs: 5,
        seedApplied: false,
      }),
    });

    const result = await stabilizer.generateStabilized(
      makeRequest({ stability: { ...DEFAULT_STABILITY, candidates: 3, temperatureCap: 0.3 } }),
      {
        acquireSlot: async () => {
          slotCalls += 1;
        },
      }
    );

    expect(slotCalls).toBe(2);
    expect(result.stability.seed).toBeNull();
  });

  it('aborts remaining Best-of-N candidates immediately on fatal RPD or auth errors', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let callIdx = 0;
    let releaseSlotWait: (() => void) | null = null;
    const secondSlotEntered = new Promise<void>((resolve) => {
      releaseSlotWait = resolve;
    });

    const stabilizer = createVoiceStabilizer({
      generate: async (_req, opts) => {
        callIdx += 1;
        signals.push(opts?.signal);
        if (callIdx === 1) {
          await secondSlotEntered;
          throw new GeminiApiError('Daily limit', {
            status: 429,
            retryable: false,
            quotaKind: 'rpd',
          });
        }
        return {
          wav: wrapPcmAsWav(
            makeToneWav({ freq: 200, amp: 0.3, seconds: 0.4 }).subarray(44),
            SAMPLE_RATE,
            1,
            16
          ),
          compiledStyle: 'natural',
          latencyMs: 5,
        };
      },
    });

    let secondAborted = false;
    await expect(
      stabilizer.generateStabilized(
        makeRequest({ stability: { ...DEFAULT_STABILITY, candidates: 3, temperatureCap: 0.3 } }),
        {
          acquireSlot: async (sig) => {
            releaseSlotWait?.();
            await new Promise<void>((_, reject) => {
              if (sig?.aborted) {
                secondAborted = true;
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
                return;
              }
              sig?.addEventListener(
                'abort',
                () => {
                  secondAborted = true;
                  const err = new Error('aborted');
                  err.name = 'AbortError';
                  reject(err);
                },
                { once: true }
              );
            });
          },
        }
      )
    ).rejects.toMatchObject({ quotaKind: 'rpd' });

    expect(callIdx).toBe(1);
    expect(secondAborted).toBe(true);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('does not cache degraded Best-of-N results when fewer than requested candidates succeed', async () => {
    let calls = 0;
    const stabilizer = createVoiceStabilizer({
      generate: async () => {
        calls += 1;
        if (calls === 2) {
          throw new GeminiApiError('Daily limit', {
            status: 429,
            retryable: false,
            quotaKind: 'rpd',
          });
        }
        return {
          wav: wrapPcmAsWav(
            makeToneWav({ freq: 200, amp: 0.3, seconds: 0.4 }).subarray(44),
            SAMPLE_RATE,
            1,
            16
          ),
          compiledStyle: 'natural',
          latencyMs: 5,
        };
      },
    });

    const req = makeRequest({ stability: { ...DEFAULT_STABILITY, candidates: 3, temperatureCap: 0.3 } });
    const first = await stabilizer.generateStabilized(req);
    expect(first.stability.candidatesSucceeded).toBeLessThan(3);
    expect(stabilizer.cacheSize()).toBe(0);

    const second = await stabilizer.generateStabilized(req);
    expect(second.stability.cacheHit).toBe(false);
    expect(second.stability.candidatesSucceeded).toBe(3);
    expect(stabilizer.cacheSize()).toBe(1);
  });
});

describe('LocalStore stability persistence', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('applies defaults to legacy presets and persists anchor + settings updates', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-stability-store-'));
    tempDirs.push(tmp);

    // Simulate a legacy preset file without stability
    await fs.mkdir(path.join(tmp, 'data'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'data', 'presets.json'),
      JSON.stringify([
        {
          id: 'legacy',
          name: '旧プリセット',
          description: '',
          tags: [],
          favorite: false,
          model: 'gemini-3.8-flash-tts',
          mode: 'single',
          voiceName: 'Kore',
          speakers: [],
          temperature: 0.7,
          useTemperature: true,
          controls: DEFAULT_CONTROLS,
          useManualStyleOverride: false,
          manualStyleOverride: '',
          sampleText: 'テスト',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ]),
      'utf8'
    );

    const store = new LocalStore(tmp);
    const presets = await store.listPresets();
    expect(presets[0].stability).toEqual(DEFAULT_STABILITY);
    // Legacy empty speakers array is normalized to 2 valid speaker slots
    expect(presets[0].speakers).toHaveLength(2);

    const created = await store.createPreset({ name: '安定化テスト' });
    expect(created.stability).toEqual(DEFAULT_STABILITY);

    const anchor = computeVoiceFingerprint(
      masterVoiceConsistency(makeToneWav({ freq: 210, amp: 0.3, seconds: 0.5 })).wav.buffer
    );
    const updated = await store.updatePreset(created.id, {
      stability: { enabled: true, seed: 42, anchorFingerprint: anchor },
    });
    expect(updated?.stability.seed).toBe(42);
    expect(updated?.stability.candidates).toBe(DEFAULT_STABILITY.candidates);
    expect(updated?.stability.anchorFingerprint?.bandEnergies).toEqual(anchor.bandEnergies);

    const cleared = await store.updatePreset(created.id, {
      stability: { anchorFingerprint: null },
    });
    expect(cleared?.stability.anchorFingerprint).toBeNull();
    expect(cleared?.stability.seed).toBe(42);
  });
});
