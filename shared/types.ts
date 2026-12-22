export type SpeakerMode = 'single' | 'multi';

export interface VoiceControls {
  /** -2 (とてもゆっくり) to +2 (早口) */
  pace: number;
  /** -2 (深く落ち着いた) to +2 (明るく華やか) */
  pitchTone: number;
  /** -2 (ささやき) to +2 (力強い・熱量高め) */
  energy: number;
  /** -2 (淡々・フラット) to +2 (ドラマチック・感情豊か) */
  expressiveness: number;
  /** -1 (マイク近く・親密), 0 (スタジオ標準), +1 (会場アナウンス) */
  intimacy: number;
  emotions: string[];
  role: string;
  accent: string;
  customStyle: string;
}

export interface SpeakerSlot {
  id: string;
  label: string;
  voiceName: string;
  styleNote: string;
}

export interface VoicePreset {
  id: string;
  name: string;
  description: string;
  tags: string[];
  favorite: boolean;
  model: string;
  mode: SpeakerMode;
  voiceName: string;
  speakers: SpeakerSlot[];
  temperature: number;
  useTemperature: boolean;
  controls: VoiceControls;
  useManualStyleOverride: boolean;
  manualStyleOverride: string;
  sampleText: string;
  createdAt: string;
  updatedAt: string;
}

export interface TakeRecord {
  id: string;
  createdAt: string;
  presetId: string | null;
  presetName: string;
  model: string;
  mode: SpeakerMode;
  voiceSummary: string;
  temperature: number | null;
  script: string;
  compiledStyle: string;
  audioUrl: string;
  byteLength: number;
  durationSec: number;
  latencyMs: number;
}

export interface TtsModelOption {
  id: string;
  displayName: string;
  badge: string;
  description: string;
  family: 'gemini-3.8' | 'gemini-3.1' | 'gemini-2.5';
}

export interface PrebuiltVoiceInfo {
  name: string;
  traitEn: string;
  traitJa: string;
  category: 'bright' | 'warm' | 'firm' | 'clear' | 'soft' | 'expressive';
  summary: string;
}

export interface CustomVoiceInfo {
  id: string;
  displayName: string;
  prompt: string;
  languageCode: string;
  model: string;
  baseVoice?: string;
  expireTime?: string;
}

export interface DesignVoiceRequest {
  displayName: string;
  prompt: string;
  model?: string;
  languageCode?: string;
  baseVoice?: string;
}

export interface GenerateTtsRequest {
  presetId?: string | null;
  presetName?: string;
  model: string;
  mode: SpeakerMode;
  voiceName: string;
  speakers: SpeakerSlot[];
  temperature: number;
  useTemperature: boolean;
  controls: VoiceControls;
  useManualStyleOverride: boolean;
  manualStyleOverride: string;
  script: string;
  saveToHistory?: boolean;
}

export interface ApiHealthResponse {
  ok: boolean;
  hasApiKey: boolean;
  models: TtsModelOption[];
}
