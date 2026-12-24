import { EMOTION_OPTIONS, ROLE_OPTIONS } from '../../shared/catalog';
import { clampSlider } from '../../shared/promptCompiler';
import { canonicalEmotionIds, resolveStabilityRuntime } from '../../shared/stability';
import type {
  CustomTuningProfile,
  DatasetJobStats,
  SpeakerMode,
  SpeakerSlot,
  VoiceControls,
  VoicePreset,
} from '../../shared/types';

export const PACE_LABELS = ['とてもゆっくり', 'ゆっくり', '標準', 'やや速め', '早口'];
export const TONE_LABELS = ['深く落ち着いた', 'やや低め', '自然', '明るい', '華やか'];
export const ENERGY_LABELS = ['ささやき', '静か', '標準', '張りがある', '熱量高め'];
export const EXPR_LABELS = ['淡々・フラット', '控えめ', '自然', '表現豊か', 'ドラマチック'];
export const INTIMACY_LABELS = ['マイク近く・親密', 'スタジオ標準', '会場アナウンス'];

export interface TuningDraftSnapshot {
  controls: VoiceControls;
  temperature: number;
  useTemperature: boolean;
  useManualStyleOverride: boolean;
  manualStyleOverride: string;
}

export interface ProSettingsCheckInput {
  mode: SpeakerMode;
  controls: VoiceControls;
  useTemperature: boolean;
  useManualStyleOverride: boolean;
  speakers: SpeakerSlot[];
}

/**
 * Returns the list of active pro-only tuning features configured on a draft.
 * Used in Standard Mode to show a quiet indicator without stripping any saved settings.
 */
export function getActiveProSettingLabels(input: ProSettingsCheckInput): string[] {
  const labels: string[] = [];
  if (input.controls.expressiveness !== 0) labels.push('抑揚');
  if (input.controls.intimacy !== 0) labels.push('マイク距離');
  if (typeof input.controls.accent === 'string' && input.controls.accent.trim()) {
    labels.push('アクセント');
  }
  if (input.useManualStyleOverride) labels.push('手動プロンプト');
  if (!input.useTemperature) labels.push('Temperature無効');
  if (
    input.mode === 'multi' &&
    Array.isArray(input.speakers) &&
    input.speakers.some((s) => typeof s?.styleNote === 'string' && s.styleNote.trim().length > 0)
  ) {
    labels.push('話者別メモ');
  }
  return labels;
}

export function hasProOnlySettings(input: ProSettingsCheckInput): boolean {
  return getActiveProSettingLabels(input).length > 0;
}

export function formatSampleScript(
  template: string,
  speakerALabel?: string,
  speakerBLabel?: string
): string {
  const a = speakerALabel?.trim() || '話者A';
  const b = speakerBLabel?.trim() || '話者B';
  const labels: Record<string, string> = { A: a, B: b };
  return template.replace(/\{([AB])\}/g, (_match, key: string) => labels[key]);
}

