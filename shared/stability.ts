import { EMOTION_OPTIONS, ROLE_OPTIONS } from './catalog';
import type {
  SpeakerMode,
  SpeakerSlot,
  StabilitySettings,
  VoiceControls,
  VoiceFingerprint,
} from './types';

export const MAX_STABILITY_CANDIDATES = 4;
export const MAX_STABILITY_SEED = 0x7fffffff;
export const FINGERPRINT_BAND_COUNT = 12;
export const MAX_SPEAKER_LABEL_LENGTH = 32;

const SPEAKER_LABEL_DISALLOWED_RE = /[:：\r\n\u0085\u2028\u2029\x00-\x1f\x7f]/;

/** Labels must fit the dialogue parser's prefix grammar (no colon/newline/control chars, <=32 chars). */
export function isSpeakerLabelValid(label: unknown): boolean {
  if (typeof label !== 'string') return false;
  const trimmed = label.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_SPEAKER_LABEL_LENGTH &&
    !SPEAKER_LABEL_DISALLOWED_RE.test(trimmed)
  );
}

export function sanitizeSpeakerLabel(label: unknown): string {
  if (typeof label !== 'string') return '';
  return label
    .replace(/[\r\n\u0085\u2028\u2029]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[:：]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SPEAKER_LABEL_LENGTH)
    .trim();
}

export function resolveSpeakerName(
  slot: SpeakerSlot | null | undefined,
  fallbackIndex: number
): string {
  const label = typeof slot?.label === 'string' ? slot.label.trim() : '';
  if (isSpeakerLabelValid(label)) return label;
  const id = typeof slot?.id === 'string' ? slot.id.trim() : '';
  if (isSpeakerLabelValid(id)) return id;
  return `Speaker${fallbackIndex + 1}`;
}

/**
 * Resolves speaker names across all active slots and guarantees case-insensitive
 * uniqueness so multi-speaker payloads never emit duplicate speakerVoiceConfigs.
 */
export function resolveSpeakerNames(
  slots: Array<SpeakerSlot | null | undefined>
): string[] {
  const used = new Set<string>();
  return slots.map((slot, index) => {
    const base = resolveSpeakerName(slot, index);
    if (!used.has(base.toLowerCase())) {
      used.add(base.toLowerCase());
      return base;
    }
    let suffix = 2;
    while (true) {
      const tag = `_${suffix}`;
      const candidate = `${base.slice(0, MAX_SPEAKER_LABEL_LENGTH - tag.length).trim()}${tag}`;
      if (!used.has(candidate.toLowerCase())) {
        used.add(candidate.toLowerCase());
        return candidate;
      }
      suffix += 1;
    }
  });
}

/**
 * Default anti-variance configuration applied to every preset (including
 * presets saved before stability support existed).
 */
export const DEFAULT_STABILITY: StabilitySettings = {
  enabled: true,
  seed: null,
  candidates: 3,
  temperatureCap: 0.3,
  loudnessNormalize: true,
  driftGuard: true,
  // Calibrated on real Gemini TTS takes: same-preset spread is ~0.15-0.25,
  // so 0.35 flags only genuine voice drift (wrong timbre / register).
  maxDrift: 0.35,
  anchorFingerprint: null,
};

export function clampNumber(value: number, min: number, max: number, fallback = min): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function canonicalizeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

/** Sorted, de-duplicated emotion ids in catalog order (order never affects the prompt). */
export function canonicalEmotionIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value
    .filter((e): e is string => typeof e === 'string')
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
  const selected = new Set(ids);
  const ordered: string[] = [];
  for (const opt of EMOTION_OPTIONS) {
    if (selected.has(opt.id)) {
      ordered.push(opt.id);
      selected.delete(opt.id);
    }
  }
  // Unknown custom ids kept after known ones, sorted for deterministic ordering
  return [...ordered, ...[...selected].sort()];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeSeed(value: unknown, fallback: number | null): number | null {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.min(MAX_STABILITY_SEED, Math.floor(value)));
  }
  return fallback;
}

