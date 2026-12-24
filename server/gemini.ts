import { DEFAULT_TTS_MODELS } from '../shared/catalog';
import { buildGeminiTtsPayload } from '../shared/promptCompiler';
import type {
  CustomVoiceInfo,
  DesignVoiceRequest,
  GenerateTtsRequest,
  TakeStabilitySummary,
  TtsModelOption,
  VoiceFingerprint,
} from '../shared/types';
import { normalizeGeminiAudioToWav, type NormalizedWav, type RawAudioMetrics } from './audio';
import { composeSignals, isPlainObject } from './fsUtil';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MODEL_ID_RE = /^[a-zA-Z0-9._-]+$/;
const CUSTOM_VOICE_ID_RE = /^voice_[a-zA-Z0-9_-]+$/;
const MAX_SEED_UNSUPPORTED_CACHE = 128;
const SUPPORTED_AUDIO_MIME_RE = /^audio\/(wav|x-wav|wave|l16|pcm)(\s*;.*)?$/i;

function isSupportedAudioMimeType(mimeType: unknown): boolean {
  if (typeof mimeType !== 'string' || !mimeType.trim()) return true;
  return SUPPORTED_AUDIO_MIME_RE.test(mimeType.trim());
}

function isValidBase64Audio(data: string): boolean {
  return data.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data) && data.length % 4 !== 1;
}

function isValidModelId(model: unknown): model is string {
  return (
    typeof model === 'string' &&
    MODEL_ID_RE.test(model) &&
    model !== '.' &&
    model !== '..' &&
    !model.includes('..')
  );
}

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const MODEL_NEGATIVE_CACHE_TTL_MS = 10 * 1000;
const cachedModelsByKey = new Map<string, { expiresAt: number; models: TtsModelOption[] }>();
const modelRequestsInFlight = new Map<string, Promise<TtsModelOption[]>>();
/** Models that rejected generationConfig.seed (400) — seed is omitted for them. */
const seedUnsupportedModels = new Set<string>();

function isSeedRejection(json: unknown): boolean {
  if (!isPlainObject(json)) return false;
  const err = isPlainObject(json.error) ? json.error : null;
  const message = typeof err?.message === 'string' ? err.message : '';
  return /seed/i.test(message) && /unknown|invalid|not supported|unrecognized|unexpected/i.test(message);
}

function getApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  return key && key.length > 0 ? key : null;
}

export function hasConfiguredApiKey(): boolean {
  return getApiKey() !== null;
}