export function sanitizeDownloadFilename(name: string, fallback = 'audio'): string {
  const cleaned = name
    .replace(/[^\w\u3040-\u30ff\u4e00-\u9faf-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64)
    .replace(/_+$/g, '');
  return cleaned || fallback;
}

export function cloneCustomTuning(tuning: CustomTuningProfile): CustomTuningProfile {
  return {
    ...tuning,
    controls: {
      ...tuning.controls,
      emotions: [...tuning.controls.emotions],
    },
  };
}

function generateTuningId(): string {
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return `tuning-${suffix}`;
}

export function createCustomTuningFromDraft(
  name: string,
  draft: TuningDraftSnapshot,
  opts?: { includeAdvanced?: boolean; existingId?: string }
): CustomTuningProfile {
  const includeAdvanced = opts?.includeAdvanced !== false;
  const profile: CustomTuningProfile = {
    id: opts?.existingId || generateTuningId(),
    name: name.trim().slice(0, 80) || 'カスタム設定',
    controls: {
      pace: clampSlider(draft.controls.pace, -2, 2),
      pitchTone: clampSlider(draft.controls.pitchTone, -2, 2),
      energy: clampSlider(draft.controls.energy, -2, 2),
      expressiveness: clampSlider(draft.controls.expressiveness, -2, 2),
      intimacy: clampSlider(draft.controls.intimacy, -1, 1),
      emotions: [...draft.controls.emotions],
      role: draft.controls.role,
      accent: draft.controls.accent,
      customStyle: draft.controls.customStyle,
    },
  };
  if (includeAdvanced) {
    const safeTemp = Number.isFinite(draft.temperature)
      ? Math.max(0, Math.min(2, draft.temperature))
      : 0.7;
    profile.temperature = Number(safeTemp.toFixed(2));
    profile.useTemperature = draft.useTemperature;
    profile.useManualStyleOverride = draft.useManualStyleOverride;
    profile.manualStyleOverride = draft.manualStyleOverride;
  }
  return profile;
}

export function tuningMatchesDraft(
  tuning: CustomTuningProfile,
  draft: TuningDraftSnapshot
): boolean {
  const a = tuning.controls;
  const b = draft.controls;
  if (
    clampSlider(a.pace, -2, 2) !== clampSlider(b.pace, -2, 2) ||
    clampSlider(a.pitchTone, -2, 2) !== clampSlider(b.pitchTone, -2, 2) ||
    clampSlider(a.energy, -2, 2) !== clampSlider(b.energy, -2, 2) ||
    clampSlider(a.expressiveness, -2, 2) !== clampSlider(b.expressiveness, -2, 2) ||
    clampSlider(a.intimacy, -1, 1) !== clampSlider(b.intimacy, -1, 1)
  ) {
    return false;
  }
  if (a.role !== b.role || a.accent !== b.accent || a.customStyle !== b.customStyle) {
    return false;
  }
  const emotionsA = canonicalEmotionIds(a.emotions);
  const emotionsB = canonicalEmotionIds(b.emotions);
  if (
    emotionsA.length !== emotionsB.length ||
    emotionsA.some((id, idx) => id !== emotionsB[idx])
  ) {
    return false;
  }
  if (tuning.temperature !== undefined) {
    if (
      !Number.isFinite(tuning.temperature) ||
      !Number.isFinite(draft.temperature) ||
      Number(tuning.temperature.toFixed(2)) !== Number(draft.temperature.toFixed(2))
    ) {
      return false;
    }
  }
  if (tuning.useTemperature !== undefined && tuning.useTemperature !== draft.useTemperature) {
    return false;
  }
  if (
    tuning.useManualStyleOverride !== undefined &&
    tuning.useManualStyleOverride !== draft.useManualStyleOverride
  ) {
    return false;
  }
  if (
    tuning.manualStyleOverride !== undefined &&
    tuning.manualStyleOverride !== draft.manualStyleOverride
  ) {
    return false;
  }
  return true;
}

export interface CustomTuningBarState {
  activeTuning: CustomTuningProfile | null;
  editingTuning: CustomTuningProfile | null;
  isEditing: boolean;
  hasPendingChanges: boolean;
}

export function resolveCustomTuningBarState(params: {
  tunings: CustomTuningProfile[];
  draft: TuningDraftSnapshot;
  selectedId: string | null;
  editingId: string | null;
}): CustomTuningBarState {
  const { tunings, draft, selectedId, editingId } = params;
  const editingTuning = editingId ? tunings.find((t) => t.id === editingId) ?? null : null;
  if (editingTuning) {
    return {
      activeTuning: editingTuning,
      editingTuning,
      isEditing: true,
      hasPendingChanges: !tuningMatchesDraft(editingTuning, draft),
    };
  }

  const selectedTuning = selectedId ? tunings.find((t) => t.id === selectedId) ?? null : null;
  const activeTuning =
    selectedTuning && tuningMatchesDraft(selectedTuning, draft)
      ? selectedTuning
      : tunings.find((t) => tuningMatchesDraft(t, draft)) ?? null;

  return {
    activeTuning,
    editingTuning: null,
    isEditing: false,
    hasPendingChanges: false,
  };
}

export function summarizeTuningProfile(
  controls: VoiceControls,
  opts?: {
    temperature?: number;
    useTemperature?: boolean;
    useManualStyleOverride?: boolean;
  }
): string {
  const parts: string[] = [
    `テンポ: ${PACE_LABELS[clampSlider(controls.pace, -2, 2) + 2]}`,
    `トーン: ${TONE_LABELS[clampSlider(controls.pitchTone, -2, 2) + 2]}`,
    `張り: ${ENERGY_LABELS[clampSlider(controls.energy, -2, 2) + 2]}`,
  ];
  if (controls.expressiveness !== 0) {
    parts.push(`抑揚: ${EXPR_LABELS[clampSlider(controls.expressiveness, -2, 2) + 2]}`);
  }
  if (controls.intimacy !== 0) {
    parts.push(`距離: ${INTIMACY_LABELS[clampSlider(controls.intimacy, -1, 1) + 1]}`);
  }
  if (Array.isArray(controls.emotions) && controls.emotions.length > 0) {
    const labels = controls.emotions
      .map((id) => EMOTION_OPTIONS.find((e) => e.id === id)?.label ?? id)
      .filter(Boolean);
    if (labels.length > 0) {
      parts.push(`感情: ${labels.join('・')}`);
    }
  }
  const roleLabel = ROLE_OPTIONS.find((r) => r.id === controls.role)?.label;
  if (controls.role && roleLabel) {
    parts.push(`役割: ${roleLabel}`);
  }
  if (opts?.useTemperature === false) {
    parts.push('T: 無効');
  } else if (typeof opts?.temperature === 'number' && Number.isFinite(opts.temperature)) {
    parts.push(`T=${opts.temperature.toFixed(2)}`);
  }
  if (opts?.useManualStyleOverride) {
    parts.push('手動プロンプト');
  }
  return parts.join(' / ');
}

export function computeDatasetProgress(
  stats: Pick<DatasetJobStats, 'total' | 'done' | 'failed'>
): { processedPct: number; donePct: number } {
  const total = Number.isFinite(stats.total) ? stats.total : 0;
  const doneCount = Number.isFinite(stats.done) ? stats.done : 0;
  const failedCount = Number.isFinite(stats.failed) ? stats.failed : 0;
  if (total <= 0) {
    return { processedPct: 0, donePct: 0 };
  }
  const processed = Math.min(total, Math.max(0, doneCount + failedCount));
  const done = Math.min(total, Math.max(0, doneCount));
  return {
    processedPct: Math.round((processed / total) * 100),
    donePct: Math.round((done / total) * 100),
  };
}

export function estimateDatasetGeneration(params: {
  count: number;
  preset: VoicePreset;
  useTempOverride: boolean;
  temperatureOverride: number;
  stabilityCandidates: number;
  concurrency: number;
  minIntervalMs: number;
}): {
  effectiveCandidates: number;
  apiCalls: number;
  estimatedMinutes: number;
  estimatedSizeMb: number;
} {
  const safeNumber = (value: number, fallback: number) =>
    Number.isFinite(value) ? value : fallback;
  const count = Math.max(0, Math.min(5000, Math.floor(safeNumber(params.count, 0))));
  const temperatureOverride = safeNumber(params.temperatureOverride, 0);
  const stabilityCandidates = Math.max(
    1,
    Math.min(4, Math.floor(safeNumber(params.stabilityCandidates, 1)))
  );
  const concurrency = Math.max(1, Math.min(3, Math.floor(safeNumber(params.concurrency, 1))));
  const minIntervalMs = Math.max(0, Math.min(60000, safeNumber(params.minIntervalMs, 1500)));
  const baseStability = params.preset.stability;
  const effectiveStability = baseStability
    ? {
        ...baseStability,
        candidates: stabilityCandidates,
        temperatureCap: params.useTempOverride
          ? Math.max(
              baseStability.temperatureCap,
              Math.max(0, Math.min(2, temperatureOverride))
            )
          : baseStability.temperatureCap,
      }
    : null;

  const runtime = resolveStabilityRuntime({
    stability: effectiveStability,
    model: params.preset.model,
    mode: params.preset.mode,
    voiceName: params.preset.voiceName,
    speakers: [],
    controls: params.preset.controls,
    useManualStyleOverride: params.preset.useManualStyleOverride,
    manualStyleOverride: params.preset.manualStyleOverride,
    temperature: params.useTempOverride ? temperatureOverride : params.preset.temperature,
    useTemperature: params.useTempOverride ? true : params.preset.useTemperature,
  });

  const effectiveCandidates = runtime.applied ? runtime.candidates : 1;
  const apiCalls = count * effectiveCandidates;
  if (count === 0) {
    return {
      effectiveCandidates,
      apiCalls: 0,
      estimatedMinutes: 0,
      estimatedSizeMb: 0,
    };
  }
  const perCallSec = Math.max(3.5 / concurrency, minIntervalMs / 1000);
  const estimatedMinutes = Math.max(1, Math.ceil((apiCalls * perCallSec) / 60));
  const estimatedSizeMb = Math.max(1, Math.round(count * 0.19));
  return {
    effectiveCandidates,
    apiCalls,
    estimatedMinutes,
    estimatedSizeMb,
  };
}

export interface DiscardGuardInput {
  isDirty: boolean;
  activePresetId: string | null;
  targetPresetId?: string | null;
}

/**
 * Pure decision for whether navigating away from the current draft should
 * ask for discard confirmation. A brand-new, unsaved draft has activePresetId
 * null; an edited new draft loses everything when it is replaced, so protection
 * must be driven by dirty state rather than by "has a saved id".
 */
export function shouldConfirmDiscard(params: DiscardGuardInput): boolean {
  const { isDirty, activePresetId, targetPresetId } = params;
  if (!isDirty) return false;
  // Re-selecting the active saved preset merely reloads that same entity, so
  // nothing is discarded. This only applies to saved ids: new -> new keeps
  // activePresetId null while replacing an unsaved draft and must still confirm.
  if (activePresetId !== null && targetPresetId === activePresetId) {
    return false;
  }
  return true;
}
