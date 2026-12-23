import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTROLS, QUICK_VIBES, SAMPLE_SCRIPTS } from '../shared/catalog';
import {
  formatSampleScript,
  getActiveProSettingLabels,
  hasProOnlySettings,
  sanitizeDownloadFilename,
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
});
