import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTROLS, QUICK_VIBES, SAMPLE_SCRIPTS } from '../shared/catalog';
import {
  cloneCustomTuning,
  computeDatasetProgress,
  createCustomTuningFromDraft,
  estimateDatasetGeneration,
  formatSampleScript,
  getActiveProSettingLabels,
  hasProOnlySettings,
  resolveCustomTuningBarState,
  sanitizeDownloadFilename,
  shouldConfirmDiscard,
  summarizeTuningProfile,
  tuningMatchesDraft,
} from '../src/utils/studioHelpers';
import { createStarterPresets } from '../shared/catalog';

describe('studio UI catalog and helpers', () => {
  it('guards discard for dirty new and saved drafts but not pristine/clean ones', () => {
    // Dirty saved preset switching to a different target -> confirm
    expect(
      shouldConfirmDiscard({ isDirty: true, activePresetId: 'p1', targetPresetId: 'p2' })
    ).toBe(true);
    // Re-selecting the active saved preset reloads that same entity -> no confirm
    expect(
      shouldConfirmDiscard({ isDirty: true, activePresetId: 'p1', targetPresetId: 'p1' })
    ).toBe(false);
    // Clean preset -> no confirm regardless of target
    expect(
      shouldConfirmDiscard({ isDirty: false, activePresetId: 'p1', targetPresetId: 'p2' })
    ).toBe(false);
    // Dirty NEW preset (activePresetId null) selecting a saved preset -> confirm
    expect(
      shouldConfirmDiscard({ isDirty: true, activePresetId: null, targetPresetId: 'p1' })
    ).toBe(true);
    // Dirty new preset clicking "new" again (target null) replaces the draft -> confirm
    expect(
      shouldConfirmDiscard({ isDirty: true, activePresetId: null, targetPresetId: null })
    ).toBe(true);
    // Pristine (untouched) new draft -> nothing to lose -> no confirm
    expect(
      shouldConfirmDiscard({ isDirty: false, activePresetId: null, targetPresetId: 'p1' })
    ).toBe(false);
    // Dirty saved preset starting a brand-new draft (target null) -> confirm
    expect(
      shouldConfirmDiscard({ isDirty: true, activePresetId: 'p1', targetPresetId: null })
    ).toBe(true);
  });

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
    const longName = sanitizeDownloadFilename('あ'.repeat(120));
    expect(longName.length).toBe(64);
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

    // Non-finite temperatures fall back safely on create and do not match on compare
    const nanProfile = createCustomTuningFromDraft('NaNガード', {
      ...draft,
      temperature: Number.NaN,
    });
    expect(nanProfile.temperature).toBe(0.7);
    expect(tuningMatchesDraft(profile, { ...draft, temperature: Number.NaN })).toBe(false);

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

  it('tracks custom tuning dirty state only during explicit edit mode', () => {
    const baseDraft = {
      controls: { ...DEFAULT_CONTROLS, pace: 0, pitchTone: 0, energy: 0 },
      temperature: 0.7,
      useTemperature: true,
      useManualStyleOverride: false,
      manualStyleOverride: '',
    };
    const modifiedDraft = {
      ...baseDraft,
      controls: { ...baseDraft.controls, pace: 2, emotions: ['calm'] },
    };
    const profileA = createCustomTuningFromDraft('名乗り', baseDraft, { existingId: 'tuning-a' });
    const profileB = createCustomTuningFromDraft('別設定', modifiedDraft, { existingId: 'tuning-b' });
    const duplicateA = createCustomTuningFromDraft('名乗り2', baseDraft, { existingId: 'tuning-a2' });

    // Outside edit mode, matching draft shows activeTuning without pending changes
    expect(
      resolveCustomTuningBarState({
        tunings: [profileA, profileB],
        draft: baseDraft,
        selectedId: profileA.id,
        editingId: null,
      })
    ).toEqual({
      activeTuning: profileA,
      editingTuning: null,
      isEditing: false,
      hasPendingChanges: false,
    });

    // Outside edit mode, tweaking controls or selecting another template must NOT mark profileA dirty
    expect(
      resolveCustomTuningBarState({
        tunings: [profileA],
        draft: modifiedDraft,
        selectedId: profileA.id,
        editingId: null,
      })
    ).toEqual({
      activeTuning: null,
      editingTuning: null,
      isEditing: false,
      hasPendingChanges: false,
    });

    // Outside edit mode, switching draft to match profileB highlights profileB cleanly
    expect(
      resolveCustomTuningBarState({
        tunings: [profileA, profileB],
        draft: modifiedDraft,
        selectedId: profileA.id,
        editingId: null,
      })
    ).toEqual({
      activeTuning: profileB,
      editingTuning: null,
      isEditing: false,
      hasPendingChanges: false,
    });

    // Duplicate profiles preserve the explicitly selected one when it still matches
    expect(
      resolveCustomTuningBarState({
        tunings: [profileA, duplicateA],
        draft: baseDraft,
        selectedId: duplicateA.id,
        editingId: null,
      }).activeTuning
    ).toBe(duplicateA);

    // Edit mode keeps target pinned and computes pending changes against it
    expect(
      resolveCustomTuningBarState({
        tunings: [profileA, profileB],
        draft: baseDraft,
        selectedId: profileA.id,
        editingId: profileA.id,
      })
    ).toEqual({
      activeTuning: profileA,
      editingTuning: profileA,
      isEditing: true,
      hasPendingChanges: false,
    });

    expect(
      resolveCustomTuningBarState({
        tunings: [profileA, profileB],
        draft: modifiedDraft,
        selectedId: profileA.id,
        editingId: profileA.id,
      })
    ).toEqual({
      activeTuning: profileA,
      editingTuning: profileA,
      isEditing: true,
      hasPendingChanges: true,
    });

    // Stale editingId falls back safely to non-editing state
    expect(
      resolveCustomTuningBarState({
        tunings: [profileA],
        draft: modifiedDraft,
        selectedId: profileA.id,
        editingId: 'missing-id',
      })
    ).toEqual({
      activeTuning: null,
      editingTuning: null,
      isEditing: false,
      hasPendingChanges: false,
    });
  });

  it('computes dataset progress and generation estimates accurately across stability modes', () => {
    expect(computeDatasetProgress({ total: 0, done: 0, failed: 0 })).toEqual({
      processedPct: 0,
      donePct: 0,
    });
    expect(computeDatasetProgress({ total: 10, done: 5, failed: 5 })).toEqual({
      processedPct: 100,
      donePct: 50,
    });
    expect(computeDatasetProgress({ total: 10, done: 0, failed: 10 })).toEqual({
      processedPct: 100,
      donePct: 0,
    });

    const starter = createStarterPresets()[0];
    // Stability enabled with 3 candidates and non-zero temperature multiplies apiCalls and minutes
    const est3 = estimateDatasetGeneration({
      count: 20,
      preset: { ...starter, temperature: 0.5, stability: { ...starter.stability, enabled: true, temperatureCap: 0.3 } },
      useTempOverride: false,
      temperatureOverride: 0.35,
      stabilityCandidates: 3,
      concurrency: 1,
      minIntervalMs: 1500,
    });
    expect(est3.effectiveCandidates).toBe(3);
    expect(est3.apiCalls).toBe(60);
    expect(est3.estimatedMinutes).toBeGreaterThanOrEqual(4);

    // Greedy temperature=0 collapses candidates to 1
    const estGreedy = estimateDatasetGeneration({
      count: 20,
      preset: { ...starter, temperature: 0, stability: { ...starter.stability, enabled: true, temperatureCap: 0 } },
      useTempOverride: false,
      temperatureOverride: 0,
      stabilityCandidates: 4,
      concurrency: 1,
      minIntervalMs: 1500,
    });
    expect(estGreedy.effectiveCandidates).toBe(1);
    expect(estGreedy.apiCalls).toBe(20);

    // Stability disabled always uses 1 candidate
    const estDisabled = estimateDatasetGeneration({
      count: 20,
      preset: { ...starter, stability: { ...starter.stability, enabled: false } },
      useTempOverride: false,
      temperatureOverride: 0.35,
      stabilityCandidates: 4,
      concurrency: 1,
      minIntervalMs: 1500,
    });
    expect(estDisabled.effectiveCandidates).toBe(1);
    expect(estDisabled.apiCalls).toBe(20);
  });
});
