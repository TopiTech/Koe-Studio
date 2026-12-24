import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createStarterPresets, DEFAULT_CONTROLS } from '../shared/catalog';
import { clampSlider } from '../shared/promptCompiler';
import {
  canonicalEmotionIds,
  cloneStability,
  isValidFingerprint,
  sanitizeStability,
} from '../shared/stability';
import type {
  CustomTuningProfile,
  SpeakerSlot,
  TakeRecord,
  TakeStabilitySummary,
  VoiceControls,
  VoicePreset,
} from '../shared/types';
import {
  cleanupOrphanedTempFiles,
  getErrnoCode,
  isPlainObject,
  quarantineCorruptFile,
  writeFileAtomic,
  writeJsonAtomic,
} from './fsUtil';

const DEFAULT_SPEAKERS: SpeakerSlot[] = [
  { id: 's1', label: '話者A', voiceName: 'Kore', styleNote: '' },
  { id: 's2', label: '話者B', voiceName: 'Puck', styleNote: '' },
];

const DEFAULT_MODEL = 'gemini-3.8-flash-tts';
const DEFAULT_VOICE = 'Kore';
const DEFAULT_SAMPLE_TEXT = 'こんにちは。声のプリセットをテストしています。';
const MAX_TAKES = 50;
const MAX_CUSTOM_TUNINGS = 50;
const MAX_TUNING_NAME_LENGTH = 80;
const PRESET_ID_UNSAFE_RE = /[/\\\x00-\x1f\x7f]/;
const TAKE_AUDIO_URL_RE = /^\/api\/audio\/[a-zA-Z0-9_-]+\.wav$/;
const TAKE_ID_RE = /^[a-zA-Z0-9_-]+$/;

export class StoreValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreValidationError';
  }
}

function isValidSafeId(rawId: unknown): rawId is string {
  if (typeof rawId !== 'string') return false;
  const trimmed = rawId.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 80 &&
    trimmed !== '.' &&
    trimmed !== '..' &&
    !trimmed.includes('..') &&
    !PRESET_ID_UNSAFE_RE.test(trimmed)
  );
}

function sanitizePresetId(rawId: unknown, existingIds: Set<string>): string {
  let id: string | null = isValidSafeId(rawId) ? rawId.trim() : null;
  if (!id || existingIds.has(id)) {
    do {
      id = `preset-${crypto.randomUUID().slice(0, 8)}`;
    } while (existingIds.has(id));
  }
  return id;
}

function sanitizeIsoTimestamp(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim() && !Number.isNaN(Date.parse(value))) {
    return value;
  }
  return fallback;
}

function sanitizeTemperature(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.min(2, Number(value.toFixed(2))));
  }
  return fallback;
}

