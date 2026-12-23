import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTROLS, QUICK_VIBES, SAMPLE_SCRIPTS } from '../shared/catalog';
import {
  cloneCustomTuning,
  createCustomTuningFromDraft,
  formatSampleScript,
  getActiveProSettingLabels,
  hasProOnlySettings,
  sanitizeDownloadFilename,
  summarizeTuningProfile,
  tuningMatchesDraft,
} from '../src/utils/studioHelpers';

describe('studio UI catalog and helpers', () => {
  it('provides valid quick vibe presets with safe control ranges', () => {
    expect(QUICK_VIBES.length).toBeGreaterThanOrEqual(5);
    const ids = new Set(QUICK_VIBES.map((v) => v.id));
    expect(ids.size).toBe(QUICK_VIBES.length);
    for (const vibe of QUICK_VIBES) {
      expect(vibe.label.trim().length).toBeGreaterThan(0);
      if (vibe.controls.pace !== undefined) {
        expect(vibe.controls.pace).toBeGreaterThanOrEqual(-2);
        expect(vibe.controls.pace).toBeLessThanOrEqual(2);
      }
      if (vibe.controls.intimacy !== undefined) {
        expect(vibe.controls.intimacy).toBeGreaterThanOrEqual(-1);
        expect(vibe.controls.intimacy).toBeLessThanOrEqual(1);
      }
    }
  });

  it('provides both single and multi speaker sample scripts and substitutes labels', () => {
    const single = SAMPLE_SCRIPTS.filter((s) => s.mode === 'single');
    const multi = SAMPLE_SCRIPTS.filter((s) => s.mode === 'multi');
    expect(single.length).toBeGreaterThanOrEqual(3);
    expect(multi.length).toBeGreaterThanOrEqual(2);

    const formatted = formatSampleScript(multi[0].text, 'ミナ', 'ケンジ');
    expect(formatted).toContain('ミナ:');
    expect(formatted).toContain('ケンジ:');
    expect(formatted).not.toContain('{A}');
    expect(formatted).not.toContain('{B}');
  });

  it('detects active pro-only settings accurately without mutating inputs', () => {
    const base = {
      mode: 'single' as const,
      controls: { ...DEFAULT_CONTROLS },
      useTemperature: true,
      useManualStyleOverride: false,
      speakers: [
        { id: 's1', label: 'A', voiceName: 'Kore', styleNote: 'note' },
        { id: 's2', label: 'B', voiceName: 'Puck', styleNote: '' },
      ],
    };
    // Single mode ignores multi-speaker style notes
    expect(hasProOnlySettings(base)).toBe(false);
    expect(getActiveProSettingLabels(base)).toEqual([]);

    // Multi mode detects style notes
    expect(getActiveProSettingLabels({ ...base, mode: 'multi' })).toEqual(['話者別メモ']);

    // Detailed controls trigger labels
    expect(
      getActiveProSettingLabels({
        ...base,
        controls: { ...DEFAULT_CONTROLS, expressiveness: 2, intimacy: -1, accent: '関西風' },
        useTemperature: false,
        useManualStyleOverride: true,
      })
    ).toEqual(['抑揚', 'マイク距離', 'アクセント', '手動プロンプト', 'Temperature無効']);
  });

  it('sanitizes download filenames safely', () => {
    expect(sanitizeDownloadFilename('朝のニュース / テスト')).toBe('朝のニュース_テスト');
    expect(sanitizeDownloadFilename('///', 'fallback')).toBe('fallback');
  });

  it('creates, clones, matches, and summarizes per-preset custom tuning profiles', () => {
    const draft = {
      controls: {
        ...DEFAULT_CONTROLS,
        pace: 1,
        pitchTone: -1,
        energy: 2,
        expressiveness: 1,
        intimacy: 0,
        emotions: ['serious', 'calm'],
        role: 'character',
        accent: '標準的な日本語',
        customStyle: '芯のある声で',
      },
      temperature: 0.55,
      useTemperature: true,
      useManualStyleOverride: false,
      manualStyleOverride: '',
    };

    const profile = createCustomTuningFromDraft('  バトル用  ', draft);
    expect(profile.name).toBe('バトル用');
    expect(profile.id).toMatch(/^tuning-/);
    expect(profile.temperature).toBe(0.55);
    expect(tuningMatchesDraft(profile, draft)).toBe(true);

    // Emotion order difference should still match
    expect(
      tuningMatchesDraft(profile, {
        ...draft,
        controls: { ...draft.controls, emotions: ['calm', 'serious'] },
      })
    ).toBe(true);

    // Modifying a slider breaks match
    expect(
      tuningMatchesDraft(profile, {
        ...draft,
        controls: { ...draft.controls, energy: 0 },
      })
    ).toBe(false);

    // Minimal profile (without advanced fields) ignores temperature differences
    const minimal = createCustomTuningFromDraft('スライダーのみ', draft, {
      includeAdvanced: false,
    });
    expect(minimal.temperature).toBeUndefined();
    expect(tuningMatchesDraft(minimal, { ...draft, temperature: 1.2 })).toBe(true);

    // Clone does not share emotions array reference
    const cloned = cloneCustomTuning(profile);
    cloned.controls.emotions.push('cheerful');
    expect(profile.controls.emotions).toHaveLength(2);

    const summary = summarizeTuningProfile(profile.controls, {
      temperature: profile.temperature,
      useTemperature: profile.useTemperature,
    });
    expect(summary).toContain('テンポ: やや速め');
    expect(summary).toContain('トーン: やや低め');
    expect(summary).toContain('張り: 熱量高め');
    expect(summary).toContain('T=0.55');
  });
});