export async function listAvailableTtsModels(): Promise<TtsModelOption[]> {
  const apiKey = getApiKey();
  if (!apiKey) {
    return DEFAULT_TTS_MODELS;
  }

  const cached = cachedModelsByKey.get(apiKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.models;
  }
  const inFlight = modelRequestsInFlight.get(apiKey);
  if (inFlight) {
    return inFlight;
  }

  const request = (async (): Promise<TtsModelOption[]> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const rawModels: Record<string, unknown>[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page++) {
        const url = new URL(`${GEMINI_API_BASE}/models`);
        url.searchParams.set('pageSize', '200');
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const res = await fetch(url.toString(), {
          headers: { 'x-goog-api-key': apiKey },
          signal: controller.signal,
        });
        if (!res.ok) {
          cachedModelsByKey.set(apiKey, {
            expiresAt: Date.now() + MODEL_NEGATIVE_CACHE_TTL_MS,
            models: DEFAULT_TTS_MODELS,
          });
          return DEFAULT_TTS_MODELS;
        }
        const parsedModels: unknown = await res.json();
        if (!isPlainObject(parsedModels) || !Array.isArray(parsedModels.models)) break;
        rawModels.push(...parsedModels.models.filter(isPlainObject));
        pageToken =
          typeof parsedModels.nextPageToken === 'string' && parsedModels.nextPageToken
            ? parsedModels.nextPageToken
            : undefined;
        if (!pageToken) break;
      }

      const liveIds = new Set(
        rawModels
          .map((m) => (typeof m.name === 'string' ? m.name.replace(/^models\//, '') : ''))
          .filter((id) => /tts/i.test(id))
      );

      if (liveIds.size === 0) {
        cachedModelsByKey.set(apiKey, {
          expiresAt: Date.now() + MODEL_NEGATIVE_CACHE_TTL_MS,
          models: DEFAULT_TTS_MODELS,
        });
        return DEFAULT_TTS_MODELS;
      }

      const merged: TtsModelOption[] = [];
      const seen = new Set<string>();

      for (const preset of DEFAULT_TTS_MODELS) {
        if (liveIds.has(preset.id)) {
          merged.push(preset);
          seen.add(preset.id);
        }
      }

      for (const raw of rawModels) {
        const id = typeof raw.name === 'string' ? raw.name.replace(/^models\//, '') : '';
        if (/tts/i.test(id) && !seen.has(id)) {
          seen.add(id);
          merged.push({
            id,
            displayName: typeof raw.displayName === 'string' && raw.displayName ? raw.displayName : id,
            badge: 'TTS',
            description:
              typeof raw.description === 'string' && raw.description
                ? raw.description
                : 'Gemini TTS model',
            family: id.includes('3.8')
              ? 'gemini-3.8'
              : id.includes('3.1')
                ? 'gemini-3.1'
                : 'gemini-2.5',
          });
        }
      }

      const finalModels = merged.length > 0 ? merged : DEFAULT_TTS_MODELS;
      cachedModelsByKey.set(apiKey, {
        expiresAt: Date.now() + MODEL_CACHE_TTL_MS,
        models: finalModels,
      });
      return finalModels;
    } catch {
      cachedModelsByKey.set(apiKey, {
        expiresAt: Date.now() + MODEL_NEGATIVE_CACHE_TTL_MS,
        models: DEFAULT_TTS_MODELS,
      });
      return DEFAULT_TTS_MODELS;
    } finally {
      clearTimeout(timer);
      modelRequestsInFlight.delete(apiKey);
    }
  })();

  modelRequestsInFlight.set(apiKey, request);
  return request;
}

export interface TtsGenerationResult {
  wav: NormalizedWav;
  compiledStyle: string;
  latencyMs: number;
  /** Whether generationConfig.seed was actually sent (false when omitted as unsupported) */
  seedApplied?: boolean;
  /** Acoustic fingerprint of the returned audio (set by the stabilizer) */
  fingerprint?: VoiceFingerprint | null;
  /** Anti-variance report (set by the stabilizer) */
  stability?: TakeStabilitySummary | null;
  /** Pre-mastering raw metrics captured before loudness normalization */
  rawMetrics?: RawAudioMetrics | null;
}

export class GeminiApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly quotaKind?: 'rpm' | 'rpd' | 'other';
  readonly retryAfterMs?: number;
  readonly apiStatus?: string;
  readonly code?: 'MISSING_API_KEY';

  constructor(
    message: string,
    opts: {
      status: number;
      retryable: boolean;
      quotaKind?: 'rpm' | 'rpd' | 'other';
      retryAfterMs?: number;
      apiStatus?: string;
      code?: 'MISSING_API_KEY';
    }
  ) {
    super(message);
    this.name = 'GeminiApiError';
    this.status = opts.status;
    this.retryable = opts.retryable;
    this.quotaKind = opts.quotaKind;
    this.retryAfterMs = opts.retryAfterMs;
    this.apiStatus = opts.apiStatus;
    this.code = opts.code;
  }
}

const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT$/i;

function parseRetryAfterHeader(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : undefined;
  }
  if (IMF_FIXDATE_RE.test(trimmed)) {
    const dateMs = Date.parse(trimmed);
    if (!Number.isNaN(dateMs)) {
      return Math.max(0, dateMs - Date.now());
    }
  }
  return undefined;
}

function parseDurationStringMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)s$/i);
  if (!match) return undefined;
  const sec = Number(match[1]);
  return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : undefined;
}

