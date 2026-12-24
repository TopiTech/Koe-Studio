import crypto from 'node:crypto';
import { buildGeminiTtsPayload } from '../shared/promptCompiler';
import {
  clampNumber,
  fingerprintDistance,
  isValidFingerprint,
  MAX_STABILITY_SEED,
  resolveStabilityRuntime,
  sanitizeStability,
  selectStableCandidate,
} from '../shared/stability';
import type {
  GenerateTtsRequest,
  StabilitySettings,
  TakeStabilitySummary,
  VoiceFingerprint,
} from '../shared/types';
import { masterVoiceConsistency, type VoiceConsistencyResult } from './audio';
import { GeminiApiError, generateGeminiTts, type TtsGenerationResult } from './gemini';
import { computeVoiceFingerprint, emptyFingerprint } from './voiceFingerprint';

export interface StabilizedGenerateOptions {
  signal?: AbortSignal;
  /** Optional rate-limiter slot acquirer called before candidates 2..N */
  acquireSlot?: (signal?: AbortSignal) => Promise<void>;
}

export type RawTtsGenerator = (
  req: GenerateTtsRequest,
  options?: { signal?: AbortSignal }
) => Promise<TtsGenerationResult>;

export interface StabilizedTtsResult extends TtsGenerationResult {
  fingerprint: VoiceFingerprint | null;
  stability: TakeStabilitySummary;
}

export interface VoiceStabilizerOptions {
  generate?: RawTtsGenerator;
  now?: () => number;
  /** Deterministic output cache (identical payload + anchor => identical audio) */
  cacheMaxEntries?: number;
  cacheMaxBytes?: number;
}

const SEED_STRIDE = 104729;

function cloneBuffer(buf: Buffer): Buffer {
  const copy = Buffer.allocUnsafe(buf.length);
  buf.copy(copy);
  return copy;
}

function abortError(): Error {
  const err = new Error('処理が中断されました。');
  err.name = 'AbortError';
  return err;
}

function cloneFingerprint(fp: VoiceFingerprint | null | undefined): VoiceFingerprint | null {
  if (!fp) return null;
  return { ...fp, bandEnergies: [...fp.bandEnergies] };
}

function isFatalQuotaOrAuthError(err: unknown): err is GeminiApiError {
  return (
    err instanceof GeminiApiError &&
    (err.quotaKind === 'rpd' || err.status === 401 || err.status === 403)
  );
}

function pickPrioritizedError(errors: unknown[]): Error {
  for (const err of errors) {
    if (isFatalQuotaOrAuthError(err)) {
      return err;
    }
  }
  const first = errors[0];
  return first instanceof Error ? first : new Error('音声生成に失敗しました。');
}

/**
 * Voice consistency engine.
 *
 * Given a preset's stability configuration it:
 *  1. resolves the deterministic seed + capped temperature (always explicit),
 *  2. renders N seeded candidates (best-of-N),
 *  3. masters every candidate to a unified loudness / trimmed silence,
 *  4. picks the candidate closest to the pinned voice anchor (or the medoid
 *     when no anchor exists) so outliers are dropped,
 *  5. flags drift beyond `maxDrift`,
 *  6. caches the exact payload -> audio mapping so identical requests return
 *     byte-identical files.
 */
