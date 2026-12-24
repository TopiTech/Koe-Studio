import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTROLS } from '../shared/catalog';
import { DEFAULT_STABILITY } from '../shared/stability';
import type { VoicePreset } from '../shared/types';
import {
  computeDatasetProgress,
  estimateDatasetGeneration,
  formatSampleScript,
  getActiveProSettingLabels,
  summarizeTuningProfile,
} from '../src/utils/studioHelpers';

const preset: VoicePreset = {
  id: 'p1',
  name: 'Preset',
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
  stability: { ...DEFAULT_STABILITY },
  customTunings: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('UI helper edge cases', () => {
  it('substitutes speaker labels in a single pass without $ or nested-token corruption', () => {
    expect(formatSampleScript('{A}: こんにちは\n{B}: やあ', 'A{B}$&', 'ケンジ')).toBe(
      'A{B}$&: こんにちは\nケンジ: やあ'
    );
  });

  it('returns finite progress and estimates for non-finite numeric inputs', () => {
    expect(
      computeDatasetProgress({ total: Number.NaN, done: Number.NaN, failed: Number.NaN })
    ).toEqual({ processedPct: 0, donePct: 0 });
    const estimate = estimateDatasetGeneration({
      count: Number.POSITIVE_INFINITY,
      preset,
      useTempOverride: true,
      temperatureOverride: Number.NaN,
      stabilityCandidates: Number.POSITIVE_INFINITY,
      concurrency: Number.NaN,
      minIntervalMs: Number.NaN,
    });
    expect(Number.isFinite(estimate.apiCalls)).toBe(true);
    expect(Number.isFinite(estimate.estimatedMinutes)).toBe(true);
    expect(Number.isFinite(estimate.estimatedSizeMb)).toBe(true);
  });

  it('tolerates missing optional control fields on malformed drafts', () => {
    const malformed: typeof DEFAULT_CONTROLS = JSON.parse(
      JSON.stringify({ ...DEFAULT_CONTROLS, accent: undefined, emotions: undefined })
    );
    expect(
      getActiveProSettingLabels({
        mode: 'multi',
        controls: malformed,
        useTemperature: true,
        useManualStyleOverride: false,
        speakers: [{ id: 's1', label: 'A', voiceName: 'Kore', styleNote: '' }],
      })
    ).toEqual([]);
    expect(() => summarizeTuningProfile(malformed)).not.toThrow();
  });
});