export function parseGeminiErrorResponse(
  status: number,
  retryAfterHeader: string | null,
  json: unknown
): GeminiApiError {
  const body = isPlainObject(json) ? json : {};
  const errorObj = isPlainObject(body.error) ? body.error : null;
  const apiMsg =
    typeof errorObj?.message === 'string' && errorObj.message.trim()
      ? errorObj.message
      : `HTTP ${status}`;
  const apiStatus = typeof errorObj?.status === 'string' ? errorObj.status : undefined;

  let retryAfterMs = parseRetryAfterHeader(retryAfterHeader);
  const details = Array.isArray(errorObj?.details) ? errorObj.details : [];
  let isRpd = false;

  const rpdPattern = /perday|per_day|per day|daily|\brpd\b/i;
  if (rpdPattern.test(apiMsg)) {
    isRpd = true;
  }

  for (const detail of details) {
    if (!isPlainObject(detail)) continue;
    const delayMs = parseDurationStringMs(detail.retryDelay);
    if (delayMs !== undefined) {
      retryAfterMs = retryAfterMs !== undefined ? Math.max(retryAfterMs, delayMs) : delayMs;
    }
    if (Array.isArray(detail.violations)) {
      for (const v of detail.violations) {
        if (!isPlainObject(v)) continue;
        const quotaId = typeof v.quotaId === 'string' ? v.quotaId : '';
        const quotaMetric = typeof v.quotaMetric === 'string' ? v.quotaMetric : '';
        const description = typeof v.description === 'string' ? v.description : '';
        const combined = `${quotaId} ${quotaMetric} ${description}`;
        if (rpdPattern.test(combined)) {
          isRpd = true;
        }
      }
    }
  }

  let quotaKind: 'rpm' | 'rpd' | 'other' | undefined;
  if (status === 429) {
    quotaKind = isRpd ? 'rpd' : 'rpm';
  } else if (isRpd) {
    quotaKind = 'rpd';
  }

  const retryable =
    quotaKind === 'rpd' ? false : status === 429 || status === 408 || status >= 500;

  return new GeminiApiError(`Gemini API エラー (${status}): ${apiMsg}`, {
    status,
    retryable,
    quotaKind,
    retryAfterMs,
    apiStatus,
  });
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export async function generateGeminiTts(
  req: GenerateTtsRequest,
  options?: { signal?: AbortSignal }
): Promise<TtsGenerationResult> {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new GeminiApiError('GEMINI_API_KEY が .env に設定されていません。', {
      status: 401,
      retryable: false,
      code: 'MISSING_API_KEY',
    });
  }
  if (!isValidModelId(req.model)) {
    throw new GeminiApiError('不正なモデルIDです。', {
      status: 400,
      retryable: false,
    });
  }
  if (!req.script || typeof req.script !== 'string' || !req.script.trim()) {
    throw new GeminiApiError('読み上げテキストを入力してください。', {
      status: 400,
      retryable: false,
    });
  }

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

  const startedAt = Date.now();
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), 90000);
  const combined = composeSignals(options?.signal, timeoutController.signal);
  const combinedSignal = combined.signal;

  const generationConfig: Record<string, unknown> = { ...payload.generationConfig };
  if (seedUnsupportedModels.has(req.model)) {
    delete generationConfig.seed;
  }

  let response: Response | null = null;
  let json: Record<string, unknown> = {};
  let latencyMs = 0;

  try {
    // Two attempts max: the second one only runs when the API rejects `seed`.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        response = await fetch(
          `${GEMINI_API_BASE}/models/${encodeURIComponent(req.model)}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              contents: payload.contents,
              generationConfig,
            }),
            signal: combinedSignal,
          }
        );
        const parsedJson: unknown = await response.json().catch((parseErr: unknown) => {
          if (isAbortError(parseErr) || options?.signal?.aborted || timeoutController.signal.aborted) {
            throw parseErr;
          }
          console.warn('Gemini returned a non-JSON response:', parseErr);
          return {};
        });
        latencyMs = Date.now() - startedAt;
        json = isPlainObject(parsedJson) ? parsedJson : {};
      } catch (err) {
        if (options?.signal?.aborted) {
          const abortErr = new Error('処理が中断されました。');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        if (timeoutController.signal.aborted || isAbortError(err)) {
          throw new GeminiApiError(
            'Gemini TTS API の応答がタイムアウトしました（90秒）。テキストを短くして再試行してください。',
            { status: 408, retryable: true }
          );
        }
        throw new GeminiApiError(
          `Gemini API への接続に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
          { status: 0, retryable: true }
        );
      }

      if (response.ok) break;

      // Graceful fallback: if this model does not support generationConfig.seed,
      // omit it and retry once (temperature pinning still applies).
      if (
        attempt === 0 &&
        response.status === 400 &&
        'seed' in generationConfig &&
        isSeedRejection(json)
      ) {
        if (seedUnsupportedModels.size >= MAX_SEED_UNSUPPORTED_CACHE) {
          seedUnsupportedModels.clear();
        }
        seedUnsupportedModels.add(req.model);
        delete generationConfig.seed;
        response = null;
        continue;
      }

      throw parseGeminiErrorResponse(response.status, response.headers.get('retry-after'), json);
    }
  } finally {
    clearTimeout(timer);
    combined.cleanup();
  }

  if (!response || !response.ok) {
    throw new GeminiApiError('Gemini TTS API リクエストに失敗しました。', {
      status: 502,
      retryable: true,
    });
  }

  const firstCandidate =
    Array.isArray(json.candidates) && isPlainObject(json.candidates[0])
      ? json.candidates[0]
      : undefined;
  const contentObj = isPlainObject(firstCandidate?.content) ? firstCandidate.content : undefined;
  const parts = Array.isArray(contentObj?.parts) ? contentObj.parts.filter(isPlainObject) : [];
  const audioCandidates = parts.filter((p) => {
    const inlineData = isPlainObject(p.inlineData) ? p.inlineData : undefined;
    return typeof inlineData?.data === 'string' && inlineData.data.length > 0;
  });
  const audioPart = audioCandidates.find((p) => {
    const inlineData = isPlainObject(p.inlineData) ? p.inlineData : undefined;
    return isSupportedAudioMimeType(inlineData?.mimeType);
  });
  const fallbackNonAudioPart = audioPart ? undefined : audioCandidates[0];
  const chosenInlineData = isPlainObject(audioPart?.inlineData) ? audioPart.inlineData : undefined;
  if (!chosenInlineData || typeof chosenInlineData.data !== 'string') {
    if (fallbackNonAudioPart) {
      const badInline = isPlainObject(fallbackNonAudioPart.inlineData)
        ? fallbackNonAudioPart.inlineData
        : undefined;
      const badMime = typeof badInline?.mimeType === 'string' ? badInline.mimeType : 'unknown';
      throw new GeminiApiError(
        `音声以外のデータが返却されました (${badMime})。プロンプトやモデル設定を確認してください。`,
        { status: 502, retryable: true }
      );
    }
    const finishReason =
      typeof firstCandidate?.finishReason === 'string' ? firstCandidate.finishReason : undefined;
    const promptFeedback = isPlainObject(json.promptFeedback) ? json.promptFeedback : undefined;
    const rawBlockReason =
      typeof promptFeedback?.blockReason === 'string' ? promptFeedback.blockReason : undefined;
    const blockReason =
      rawBlockReason && rawBlockReason !== 'BLOCK_REASON_UNSPECIFIED' ? rawBlockReason : undefined;
    const blockedByFinish =
      typeof finishReason === 'string' &&
      /SAFETY|PROHIBITED|RECITATION|BLOCKLIST/i.test(finishReason);
    if (blockReason || blockedByFinish) {
      const reason = blockReason ?? finishReason;
      throw new GeminiApiError(
        `生成が安全フィルタによりブロックされました（${reason}）。テキストや演出指示を調整して再試行してください。`,
        { status: 400, retryable: false, apiStatus: reason }
      );
    }
    throw new GeminiApiError(
      `音声データが返却されませんでした${finishReason ? ` (finishReason: ${finishReason})` : ''}。プロンプトやテキストを見直してください。`,
      { status: 502, retryable: true }
    );
  }

  const mimeType = typeof chosenInlineData.mimeType === 'string' ? chosenInlineData.mimeType : undefined;
  const base64 = chosenInlineData.data;
  if (!isValidBase64Audio(base64)) {
    throw new GeminiApiError('音声データのエンコード形式が不正です。', {
      status: 502,
      retryable: true,
    });
  }
  const rawBytes = Buffer.from(base64, 'base64');
  if (rawBytes.length === 0) {
    throw new GeminiApiError('空の音声データが返却されました。再試行してください。', {
      status: 502,
      retryable: true,
    });
  }
  let wav: NormalizedWav;
  try {
    wav = normalizeGeminiAudioToWav(rawBytes, mimeType);
  } catch (err) {
    console.error('Failed to normalize Gemini audio:', err);
    throw new GeminiApiError('返却された音声データを解析できませんでした。', {
      status: 502,
      retryable: true,
    });
  }

  return {
    wav,
    compiledStyle: payload.compiledStyle,
    latencyMs,
    seedApplied: 'seed' in generationConfig,
  };
}

