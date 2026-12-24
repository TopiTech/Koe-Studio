import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTROLS } from '../shared/catalog';
import { parseCustomCorpusLines, resolveCorpusEntries } from '../shared/corpus/ita';
import {
  buildDatasetReadme,
  buildTranscriptsJsonl,
} from '../shared/datasetFormats';
import {
  isSpeakerLabelValid,
  parseDialogueScript,
  sanitizeSpeakerLabel,
} from '../shared/promptCompiler';
import {
  derivePresetSeed,
  fingerprintDistance,
  isValidFingerprint,
  MAX_SPEAKER_LABEL_LENGTH,
  sanitizeStability,
  selectStableCandidate,
  stabilityIdentitySource,
} from '../shared/stability';
import type { DatasetJobDetail, VoiceFingerprint } from '../shared/types';

const makeFingerprint = (overrides: Partial<VoiceFingerprint> = {}): VoiceFingerprint => ({
  version: 1,
  durationSec: 1,
  rmsDb: -20,
  peakDb: -1,
  spectralCentroidHz: 1000,
  zcr: 0.05,
  pitchMedianHz: 200,
  pitchIqrSemitones: 1,
  bandEnergies: new Array<number>(12).fill(1 / 12),
  ...overrides,
});

const identityBase = {
  model: 'gemini-3.8-flash-tts',
  mode: 'single' as const,
  voiceName: 'Kore',
  speakers: [],
  controls: DEFAULT_CONTROLS,
  useManualStyleOverride: false,
  manualStyleOverride: '',
};

describe('custom corpus ID deduplication', () => {
  it('resolves many duplicate long IDs in linear time without exceeding the length cap', () => {
    const longId = 'A'.repeat(64);
    const lines = Array.from({ length: 2000 }, () => `${longId}: テスト`).join('\n');
    const started = Date.now();
    const entries = parseCustomCorpusLines(lines);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(entries).toHaveLength(2000);
    expect(new Set(entries.map((e) => e.id.toLowerCase())).size).toBe(2000);
    expect(entries.every((e) => e.id.length <= 64)).toBe(true);
  });

  it('honors the maxEntries cap when resolving custom corpora', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `U${i}: 文`).join('\n');
    expect(resolveCorpusEntries('custom', lines, false, 10)).toHaveLength(10);
    expect(resolveCorpusEntries('ita-sample-20', lines, true, 25)).toHaveLength(25);
  });
});

describe('speaker label and dialogue parsing contract', () => {
  it('validates and sanitizes labels to the parser grammar', () => {
    expect(isSpeakerLabelValid('ミナ')).toBe(true);
    expect(isSpeakerLabelValid('A'.repeat(MAX_SPEAKER_LABEL_LENGTH))).toBe(true);
    expect(isSpeakerLabelValid('A'.repeat(MAX_SPEAKER_LABEL_LENGTH + 1))).toBe(false);
    expect(isSpeakerLabelValid('話者: A')).toBe(false);
    expect(sanitizeSpeakerLabel(' 話者:長い'.repeat(10) )).toHaveLength(MAX_SPEAKER_LABEL_LENGTH);
    expect(sanitizeSpeakerLabel('  A：B  ')).toBe('AB');
  });

  it('splits CR-only scripts into speaker turns', () => {
    const speakers = [
      { id: 's1', label: 'ミナ', voiceName: 'Aoede', styleNote: '' },
      { id: 's2', label: 'ケンジ', voiceName: 'Puck', styleNote: '' },
    ];
    expect(parseDialogueScript('ミナ: こんにちは\rケンジ: やあ\rミナ: 続き', speakers)).toEqual([
      { speaker: 'ミナ', text: 'こんにちは' },
      { speaker: 'ケンジ', text: 'やあ' },
      { speaker: 'ミナ', text: '続き' },
    ]);
  });
});

describe('stability identity and fingerprint invariants', () => {
  it('ignores catalog-unknown emotions and roles when deriving seed identity', () => {
    const left = {
      ...identityBase,
      controls: { ...DEFAULT_CONTROLS, emotions: ['calm'], role: '' },
    };
    const right = {
      ...identityBase,
      controls: { ...DEFAULT_CONTROLS, emotions: ['calm', 'legacy-unknown'], role: 'bogus-role' },
    };
    expect(stabilityIdentitySource(left)).toBe(stabilityIdentitySource(right));
    expect(derivePresetSeed(left)).toBe(derivePresetSeed(right));
  });

  it('rejects out-of-range fingerprints and reports maximum distance for invalid input', () => {
    expect(isValidFingerprint(makeFingerprint({ zcr: 1e9 }))).toBe(false);
    expect(isValidFingerprint(makeFingerprint({ spectralCentroidHz: 1e9 }))).toBe(false);
    expect(isValidFingerprint(makeFingerprint({ bandEnergies: new Array<number>(12).fill(0) }))).toBe(true);
    expect(
      isValidFingerprint(makeFingerprint({ bandEnergies: new Array<number>(12).fill(0.5) }))
    ).toBe(false);
    expect(fingerprintDistance(null, makeFingerprint())).toBe(1);
  });

  it('aligns driftWarning with the rounded driftDistance', () => {
    const anchor = makeFingerprint();
    const candidate = makeFingerprint({ zcr: 0.054 });
    const selection = selectStableCandidate([candidate], anchor, 0.35);
    if (selection.driftDistance !== null) {
      expect(selection.driftWarning).toBe(selection.driftDistance > 0.35);
    }
  });
});

describe('dataset export formatting', () => {
  it('escapes Unicode line separators in JSONL output', () => {
    const text = '行1\u2028行2\u2029行3';
    const jsonl = buildTranscriptsJsonl([
      {
        id: 'U001',
        subset: 'custom',
        text,
        status: 'done',
        attempts: 1,
        flags: [],
      },
    ]);
    expect(jsonl.split('\n')).toHaveLength(2);
    expect(JSON.parse(jsonl.trim()).text).toBe(text);
  });

  it('reports the default effective temperature when preset stability is missing', () => {
    const job: DatasetJobDetail = {
      id: 'ds-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      status: 'completed',
      preset: {
        id: 'p1',
        name: 'preset',
        model: 'gemini-3.8-flash-tts',
        mode: 'single',
        voiceName: 'Kore',
        temperature: 0.8,
        useTemperature: true,
        controls: DEFAULT_CONTROLS,
        useManualStyleOverride: false,
        manualStyleOverride: '',
        compiledStyle: '',
      },
      options: {
        speakerSlug: 'preset',
        formats: ['sbv2'],
        corpusPreset: 'ita-sample-20',
        appendCustomToCorpus: false,
        temperatureOverride: null,
        concurrency: 1,
        minIntervalMs: 1500,
        sbv2SampleRate: 24000,
        rvcSampleRate: 24000,
        maxQualityRetries: 3,
        stabilityCandidates: null,
      },
      stats: {
        total: 1,
        done: 1,
        failed: 0,
        pending: 0,
        running: 0,
        flagged: 0,
        totalDurationSec: 1,
        avgLatencyMs: 100,
        etaSec: null,
      },
      utterances: [],
    };
    expect(sanitizeStability(job.preset.stability).temperatureCap).toBe(0.3);
    expect(buildDatasetReadme(job, ['sbv2'], 'preset')).toContain('Temperature:   0.30');
  });
});