function sanitizeAnchor(value: unknown): VoiceFingerprint | null {
  if (!isValidFingerprint(value)) return null;
  return {
    version: 1,
    durationSec: value.durationSec,
    rmsDb: value.rmsDb,
    peakDb: value.peakDb,
    spectralCentroidHz: value.spectralCentroidHz,
    zcr: value.zcr,
    pitchMedianHz: value.pitchMedianHz,
    pitchIqrSemitones: value.pitchIqrSemitones,
    bandEnergies: value.bandEnergies.map((n) => Number(n.toFixed(6))),
  };
}

/** Normalizes arbitrary input into a complete, in-range StabilitySettings object. */
export function sanitizeStability(
  value: unknown,
  fallback: StabilitySettings = DEFAULT_STABILITY
): StabilitySettings {
  const raw = isRecord(value) ? value : {};
  const pickBool = (key: keyof StabilitySettings, fb: boolean): boolean =>
    typeof raw[key] === 'boolean' ? raw[key] : fb;

  const rawCandidates = typeof raw.candidates === 'number' ? raw.candidates : fallback.candidates;
  const rawCap =
    typeof raw.temperatureCap === 'number' ? raw.temperatureCap : fallback.temperatureCap;
  const rawMaxDrift = typeof raw.maxDrift === 'number' ? raw.maxDrift : fallback.maxDrift;

  return {
    enabled: pickBool('enabled', fallback.enabled),
    seed: sanitizeSeed(raw.seed, fallback.seed),
    candidates: Math.max(
      1,
      Math.min(MAX_STABILITY_CANDIDATES, Math.round(clampNumber(rawCandidates, 1, MAX_STABILITY_CANDIDATES, fallback.candidates)))
    ),
    temperatureCap: Math.max(0, Math.min(2, Number(clampNumber(rawCap, 0, 2, fallback.temperatureCap).toFixed(2)))),
    loudnessNormalize: pickBool('loudnessNormalize', fallback.loudnessNormalize),
    driftGuard: pickBool('driftGuard', fallback.driftGuard),
    maxDrift: Math.max(0.01, Math.min(1, Number(clampNumber(rawMaxDrift, 0.01, 1, fallback.maxDrift).toFixed(3)))),
    anchorFingerprint:
      raw.anchorFingerprint === null
        ? null
        : raw.anchorFingerprint !== undefined
          ? sanitizeAnchor(raw.anchorFingerprint)
          : fallback.anchorFingerprint
            ? sanitizeAnchor(fallback.anchorFingerprint)
            : null,
  };
}

export function cloneStability(value: StabilitySettings | null | undefined): StabilitySettings {
  const safe = sanitizeStability(value);
  return {
    ...safe,
    anchorFingerprint: safe.anchorFingerprint
      ? {
          ...safe.anchorFingerprint,
          bandEnergies: [...safe.anchorFingerprint.bandEnergies],
        }
      : null,
  };
}

export interface StabilitySeedSource {
  model: string;
  mode: SpeakerMode;
  voiceName: string;
  speakers: SpeakerSlot[];
  controls: VoiceControls;
  useManualStyleOverride: boolean;
  manualStyleOverride: string;
}

function clampSliderValue(value: unknown, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return Math.max(min, Math.min(max, 0));
  }
  return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * Canonical identity string for a preset. Two presets that produce the same
 * payload produce the same string, so the derived seed and cache key are stable
 * regardless of object key order, emotion click order, or unused mode fields.
 */