function mapCustomVoice(raw: Record<string, unknown>): CustomVoiceInfo {
  const prompted = isPlainObject(raw.prompted) ? raw.prompted : undefined;
  const id = typeof raw.id === 'string' ? raw.id : '';
  const displayName =
    typeof raw.display_name === 'string' && raw.display_name.trim()
      ? raw.display_name
      : id || 'カスタムボイス';
  const prompt = typeof prompted?.input === 'string' ? prompted.input : '';
  const languageCode =
    typeof raw.language_code === 'string' && raw.language_code.trim()
      ? raw.language_code
      : 'ja-JP';
  const rawModel =
    typeof raw.model === 'string' && raw.model.trim() ? raw.model : 'gemini-3.8-flash-tts';
  const baseVoice =
    typeof prompted?.base_voice === 'string' && prompted.base_voice.trim()
      ? prompted.base_voice
      : undefined;
  const expireTime =
    typeof raw.expire_time === 'string' && raw.expire_time.trim() ? raw.expire_time : undefined;

  return {
    id,
    displayName,
    prompt,
    languageCode,
    model: rawModel.replace(/^models\//, ''),
    baseVoice,
    expireTime,
  };
}

export async function listCustomVoices(): Promise<CustomVoiceInfo[]> {
  const apiKey = getApiKey();
  if (!apiKey) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let res: Response | undefined;
  let parsed: unknown;
  const rawVoices: Record<string, unknown>[] = [];
  try {
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const url = new URL(`${GEMINI_API_BASE}/voices`);
      url.searchParams.set('pageSize', '200');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      res = await fetch(url.toString(), {
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal,
      });
      parsed = await res.json().catch((parseErr: unknown) => {
        if (isAbortError(parseErr) || controller.signal.aborted) {
          throw parseErr;
        }
        console.warn('Voice list returned a non-JSON response:', parseErr);
        return {};
      });
      if (!res.ok) break;
      if (!isPlainObject(parsed) || !Array.isArray(parsed.voices)) break;
      rawVoices.push(...parsed.voices.filter(isPlainObject));
      pageToken =
        typeof parsed.nextPageToken === 'string' && parsed.nextPageToken
          ? parsed.nextPageToken
          : undefined;
      if (!pageToken) break;
    }
  } catch (err) {
    if (controller.signal.aborted || isAbortError(err)) {
      throw new GeminiApiError('カスタムボイス一覧の取得がタイムアウトしました。', {
        status: 408,
        retryable: true,
      });
    }
    throw new GeminiApiError(
      `カスタムボイス一覧の取得接続エラー: ${err instanceof Error ? err.message : String(err)}`,
      { status: 0, retryable: true }
    );
  } finally {
    clearTimeout(timer);
  }

  if (res && !res.ok) {
    throw parseGeminiErrorResponse(res.status, res.headers.get('retry-after'), parsed);
  }

  return rawVoices
    .filter(
      (v) =>
        typeof v.id === 'string' &&
        CUSTOM_VOICE_ID_RE.test(v.id) &&
        (v.type === 'prompted' || v.id.startsWith('voice_'))
    )
    .map((v) => mapCustomVoice(v));
}

