import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import zlib from 'node:zlib';
import { DEFAULT_CONTROLS } from '../shared/catalog';
import { isValidCorpusPresetId, resolveCorpusEntries } from '../shared/corpus/ita';
import {
  buildCoeiroinkTranscripts,
  buildDatasetManifest,
  buildDatasetReadme,
  buildGptSovitsRewriteScript,
  buildGptSovitsTrainList,
  buildLjspeech3MetadataCsv,
  buildPiperMetadataCsv,
  buildSbv2EsdList,
  buildTranscriptsJsonl,
  isValidDatasetFormatId,
  sanitizeSpeakerSlug,
} from '../shared/datasetFormats';
import { clampSlider, compileStyleInstruction } from '../shared/promptCompiler';
import {
  canonicalEmotionIds,
  cloneStability,
  derivePresetSeed,
  hasVoiceSpectrum,
  isValidFingerprint,
  MAX_STABILITY_CANDIDATES,
  MAX_STABILITY_SEED,
  sanitizeStability,
} from '../shared/stability';
import type {
  CorpusPresetId,
  CreateDatasetJobRequest,
  DatasetFormatId,
  DatasetJobDetail,
  DatasetJobOptions,
  DatasetJobStats,
  DatasetJobStatus,
  DatasetJobSummary,
  DatasetPresetSnapshot,
  DatasetUtterance,
  GenerateTtsRequest,
  StabilitySettings,
  VoiceFingerprint,
} from '../shared/types';
import {
  detectFfmpeg,
  extractPcmFromWav,
  postProcessDatasetWav,
  resampleWavWithFfmpeg,
  wrapPcmAsWav,
} from './audio';
import {
  cleanupOrphanedTempFiles,
  isPlainObject,
  quarantineCorruptFile,
  writeFileAtomic,
  writeJsonAtomic,
} from './fsUtil';
import { GeminiApiError, type TtsGenerationResult } from './gemini';
import type { LocalStore } from './store';
import { generateStabilizedTts, type StabilizedGenerateOptions } from './ttsService';
import { writeZipToStream, type ZipEntryInput } from './zip';

const JOB_ID_RE = /^ds-[a-z0-9-]+$/;
const UTTERANCE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_API_RETRIES = 5;
const MAX_RETRY_DELAY_MS = 120_000;
const PAUSE_RETRY_AFTER_THRESHOLD_MS = 300_000;
const MAX_QUALITY_RETRIES = 2;
const MAX_UTTERANCES_PER_JOB = 5000;
const MAX_UTTERANCE_CHARS = 2000;
const RVC_SILENCE_SEC = 0.3;
const RETRY_SEED_STRIDE = 1000003;
const MAX_PROJECTED_ZIP_BYTES = 1.5 * 1024 * 1024 * 1024;

function sanitizeJobErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/[A-Za-z]:[\\/][^\s:]+|\/[^\s:]+/g, '[path]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .slice(0, 300);
}

export class DatasetHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'DatasetHttpError';
    this.status = status;
  }
}

export interface DatasetJobDeps {
  generate?: (
    req: GenerateTtsRequest,
    options?: StabilizedGenerateOptions
  ) => Promise<TtsGenerationResult>;
  detectFfmpeg?: () => Promise<boolean>;
  resample?: (wavBuffer: Buffer, targetSampleRate: number, signal?: AbortSignal) => Promise<Buffer>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => Date;
}

export interface DatasetDownloadOptions {
  formats?: DatasetFormatId[];
  sbv2SampleRate?: 24000 | 44100;
  rvcSampleRate?: 24000 | 40000 | 48000;
  speakerSlug?: string;
}

