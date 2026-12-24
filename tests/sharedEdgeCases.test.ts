import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTROLS } from '../shared/catalog';
import { parseCustomCorpusLines, resolveCorpusEntries } from '../shared/corpus/ita';
import {
  buildDatasetManifest,
  buildDatasetReadme,
  buildGptSovitsRewriteScript,
  buildGptSovitsTrainList,
  buildPiperMetadataCsv,
  buildSbv2EsdList,
  buildTranscriptsJsonl,
  sanitizeUtteranceId,
} from '../shared/datasetFormats';
import {
  buildGeminiTtsPayload,
  isSpeakerLabelValid,
  parseDialogueScript,
  resolveSpeakerNames,
  sanitizeSpeakerLabel,
} from '../shared/promptCompiler';
import {
  derivePresetSeed,
  fingerprintDistance,
  hasVoiceSpectrum,
  isValidFingerprint,
  MAX_SPEAKER_LABEL_LENGTH,
  resolveStabilityRuntime,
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

  it('rejects newlines/control chars in speaker labels and deduplicates colliding speaker names', () => {
    expect(isSpeakerLabelValid('Alice\nBob')).toBe(false);
    expect(isSpeakerLabelValid('Alice\rBob')).toBe(false);
    expect(isSpeakerLabelValid('Alice\x00Bob')).toBe(false);
    expect(sanitizeSpeakerLabel('Alice\nBob:1')).toBe('Alice Bob1');

    const deduped = resolveSpeakerNames([
      { id: 's1', label: 'Alice', voiceName: 'Kore', styleNote: '' },
      { id: 's2', label: 'alice', voiceName: 'Puck', styleNote: '' },
    ]);
    expect(deduped).toEqual(['Alice', 'alice_2']);

    const payload = buildGeminiTtsPayload({
      model: 'gemini-3.8-flash-tts',
      mode: 'multi',
      voiceName: 'Kore',
      speakers: [
        { id: 's1', label: 'Alice', voiceName: 'Kore', styleNote: 'calm' },
        { id: 's2', label: 'alice', voiceName: 'Puck', styleNote: 'bright' },
      ],
      temperature: 0.3,
      useTemperature: true,
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      script: 'Alice: こんにちは\nalice_2: やあ',
    });
    const multiCfg = payload.generationConfig.speechConfig.multiSpeakerVoiceConfig as {
      speakerVoiceConfigs: Array<{ speaker: string }>;
    };
    expect(multiCfg.speakerVoiceConfigs.map((c) => c.speaker)).toEqual(['Alice', 'alice_2']);

    // 32-char label followed by space before colon still parses as speaker prefix
    const maxLabel = 'A'.repeat(MAX_SPEAKER_LABEL_LENGTH);
    const parsed = parseDialogueScript(`${maxLabel} : テスト`, [
      { id: 's1', label: maxLabel, voiceName: 'Kore', styleNote: '' },
    ]);
    expect(parsed).toEqual([{ speaker: maxLabel, text: 'テスト' }]);
  });

  it('short-circuits unused controls in stabilityIdentitySource during manual override and prefers speech over silence in medoid', () => {
    const manualA = stabilityIdentitySource({
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [],
      controls: { ...DEFAULT_CONTROLS, pace: -2 },
      useManualStyleOverride: true,
      manualStyleOverride: 'calm narration',
    });
    const manualB = stabilityIdentitySource({
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [],
      controls: { ...DEFAULT_CONTROLS, pace: 2 },
      useManualStyleOverride: true,
      manualStyleOverride: 'calm narration',
    });
    expect(manualA).toBe(manualB);

    // Non-number temperature must not coerce null to 0 when stability is disabled
    const rt = resolveStabilityRuntime({
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [],
      controls: DEFAULT_CONTROLS,
      useManualStyleOverride: false,
      manualStyleOverride: '',
      temperature: null as unknown as number,
      useTemperature: true,
      stability: null,
    });
    expect(rt.temperature).toBeNull();

    // Two silent/empty fingerprints must not outvote one real speech candidate in medoid selection
    const silent = makeFingerprint({
      spectralCentroidHz: 0,
      pitchMedianHz: 0,
      bandEnergies: new Array<number>(12).fill(0),
    });
    const speech = makeFingerprint();
    expect(hasVoiceSpectrum(silent)).toBe(false);
    expect(hasVoiceSpectrum(speech)).toBe(true);
    const selected = selectStableCandidate([silent, speech, silent], null, 0.35);
    expect(selected.index).toBe(1);
  });

  it('parses custom corpus without mangling timestamps/URLs/leading-hyphens and sanitizes formatter IDs', () => {
    const entries = parseCustomCorpusLines(
      [
        '12:30に出発します。',
        'https://example.com を開く',
        '-f: ハイフン先頭テスト',
        'UTT_001:',
        'UTT_002:   ',
        'VALID_01:こんにちは',
      ].join('\n')
    );
    expect(entries.map((e) => [e.id, e.text])).toEqual([
      ['CUSTOM_001', '12:30に出発します。'],
      ['CUSTOM_002', 'https://example.com を開く'],
      ['CUSTOM_003', '-f: ハイフン先頭テスト'],
      ['VALID_01', 'こんにちは'],
    ]);

    expect(sanitizeUtteranceId('../../evil|a\nb')).toBe('_evil_a_b');
    const crafted = [
      {
        id: '../bad|id\n2',
        subset: 'custom' as const,
        text: '本文',
        status: 'done' as const,
        attempts: 1,
        flags: [],
      },
    ];
    expect(buildSbv2EsdList(crafted, 'spk')).toBe('raw/_bad_id_2.wav|spk|JP|本文\n');
    expect(buildGptSovitsTrainList(crafted, 'spk')).toBe('wavs/_bad_id_2.wav|spk|ja|本文\n');
    expect(buildPiperMetadataCsv(crafted)).toBe('_bad_id_2|本文\n');
    expect(buildGptSovitsRewriteScript('spk')).toContain('abs_wav.relative_to(base_dir)');

    const customJob: DatasetJobDetail = {
      id: 'ds-custom',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      status: 'completed',
      preset: {
        id: 'p1',
        name: 'preset',
        model: 'gemini-3.8-flash-tts',
        mode: 'single',
        voiceName: 'Kore',
        temperature: 0.3,
        useTemperature: true,
        controls: DEFAULT_CONTROLS,
        useManualStyleOverride: false,
        manualStyleOverride: '',
        compiledStyle: '',
      },
      options: {
        speakerSlug: 'preset',
        formats: ['sbv2'],
        corpusPreset: 'custom',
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
      utterances: crafted,
    };
    const manifest = JSON.parse(buildDatasetManifest(customJob, ['sbv2'], crafted));
    expect(manifest.corpusAttribution.name).toBe('Custom User Corpus');
    expect(buildDatasetReadme(customJob, ['sbv2'], 'preset')).not.toContain('mmorise/ita-corpus');
  });
});