export function createVoiceStabilizer(options: VoiceStabilizerOptions = {}) {
  const generate: RawTtsGenerator = options.generate ?? generateGeminiTts;
  const now = options.now ?? (() => Date.now());
  const cacheMaxEntries = Math.max(1, options.cacheMaxEntries ?? 32);
  const cacheMaxBytes = Math.max(1024, options.cacheMaxBytes ?? 24 * 1024 * 1024);

  interface CacheEntry {
    result: StabilizedTtsResult;
    bytes: number;
  }
  const cache = new Map<string, CacheEntry>();
  let cacheBytes = 0;

  function cacheGet(key: string): StabilizedTtsResult | null {
    const entry = cache.get(key);
    if (!entry) return null;
    // Refresh LRU position
    cache.delete(key);
    cache.set(key, entry);
    return {
      ...entry.result,
      wav: { ...entry.result.wav, buffer: cloneBuffer(entry.result.wav.buffer) },
      fingerprint: cloneFingerprint(entry.result.fingerprint),
      rawMetrics: entry.result.rawMetrics ? { ...entry.result.rawMetrics } : null,
      stability: {
        ...entry.result.stability,
        cacheHit: true,
      },
    };
  }

  function cacheSet(key: string, result: StabilizedTtsResult): void {
    const bytes = result.wav.buffer.length;
    if (bytes > cacheMaxBytes) return;
    const existing = cache.get(key);
    if (existing) {
      cacheBytes -= existing.bytes;
      cache.delete(key);
    }
    const stored: StabilizedTtsResult = {
      ...result,
      wav: { ...result.wav, buffer: cloneBuffer(result.wav.buffer) },
      fingerprint: cloneFingerprint(result.fingerprint),
      rawMetrics: result.rawMetrics ? { ...result.rawMetrics } : null,
      stability: { ...result.stability },
    };
    cache.set(key, { result: stored, bytes });
    cacheBytes += bytes;
    while (cache.size > cacheMaxEntries || cacheBytes > cacheMaxBytes) {
      const oldestKey = cache.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      if (oldest) cacheBytes -= oldest.bytes;
      cache.delete(oldestKey);
    }
  }

  function buildCacheKey(req: GenerateTtsRequest, runtimeApplied: boolean): string | null {
    if (!runtimeApplied) return null;
    try {
      const payload = buildGeminiTtsPayload({
        model: req.model,
        mode: req.mode,
        voiceName: req.voiceName,
        speakers: req.speakers,
        temperature: req.temperature,
        useTemperature: req.useTemperature,
        controls: req.controls,
        useManualStyleOverride: req.useManualStyleOverride,
        manualStyleOverride: req.manualStyleOverride,
        script: req.script,
        stability: req.stability ?? null,
      });
      const cfg = sanitizeStability(req.stability ?? null);
      const keyMaterial = JSON.stringify({
        model: req.model,
        contents: payload.contents,
        generationConfig: payload.generationConfig,
        anchor: cfg.anchorFingerprint,
        driftGuard: cfg.driftGuard,
        loudness: cfg.loudnessNormalize,
        maxDrift: cfg.maxDrift,
        candidates: payload.stability.candidates,
      });
      return crypto.createHash('sha256').update(keyMaterial).digest('hex');
    } catch {
      return null;
    }
  }

  /**
   * Builds the request for one candidate: the resolved runtime must stay
   * identical except for the seed (staggered per candidate) and the effective
   * temperature (fed through temperatureCap so the runtime never exceeds it).
   */
  function buildCandidateRequest(
    req: GenerateTtsRequest,
    seed: number,
    temperature: number
  ): GenerateTtsRequest {
    const base = sanitizeStability(req.stability ?? null);
    const candidateSettings: StabilitySettings = {
      ...base,
      enabled: true,
      seed,
      temperatureCap: Math.max(0, Math.min(2, temperature)),
    };
    return {
      ...req,
      temperature,
      useTemperature: true,
      stability: candidateSettings,
    };
  }

  async function generateStabilized(
    req: GenerateTtsRequest,
    genOptions?: StabilizedGenerateOptions
  ): Promise<StabilizedTtsResult> {
    const startedAt = now();
    const runtime = resolveStabilityRuntime({
      stability: req.stability ?? null,
      model: req.model,
      mode: req.mode,
      voiceName: req.voiceName,
      speakers: req.speakers,
      controls: req.controls,
      useManualStyleOverride: req.useManualStyleOverride,
      manualStyleOverride: req.manualStyleOverride,
      temperature: req.temperature,
      useTemperature: req.useTemperature,
    });

    if (!runtime.applied || runtime.seed === null || runtime.temperature === null) {
      // Legacy path: unchanged single call, no mastering, no fingerprint.
      const legacy = await generate(req, genOptions);
      return {
        ...legacy,
        fingerprint: legacy.fingerprint ?? null,
        stability: legacy.stability ?? {
          applied: false,
          seed: null,
          temperature: runtime.temperature,
          candidatesRequested: 1,
          candidatesSucceeded: 1,
          chosenIndex: 0,
          anchorUsed: false,
          driftDistance: null,
          driftWarning: false,
          loudnessNormalized: false,
          cacheHit: false,
        },
      };
    }

    const cacheKey = buildCacheKey(req, true);
    if (cacheKey) {
      const hit = cacheGet(cacheKey);
      if (hit) {
        hit.latencyMs = Math.max(0, now() - startedAt);
        return hit;
      }
    }

    const candidateCount = Math.max(1, runtime.candidates);
    const seeds: number[] = [];
    for (let i = 0; i < candidateCount; i++) {
      const seed = (runtime.seed + i * SEED_STRIDE) % (MAX_STABILITY_SEED + 1);
      seeds.push(Math.max(0, Math.min(MAX_STABILITY_SEED, Math.floor(seed))));
    }

    const requests = seeds.map((seed) =>
      buildCandidateRequest(req, seed, runtime.temperature as number)
    );

    const batchController = new AbortController();
    const candidateSignal = genOptions?.signal
      ? AbortSignal.any([genOptions.signal, batchController.signal])
      : batchController.signal;

    const settled = await Promise.allSettled(
      requests.map(async (candidateReq, index) => {
        if (index > 0 && genOptions?.acquireSlot) {
          await genOptions.acquireSlot(candidateSignal);
        }
        if (candidateSignal.aborted) {
          throw abortError();
        }
        try {
          return await generate(candidateReq, { signal: candidateSignal });
        } catch (err) {
          if (isFatalQuotaOrAuthError(err)) {
            batchController.abort();
          }
          throw err;
        }
      })
    );

    if (genOptions?.signal?.aborted) {
      throw abortError();
    }

    const succeeded: Array<{
      seed: number;
      result: TtsGenerationResult;
      mastered: VoiceConsistencyResult | null;
      fingerprint: VoiceFingerprint;
    }> = [];
    const errors: unknown[] = [];

    for (let i = 0; i < settled.length; i++) {
      const entry = settled[i];
      if (entry.status === 'rejected') {
        errors.push(entry.reason);
        continue;
      }
      const result = entry.value;
      let mastered: VoiceConsistencyResult | null = null;
      let wavBuffer = result.wav.buffer;
      if (runtime.loudnessNormalize) {
        try {
          mastered = masterVoiceConsistency(result.wav.buffer);
          wavBuffer = mastered.wav.buffer;
        } catch (err) {
          console.warn('Voice mastering failed; falling back to raw WAV:', err);
          mastered = null;
          wavBuffer = result.wav.buffer;
        }
      }
      let fingerprint: VoiceFingerprint;
      try {
        fingerprint = computeVoiceFingerprint(wavBuffer);
      } catch (err) {
        console.warn('Voice fingerprint computation failed; falling back to empty fingerprint:', err);
        fingerprint = {
          ...emptyFingerprint(),
          durationSec: result.wav.durationSec,
        };
      }
      succeeded.push({
        seed: seeds[i],
        result: {
          ...result,
          wav: mastered ? mastered.wav : result.wav,
        },
        mastered,
        fingerprint,
      });
    }

    if (succeeded.length === 0) {
      throw pickPrioritizedError(errors);
    }

    const anchor = runtime.driftGuard && isValidFingerprint(runtime.anchorFingerprint)
      ? runtime.anchorFingerprint
      : null;

    const selection = selectStableCandidate(
      succeeded.map((c) => c.fingerprint),
      anchor,
      runtime.maxDrift
    );
    const chosen = succeeded[Math.min(selection.index, succeeded.length - 1)];

    // Self-check: when a pinned anchor exists, report the true distance of the
    // chosen candidate (selectStableCandidate already computes it for anchors;
    // for single-candidate runs without an anchor there is nothing to compare).
    const driftDistance = selection.driftDistance;

    const stability: TakeStabilitySummary = {
      applied: true,
      seed: chosen.result.seedApplied === false ? null : chosen.seed,
      temperature: Number(clampNumber(runtime.temperature, 0, 2, 0).toFixed(2)),
      candidatesRequested: candidateCount,
      candidatesSucceeded: succeeded.length,
      chosenIndex: Math.min(selection.index, succeeded.length - 1),
      anchorUsed: selection.reference === 'anchor',
      driftDistance,
      driftWarning: selection.driftWarning,
      loudnessNormalized: Boolean(chosen.mastered?.applied),
      cacheHit: false,
    };

    const finalResult: StabilizedTtsResult = {
      wav: chosen.result.wav,
      compiledStyle: chosen.result.compiledStyle,
      latencyMs: Math.max(0, now() - startedAt),
      fingerprint: chosen.fingerprint,
      rawMetrics: chosen.mastered?.rawMetrics ?? chosen.result.rawMetrics ?? null,
      stability,
    };

    if (cacheKey && stability.candidatesSucceeded === candidateCount) {
      cacheSet(cacheKey, finalResult);
    }

    return finalResult;
  }

  return {
    generateStabilized,
    clearCache(): void {
      cache.clear();
      cacheBytes = 0;
    },
    cacheSize(): number {
      return cache.size;
    },
  };
}

export const defaultVoiceStabilizer = createVoiceStabilizer();

/** Production entry point used by HTTP routes and dataset jobs. */
export function generateStabilizedTts(
  req: GenerateTtsRequest,
  options?: StabilizedGenerateOptions
): Promise<StabilizedTtsResult> {
  return defaultVoiceStabilizer.generateStabilized(req, options);
}

/** Re-exported for callers that want to compare two fingerprints directly. */
export { fingerprintDistance };