export async function createDesignedVoice(
  req: DesignVoiceRequest
): Promise<{ voice: CustomVoiceInfo; sampleAudioUrl?: string }> {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new GeminiApiError('GEMINI_API_KEY が .env に設定されていません。', {
      status: 401,
      retryable: false,
      code: 'MISSING_API_KEY',
    });
  }
  if (!req.prompt || typeof req.prompt !== 'string' || !req.prompt.trim()) {
    throw new GeminiApiError('声の特徴を表すプロンプトを入力してください。', {
      status: 400,
      retryable: false,
    });
  }

  const prompted: Record<string, string> = { input: req.prompt.trim() };
  if (typeof req.baseVoice === 'string' && req.baseVoice.trim()) {
    prompted.base_voice = req.baseVoice.trim();
  }

  const model =
    typeof req.model === 'string' && req.model.trim()
      ? req.model.trim()
      : 'gemini-3.8-flash-tts';
  if (!isValidModelId(model)) {
    throw new GeminiApiError('不正なモデルIDです。', {
      status: 400,
      retryable: false,
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  let res: Response;
  let data: Record<string, unknown>;
  try {
    res = await fetch(`${GEMINI_API_BASE}/voices`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        store: true,
        voice: {
          model,
          type: 'prompted',
          display_name:
            typeof req.displayName === 'string' && req.displayName.trim()
              ? req.displayName.trim()
              : 'カスタムボイス',
          language_code:
            typeof req.languageCode === 'string' && req.languageCode.trim()
              ? req.languageCode.trim()
              : 'ja-JP',
          prompted,
        },
      }),
      signal: controller.signal,
    });
    const parsedDesign: unknown = await res.json().catch((parseErr: unknown) => {
      if (isAbortError(parseErr) || controller.signal.aborted) {
        throw parseErr;
      }
      console.warn('Voice Design returned a non-JSON response:', parseErr);
      return {};
    });
    data = isPlainObject(parsedDesign) ? parsedDesign : {};
  } catch (err) {
    if (controller.signal.aborted || isAbortError(err)) {
      throw new GeminiApiError('Voice Design API の応答がタイムアウトしました（90秒）。', {
        status: 408,
        retryable: true,
      });
    }
    throw new GeminiApiError(
      `Voice Design API 接続エラー: ${err instanceof Error ? err.message : String(err)}`,
      { status: 0, retryable: true }
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw parseGeminiErrorResponse(res.status, res.headers.get('retry-after'), data);
  }

  const voice = mapCustomVoice(data);
  if (!voice.id) {
    throw new GeminiApiError('Voice Design API からボイスIDが返却されませんでした。', {
      status: 502,
      retryable: true,
    });
  }
  let sampleAudioUrl: string | undefined;
  const sampleAudio = isPlainObject(data.sample_audio) ? data.sample_audio : undefined;
  const sampleMime = typeof sampleAudio?.mime_type === 'string' ? sampleAudio.mime_type : undefined;
  const sampleMimeValid = isSupportedAudioMimeType(sampleMime);
  if (
    sampleMimeValid &&
    typeof sampleAudio?.data === 'string' &&
    isValidBase64Audio(sampleAudio.data)
  ) {
    const raw = Buffer.from(sampleAudio.data, 'base64');
    if (raw.length > 0) {
      try {
        const wav = normalizeGeminiAudioToWav(raw, sampleMime);
        sampleAudioUrl = `data:audio/wav;base64,${wav.buffer.toString('base64')}`;
      } catch (err) {
        console.warn('Voice Design sample audio could not be normalized:', err);
      }
    }
  }

  return { voice, sampleAudioUrl };
}