export function stabilityIdentitySource(source: StabilitySeedSource): string {
  const controls = source.controls ?? ({} as VoiceControls);
  const isMulti =
    source.mode === 'multi' && Array.isArray(source.speakers) && source.speakers.length >= 2;
  const activeSpeakers = isMulti ? source.speakers.slice(0, 2) : [];
  const speakerNames = isMulti ? resolveSpeakerNames(activeSpeakers) : [];
  const speakers = activeSpeakers.map((s, i) => ({
    label: speakerNames[i],
    voiceName: canonicalizeText(s?.voiceName),
    styleNote: canonicalizeText(s?.styleNote),
  }));
  const manualStyle = source.useManualStyleOverride
    ? canonicalizeText(source.manualStyleOverride)
    : '';
  return JSON.stringify({
    model: canonicalizeText(source.model),
    mode: isMulti ? 'multi' : 'single',
    voiceName: isMulti ? '' : canonicalizeText(source.voiceName),
    speakers,
    controls: manualStyle
      ? null
      : {
          pace: clampSliderValue(controls.pace, -2, 2),
          pitchTone: clampSliderValue(controls.pitchTone, -2, 2),
          energy: clampSliderValue(controls.energy, -2, 2),
          expressiveness: clampSliderValue(controls.expressiveness, -2, 2),
          intimacy: clampSliderValue(controls.intimacy, -1, 1),
          emotions: canonicalEmotionIds(controls.emotions).filter((id) =>
            EMOTION_OPTIONS.some((opt) => opt.id === id)
          ),
          role: ROLE_OPTIONS.some((opt) => opt.id === controls.role) ? controls.role : '',
          accent: canonicalizeText(controls.accent),
          customStyle: canonicalizeText(controls.customStyle),
        },
    manualStyle,
  });
}

/** Deterministic 31-bit seed from a string (FNV-1a). */
export function deriveStabilitySeed(source: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash & MAX_STABILITY_SEED;
}

export function derivePresetSeed(source: StabilitySeedSource): number {
  return deriveStabilitySeed(stabilityIdentitySource(source));
}

export interface StabilityRuntime {
  applied: boolean;
  seed: number | null;
  /** Effective temperature to send (null = omit the field, legacy behaviour) */
  temperature: number | null;
  candidates: number;
  loudnessNormalize: boolean;
  driftGuard: boolean;
  maxDrift: number;
  anchorFingerprint: VoiceFingerprint | null;
}

export interface StabilityRuntimeParams extends StabilitySeedSource {
  temperature: number;
  useTemperature: boolean;
  stability?: StabilitySettings | null;
}

/**
 * Resolves the effective generation parameters.
 *
 * When stability is enabled:
 * - the seed is always pinned (explicit or derived from preset identity),
 * - temperature is ALWAYS sent explicitly (never fall back to the model's
 *   high-variance default), capped at stability.temperatureCap,
 * - candidates is clamped and collapses to 1 at temperature 0 (greedy decoding
 *   is already deterministic, so extra candidates would be redundant).
 */
export function resolveStabilityRuntime(params: StabilityRuntimeParams): StabilityRuntime {
  const raw = params.stability;
  const cfg = sanitizeStability(raw ?? null);

  const hasValidTemp =
    typeof params.temperature === 'number' && Number.isFinite(params.temperature);

  if (!raw || !cfg.enabled) {
    const temperature =
      params.useTemperature && hasValidTemp
        ? Math.max(0, Math.min(2, Number(params.temperature.toFixed(2))))
        : null;
    return {
      applied: false,
      seed: null,
      temperature,
      candidates: 1,
      loudnessNormalize: false,
      driftGuard: false,
      maxDrift: cfg.maxDrift,
      anchorFingerprint: null,
    };
  }

  const baseTemp = params.useTemperature && hasValidTemp ? params.temperature : 0;
  const temperature = Math.max(0, Math.min(cfg.temperatureCap, 2, Number(baseTemp.toFixed(2))));
  const temperatureRounded = Number(temperature.toFixed(2));
  const seed = cfg.seed !== null ? cfg.seed : derivePresetSeed(params);
  const candidates = temperatureRounded === 0 ? 1 : cfg.candidates;

  return {
    applied: true,
    seed,
    temperature: temperatureRounded,
    candidates,
    loudnessNormalize: cfg.loudnessNormalize,
    driftGuard: cfg.driftGuard,
    maxDrift: cfg.maxDrift,
    anchorFingerprint: cfg.anchorFingerprint,
  };
}