export interface PreparedDatasetZip {
  filename: string;
  rootDir: string;
  job: DatasetJobDetail;
  formats: DatasetFormatId[];
  speakerSlug: string;
  sbv2SampleRate: 24000 | 44100;
  rvcSampleRate: 24000 | 40000 | 48000;
  includedUtterances: DatasetUtterance[];
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('処理が中断されました。');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      const err = new Error('処理が中断されました。');
      err.name = 'AbortError';
      reject(err);
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeStats(job: DatasetJobDetail): DatasetJobStats {
  const total = job.utterances.length;
  let done = 0;
  let failed = 0;
  let pending = 0;
  let running = 0;
  let flagged = 0;
  let totalDurationSec = 0;
  let latencySum = 0;
  let latencyCount = 0;

  for (const u of job.utterances) {
    if (u.status === 'done') {
      done += 1;
      totalDurationSec += u.durationSec ?? 0;
      if (u.flags.length > 0) flagged += 1;
      if (typeof u.latencyMs === 'number' && u.latencyMs > 0) {
        latencySum += u.latencyMs;
        latencyCount += 1;
      }
    } else if (u.status === 'failed') {
      failed += 1;
    } else if (u.status === 'running') {
      running += 1;
    } else {
      pending += 1;
    }
  }

  const avgLatencyMs = latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0;
  const remaining = pending + running;
  let etaSec: number | null = null;
  if (remaining > 0 && avgLatencyMs > 0) {
    const perItemMs = Math.max(avgLatencyMs / Math.max(1, job.options.concurrency), job.options.minIntervalMs);
    etaSec = Math.ceil((remaining * perItemMs) / 1000);
  }

  return {
    total,
    done,
    failed,
    pending,
    running,
    flagged,
    totalDurationSec: Number(totalDurationSec.toFixed(2)),
    avgLatencyMs,
    etaSec,
  };
}

function toSummary(job: DatasetJobDetail): DatasetJobSummary {
  const { utterances: _utterances, ...rest } = job;
  return {
    ...rest,
    stats: computeStats(job),
  };
}

function cloneDetail(job: DatasetJobDetail): DatasetJobDetail {
  return {
    ...job,
    stats: computeStats(job),
    preset: {
      ...job.preset,
      controls: { ...job.preset.controls, emotions: [...job.preset.controls.emotions] },
      stability: cloneStability(job.preset.stability),
    },
    options: { ...job.options, formats: [...job.options.formats] },
    anchorFingerprint: job.anchorFingerprint
      ? {
          ...job.anchorFingerprint,
          bandEnergies: [...job.anchorFingerprint.bandEnergies],
        }
      : null,
    utterances: job.utterances.map((u) => ({ ...u, flags: [...u.flags] })),
  };
}

function isDatasetJobDetail(value: unknown): value is DatasetJobDetail {
  return (
    isPlainObject(value) &&
    typeof value.id === 'string' &&
    JOB_ID_RE.test(value.id) &&
    typeof value.status === 'string' &&
    Array.isArray(value.utterances) &&
    isPlainObject(value.preset) &&
    isPlainObject(value.options)
  );
}

const VALID_JOB_STATUSES = new Set<DatasetJobStatus>([
  'queued',
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled',
]);

const VALID_UTTERANCE_STATUSES = new Set<DatasetUtterance['status']>([
  'pending',
  'running',
  'done',
  'failed',
]);

const VALID_UTTERANCE_SUBSETS = new Set<DatasetUtterance['subset']>([
  'emotion',
  'recitation',
  'custom',
]);

const VALID_QUALITY_FLAGS = new Set<DatasetUtterance['flags'][number]>([
  'too_short',
  'too_long',
  'near_silent',
  'clipping',
]);

function normalizeLoadedJob(job: DatasetJobDetail): boolean {
  let dirty = false;
  const fallbackNow = new Date().toISOString();
  if (typeof job.createdAt !== 'string' || Number.isNaN(Date.parse(job.createdAt))) {
    job.createdAt = fallbackNow;
    dirty = true;
  }
  if (typeof job.updatedAt !== 'string' || Number.isNaN(Date.parse(job.updatedAt))) {
    job.updatedAt = job.createdAt;
    dirty = true;
  }
  if (!VALID_JOB_STATUSES.has(job.status)) {
    job.status = 'paused';
    job.pauseReason =
      'ジョブ状態が不正だったため一時停止として復元しました。内容を確認してから再開してください。';
    dirty = true;
  }
  if (!Array.isArray(job.options.formats)) {
    job.options.formats = [];
    dirty = true;
  } else {
    const validFormats = job.options.formats.filter(
      (f): f is DatasetFormatId => typeof f === 'string' && isValidDatasetFormatId(f)
    );
    if (validFormats.length !== job.options.formats.length) {
      job.options.formats = validFormats;
      dirty = true;
    }
  }
  if (
    typeof job.options.corpusPreset !== 'string' ||
    !isValidCorpusPresetId(job.options.corpusPreset)
  ) {
    job.options.corpusPreset = 'custom';
    dirty = true;
  }
  if (
    job.options.temperatureOverride !== undefined &&
    job.options.temperatureOverride !== null
  ) {
    const rawOverride = job.options.temperatureOverride;
    const safeOverride =
      typeof rawOverride === 'number' && Number.isFinite(rawOverride)
        ? Math.max(0, Math.min(2, Number(rawOverride.toFixed(2))))
        : null;
    if (safeOverride !== rawOverride) {
      job.options.temperatureOverride = safeOverride;
      dirty = true;
    }
  }
  if (
    job.options.stabilityCandidates !== undefined &&
    job.options.stabilityCandidates !== null
  ) {
    const rawCandidates = job.options.stabilityCandidates;
    const safeCandidates =
      typeof rawCandidates === 'number' && Number.isFinite(rawCandidates)
        ? Math.max(1, Math.min(MAX_STABILITY_CANDIDATES, Math.floor(rawCandidates)))
        : null;
    if (safeCandidates !== rawCandidates) {
      job.options.stabilityCandidates = safeCandidates;
      dirty = true;
    }
  }
  const safeSlug = sanitizeSpeakerSlug(
    typeof job.options.speakerSlug === 'string' ? job.options.speakerSlug : '',
    typeof job.preset.voiceName === 'string' ? job.preset.voiceName : 'speaker'
  );
  if (job.options.speakerSlug !== safeSlug) {
    job.options.speakerSlug = safeSlug;
    dirty = true;
  }
  const safeConcurrency =
    typeof job.options.concurrency === 'number' && Number.isFinite(job.options.concurrency)
      ? Math.max(1, Math.min(3, Math.floor(job.options.concurrency)))
      : 1;
  if (job.options.concurrency !== safeConcurrency) {
    job.options.concurrency = safeConcurrency;
    dirty = true;
  }
  const safeInterval =
    typeof job.options.minIntervalMs === 'number' && Number.isFinite(job.options.minIntervalMs)
      ? Math.max(0, Math.min(60000, Math.floor(job.options.minIntervalMs)))
      : 1500;
  if (job.options.minIntervalMs !== safeInterval) {
    job.options.minIntervalMs = safeInterval;
    dirty = true;
  }
  const safeSbv2Rate: 24000 | 44100 = job.options.sbv2SampleRate === 44100 ? 44100 : 24000;
  if (job.options.sbv2SampleRate !== safeSbv2Rate) {
    job.options.sbv2SampleRate = safeSbv2Rate;
    dirty = true;
  }
  const safeRvcRate: 24000 | 40000 | 48000 =
    job.options.rvcSampleRate === 40000 || job.options.rvcSampleRate === 48000
      ? job.options.rvcSampleRate
      : 24000;
  if (job.options.rvcSampleRate !== safeRvcRate) {
    job.options.rvcSampleRate = safeRvcRate;
    dirty = true;
  }
  const safeMaxRetries =
    typeof job.options.maxQualityRetries === 'number' &&
    Number.isFinite(job.options.maxQualityRetries)
      ? Math.max(0, Math.min(5, Math.floor(job.options.maxQualityRetries)))
      : MAX_QUALITY_RETRIES;
  if (job.options.maxQualityRetries !== safeMaxRetries) {
    job.options.maxQualityRetries = safeMaxRetries;
    dirty = true;
  }

  if (typeof job.preset.id !== 'string') {
    job.preset.id = '';
    dirty = true;
  }
  if (typeof job.preset.name !== 'string' || !job.preset.name.trim()) {
    job.preset.name = '保存済みジョブ';
    dirty = true;
  }
  if (typeof job.preset.model !== 'string' || !job.preset.model.trim()) {
    job.preset.model = 'gemini-3.8-flash-tts';
    dirty = true;
  }
  if (job.preset.mode !== 'single') {
    job.preset.mode = 'single';
    dirty = true;
  }
  if (typeof job.preset.voiceName !== 'string' || !job.preset.voiceName.trim()) {
    job.preset.voiceName = 'Kore';
    dirty = true;
  }
  const safePresetTemp =
    typeof job.preset.temperature === 'number' && Number.isFinite(job.preset.temperature)
      ? Math.max(0, Math.min(2, Number(job.preset.temperature.toFixed(2))))
      : 0.7;
  if (job.preset.temperature !== safePresetTemp) {
    job.preset.temperature = safePresetTemp;
    dirty = true;
  }
  if (typeof job.preset.useTemperature !== 'boolean') {
    job.preset.useTemperature = true;
    dirty = true;
  }
  if (typeof job.preset.useManualStyleOverride !== 'boolean') {
    job.preset.useManualStyleOverride = false;
    dirty = true;
  }
  if (typeof job.preset.manualStyleOverride !== 'string') {
    job.preset.manualStyleOverride = '';
    dirty = true;
  }
  if (typeof job.preset.compiledStyle !== 'string') {
    job.preset.compiledStyle = '';
    dirty = true;
  }

  const rawControls = isPlainObject(job.preset.controls) ? job.preset.controls : null;
  const normalizedControls = {
    pace:
      rawControls && typeof rawControls.pace === 'number'
        ? clampSlider(rawControls.pace, -2, 2)
        : DEFAULT_CONTROLS.pace,
    pitchTone:
      rawControls && typeof rawControls.pitchTone === 'number'
        ? clampSlider(rawControls.pitchTone, -2, 2)
        : DEFAULT_CONTROLS.pitchTone,
    energy:
      rawControls && typeof rawControls.energy === 'number'
        ? clampSlider(rawControls.energy, -2, 2)
        : DEFAULT_CONTROLS.energy,
    expressiveness:
      rawControls && typeof rawControls.expressiveness === 'number'
        ? clampSlider(rawControls.expressiveness, -2, 2)
        : DEFAULT_CONTROLS.expressiveness,
    intimacy:
      rawControls && typeof rawControls.intimacy === 'number'
        ? clampSlider(rawControls.intimacy, -1, 1)
        : DEFAULT_CONTROLS.intimacy,
    emotions:
      rawControls && Array.isArray(rawControls.emotions)
        ? canonicalEmotionIds(rawControls.emotions)
        : [...DEFAULT_CONTROLS.emotions],
    role: rawControls && typeof rawControls.role === 'string' ? rawControls.role : DEFAULT_CONTROLS.role,
    accent: rawControls && typeof rawControls.accent === 'string' ? rawControls.accent : DEFAULT_CONTROLS.accent,
    customStyle:
      rawControls && typeof rawControls.customStyle === 'string'
        ? rawControls.customStyle
        : DEFAULT_CONTROLS.customStyle,
  };
  if (JSON.stringify(rawControls) !== JSON.stringify(normalizedControls)) {
    dirty = true;
  }
  job.preset.controls = normalizedControls;

  const rawStability = job.preset.stability;
  const normalizedStability = sanitizeStability(rawStability);
  if (JSON.stringify(rawStability) !== JSON.stringify(normalizedStability)) {
    dirty = true;
  }
  job.preset.stability = normalizedStability;

  if (job.anchorFingerprint !== undefined && job.anchorFingerprint !== null) {
    if (!isValidFingerprint(job.anchorFingerprint)) {
      job.anchorFingerprint = null;
      dirty = true;
    }
  }

  const seenUtteranceIds = new Set<string>();
  const normalizedUtterances: DatasetUtterance[] = [];
  for (const raw of job.utterances) {
    if (
      !isPlainObject(raw) ||
      typeof raw.id !== 'string' ||
      !UTTERANCE_ID_RE.test(raw.id) ||
      typeof raw.text !== 'string'
    ) {
      dirty = true;
      continue;
    }
    const lowerId = raw.id.toLowerCase();
    if (seenUtteranceIds.has(lowerId)) {
      dirty = true;
      continue;
    }
    seenUtteranceIds.add(lowerId);
    const subset = VALID_UTTERANCE_SUBSETS.has(raw.subset) ? raw.subset : 'custom';
    const status = VALID_UTTERANCE_STATUSES.has(raw.status) ? raw.status : 'pending';
    const attempts =
      typeof raw.attempts === 'number' && Number.isFinite(raw.attempts) && raw.attempts >= 0
        ? Math.floor(raw.attempts)
        : 0;
    const rawFlags = Array.isArray(raw.flags) ? raw.flags : [];
    const flags = rawFlags.filter((f): f is DatasetUtterance['flags'][number] =>
      VALID_QUALITY_FLAGS.has(f)
    );
    const rawDuration = raw.durationSec;
    const durationSec =
      rawDuration === undefined
        ? undefined
        : typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
          ? rawDuration
          : undefined;
    const rawLatency = raw.latencyMs;
    const latencyMs =
      rawLatency === undefined
        ? undefined
        : typeof rawLatency === 'number' && Number.isFinite(rawLatency) && rawLatency >= 0
          ? rawLatency
          : undefined;
    const rawRmsDb = raw.rmsDb;
    const rmsDb =
      rawRmsDb === undefined
        ? undefined
        : typeof rawRmsDb === 'number' && Number.isFinite(rawRmsDb)
          ? rawRmsDb
          : undefined;
    const rawPeakDb = raw.peakDb;
    const peakDb =
      rawPeakDb === undefined
        ? undefined
        : typeof rawPeakDb === 'number' && Number.isFinite(rawPeakDb)
          ? rawPeakDb
          : undefined;
    const rawClipping = raw.clippingRatio;
    const clippingRatio =
      rawClipping === undefined
        ? undefined
        : typeof rawClipping === 'number' && Number.isFinite(rawClipping) && rawClipping >= 0
          ? rawClipping
          : undefined;
    const rawDrift = raw.driftDistance;
    const driftDistance =
      rawDrift === undefined
        ? undefined
        : typeof rawDrift === 'number' && Number.isFinite(rawDrift) && rawDrift >= 0
          ? rawDrift
          : undefined;
    const error = typeof raw.error === 'string' ? raw.error : undefined;
    const driftWarning =
      typeof raw.driftWarning === 'boolean' ? raw.driftWarning : undefined;
    const qualityRetries =
      typeof raw.qualityRetries === 'number' &&
      Number.isFinite(raw.qualityRetries) &&
      raw.qualityRetries >= 0
        ? Math.floor(raw.qualityRetries)
        : undefined;
    const updatedAt =
      typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
        ? raw.updatedAt
        : undefined;
    if (
      subset !== raw.subset ||
      status !== raw.status ||
      attempts !== raw.attempts ||
      durationSec !== rawDuration ||
      latencyMs !== rawLatency ||
      rmsDb !== rawRmsDb ||
      peakDb !== rawPeakDb ||
      clippingRatio !== rawClipping ||
      driftDistance !== rawDrift ||
      error !== raw.error ||
      driftWarning !== raw.driftWarning ||
      qualityRetries !== raw.qualityRetries ||
      updatedAt !== raw.updatedAt ||
      !Array.isArray(raw.flags) ||
      flags.length !== rawFlags.length
    ) {
      dirty = true;
    }
    normalizedUtterances.push({
      ...raw,
      subset,
      status,
      attempts,
      durationSec,
      latencyMs,
      rmsDb,
      peakDb,
      clippingRatio,
      driftDistance,
      error,
      driftWarning,
      qualityRetries,
      updatedAt,
      flags,
    });
  }
  job.utterances = normalizedUtterances;
  return dirty;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function formatTimestampForPath(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export class DatasetJobManager {
  private readonly datasetsDir: string;
  private readonly store: LocalStore;
  private readonly generate: NonNullable<DatasetJobDeps['generate']>;
  private readonly checkFfmpeg: NonNullable<DatasetJobDeps['detectFfmpeg']>;
  private readonly resample: NonNullable<DatasetJobDeps['resample']>;
  private readonly sleep: NonNullable<DatasetJobDeps['sleep']>;
  private readonly now: NonNullable<DatasetJobDeps['now']>;

  private readonly jobs = new Map<string, DatasetJobDetail>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly runners = new Map<string, Promise<void>>();
  private readonly persistQueues = new Map<string, Promise<void>>();
  private readonly jobLocks = new Map<string, Promise<void>>();
  private readonly activeDownloads = new Map<string, number>();
  private readonly activePrepared = new WeakSet<PreparedDatasetZip>();
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  private shuttingDown = false;

  constructor(baseDir: string, store: LocalStore, deps?: DatasetJobDeps) {
    this.datasetsDir = path.join(baseDir, 'data', 'datasets');
    this.store = store;
    this.generate = deps?.generate ?? generateStabilizedTts;
    this.checkFfmpeg = deps?.detectFfmpeg ?? detectFfmpeg;
    this.resample = deps?.resample ?? resampleWavWithFfmpeg;
    this.sleep = deps?.sleep ?? defaultSleep;
    this.now = deps?.now ?? (() => new Date());
  }

  private jobDir(jobId: string): string {
    return path.join(this.datasetsDir, jobId);
  }

  private jobFile(jobId: string): string {
    return path.join(this.jobDir(jobId), 'job.json');
  }

  private wavDir(jobId: string): string {
    return path.join(this.jobDir(jobId), 'wavs');
  }

  private wavFile(jobId: string, utteranceId: string): string {
    return path.join(this.wavDir(jobId), `${utteranceId}.wav`);
  }

  private assertJobId(jobId: string): void {
    if (!JOB_ID_RE.test(jobId)) {
      throw new DatasetHttpError(400, '不正なジョブIDです。');
    }
  }

  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  private withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.jobLocks.get(jobId) ?? Promise.resolve();
    const task = prev.then(fn, fn);
    const tail = task.then(
      () => undefined,
      () => undefined
    );
    this.jobLocks.set(jobId, tail);
    return task.finally(() => {
      if (this.jobLocks.get(jobId) === tail) {
        this.jobLocks.delete(jobId);
      }
    });
  }

  private persistJob(job: DatasetJobDetail): Promise<void> {
    if (!this.jobs.has(job.id)) {
      return Promise.resolve();
    }
    job.updatedAt = this.now().toISOString();
    job.stats = computeStats(job);
    const snapshot = cloneDetail(job);
    const prev = this.persistQueues.get(job.id) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (!this.jobs.has(job.id)) return;
        await writeJsonAtomic(this.jobFile(job.id), snapshot);
      });
    this.persistQueues.set(job.id, next);
    return next.finally(() => {
      if (this.persistQueues.get(job.id) === next) {
        this.persistQueues.delete(job.id);
      }
    });
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = this.doInitialize()
        .then(() => {
          this.initialized = true;
        })
        .catch((err) => {
          this.initPromise = null;
          throw err;
        });
    }
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    await fs.mkdir(this.datasetsDir, { recursive: true });

    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.datasetsDir);
    } catch {
      entries = [];
    }

    for (const entry of entries) {
      if (!JOB_ID_RE.test(entry)) continue;
      await Promise.all([
        cleanupOrphanedTempFiles(this.jobDir(entry)),
        cleanupOrphanedTempFiles(this.wavDir(entry)),
      ]);
      const file = this.jobFile(entry);
      let job: DatasetJobDetail;
      let dirty = false;
      try {
        const raw = await fs.readFile(file, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        if (!isDatasetJobDetail(parsed) || parsed.id !== entry) continue;
        job = parsed;

        dirty = normalizeLoadedJob(job);
        if (job.status === 'running' || job.status === 'queued') {
          job.status = 'paused';
          job.pauseReason =
            'サーバー再起動のため一時停止しました。「再開」で未生成の文から続行できます。';
          dirty = true;
        }
        for (const u of job.utterances) {
          if (u.status === 'running') {
            u.status = 'pending';
            dirty = true;
          }
        }
        job.stats = computeStats(job);
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? String((err as { code?: unknown }).code)
            : '';
        if (code === 'ENOENT') continue;
        const backup = await quarantineCorruptFile(file);
        console.warn(
          `Corrupted dataset job at ${entry} (backed up to ${backup ?? '(failed)'}); skipping.`,
          err
        );
        continue;
      }

      this.jobs.set(job.id, job);
      if (dirty) {
        try {
          await this.persistJob(job);
        } catch (persistErr) {
          console.warn(`Failed to persist recovered dataset job ${job.id}:`, persistErr);
        }
      }
    }
  }

  listJobs(): DatasetJobSummary[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(toSummary);
  }

  getJob(jobId: string): DatasetJobDetail | null {
    this.assertJobId(jobId);
    const job = this.jobs.get(jobId);
    return job ? cloneDetail(job) : null;
  }

  resolveUtteranceWavPath(jobId: string, utteranceId: string): string | null {
    if (!JOB_ID_RE.test(jobId) || !UTTERANCE_ID_RE.test(utteranceId)) {
      return null;
    }
    return this.wavFile(jobId, utteranceId);
  }

  async createJob(req: CreateDatasetJobRequest | Record<string, unknown>): Promise<DatasetJobDetail> {
    if (this.shuttingDown) {
      throw new DatasetHttpError(503, 'サーバー終了処理中のため新規ジョブを作成できません。');
    }
    await this.initialize();
    if (!isPlainObject(req)) {
      throw new DatasetHttpError(400, 'リクエストボディはオブジェクトである必要があります。');
    }
    if (typeof req.presetId !== 'string' || !req.presetId.trim()) {
      throw new DatasetHttpError(400, 'presetId が必要です。');
    }
    const presets = await this.store.listPresets();
    const preset = presets.find((p) => p.id === req.presetId);
    if (!preset) {
      throw new DatasetHttpError(404, '指定されたプリセットが見つかりません。');
    }
    if (preset.mode === 'multi') {
      throw new DatasetHttpError(400, 'データセット出力は1話者プリセットのみ対応しています。');
    }

    if (!Array.isArray(req.formats) || req.formats.length === 0) {
      throw new DatasetHttpError(400, '出力ツールを1つ以上選択してください。');
    }
    const invalidFormat = req.formats.find(
      (f) => typeof f !== 'string' || !isValidDatasetFormatId(f)
    );
    if (invalidFormat !== undefined) {
      throw new DatasetHttpError(400, `不正な出力形式が指定されました: ${String(invalidFormat)}`);
    }
    const formats = [...new Set(req.formats.filter((f): f is DatasetFormatId => typeof f === 'string' && isValidDatasetFormatId(f)))];
    if (formats.length === 0) {
      throw new DatasetHttpError(400, '出力ツールを1つ以上選択してください。');
    }

    let corpusPreset: CorpusPresetId = 'ita-all-424';
    if (req.corpusPreset !== undefined) {
      if (typeof req.corpusPreset !== 'string' || !isValidCorpusPresetId(req.corpusPreset)) {
        throw new DatasetHttpError(400, '不正なコーパス指定です。');
      }
      corpusPreset = req.corpusPreset;
    }

    const customText = typeof req.customText === 'string' ? req.customText : undefined;
    const corpusEntries = resolveCorpusEntries(
      corpusPreset,
      customText,
      Boolean(req.appendCustomToCorpus),
      MAX_UTTERANCES_PER_JOB + 1
    );
    if (corpusEntries.length === 0) {
      throw new DatasetHttpError(400, '読み上げる台本が0件です。コーパスまたは独自テキストを確認してください。');
    }
    if (corpusEntries.length > MAX_UTTERANCES_PER_JOB) {
      throw new DatasetHttpError(
        400,
        `1ジョブあたりの最大発話数（${MAX_UTTERANCES_PER_JOB}件）を超えています。`
      );
    }
    const tooLongEntry = corpusEntries.find((e) => e.text.length > MAX_UTTERANCE_CHARS);
    if (tooLongEntry) {
      throw new DatasetHttpError(
        400,
        `発話「${tooLongEntry.id}」の文字数が上限（${MAX_UTTERANCE_CHARS}文字）を超えています。`
      );
    }

    const speakerSlugInput = typeof req.speakerSlug === 'string' ? req.speakerSlug : '';
    const speakerSlug = sanitizeSpeakerSlug(speakerSlugInput || preset.name, preset.voiceName);
    const rawConcurrency = req.concurrency ?? 1;
    const concurrency =
      typeof rawConcurrency === 'number' && Number.isFinite(rawConcurrency)
        ? Math.max(1, Math.min(3, Math.floor(rawConcurrency)))
        : 1;
    const rawMinInterval = req.minIntervalMs ?? 1500;
    const minIntervalMs =
      typeof rawMinInterval === 'number' && Number.isFinite(rawMinInterval)
        ? Math.max(0, Math.min(60000, Math.floor(rawMinInterval)))
        : 1500;
    const sbv2SampleRate: 24000 | 44100 = req.sbv2SampleRate === 44100 ? 44100 : 24000;
    const rvcSampleRate: 24000 | 40000 | 48000 =
      req.rvcSampleRate === 40000 || req.rvcSampleRate === 48000 ? req.rvcSampleRate : 24000;
    const temperatureOverride =
      typeof req.temperatureOverride === 'number' && Number.isFinite(req.temperatureOverride)
        ? Math.max(0, Math.min(2, Number(req.temperatureOverride.toFixed(2))))
        : null;
    const stabilityCandidates =
      typeof req.stabilityCandidates === 'number' && Number.isFinite(req.stabilityCandidates)
        ? Math.max(
            1,
            Math.min(MAX_STABILITY_CANDIDATES, Math.floor(req.stabilityCandidates))
          )
        : null;

    const compiledStyle = compileStyleInstruction(
      preset.controls,
      preset.useManualStyleOverride,
      preset.manualStyleOverride
    );

    const presetSnapshot: DatasetPresetSnapshot = {
      id: preset.id,
      name: preset.name,
      model: preset.model,
      mode: 'single',
      voiceName: preset.voiceName,
      temperature: preset.temperature,
      useTemperature: preset.useTemperature,
      controls: {
        ...preset.controls,
        emotions: [...preset.controls.emotions],
      },
      useManualStyleOverride: preset.useManualStyleOverride,
      manualStyleOverride: preset.manualStyleOverride,
      compiledStyle,
      stability: cloneStability(preset.stability),
    };

    const options: DatasetJobOptions = {
      speakerSlug,
      formats,
      corpusPreset,
      appendCustomToCorpus: Boolean(req.appendCustomToCorpus),
      temperatureOverride,
      concurrency,
      minIntervalMs,
      sbv2SampleRate,
      rvcSampleRate,
      maxQualityRetries: MAX_QUALITY_RETRIES,
      stabilityCandidates,
    };

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    let jobId = `ds-${nowDate.getTime()}-${crypto.randomBytes(3).toString('hex')}`;
    while (this.jobs.has(jobId) || (await this.fileExists(this.jobFile(jobId)))) {
      jobId = `ds-${nowDate.getTime()}-${crypto.randomBytes(3).toString('hex')}`;
    }
    const utterances: DatasetUtterance[] = corpusEntries.map((entry) => ({
      id: entry.id,
      subset: entry.subset,
      text: entry.text,
      ...(entry.kana ? { kana: entry.kana } : {}),
      status: 'pending',
      attempts: 0,
      flags: [],
    }));

    const job: DatasetJobDetail = {
      id: jobId,
      createdAt: nowIso,
      updatedAt: nowIso,
      status: 'queued',
      preset: presetSnapshot,
      options,
      stats: {
        total: utterances.length,
        done: 0,
        failed: 0,
        pending: utterances.length,
        running: 0,
        flagged: 0,
        totalDurationSec: 0,
        avgLatencyMs: 0,
        etaSec: null,
      },
      utterances,
    };

    try {
      await fs.mkdir(this.wavDir(jobId), { recursive: true });
      this.jobs.set(jobId, job);
      await this.persistJob(job);
    } catch (err) {
      this.jobs.delete(jobId);
      this.persistQueues.delete(jobId);
      await fs.rm(this.jobDir(jobId), { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }

    this.startRunner(job);
    return cloneDetail(job);
  }

  private startRunner(job: DatasetJobDetail): void {
    if (this.shuttingDown || this.runners.has(job.id)) return;
    const controller = new AbortController();
    this.controllers.set(job.id, controller);

    // Defer the first state transition to a microtask so the creating HTTP
    // response reports the initialized 'queued' status.
    const runner = Promise.resolve()
      .then(() => this.runJob(job, controller))
      .finally(() => {
        this.runners.delete(job.id);
        if (this.controllers.get(job.id) === controller) {
          this.controllers.delete(job.id);
        }
      });
    this.runners.set(job.id, runner);
  }

  async waitForJob(jobId: string): Promise<DatasetJobDetail | null> {
    const runner = this.runners.get(jobId);
    if (runner) {
      await runner;
    }
    const persist = this.persistQueues.get(jobId);
    if (persist) {
      await persist;
    }
    const job = this.jobs.get(jobId);
    return job ? cloneDetail(job) : null;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const [jobId, controller] of this.controllers.entries()) {
      const job = this.jobs.get(jobId);
      if (job && (job.status === 'running' || job.status === 'queued')) {
        job.status = 'paused';
        job.pauseReason =
          'サーバー終了のため一時停止しました。「再開」で未生成の文から続行できます。';
      }
      controller.abort();
    }
    await Promise.allSettled([...this.runners.values()]);
    await Promise.allSettled([...this.persistQueues.values()]);
  }

  /**
   * Builds the job-local stability config: the preset's settings, the job's
   * candidate override, the explicit temperature override (if any) and the
   * voice anchor captured from the first successful utterance so that every
   * later utterance is selected against the same reference voice.
   */
  private buildJobStability(job: DatasetJobDetail, retryOffset = 0): StabilitySettings {
    const base = sanitizeStability(job.preset.stability ?? null);
    const overrideCandidates = job.options.stabilityCandidates;
    const candidates =
      typeof overrideCandidates === 'number' && Number.isFinite(overrideCandidates)
        ? Math.max(1, Math.min(MAX_STABILITY_CANDIDATES, Math.floor(overrideCandidates)))
        : base.candidates;
    const tempOverride = job.options.temperatureOverride;
    const hasTempOverride = typeof tempOverride === 'number' && Number.isFinite(tempOverride);
    const anchor = isValidFingerprint(base.anchorFingerprint)
      ? base.anchorFingerprint
      : isValidFingerprint(job.anchorFingerprint)
        ? job.anchorFingerprint
        : null;

    let seed = base.seed;
    if (base.enabled && retryOffset > 0) {
      const baseSeed =
        base.seed !== null
          ? base.seed
          : derivePresetSeed({
              model: job.preset.model,
              mode: 'single',
              voiceName: job.preset.voiceName,
              speakers: [],
              controls: job.preset.controls,
              useManualStyleOverride: job.preset.useManualStyleOverride,
              manualStyleOverride: job.preset.manualStyleOverride,
            });
      seed = (baseSeed + retryOffset * RETRY_SEED_STRIDE) % (MAX_STABILITY_SEED + 1);
    }

    return {
      ...base,
      seed,
      candidates,
      temperatureCap: hasTempOverride
        ? Math.max(base.temperatureCap, Math.max(0, Math.min(2, tempOverride as number)))
        : base.temperatureCap,
      anchorFingerprint: anchor && isValidFingerprint(anchor) ? anchor : null,
    };
  }

  private buildTtsRequest(
    job: DatasetJobDetail,
    text: string,
    retryOffset = 0
  ): GenerateTtsRequest {
    const tempOverride = job.options.temperatureOverride;
    const hasTempOverride = typeof tempOverride === 'number' && Number.isFinite(tempOverride);
    return {
      presetId: job.preset.id,
      presetName: job.preset.name,
      model: job.preset.model,
      mode: 'single',
      voiceName: job.preset.voiceName,
      speakers: [],
      temperature: hasTempOverride ? tempOverride : job.preset.temperature,
      useTemperature: hasTempOverride ? true : job.preset.useTemperature,
      controls: job.preset.controls,
      useManualStyleOverride: job.preset.useManualStyleOverride,
      manualStyleOverride: job.preset.manualStyleOverride,
      script: text,
      saveToHistory: false,
      stability: this.buildJobStability(job, retryOffset),
    };
  }

  private async runJob(job: DatasetJobDetail, controller: AbortController): Promise<void> {
    if (controller.signal.aborted || !this.jobs.has(job.id) || job.status !== 'queued') {
      return;
    }
    let workers: Promise<void>[] = [];
    try {
      job.status = 'running';
      job.startedAt = job.startedAt ?? this.now().toISOString();
      job.pauseReason = undefined;
      job.lastError = undefined;
      await this.persistJob(job);

      let nextAllowedAt = 0;
      let cooldownUntil = 0;
      let throttleChain = Promise.resolve();

      const waitForSlot = async (signal: AbortSignal): Promise<void> => {
        let release: () => void = () => undefined;
        const prev = throttleChain;
        throttleChain = new Promise<void>((resolve) => {
          release = resolve;
        });
        await prev;
        try {
          while (!signal.aborted) {
            const nowMs = this.now().getTime();
            const target = Math.max(nextAllowedAt, cooldownUntil);
            if (nowMs >= target) {
              nextAllowedAt = nowMs + job.options.minIntervalMs;
              return;
            }
            await this.sleep(target - nowMs, signal);
          }
        } finally {
          release();
        }
      };

      const setCooldown = (delayMs: number): void => {
        const target = this.now().getTime() + Math.max(0, delayMs);
        if (target > cooldownUntil) {
          cooldownUntil = target;
        }
      };

      const queue = job.utterances.filter((u) => u.status === 'pending');
      let cursor = 0;

      const worker = async (): Promise<void> => {
        while (!controller.signal.aborted) {
          const idx = cursor;
          cursor += 1;
          if (idx >= queue.length) return;

          const utterance = queue[idx];
          await this.processUtterance(job, utterance, controller, waitForSlot, setCooldown);
        }
      };

      const workerCount = Math.max(1, Math.min(job.options.concurrency, Math.max(1, queue.length)));
      workers = Array.from({ length: workerCount }, () => worker());
      await Promise.all(workers);

      // Reset any interrupted running utterances back to pending
      for (const u of job.utterances) {
        if (u.status === 'running') {
          u.status = 'pending';
        }
      }

      if (job.status === 'running') {
        const stats = computeStats(job);
        if (stats.pending === 0 && stats.running === 0) {
          job.status = stats.done === 0 && stats.failed > 0 ? 'failed' : 'completed';
          job.completedAt = this.now().toISOString();
        }
      }

      await this.persistJob(job);
    } catch (err) {
      controller.abort();
      await Promise.allSettled(workers);
      for (const u of job.utterances) {
        if (u.status === 'running') {
          u.status = 'pending';
        }
      }
      if (job.status === 'running' || job.status === 'queued') {
        const msg = sanitizeJobErrorMessage(err);
        job.status = 'paused';
        job.lastError = msg;
        job.pauseReason = `予期しないエラーにより一時停止しました: ${msg}`;
      }
      await this.persistJob(job).catch(() => undefined);
    }
  }

  private async processUtterance(
    job: DatasetJobDetail,
    utterance: DatasetUtterance,
    controller: AbortController,
    waitForSlot: (signal: AbortSignal) => Promise<void>,
    setCooldown: (delayMs: number) => void
  ): Promise<void> {
    if (controller.signal.aborted || !this.jobs.has(job.id)) return;
    utterance.status = 'running';
    utterance.error = undefined;
    utterance.updatedAt = this.now().toISOString();
    await this.persistJob(job);

    const maxQualityAttempts = 1 + Math.max(0, job.options.maxQualityRetries);
    let bestCandidate: {
      buffer: Buffer;
      durationSec: number;
      rmsDb: number;
      peakDb: number;
      clippingRatio: number;
      flags: DatasetUtterance['flags'];
      latencyMs: number;
      driftDistance?: number;
      driftWarning: boolean;
      fingerprint: VoiceFingerprint | null;
    } | null = null;

    let apiRetries = 0;
    let qualityAttempt = 0;

    while (qualityAttempt < maxQualityAttempts) {
      if (controller.signal.aborted) {
        utterance.status = 'pending';
        return;
      }

      try {
        await waitForSlot(controller.signal);
      } catch (err) {
        if (isAbortError(err)) {
          utterance.status = 'pending';
          return;
        }
        throw err;
      }

      if (controller.signal.aborted) {
        utterance.status = 'pending';
        return;
      }

      utterance.attempts += 1;
      const baseQualityRetries =
        typeof utterance.qualityRetries === 'number' && Number.isFinite(utterance.qualityRetries)
          ? Math.max(0, Math.floor(utterance.qualityRetries))
          : 0;
      const retryOffset = baseQualityRetries + qualityAttempt;
      let result: TtsGenerationResult;
      try {
        result = await this.generate(this.buildTtsRequest(job, utterance.text, retryOffset), {
          signal: controller.signal,
          acquireSlot: (sig) => waitForSlot(sig ?? controller.signal),
        });
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) {
          utterance.status = 'pending';
          return;
        }

        const msg = sanitizeJobErrorMessage(err);
        job.lastError = msg;

        if (err instanceof GeminiApiError && err.quotaKind === 'rpd') {
          utterance.status = 'pending';
          job.status = 'paused';
          job.pauseReason =
            'Gemini API の1日のリクエスト上限（RPD）に達したため一時停止しました。上限リセット後（太平洋時間 0:00 目安）に「再開」してください。';
          controller.abort();
          await this.persistJob(job);
          return;
        }

        if (err instanceof GeminiApiError && (err.status === 401 || err.status === 403)) {
          utterance.status = 'pending';
          job.status = 'paused';
          job.pauseReason =
            'Gemini API 認証エラーのため一時停止しました。API キーと権限を確認してください。';
          controller.abort();
          await this.persistJob(job);
          return;
        }

        const retryable = err instanceof GeminiApiError ? err.retryable : false;
        if (
          err instanceof GeminiApiError &&
          err.status === 429 &&
          typeof err.retryAfterMs === 'number' &&
          err.retryAfterMs > PAUSE_RETRY_AFTER_THRESHOLD_MS
        ) {
          utterance.status = 'pending';
          job.status = 'paused';
          job.pauseReason = `Gemini API から長時間の待機（約 ${Math.ceil(err.retryAfterMs / 60000)} 分）が指示されたため一時停止しました。時間をおいて「再開」してください。`;
          controller.abort();
          await this.persistJob(job);
          return;
        }
        if (retryable && apiRetries < MAX_API_RETRIES) {
          apiRetries += 1;
          const rawDelay =
            err instanceof GeminiApiError && typeof err.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs)
              ? Math.max(0, err.retryAfterMs)
              : Math.min(60000, 2000 * 2 ** (apiRetries - 1));
          const cappedBase = Math.min(MAX_RETRY_DELAY_MS, rawDelay);
          const jitter = Math.floor(Math.random() * 400);
          const delayMs = cappedBase + jitter;
          setCooldown(delayMs);
          try {
            await this.sleep(delayMs, controller.signal);
          } catch {
            utterance.status = 'pending';
            return;
          }
          continue;
        }

        // If we already have a usable candidate from an earlier quality attempt, keep it
        if (bestCandidate) {
          break;
        }

        utterance.status = 'failed';
        utterance.error = msg;
        utterance.updatedAt = this.now().toISOString();
        await this.persistJob(job);
        return;
      }

      // Reset API retry budget after a successful API response
      apiRetries = 0;

      let processed: ReturnType<typeof postProcessDatasetWav>;
      try {
        processed = postProcessDatasetWav(
          result.wav.buffer,
          utterance.text.length,
          result.rawMetrics ?? undefined
        );
      } catch (err) {
        const msg = sanitizeJobErrorMessage(err);
        job.lastError = msg;
        if (bestCandidate) {
          break;
        }
        if (qualityAttempt + 1 < maxQualityAttempts) {
          qualityAttempt += 1;
          continue;
        }
        utterance.status = 'failed';
        utterance.error = msg;
        utterance.updatedAt = this.now().toISOString();
        await this.persistJob(job);
        return;
      }

      const candidate = {
        buffer: processed.wav.buffer,
        durationSec: processed.wav.durationSec,
        rmsDb: processed.rmsDb,
        peakDb: processed.peakDb,
        clippingRatio: processed.clippingRatio,
        flags: processed.flags,
        latencyMs: result.latencyMs,
        driftDistance: result.stability?.driftDistance ?? undefined,
        driftWarning: Boolean(result.stability?.driftWarning),
        fingerprint:
          result.stability?.applied && isValidFingerprint(result.fingerprint)
            ? result.fingerprint
            : null,
      };

      if (!bestCandidate || candidate.flags.length < bestCandidate.flags.length) {
        bestCandidate = candidate;
      }

      if (candidate.flags.length === 0) {
        break;
      }

      qualityAttempt += 1;
    }

    if (!bestCandidate) {
      utterance.status = 'failed';
      utterance.error = utterance.error || job.lastError || '音声生成に失敗しました。';
      utterance.updatedAt = this.now().toISOString();
      await this.persistJob(job);
      return;
    }

    if (!this.jobs.has(job.id) || controller.signal.aborted) {
      utterance.status = 'pending';
      return;
    }

    const wavPath = this.wavFile(job.id, utterance.id);
    await writeFileAtomic(wavPath, bestCandidate.buffer);
    if (!this.jobs.has(job.id) || controller.signal.aborted) {
      await fs.unlink(wavPath).catch(() => undefined);
      utterance.status = 'pending';
      return;
    }

    // Lock the voice anchor only after a validated, non-silent take with vocal
    // spectrum is committed, and never shadow a user-pinned preset anchor.
    if (
      hasVoiceSpectrum(bestCandidate.fingerprint) &&
      !bestCandidate.flags.includes('near_silent') &&
      !isValidFingerprint(job.preset.stability?.anchorFingerprint) &&
      !isValidFingerprint(job.anchorFingerprint)
    ) {
      job.anchorFingerprint = bestCandidate.fingerprint;
    }

    utterance.status = 'done';
    if (qualityAttempt > 0) {
      utterance.qualityRetries = (utterance.qualityRetries ?? 0) + qualityAttempt;
    }
    utterance.durationSec = bestCandidate.durationSec;
    utterance.rmsDb = bestCandidate.rmsDb;
    utterance.peakDb = bestCandidate.peakDb;
    utterance.clippingRatio = bestCandidate.clippingRatio;
    utterance.flags = bestCandidate.flags;
    utterance.latencyMs = bestCandidate.latencyMs;
    utterance.driftDistance = bestCandidate.driftDistance;
    utterance.driftWarning = bestCandidate.driftWarning;
    utterance.error = undefined;
    utterance.updatedAt = this.now().toISOString();
    if (!controller.signal.aborted && job.status === 'running') {
      job.lastError = undefined;
    }
    await this.persistJob(job);
  }

  async pauseJob(jobId: string): Promise<DatasetJobDetail> {
    this.assertJobId(jobId);
    return this.withJobLock(jobId, async () => {
      const job = this.jobs.get(jobId);
      if (!job) throw new DatasetHttpError(404, '指定されたジョブが見つかりません。');

      if (job.status === 'running' || job.status === 'queued') {
        job.status = 'paused';
        job.pauseReason = 'ユーザーにより一時停止されました。';
        this.controllers.get(jobId)?.abort();
        await this.persistJob(job);
      }
      return cloneDetail(job);
    });
  }

  async resumeJob(jobId: string): Promise<DatasetJobDetail> {
    if (this.shuttingDown) {
      throw new DatasetHttpError(503, 'サーバー終了処理中のため再開できません。');
    }
    this.assertJobId(jobId);
    return this.withJobLock(jobId, async () => {
      const job = this.jobs.get(jobId);
      if (!job) throw new DatasetHttpError(404, '指定されたジョブが見つかりません。');

      if (job.status === 'cancelled') {
        throw new DatasetHttpError(400, '中止されたジョブは再開できません。');
      }
      if (job.status === 'running') {
        return cloneDetail(job);
      }

      // Wait for any previous aborting runner to settle before checking/starting
      const prevRunner = this.runners.get(jobId);
      if (prevRunner) await prevRunner;

      const current = this.jobs.get(jobId);
      if (!current) throw new DatasetHttpError(404, '指定されたジョブが見つかりません。');
      if (current.status === 'cancelled') {
        throw new DatasetHttpError(400, '中止されたジョブは再開できません。');
      }

      // Verify done utterances still have WAV files on disk; re-queue missing ones
      let hasPending = false;
      for (const u of current.utterances) {
        if (u.status === 'done' && !(await this.fileExists(this.wavFile(current.id, u.id)))) {
          u.status = 'pending';
          u.error = undefined;
        } else if (u.status === 'running') {
          u.status = 'pending';
        }
        if (u.status === 'pending') hasPending = true;
      }

      if (!hasPending) {
        const stats = computeStats(current);
        current.status = stats.done === 0 && stats.failed > 0 ? 'failed' : 'completed';
        current.pauseReason = undefined;
        await this.persistJob(current);
        return cloneDetail(current);
      }

      current.status = 'queued';
      current.pauseReason = undefined;
      await this.persistJob(current);
      this.startRunner(current);
      return cloneDetail(current);
    });
  }

  async cancelJob(jobId: string): Promise<DatasetJobDetail> {
    this.assertJobId(jobId);
    return this.withJobLock(jobId, async () => {
      const job = this.jobs.get(jobId);
      if (!job) throw new DatasetHttpError(404, '指定されたジョブが見つかりません。');

      if (job.status !== 'cancelled' && job.status !== 'completed') {
        job.status = 'cancelled';
        job.pauseReason = 'ユーザーにより中止されました。';
        this.controllers.get(jobId)?.abort();
        for (const u of job.utterances) {
          if (u.status === 'running') u.status = 'pending';
        }
        await this.persistJob(job);
      }
      const prevRunner = this.runners.get(jobId);
      if (prevRunner) await prevRunner;
      const current = this.jobs.get(jobId);
      return current ? cloneDetail(current) : cloneDetail(job);
    });
  }

  async retryJob(jobId: string, scope: 'failed' | 'flagged'): Promise<DatasetJobDetail> {
    if (this.shuttingDown) {
      throw new DatasetHttpError(503, 'サーバー終了処理中のため再生成できません。');
    }
    this.assertJobId(jobId);
    return this.withJobLock(jobId, async () => {
      const job = this.jobs.get(jobId);
      if (!job) throw new DatasetHttpError(404, '指定されたジョブが見つかりません。');
      if (job.status === 'running' || job.status === 'queued') {
        throw new DatasetHttpError(400, '実行中のジョブは一時停止してから再生成してください。');
      }
      if (job.status === 'cancelled') {
        throw new DatasetHttpError(400, '中止されたジョブは再生成できません。');
      }

      const prevRunner = this.runners.get(jobId);
      if (prevRunner) await prevRunner;

      const current = this.jobs.get(jobId);
      if (!current) throw new DatasetHttpError(404, '指定されたジョブが見つかりません。');
      if (current.status === 'cancelled') {
        throw new DatasetHttpError(400, '中止されたジョブは再生成できません。');
      }
      if ((this.activeDownloads.get(jobId) ?? 0) > 0) {
        throw new DatasetHttpError(
          409,
          'ZIPダウンロードが進行中のため再生成を開始できません。完了後に再試行してください。'
        );
      }

      let targets = 0;
      for (const u of current.utterances) {
        const matches =
          scope === 'failed' ? u.status === 'failed' : u.status === 'done' && u.flags.length > 0;
        if (matches) {
          u.status = 'pending';
          u.error = undefined;
          if (scope === 'flagged') {
            u.qualityRetries = (u.qualityRetries ?? 0) + 1;
          }
          targets += 1;
        }
      }

      if (targets === 0) {
        throw new DatasetHttpError(
          400,
          scope === 'failed' ? '再生成対象の失敗発話がありません。' : '再生成対象の警告発話がありません。'
        );
      }

      current.status = 'queued';
      current.pauseReason = undefined;
      current.completedAt = undefined;
      await this.persistJob(current);
      this.startRunner(current);
      return cloneDetail(current);
    });
  }

  async deleteJob(jobId: string): Promise<boolean> {
    this.assertJobId(jobId);
    return this.withJobLock(jobId, async () => {
      const job = this.jobs.get(jobId);
      if (!job) return false;
      if ((this.activeDownloads.get(jobId) ?? 0) > 0) {
        throw new DatasetHttpError(
          409,
          'ZIPダウンロードが進行中のため削除できません。完了後に再試行してください。'
        );
      }

      this.jobs.delete(jobId);
      this.controllers.get(jobId)?.abort();
      const runner = this.runners.get(jobId);
      if (runner) await runner;
      const persist = this.persistQueues.get(jobId);
      if (persist) await persist.catch(() => undefined);

      this.persistQueues.delete(jobId);
      await fs.rm(this.jobDir(jobId), { recursive: true, force: true });
      return true;
    });
  }

  async prepareDatasetZip(
    jobId: string,
    opts: DatasetDownloadOptions,
    signal?: AbortSignal
  ): Promise<PreparedDatasetZip> {
    this.assertJobId(jobId);
    if (signal?.aborted) {
      const err = new Error('処理が中断されました。');
      err.name = 'AbortError';
      throw err;
    }
    return this.withJobLock(jobId, async () => {
      if (signal?.aborted) {
        const err = new Error('処理が中断されました。');
        err.name = 'AbortError';
        throw err;
      }
      const job = this.jobs.get(jobId);
      if (!job) throw new DatasetHttpError(404, '指定されたジョブが見つかりません。');

      const rawFormats = opts.formats === undefined ? job.options.formats : opts.formats;
      if (!Array.isArray(rawFormats) || rawFormats.length === 0) {
        throw new DatasetHttpError(400, '出力ツールを1つ以上選択してください。');
      }
      const invalidFormat = rawFormats.find(
        (f) => typeof f !== 'string' || !isValidDatasetFormatId(f)
      );
      if (invalidFormat !== undefined) {
        throw new DatasetHttpError(400, `不正な出力形式が指定されました: ${String(invalidFormat)}`);
      }
      const formats = [...new Set(rawFormats.filter((f): f is DatasetFormatId => isValidDatasetFormatId(f)))];
      if (formats.length === 0) {
        throw new DatasetHttpError(400, 'ダウンロードする出力ツールを1つ以上選択してください。');
      }

      const sbv2SampleRate: 24000 | 44100 =
        opts.sbv2SampleRate === 44100 ? 44100 : opts.sbv2SampleRate === 24000 ? 24000 : job.options.sbv2SampleRate;
      const rvcSampleRate: 24000 | 40000 | 48000 =
        opts.rvcSampleRate === 40000 || opts.rvcSampleRate === 48000 || opts.rvcSampleRate === 24000
          ? opts.rvcSampleRate
          : job.options.rvcSampleRate;

      const needsFfmpeg =
        formats.includes('piper') ||
        formats.includes('coeiroink') ||
        (formats.includes('sbv2') && sbv2SampleRate !== 24000) ||
        (formats.includes('rvc') && rvcSampleRate !== 24000);

      if (needsFfmpeg && !(await this.checkFfmpeg())) {
        throw new DatasetHttpError(
          400,
          '選択した出力形式のリサンプリングには ffmpeg が必要です。ffmpeg をインストールするか 24kHz 形式のみを選択してください。'
        );
      }
      if (signal?.aborted) {
        const err = new Error('処理が中断されました。');
        err.name = 'AbortError';
        throw err;
      }

      const hasRvc = formats.includes('rvc');
      const hasSbv2 = formats.includes('sbv2');
      const hasGptSovits = formats.includes('gpt-sovits');
      const hasPiper = formats.includes('piper');
      const hasCoeiroink = formats.includes('coeiroink');
      const includedUtterances: DatasetUtterance[] = [];
      let rvcProjectedPcmBytes = 0;
      let projectedZipBytes = 8 * 1024 * 1024;
      for (const u of job.utterances) {
        if (signal?.aborted) {
          const err = new Error('処理が中断されました。');
          err.name = 'AbortError';
          throw err;
        }
        if (u.status !== 'done') continue;
        const wavPath = this.wavFile(job.id, u.id);
        let fileSize = 0;
        try {
          const stat = await fs.stat(wavPath);
          if (!stat.isFile()) continue;
          fileSize = stat.size;
        } catch {
          // WAV missing on disk: skip, matching the previous existence check.
          continue;
        }
        includedUtterances.push({ ...u, flags: [...u.flags] });
        const estimateAtRate = (rate: number) => 44 + Math.ceil(fileSize * (rate / 24000));
        if (hasSbv2) projectedZipBytes += estimateAtRate(sbv2SampleRate);
        if (hasGptSovits) projectedZipBytes += fileSize;
        if (hasPiper) projectedZipBytes += estimateAtRate(22050);
        if (hasCoeiroink) projectedZipBytes += estimateAtRate(44100);
        if (hasRvc) {
          // Master clips are 24kHz mono 16-bit WAV; RVC export writes both
          // individual clips AND the concatenated `_full.wav` with silence gaps.
          const rvcEstimate = estimateAtRate(rvcSampleRate);
          const clipPcm = Math.max(0, rvcEstimate - 44);
          const gapBytes =
            includedUtterances.length > 1
              ? Math.round(rvcSampleRate * RVC_SILENCE_SEC) * 2
              : 0;
          projectedZipBytes += rvcEstimate + clipPcm + gapBytes + (includedUtterances.length === 1 ? 44 : 0);
          rvcProjectedPcmBytes += clipPcm;
        }
        if (projectedZipBytes > MAX_PROJECTED_ZIP_BYTES) {
          throw new DatasetHttpError(
            400,
            'エクスポートの見込みサイズが安全上限（約1.5GB）を超えました。出力形式または発話数を減らしてください。'
          );
        }
      }

      if (includedUtterances.length === 0) {
        throw new DatasetHttpError(400, '完了済みの音声ファイルがまだありません。');
      }

      if (hasRvc) {
        const silenceBytes = Math.round(rvcSampleRate * RVC_SILENCE_SEC) * 2;
        rvcProjectedPcmBytes += silenceBytes * Math.max(0, includedUtterances.length - 1);
        // Resampler/padding margin so the projection is a safe upper bound.
        const projectedWithMargin =
          rvcProjectedPcmBytes + Math.ceil(rvcProjectedPcmBytes * 0.01) + 4096;
        if (44 + projectedWithMargin > 0xffffffff + 8) {
          throw new DatasetHttpError(
            400,
            'RVC用の結合WAVがWAV形式のサイズ上限（約4GB）を超える見込みです。出力する発話数を減らすか、RVC以外の形式でダウンロードしてください。'
          );
        }
      }

      const speakerSlug = sanitizeSpeakerSlug(
        opts.speakerSlug || job.options.speakerSlug,
        job.options.speakerSlug
      );
      const stamp = formatTimestampForPath(this.now());
      const rootDir = `${speakerSlug}_${stamp}`;

      const prepared: PreparedDatasetZip = {
        filename: `${rootDir}.zip`,
        rootDir,
        job: cloneDetail(job),
        formats,
        speakerSlug,
        sbv2SampleRate,
        rvcSampleRate,
        includedUtterances,
      };
      // Reserve the download slot while holding the job lock. deleteJob/retryJob
      // chain on this same lock and check activeDownloads, so they observe the
      // reservation and return 409 instead of racing ZIP preparation/streaming.
      this.activeDownloads.set(job.id, (this.activeDownloads.get(job.id) ?? 0) + 1);
      this.activePrepared.add(prepared);
      return prepared;
    });
  }

  releaseDatasetZip(prepared: PreparedDatasetZip): void {
    if (!this.activePrepared.delete(prepared)) {
      return;
    }
    const remaining = (this.activeDownloads.get(prepared.job.id) ?? 1) - 1;
    if (remaining <= 0) {
      this.activeDownloads.delete(prepared.job.id);
    } else {
      this.activeDownloads.set(prepared.job.id, remaining);
    }
  }

  async streamDatasetZip(
    prepared: PreparedDatasetZip,
    output: Writable,
    signal?: AbortSignal
  ): Promise<void> {
    const { rootDir, job, formats, speakerSlug, sbv2SampleRate, rvcSampleRate, includedUtterances } =
      prepared;
    const manager = this;
    const mtime = this.now();

    // The download slot was acquired by prepareDatasetZip while holding the
    // job lock; the finally block below owns its release.
    try {
      if (!this.jobs.has(job.id)) {
        throw new DatasetHttpError(404, '指定されたジョブが見つかりません。');
      }
      const assertNotAborted = () => {
        if (signal?.aborted) {
          const err = new Error('ダウンロードが中断されました。');
          err.name = 'AbortError';
          throw err;
        }
      };

      async function* generateEntries(): AsyncGenerator<ZipEntryInput> {
        assertNotAborted();
        const exportRates = { sbv2SampleRate, rvcSampleRate, speakerSlug };

        // Common metadata files
        yield {
          name: `${rootDir}/manifest.json`,
          data: Buffer.from(
            buildDatasetManifest(job, formats, includedUtterances, exportRates),
            'utf8'
          ),
          mtime,
        };
        yield {
          name: `${rootDir}/transcripts.jsonl`,
          data: Buffer.from(buildTranscriptsJsonl(includedUtterances), 'utf8'),
          mtime,
        };
        yield {
          name: `${rootDir}/README.txt`,
          data: Buffer.from(
            buildDatasetReadme(job, formats, speakerSlug, { sbv2SampleRate, rvcSampleRate }),
            'utf8'
          ),
          mtime,
        };

        const hasSbv2 = formats.includes('sbv2');
        const hasGptSovits = formats.includes('gpt-sovits');
        const hasPiper = formats.includes('piper');
        const hasCoeiroink = formats.includes('coeiroink');
        const hasRvc = formats.includes('rvc');

        if (hasSbv2) {
          yield {
            name: `${rootDir}/style-bert-vits2/Data/${speakerSlug}/esd.list`,
            data: Buffer.from(buildSbv2EsdList(includedUtterances, speakerSlug), 'utf8'),
            mtime,
          };
        }
        if (hasGptSovits) {
          yield {
            name: `${rootDir}/gpt-sovits/train.list`,
            data: Buffer.from(buildGptSovitsTrainList(includedUtterances, speakerSlug), 'utf8'),
            mtime,
          };
          yield {
            name: `${rootDir}/gpt-sovits/rewrite_paths.py`,
            data: Buffer.from(buildGptSovitsRewriteScript(speakerSlug), 'utf8'),
            mtime,
          };
        }
        if (hasPiper) {
          yield {
            name: `${rootDir}/piper/metadata.csv`,
            data: Buffer.from(buildPiperMetadataCsv(includedUtterances), 'utf8'),
            mtime,
          };
          yield {
            name: `${rootDir}/piper/metadata_ljspeech3.csv`,
            data: Buffer.from(buildLjspeech3MetadataCsv(includedUtterances), 'utf8'),
            mtime,
          };
        }
        if (hasCoeiroink) {
          yield {
            name: `${rootDir}/coeiroink/transcripts_utf8.txt`,
            data: Buffer.from(buildCoeiroinkTranscripts(includedUtterances), 'utf8'),
            mtime,
          };
        }

        const rvcSpoolPath = hasRvc
          ? path.join(manager.jobDir(job.id), `rvc-full-${crypto.randomBytes(6).toString('hex')}.tmp`)
          : null;
        let rvcSpoolHandle: fs.FileHandle | null = null;
        let rvcTotalPcmBytes = 0;
        let rvcClipCount = 0;
        const rvcSilenceBuf = hasRvc
          ? Buffer.alloc(Math.max(0, Math.round(rvcSampleRate * RVC_SILENCE_SEC)) * 2, 0)
          : null;

        try {
          if (rvcSpoolPath) {
            rvcSpoolHandle = await fs.open(rvcSpoolPath, 'wx');
          }

          for (const u of includedUtterances) {
            assertNotAborted();
            const masterWav = await fs.readFile(manager.wavFile(job.id, u.id));
            const resampledCache = new Map<number, Buffer>();
            try {
              const meta = extractPcmFromWav(masterWav);
              if (meta.audioFormat === 1 && meta.sampleRate === 24000 && meta.channels === 1 && meta.bitDepth === 16) {
                resampledCache.set(24000, masterWav);
              }
            } catch {
              // Leave cache empty so resample reports format error cleanly
            }

            const getWavAtRate = async (rate: number): Promise<Buffer> => {
              assertNotAborted();
              const cached = resampledCache.get(rate);
              if (cached) return cached;
              const converted = await manager.resample(masterWav, rate, signal);
              resampledCache.set(rate, converted);
              return converted;
            };

            if (hasSbv2) {
              yield {
                name: `${rootDir}/style-bert-vits2/Data/${speakerSlug}/raw/${u.id}.wav`,
                data: await getWavAtRate(sbv2SampleRate),
                mtime,
              };
            }
            if (hasGptSovits) {
              yield {
                name: `${rootDir}/gpt-sovits/wavs/${u.id}.wav`,
                data: await getWavAtRate(24000),
                mtime,
              };
            }
            if (hasPiper) {
              yield {
                name: `${rootDir}/piper/wavs/${u.id}.wav`,
                data: await getWavAtRate(22050),
                mtime,
              };
            }
            if (hasCoeiroink) {
              yield {
                name: `${rootDir}/coeiroink/wavs/${u.id}.wav`,
                data: await getWavAtRate(44100),
                mtime,
              };
            }
            if (hasRvc) {
              const rvcWav = await getWavAtRate(rvcSampleRate);
              if (rvcSpoolHandle) {
                const { pcm } = extractPcmFromWav(rvcWav);
                const alignedLen = pcm.length - (pcm.length % 2);
                const alignedPcm = alignedLen === pcm.length ? pcm : pcm.subarray(0, alignedLen);
                if (rvcClipCount > 0 && rvcSilenceBuf && rvcSilenceBuf.length > 0) {
                  await rvcSpoolHandle.writeFile(rvcSilenceBuf);
                  rvcTotalPcmBytes += rvcSilenceBuf.length;
                }
                if (alignedPcm.length > 0) {
                  await rvcSpoolHandle.writeFile(alignedPcm);
                  rvcTotalPcmBytes += alignedPcm.length;
                }
                rvcClipCount += 1;
              }
              yield {
                name: `${rootDir}/rvc/clips/${u.id}.wav`,
                data: rvcWav,
                mtime,
              };
            }
          }

          if (rvcSpoolHandle) {
            await rvcSpoolHandle.close();
            rvcSpoolHandle = null;
          }

          if (hasRvc && rvcClipCount > 0 && rvcSpoolPath) {
            // Build 44-byte WAV header for the total concatenated PCM size
            const wavHeader = wrapPcmAsWav(Buffer.alloc(0), rvcSampleRate, 1, 16).buffer;
            wavHeader.writeUInt32LE(36 + rvcTotalPcmBytes, 4);
            wavHeader.writeUInt32LE(rvcTotalPcmBytes, 40);

            // Compute CRC32 over header + spooled PCM in streaming chunks (O(1) RAM)
            let crc = zlib.crc32(wavHeader);
            for await (const chunk of createReadStream(rvcSpoolPath)) {
              assertNotAborted();
              crc = zlib.crc32(chunk as Buffer, crc);
            }

            const spoolFile = rvcSpoolPath;
            yield {
              name: `${rootDir}/rvc/${speakerSlug}_full.wav`,
              size: wavHeader.length + rvcTotalPcmBytes,
              crc: crc >>> 0,
              chunks: async function* () {
                yield wavHeader;
                for await (const chunk of createReadStream(spoolFile)) {
                  assertNotAborted();
                  yield chunk as Buffer;
                }
              },
              mtime,
            };
          }
        } finally {
          if (rvcSpoolHandle) {
            await rvcSpoolHandle.close().catch(() => undefined);
          }
          if (rvcSpoolPath) {
            await fs.unlink(rvcSpoolPath).catch(() => undefined);
          }
        }
      }

      await writeZipToStream(generateEntries(), output);
    } finally {
      this.releaseDatasetZip(prepared);
    }
  }
}