export async function deleteCustomVoice(voiceId: string): Promise<void> {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new GeminiApiError('GEMINI_API_KEY が .env に設定されていません。', {
      status: 401,
      retryable: false,
      code: 'MISSING_API_KEY',
    });
  }
  if (!CUSTOM_VOICE_ID_RE.test(voiceId)) {
    throw new GeminiApiError('不正なカスタムボイスIDです。', {
      status: 400,
      retryable: false,
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let res: Response;
  let data: { error?: { message?: string } };
  try {
    res = await fetch(`${GEMINI_API_BASE}/voices/${encodeURIComponent(voiceId)}`, {
      method: 'DELETE',
      headers: { 'x-goog-api-key': apiKey },
      signal: controller.signal,
    });
    if (res.ok) {
      await res.body?.cancel();
      data = {};
    } else {
      const parsedDelete: unknown = await res.json().catch((parseErr: unknown) => {
        if (isAbortError(parseErr) || controller.signal.aborted) {
          throw parseErr;
        }
        console.warn('Voice delete returned a non-JSON response:', parseErr);
        return {};
      });
      data = isPlainObject(parsedDelete)
        ? { error: isPlainObject(parsedDelete.error) ? parsedDelete.error : undefined }
        : {};
    }
  } catch (err) {
    if (controller.signal.aborted || isAbortError(err)) {
      throw new GeminiApiError('カスタムボイス削除APIがタイムアウトしました。', {
        status: 408,
        retryable: true,
      });
    }
    throw new GeminiApiError(
      `カスタムボイス削除接続エラー: ${err instanceof Error ? err.message : String(err)}`,
      { status: 0, retryable: true }
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw parseGeminiErrorResponse(res.status, res.headers.get('retry-after'), data);
  }
}
