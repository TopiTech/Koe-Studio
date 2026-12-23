import { EMOTION_OPTIONS, ROLE_OPTIONS } from '../../shared/catalog';
import { clampSlider } from '../../shared/promptCompiler';
import { canonicalEmotionIds } from '../../shared/stability';
import type {
  CustomTuningProfile,
  SpeakerMode,
  SpeakerSlot,
  VoiceControls,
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
  if (input.controls.accent.trim()) labels.push('アクセント');
  if (input.useManualStyleOverride) labels.push('手動プロンプト');
  if (!input.useTemperature) labels.push('Temperature無効');
  if (input.mode === 'multi' && input.speakers.some((s) => s.styleNote.trim().length > 0)) {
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
  return template.replace(/\{A\}/g, a).replace(/\{B\}/g, b);
}

export function sanitizeDownloadFilename(name: string, fallback = 'audio'): string {
  const cleaned = name
    .replace(/[^\w\u3040-\u30ff\u4e00-\u9faf-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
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
    profile.temperature = Number(Math.max(0, Math.min(2, draft.temperature)).toFixed(2));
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
  if (
    tuning.temperature !== undefined &&
    Number(tuning.temperature.toFixed(2)) !== Number(draft.temperature.toFixed(2))
  ) {
    return false;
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
  if (controls.emotions.length > 0) {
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
