import type { SpeakerMode, SpeakerSlot, VoiceControls } from '../../shared/types';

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