export function isValidFingerprint(value: unknown): value is VoiceFingerprint {
  if (!isRecord(value)) return false;
  if (value.version !== 1) return false;
  const numericFields: Array<keyof VoiceFingerprint> = [
    'durationSec',
    'rmsDb',
    'peakDb',
    'spectralCentroidHz',
    'zcr',
    'pitchMedianHz',
    'pitchIqrSemitones',
  ];
  for (const field of numericFields) {
    const v = value[field];
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
    if (field === 'zcr' && (v < 0 || v > 1)) return false;
    if (
      (field === 'spectralCentroidHz' || field === 'pitchMedianHz') &&
      (v < 0 || v > 96000)
    ) {
      return false;
    }
    if (
      (field === 'durationSec' || field === 'pitchIqrSemitones') &&
      v < 0
    ) {
      return false;
    }
  }
  if (!Array.isArray(value.bandEnergies)) return false;
  if (value.bandEnergies.length !== FINGERPRINT_BAND_COUNT) return false;
  if (!value.bandEnergies.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) {
    return false;
  }
  const bandSum = value.bandEnergies.reduce((acc, n) => acc + n, 0);
  return bandSum <= 1e-6 || Math.abs(bandSum - 1) <= 0.01;
}

/**
 * Returns true if the fingerprint is valid AND contains actual vocal spectral
 * energy (i.e. not an all-zero silent/fallback fingerprint).
 */
export function hasVoiceSpectrum(value: unknown): value is VoiceFingerprint {
  if (!isValidFingerprint(value)) return false;
  if (value.spectralCentroidHz <= 0) return false;
  const bandSum = value.bandEnergies.reduce((acc, n) => acc + n, 0);
  return bandSum > 1e-6;
}

/**
 * Normalized distance (0 = identical, 1 = maximally different) between two
 * voice fingerprints. Loudness is ignored on purpose (it is normalized by the
 * mastering stage and is not a timbre property).
 */
export function fingerprintDistance(
  a: VoiceFingerprint | null | undefined,
  b: VoiceFingerprint | null | undefined
): number {
  if (!isValidFingerprint(a) || !isValidFingerprint(b)) return 1;

  let aBandSum = 0;
  let bBandSum = 0;
  let bandL1 = 0;
  for (let i = 0; i < FINGERPRINT_BAND_COUNT; i++) {
    aBandSum += a.bandEnergies[i];
    bBandSum += b.bandEnergies[i];
    bandL1 += Math.abs(a.bandEnergies[i] - b.bandEnergies[i]);
  }

  const aHasSpectrum = a.spectralCentroidHz > 0 && aBandSum > 1e-6;
  const bHasSpectrum = b.spectralCentroidHz > 0 && bBandSum > 1e-6;
  if (!aHasSpectrum && !bHasSpectrum) return 0;
  if (aHasSpectrum !== bHasSpectrum) return 1;

  // bandEnergies sum to 1, so the maximum L1 distance is 2
  const bandTerm = Math.min(1, bandL1 / 2);

  const centroidTerm = Math.min(
    1,
    Math.abs(Math.log2(a.spectralCentroidHz / b.spectralCentroidHz)) / 1.5
  );

  const pitchTerm =
    a.pitchMedianHz > 0 && b.pitchMedianHz > 0
      ? Math.min(1, Math.abs(12 * Math.log2(a.pitchMedianHz / b.pitchMedianHz)) / 6)
      : a.pitchMedianHz === 0 && b.pitchMedianHz === 0
        ? 0
        : 1;

  const pitchVarTerm = Math.min(1, Math.abs(a.pitchIqrSemitones - b.pitchIqrSemitones) / 4);
  const zcrTerm = Math.min(1, Math.abs(a.zcr - b.zcr) / 0.1);

  // Exclude loudness (rmsDb) as documented: normalize remaining weights (sum 0.94 -> 1.0)
  const weighted =
    (bandTerm * 0.5 +
      centroidTerm * 0.2 +
      pitchTerm * 0.12 +
      pitchVarTerm * 0.06 +
      zcrTerm * 0.06) /
    0.94;

  return Number(Math.max(0, Math.min(1, weighted)).toFixed(4));
}