function sanitizeTags(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function sanitizeSpeakers(value: unknown, fallback: SpeakerSlot[]): SpeakerSlot[] {
  if (!Array.isArray(value) || value.length < 2) {
    return fallback.map((s) => ({ ...s }));
  }
  const result: SpeakerSlot[] = [];
  for (let i = 0; i < 2; i++) {
    const raw = value[i];
    const fb = fallback[i] ?? DEFAULT_SPEAKERS[i];
    if (!isPlainObject(raw)) {
      result.push({ ...fb });
      continue;
    }
    result.push({
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : fb.id,
      label: typeof raw.label === 'string' ? raw.label : fb.label,
      voiceName:
        typeof raw.voiceName === 'string' && raw.voiceName.trim()
          ? raw.voiceName.trim()
          : fb.voiceName,
      styleNote: typeof raw.styleNote === 'string' ? raw.styleNote : fb.styleNote,
    });
  }
  return result;
}

function sanitizeControls(value: unknown, base: VoiceControls): VoiceControls {
  if (!isPlainObject(value)) {
    return { ...base, emotions: [...base.emotions] };
  }
  const emotions = Array.isArray(value.emotions)
    ? canonicalEmotionIds(value.emotions)
    : [...base.emotions];

  return {
    pace:
      typeof value.pace === 'number' ? clampSlider(value.pace, -2, 2) : clampSlider(base.pace, -2, 2),
    pitchTone:
      typeof value.pitchTone === 'number'
        ? clampSlider(value.pitchTone, -2, 2)
        : clampSlider(base.pitchTone, -2, 2),
    energy:
      typeof value.energy === 'number'
        ? clampSlider(value.energy, -2, 2)
        : clampSlider(base.energy, -2, 2),
    expressiveness:
      typeof value.expressiveness === 'number'
        ? clampSlider(value.expressiveness, -2, 2)
        : clampSlider(base.expressiveness, -2, 2),
    intimacy:
      typeof value.intimacy === 'number'
        ? clampSlider(value.intimacy, -1, 1)
        : clampSlider(base.intimacy, -1, 1),
    emotions,
    role: typeof value.role === 'string' ? value.role : base.role,
    accent: typeof value.accent === 'string' ? value.accent : base.accent,
    customStyle: typeof value.customStyle === 'string' ? value.customStyle : base.customStyle,
  };
}

function cloneCustomTuning(tuning: CustomTuningProfile): CustomTuningProfile {
  return {
    ...tuning,
    controls: {
      ...tuning.controls,
      emotions: [...tuning.controls.emotions],
    },
  };
}

function sanitizeCustomTunings(
  value: unknown,
  fallback: CustomTuningProfile[] = []
): CustomTuningProfile[] {
  if (!Array.isArray(value)) {
    return fallback.map(cloneCustomTuning);
  }
  const seenIds = new Set<string>();
  const result: CustomTuningProfile[] = [];
  for (const raw of value) {
    if (result.length >= MAX_CUSTOM_TUNINGS) break;
    if (!isPlainObject(raw)) continue;

    let id =
      typeof raw.id === 'string' &&
      raw.id.trim().length > 0 &&
      raw.id.trim().length <= 80 &&
      !PRESET_ID_UNSAFE_RE.test(raw.id.trim()) &&
      raw.id.trim() !== '.' &&
      raw.id.trim() !== '..' &&
      !raw.id.trim().includes('..')
        ? raw.id.trim()
        : '';
    if (!id || seenIds.has(id)) {
      do {
        id = `tuning-${crypto.randomUUID().slice(0, 8)}`;
      } while (seenIds.has(id));
    }
    seenIds.add(id);

    const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
    const name = (rawName || 'カスタム設定').slice(0, MAX_TUNING_NAME_LENGTH);

    const profile: CustomTuningProfile = {
      id,
      name,
      controls: sanitizeControls(raw.controls, DEFAULT_CONTROLS),
    };
    if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)) {
      profile.temperature = sanitizeTemperature(raw.temperature, 0.7);
    }
    if (typeof raw.useTemperature === 'boolean') {
      profile.useTemperature = raw.useTemperature;
    }
    if (typeof raw.useManualStyleOverride === 'boolean') {
      profile.useManualStyleOverride = raw.useManualStyleOverride;
    }
    if (typeof raw.manualStyleOverride === 'string') {
      profile.manualStyleOverride = raw.manualStyleOverride;
    }
    result.push(profile);
  }
  return result;
}

function buildPresetFromInput(
  input: Record<string, unknown>,
  id: string,
  defaultName: string,
  createdAt: string,
  updatedAt: string
): VoicePreset {
  return {
    id,
    name:
      typeof input.name === 'string' && input.name.trim() ? input.name.trim() : defaultName,
    description: typeof input.description === 'string' ? input.description.trim() : '',
    tags: sanitizeTags(input.tags, []),
    favorite: Boolean(input.favorite),
    model:
      typeof input.model === 'string' && input.model.trim() ? input.model.trim() : DEFAULT_MODEL,
    mode: input.mode === 'multi' ? 'multi' : 'single',
    voiceName:
      typeof input.voiceName === 'string' && input.voiceName.trim()
        ? input.voiceName.trim()
        : DEFAULT_VOICE,
    speakers: sanitizeSpeakers(input.speakers, DEFAULT_SPEAKERS),
    temperature: sanitizeTemperature(input.temperature, 0.7),
    useTemperature: input.useTemperature !== false,
    controls: sanitizeControls(input.controls, DEFAULT_CONTROLS),
    useManualStyleOverride: Boolean(input.useManualStyleOverride),
    manualStyleOverride:
      typeof input.manualStyleOverride === 'string' ? input.manualStyleOverride : '',
    sampleText:
      typeof input.sampleText === 'string' && input.sampleText.length > 0
        ? input.sampleText
        : DEFAULT_SAMPLE_TEXT,
    stability: sanitizeStability(input.stability),
    customTunings: sanitizeCustomTunings(input.customTunings, []),
    createdAt,
    updatedAt,
  };
}

