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

/** Named, per-preset reusable voice-tuning configuration. */
export interface CustomTuningProfile {
  id: string;
  name: string;
  controls: VoiceControls;
  temperature?: number;
  useTemperature?: boolean;
  useManualStyleOverride?: boolean;
  manualStyleOverride?: string;
}

/**
 * Acoustic fingerprint of a rendered take, used to measure voice-timbre drift
 * between takes of the same preset. All values are derived deterministically
 * from the post-processed PCM.
 */
export interface VoiceFingerprint {
  version: 1;
  durationSec: number;
  rmsDb: number;
  peakDb: number;
  /** Spectral centroid (Hz) over the active (non-silent) region */
  spectralCentroidHz: number;
  /** Zero-crossing rate (0..1) over the active region */
  zcr: number;
  /** Median fundamental frequency (Hz), 0 when unvoiced */
  pitchMedianHz: number;
  /** Inter-quartile range of pitch in semitones (pitch stability) */
  pitchIqrSemitones: number;
  /** 12 log-spaced band power ratios summing to 1 (timbre envelope) */
  bandEnergies: number[];
}

/** Per-preset voice-consistency (anti-variance) configuration. */
export interface StabilitySettings {
  /** Master switch. When off the legacy payload is sent unchanged. */
  enabled: boolean;
  /** Fixed generation seed. null = derived deterministically from preset identity. */
  seed: number | null;
  /** Number of candidates to render and select from (best-of-N, 1..4). */
  candidates: number;
  /** Upper bound applied to the requested temperature while enabled (0..2). */
  temperatureCap: number;
  /** Trim silence, remove DC offset, and unify RMS loudness of every take. */
  loudnessNormalize: boolean;
  /** Compare candidates against the voice anchor / group centre and flag drift. */
  driftGuard: boolean;
  /** Maximum acceptable fingerprint distance before a drift warning is raised. */
  maxDrift: number;
  /** Reference fingerprint pinned from an approved take (optional). */
  anchorFingerprint: VoiceFingerprint | null;
}

export interface TakeStabilitySummary {
  applied: boolean;
  seed: number | null;
  temperature: number | null;
  candidatesRequested: number;
  candidatesSucceeded: number;
  chosenIndex: number;
  anchorUsed: boolean;
  driftDistance: number | null;
  driftWarning: boolean;
  loudnessNormalized: boolean;
  cacheHit: boolean;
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
  stability: StabilitySettings;
  customTunings: CustomTuningProfile[];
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
  /** Acoustic fingerprint of the saved WAV (absent for legacy takes) */
  fingerprint?: VoiceFingerprint | null;
  /** Resolved generation seed actually sent (null when stability was off) */
  seed?: number | null;
  /** Temperature actually sent (null when stability was off) */
  effectiveTemperature?: number | null;
  stability?: TakeStabilitySummary | null;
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
  /** Anti-variance configuration (from the preset). Omitted = legacy behaviour. */
  stability?: StabilitySettings | null;
}

export interface ApiHealthResponse {
  ok: boolean;
  hasApiKey: boolean;
  hasFfmpeg?: boolean;
  models: TtsModelOption[];
}

export type DatasetFormatId = 'sbv2' | 'gpt-sovits' | 'piper' | 'coeiroink' | 'rvc';

export type CorpusPresetId =
  | 'ita-sample-20'
  | 'ita-emotion-100'
  | 'ita-recitation-324'
  | 'ita-all-424'
  | 'custom';

export type UtteranceStatus = 'pending' | 'running' | 'done' | 'failed';

export type QualityFlag = 'too_short' | 'too_long' | 'near_silent' | 'clipping';

export type DatasetJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface CorpusEntry {
  id: string;
  subset: 'emotion' | 'recitation' | 'custom';
  text: string;
  kana?: string;
}

export interface DatasetUtterance {
  id: string;
  subset: 'emotion' | 'recitation' | 'custom';
  text: string;
  kana?: string;
  status: UtteranceStatus;
  attempts: number;
  /** Number of quality/manual retries (used for deterministic seed offset, excluding transient API retries) */
  qualityRetries?: number;
  durationSec?: number;
  rmsDb?: number;
  peakDb?: number;
  clippingRatio?: number;
  flags: QualityFlag[];
  error?: string;
  latencyMs?: number;
  /** Distance from the job voice anchor for this utterance (when computed) */
  driftDistance?: number;
  /** True when the utterance drifted beyond the preset's maxDrift threshold */
  driftWarning?: boolean;
  updatedAt?: string;
}

export interface DatasetPresetSnapshot {
  id: string;
  name: string;
  model: string;
  mode: SpeakerMode;
  voiceName: string;
  temperature: number;
  useTemperature: boolean;
  controls: VoiceControls;
  useManualStyleOverride: boolean;
  manualStyleOverride: string;
  compiledStyle: string;
  stability?: StabilitySettings;
}

export interface DatasetJobOptions {
  speakerSlug: string;
  formats: DatasetFormatId[];
  corpusPreset: CorpusPresetId;
  appendCustomToCorpus?: boolean;
  temperatureOverride?: number | null;
  concurrency: number;
  minIntervalMs: number;
  sbv2SampleRate: 24000 | 44100;
  rvcSampleRate: 24000 | 40000 | 48000;
  maxQualityRetries: number;
  /** Overrides the preset's stability candidate count when set. */
  stabilityCandidates?: number | null;
}

export interface DatasetJobStats {
  total: number;
  done: number;
  failed: number;
  pending: number;
  running: number;
  flagged: number;
  totalDurationSec: number;
  avgLatencyMs: number;
  etaSec: number | null;
}

export interface DatasetJobSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  status: DatasetJobStatus;
  pauseReason?: string;
  lastError?: string;
  preset: DatasetPresetSnapshot;
  options: DatasetJobOptions;
  stats: DatasetJobStats;
}

export interface DatasetJobDetail extends DatasetJobSummary {
  utterances: DatasetUtterance[];
  /** Voice anchor captured from the first successful utterance (job-local). */
  anchorFingerprint?: VoiceFingerprint | null;
}

export interface CreateDatasetJobRequest {
  presetId: string;
  speakerSlug?: string;
  formats: DatasetFormatId[];
  corpusPreset: CorpusPresetId;
  customText?: string;
  appendCustomToCorpus?: boolean;
  temperatureOverride?: number | null;
  concurrency?: number;
  minIntervalMs?: number;
  sbv2SampleRate?: 24000 | 44100;
  rvcSampleRate?: 24000 | 40000 | 48000;
  stabilityCandidates?: number | null;
}