export interface CandidateSelection {
  index: number;
  reference: 'anchor' | 'medoid' | 'single';
  /** Distance to the anchor (when used) or mean distance to the other candidates */
  driftDistance: number | null;
  driftWarning: boolean;
}

/**
 * Selects the most "central" candidate: closest to the pinned anchor when one
 * exists, otherwise the medoid (candidate with the smallest total distance to
 * the others) so that a single outlier take is never kept.
 */
export function selectStableCandidate(
  fingerprints: Array<VoiceFingerprint | null | undefined>,
  anchor: VoiceFingerprint | null | undefined,
  maxDrift: number
): CandidateSelection {
  const valid = fingerprints.map((fp) => (isValidFingerprint(fp) ? fp : null));
  const n = valid.length;
  if (n === 0) {
    return { index: 0, reference: 'single', driftDistance: null, driftWarning: false };
  }

  const roundDistance = (value: number): number => Number(value.toFixed(4));

  if (n === 1) {
    const first = valid[0];
    const anchorValid = isValidFingerprint(anchor) && first !== null;
    const distance = anchorValid ? roundDistance(fingerprintDistance(first, anchor)) : null;
    return {
      index: 0,
      reference: anchorValid ? 'anchor' : 'single',
      driftDistance: distance,
      driftWarning: anchorValid && distance !== null ? distance > maxDrift : false,
    };
  }

  if (isValidFingerprint(anchor)) {
    let bestIndex = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    let missing = 0;
    for (let i = 0; i < n; i++) {
      if (!valid[i]) {
        missing += 1;
        continue;
      }
      const d = fingerprintDistance(valid[i], anchor);
      if (d < bestDistance) {
        bestDistance = d;
        bestIndex = i;
      }
    }
    if (missing === n) {
      return { index: 0, reference: 'single', driftDistance: null, driftWarning: false };
    }
    const driftDistance = roundDistance(bestDistance);
    return {
      index: bestIndex,
      reference: 'anchor',
      driftDistance,
      driftWarning: driftDistance > maxDrift,
    };
  }

  // Medoid: minimal total distance to every other candidate.
  // If any candidate has real vocal spectrum, exclude silent/empty-spectrum
  // candidates so two silent takes can never outvote a valid speech take.
  const speechIndices: number[] = [];
  const validIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (valid[i] !== null) {
      validIndices.push(i);
      if (hasVoiceSpectrum(valid[i])) {
        speechIndices.push(i);
      }
    }
  }
  const pool = speechIndices.length > 0 ? speechIndices : validIndices;
  if (pool.length === 0) {
    return { index: 0, reference: 'single', driftDistance: null, driftWarning: false };
  }
  if (pool.length === 1) {
    return { index: pool[0], reference: 'single', driftDistance: null, driftWarning: false };
  }

  let bestIndex = pool[0];
  let bestScore = Number.POSITIVE_INFINITY;
  let bestMean = 0;
  for (const i of pool) {
    let sum = 0;
    let counted = 0;
    for (const j of pool) {
      if (i === j) continue;
      sum += fingerprintDistance(valid[i], valid[j]);
      counted += 1;
    }
    const mean = counted > 0 ? sum / counted : 0;
    if (mean < bestScore - 1e-9) {
      bestScore = mean;
      bestIndex = i;
      bestMean = mean;
    }
  }
  return {
    index: bestIndex,
    reference: 'medoid',
    driftDistance: Number.isFinite(bestMean) ? roundDistance(bestMean) : null,
    driftWarning: false,
  };
}