/** Ensures presets loaded from disk (including legacy files) expose full, valid fields. */
function normalizeStoredPreset(raw: Record<string, unknown>): VoicePreset {
  const now = new Date().toISOString();
  const id =
    typeof raw.id === 'string' &&
    raw.id.trim().length > 0 &&
    raw.id.trim().length <= 80 &&
    !PRESET_ID_UNSAFE_RE.test(raw.id.trim()) &&
    raw.id.trim() !== '.' &&
    raw.id.trim() !== '..' &&
    !raw.id.trim().includes('..')
      ? raw.id.trim()
      : `preset-${crypto.randomUUID().slice(0, 8)}`;
  const createdAt = sanitizeIsoTimestamp(raw.createdAt, now);
  const updatedAt = sanitizeIsoTimestamp(raw.updatedAt, createdAt);
  return {
    id,
    name:
      typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : '保存済みプリセット',
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    tags: sanitizeTags(raw.tags, []),
    favorite: Boolean(raw.favorite),
    model:
      typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : DEFAULT_MODEL,
    mode: raw.mode === 'multi' ? 'multi' : 'single',
    voiceName:
      typeof raw.voiceName === 'string' && raw.voiceName.trim()
        ? raw.voiceName.trim()
        : DEFAULT_VOICE,
    speakers: sanitizeSpeakers(raw.speakers, DEFAULT_SPEAKERS),
    temperature: sanitizeTemperature(raw.temperature, 0.7),
    useTemperature: raw.useTemperature !== false,
    controls: sanitizeControls(raw.controls, DEFAULT_CONTROLS),
    useManualStyleOverride: Boolean(raw.useManualStyleOverride),
    manualStyleOverride: typeof raw.manualStyleOverride === 'string' ? raw.manualStyleOverride : '',
    sampleText: typeof raw.sampleText === 'string' ? raw.sampleText : DEFAULT_SAMPLE_TEXT,
    stability: sanitizeStability(raw.stability),
    customTunings: sanitizeCustomTunings(raw.customTunings, []),
    createdAt,
    updatedAt,
  };
}

function sanitizeTakeStabilitySummary(value: unknown): TakeStabilitySummary | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.applied !== 'boolean') return null;
  const numOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  const nonNegInt = (v: unknown, fb: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : fb;

  return {
    applied: value.applied,
    seed: numOrNull(value.seed),
    temperature: numOrNull(value.temperature),
    candidatesRequested: nonNegInt(value.candidatesRequested, 1),
    candidatesSucceeded: nonNegInt(value.candidatesSucceeded, 1),
    chosenIndex: nonNegInt(value.chosenIndex, 0),
    anchorUsed: Boolean(value.anchorUsed),
    driftDistance: numOrNull(value.driftDistance),
    driftWarning: Boolean(value.driftWarning),
    loudnessNormalized: Boolean(value.loudnessNormalized),
    cacheHit: Boolean(value.cacheHit),
  };
}

function normalizeStoredTake(item: unknown): TakeRecord | null {
  if (!isPlainObject(item)) return null;
  if (
    typeof item.id !== 'string' ||
    !TAKE_ID_RE.test(item.id) ||
    typeof item.createdAt !== 'string' ||
    Number.isNaN(Date.parse(item.createdAt)) ||
    typeof item.presetName !== 'string' ||
    typeof item.model !== 'string' ||
    (item.mode !== 'single' && item.mode !== 'multi') ||
    typeof item.voiceSummary !== 'string' ||
    (item.temperature !== null &&
      (typeof item.temperature !== 'number' || !Number.isFinite(item.temperature))) ||
    typeof item.script !== 'string' ||
    typeof item.compiledStyle !== 'string' ||
    typeof item.audioUrl !== 'string' ||
    !TAKE_AUDIO_URL_RE.test(item.audioUrl) ||
    typeof item.byteLength !== 'number' ||
    !Number.isFinite(item.byteLength) ||
    item.byteLength < 0 ||
    typeof item.durationSec !== 'number' ||
    !Number.isFinite(item.durationSec) ||
    item.durationSec < 0 ||
    typeof item.latencyMs !== 'number' ||
    !Number.isFinite(item.latencyMs) ||
    item.latencyMs < 0
  ) {
    return null;
  }

  const fingerprint = isValidFingerprint(item.fingerprint)
    ? {
        ...item.fingerprint,
        bandEnergies: [...item.fingerprint.bandEnergies],
      }
    : null;
  const seed =
    typeof item.seed === 'number' && Number.isFinite(item.seed) ? item.seed : null;
  const effectiveTemperature =
    typeof item.effectiveTemperature === 'number' && Number.isFinite(item.effectiveTemperature)
      ? item.effectiveTemperature
      : null;
  const stability = sanitizeTakeStabilitySummary(item.stability);

  return {
    id: item.id,
    createdAt: item.createdAt,
    presetId: typeof item.presetId === 'string' ? item.presetId : null,
    presetName: item.presetName,
    model: item.model,
    mode: item.mode,
    voiceSummary: item.voiceSummary,
    temperature: item.temperature,
    script: item.script,
    compiledStyle: item.compiledStyle,
    audioUrl: item.audioUrl,
    byteLength: item.byteLength,
    durationSec: item.durationSec,
    latencyMs: item.latencyMs,
    ...(item.fingerprint !== undefined ? { fingerprint } : {}),
    ...(item.seed !== undefined ? { seed } : {}),
    ...(item.effectiveTemperature !== undefined ? { effectiveTemperature } : {}),
    ...(item.stability !== undefined ? { stability } : {}),
  };
}

export class LocalStore {
  private readonly dataDir: string;
  private readonly presetsPath: string;
  private readonly historyPath: string;
  private readonly audioDir: string;
  private initPromise: Promise<void> | null = null;
  private presetsQueue: Promise<void> = Promise.resolve();
  private historyQueue: Promise<void> = Promise.resolve();

  constructor(baseDir: string) {
    this.dataDir = path.join(baseDir, 'data');
    this.presetsPath = path.join(this.dataDir, 'presets.json');
    this.historyPath = path.join(this.dataDir, 'history.json');
    this.audioDir = path.join(this.dataDir, 'audio');
  }

  async ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInitialize().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    await fs.mkdir(this.audioDir, { recursive: true });
    await Promise.all([
      cleanupOrphanedTempFiles(this.dataDir),
      cleanupOrphanedTempFiles(this.audioDir),
    ]);
    try {
      await fs.access(this.presetsPath);
    } catch {
      const starters = createStarterPresets();
      await writeJsonAtomic(this.presetsPath, starters);
    }
    try {
      await fs.access(this.historyPath);
    } catch {
      await writeJsonAtomic(this.historyPath, []);
    }
  }

  async flush(): Promise<void> {
    await Promise.allSettled([this.presetsQueue, this.historyQueue]);
  }

  private runWithPresetsLock<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.presetsQueue.then(fn, fn);
    this.presetsQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  private runWithHistoryLock<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.historyQueue.then(fn, fn);
    this.historyQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  private async readPresetsUnlocked(): Promise<VoicePreset[]> {
    await this.ensureInitialized();
    let raw: string;
    try {
      raw = await fs.readFile(this.presetsPath, 'utf8');
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') throw err;
      // The file can disappear after boot (external cleanup/AV, or a failed
      // corruption-recovery rename). Re-seed instead of failing until restart.
      const starters = createStarterPresets();
      await writeJsonAtomic(this.presetsPath, starters);
      return starters;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const backup = await quarantineCorruptFile(this.presetsPath);
      console.error(
        `Corrupted presets.json detected; backed up to ${backup ?? '(failed)'} and restored starter presets.`,
        err
      );
      const starters = createStarterPresets();
      await writeJsonAtomic(this.presetsPath, starters);
      return starters;
    }
    if (!Array.isArray(parsed)) return [];
    const seenIds = new Set<string>();
    const normalized: VoicePreset[] = [];
    let dirty = false;
    for (const entry of parsed) {
      if (!isPlainObject(entry)) {
        dirty = true;
        continue;
      }
      const hadValidId = isValidSafeId(entry.id);
      const preset = normalizeStoredPreset(entry);
      if (!hadValidId) {
        dirty = true;
      }
      if (seenIds.has(preset.id)) {
        preset.id = sanitizePresetId(null, seenIds);
        dirty = true;
      }
      seenIds.add(preset.id);
      normalized.push(preset);
    }
    if (dirty) {
      await writeJsonAtomic(this.presetsPath, normalized);
    }
    return normalized;
  }

  private async readTakesUnlocked(): Promise<TakeRecord[]> {
    await this.ensureInitialized();
    let raw: string;
    try {
      raw = await fs.readFile(this.historyPath, 'utf8');
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') throw err;
      // Same runtime-disappearance self-heal as presets: recreate an empty history.
      await writeJsonAtomic(this.historyPath, []);
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const backup = await quarantineCorruptFile(this.historyPath);
      console.error(
        `Corrupted history.json detected; backed up to ${backup ?? '(failed)'} and reset history.`,
        err
      );
      await writeJsonAtomic(this.historyPath, []);
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const seenIds = new Set<string>();
    const normalized: TakeRecord[] = [];
    let dirty = false;
    for (const item of parsed) {
      const take = normalizeStoredTake(item);
      if (!take || seenIds.has(take.id)) {
        dirty = true;
        continue;
      }
      seenIds.add(take.id);
      normalized.push(take);
    }
    if (dirty) {
      await writeJsonAtomic(this.historyPath, normalized);
    }
    return normalized;
  }

  async listPresets(): Promise<VoicePreset[]> {
    return this.runWithPresetsLock(() => this.readPresetsUnlocked());
  }

  async createPreset(input: unknown): Promise<VoicePreset> {
    if (!isPlainObject(input)) {
      throw new StoreValidationError('プリセットデータはオブジェクトである必要があります。');
    }
    return this.runWithPresetsLock(async () => {
      const presets = await this.readPresetsUnlocked();
      const existingIds = new Set(presets.map((p) => p.id));
      const now = new Date().toISOString();
      const id = sanitizePresetId(input.id, existingIds);

      const preset = buildPresetFromInput(input, id, '新しい声プリセット', now, now);
      presets.unshift(preset);
      await writeJsonAtomic(this.presetsPath, presets);
      return preset;
    });
  }

  async updatePreset(id: string, patch: unknown): Promise<VoicePreset | null> {
    if (!isPlainObject(patch)) {
      throw new StoreValidationError('更新データはオブジェクトである必要があります。');
    }
    return this.runWithPresetsLock(async () => {
      const presets = await this.readPresetsUnlocked();
      const idx = presets.findIndex((p) => p.id === id);
      if (idx === -1) return null;

      const existing = presets[idx];
      const updated: VoicePreset = {
        id: existing.id,
        name:
          typeof patch.name === 'string' && patch.name.trim()
            ? patch.name.trim()
            : existing.name,
        description:
          typeof patch.description === 'string'
            ? patch.description.trim()
            : existing.description,
        tags: patch.tags !== undefined ? sanitizeTags(patch.tags, existing.tags) : [...existing.tags],
        favorite: typeof patch.favorite === 'boolean' ? patch.favorite : existing.favorite,
        model:
          typeof patch.model === 'string' && patch.model.trim()
            ? patch.model.trim()
            : existing.model,
        mode:
          patch.mode === 'multi' || patch.mode === 'single' ? patch.mode : existing.mode,
        voiceName:
          typeof patch.voiceName === 'string' && patch.voiceName.trim()
            ? patch.voiceName.trim()
            : existing.voiceName,
        speakers:
          patch.speakers !== undefined
            ? sanitizeSpeakers(patch.speakers, existing.speakers)
            : existing.speakers.map((s) => ({ ...s })),
        temperature:
          patch.temperature !== undefined
            ? sanitizeTemperature(patch.temperature, existing.temperature)
            : existing.temperature,
        useTemperature:
          typeof patch.useTemperature === 'boolean'
            ? patch.useTemperature
            : existing.useTemperature,
        controls:
          patch.controls !== undefined
            ? sanitizeControls(patch.controls, existing.controls)
            : { ...existing.controls, emotions: [...existing.controls.emotions] },
        useManualStyleOverride:
          typeof patch.useManualStyleOverride === 'boolean'
            ? patch.useManualStyleOverride
            : existing.useManualStyleOverride,
        manualStyleOverride:
          typeof patch.manualStyleOverride === 'string'
            ? patch.manualStyleOverride
            : existing.manualStyleOverride,
        sampleText:
          typeof patch.sampleText === 'string' ? patch.sampleText : existing.sampleText,
        stability:
          patch.stability !== undefined
            ? sanitizeStability(patch.stability, existing.stability)
            : cloneStability(existing.stability),
        customTunings:
          patch.customTunings !== undefined
            ? sanitizeCustomTunings(patch.customTunings, existing.customTunings)
            : existing.customTunings.map(cloneCustomTuning),
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
      };

      presets[idx] = updated;
      await writeJsonAtomic(this.presetsPath, presets);
      return updated;
    });
  }

  async deletePreset(id: string): Promise<boolean> {
    return this.runWithPresetsLock(async () => {
      const presets = await this.readPresetsUnlocked();
      const next = presets.filter((p) => p.id !== id);
      if (next.length === presets.length) return false;
      await writeJsonAtomic(this.presetsPath, next);
      return true;
    });
  }

  async importPresets(incoming: unknown[], replace = false): Promise<VoicePreset[]> {
    return this.runWithPresetsLock(async () => {
      const existing = replace ? [] : await this.readPresetsUnlocked();
      const existingIds = new Set(existing.map((p) => p.id));
      const now = new Date().toISOString();

      const imported: VoicePreset[] = [];
      for (const item of incoming) {
        if (!isPlainObject(item)) {
          throw new StoreValidationError('インポート配列の要素はオブジェクトである必要があります。');
        }
        const id = sanitizePresetId(item.id, existingIds);
        existingIds.add(id);

        const createdAt = sanitizeIsoTimestamp(item.createdAt, now);
        imported.push(
          buildPresetFromInput(item, id, 'インポート済みプリセット', createdAt, now)
        );
      }

      const merged = [...imported, ...existing];
      await writeJsonAtomic(this.presetsPath, merged);
      return merged;
    });
  }

  async listTakes(): Promise<TakeRecord[]> {
    return this.runWithHistoryLock(() => this.readTakesUnlocked());
  }

  async saveTake(
    record: Omit<TakeRecord, 'id' | 'createdAt' | 'audioUrl' | 'byteLength'>,
    wavBuffer: Buffer
  ): Promise<TakeRecord> {
    return this.runWithHistoryLock(async () => {
      await this.ensureInitialized();
      const id = `take-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const filename = `${id}.wav`;
      const wavPath = path.join(this.audioDir, filename);
      await writeFileAtomic(wavPath, wavBuffer);

      const take: TakeRecord = {
        ...record,
        id,
        createdAt: new Date().toISOString(),
        audioUrl: `/api/audio/${filename}`,
        byteLength: wavBuffer.length,
      };

      const takes = await this.readTakesUnlocked();
      takes.unshift(take);
      // Keep up to MAX_TAKES recent takes; prune older audio files only AFTER history.json persists
      const kept = takes.slice(0, MAX_TAKES);
      const pruned = takes.slice(MAX_TAKES);

      try {
        await writeJsonAtomic(this.historyPath, kept);
      } catch (err) {
        await fs.unlink(wavPath).catch(() => undefined);
        throw err;
      }

      for (const old of pruned) {
        const safePath = this.resolveAudioPath(path.basename(old.audioUrl));
        if (safePath) {
          await fs.unlink(safePath).catch(() => undefined);
        }
      }
      return take;
    });
  }

  async deleteTake(id: string): Promise<boolean> {
    return this.runWithHistoryLock(async () => {
      const takes = await this.readTakesUnlocked();
      const target = takes.find((t) => t.id === id);
      if (!target) return false;
      const next = takes.filter((t) => t.id !== id);
      await writeJsonAtomic(this.historyPath, next);
      const safePath = this.resolveAudioPath(path.basename(target.audioUrl));
      if (safePath) {
        await fs.unlink(safePath).catch(() => undefined);
      }
      return true;
    });
  }

  resolveAudioPath(filename: string): string | null {
    // Strictly allow only safe take-*.wav filenames
    if (!/^[a-zA-Z0-9_-]+\.wav$/.test(filename)) {
      return null;
    }
    return path.join(this.audioDir, filename);
  }
}
