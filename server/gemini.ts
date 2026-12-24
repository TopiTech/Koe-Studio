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
import { isPlainObject } from './fsUtil';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MODEL_ID_RE = /^[a-zA-Z0-9._-]+$/;
const CUSTOM_VOICE_ID_RE = /^voice_[a-zA-Z0-9_-]+$/;
const MAX_SEED_UNSUPPORTED_CACHE = 128;

function isValidModelId(model: unknown): model is string {
  return (
    typeof model === 'string' &&
    MODEL_ID_RE.test(model) &&
    model !== '.' &&
    model !== '..' &&
    !model.includes('..')
  );
}

let cachedModels: { expiresAt: number; models: TtsModelOption[] } | null = null;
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
  if (cachedModels && Date.now() < cachedModels.expiresAt) {
    return cachedModels.models;
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    return DEFAULT_TTS_MODELS;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${GEMINI_API_BASE}/models?pageSize=200`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: controller.signal,
    });

    if (!res.ok) {
      return DEFAULT_TTS_MODELS;
    }

    const data = (await res.json()) as {
      models?: Array<{ name?: string; displayName?: string; description?: string }>;
    };
    const liveIds = new Set(
      (data.models || [])
        .map((m) => (m.name || '').replace(/^models\//, ''))
        .filter((id) => /tts/i.test(id))
    );

    if (liveIds.size === 0) {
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

    for (const raw of data.models || []) {
      const id = (raw.name || '').replace(/^models\//, '');
      if (/tts/i.test(id) && !seen.has(id)) {
        seen.add(id);
        merged.push({
          id,
          displayName: raw.displayName || id,
          badge: 'TTS',
          description: raw.description || 'Gemini TTS model',
          family: id.includes('3.8')
            ? 'gemini-3.8'
            : id.includes('3.1')
              ? 'gemini-3.1'
              : 'gemini-2.5',
        });
      }
    }

    const finalModels = merged.length > 0 ? merged : DEFAULT_TTS_MODELS;
    cachedModels = { expiresAt: Date.now() + 5 * 60 * 1000, models: finalModels };
    return finalModels;
  } catch {
    return DEFAULT_TTS_MODELS;
  } finally {
    clearTimeout(timer);
  }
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

function parseRetryAfterHeader(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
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

interface RawGeminiErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{
      retryDelay?: string;
      violations?: Array<{
        quotaId?: string;
        quotaMetric?: string;
        description?: string;
      }>;
    }>;
  };
}

export function parseGeminiErrorResponse(
  status: number,
  retryAfterHeader: string | null,
  json: unknown
): GeminiApiError {
  const body = (isPlainObject(json) ? json : {}) as RawGeminiErrorBody;
  const apiMsg = body.error?.message || `HTTP ${status}`;
  const apiStatus = body.error?.status;

  let retryAfterMs = parseRetryAfterHeader(retryAfterHeader);
  const details = Array.isArray(body.error?.details) ? body.error.details : [];
  let isRpd = false;

  const rpdPattern = /perday|per_day|per day|daily|\brpd\b/i;
  if (rpdPattern.test(apiMsg)) {
    isRpd = true;
  }

  for (const detail of details) {
    const delayMs = parseDurationStringMs(detail?.retryDelay);
    if (delayMs !== undefined) {
      retryAfterMs = retryAfterMs !== undefined ? Math.max(retryAfterMs, delayMs) : delayMs;
    }
    if (Array.isArray(detail?.violations)) {
      for (const v of detail.violations) {
        const combined = `${v.quotaId || ''} ${v.quotaMetric || ''} ${v.description || ''}`;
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
  const combinedSignal = options?.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal;

  type GenerateJson = {
    error?: { code?: number; message?: string; status?: string };
    promptFeedback?: { blockReason?: string; blockReasonMessage?: string };
    candidates?: Array<{
      finishReason?: string;
      content?: {
        parts?: Array<{
          inlineData?: { mimeType?: string; data?: string };
          text?: string;
        }>;
      };
    }>;
  };

  const generationConfig: Record<string, unknown> = { ...payload.generationConfig };
  if (seedUnsupportedModels.has(req.model)) {
    delete generationConfig.seed;
  }

  let response: Response | null = null;
  let json: GenerateJson = {};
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
        latencyMs = Date.now() - startedAt;
        const parsedJson: unknown = await response.json().catch((parseErr: unknown) => {
          if (isAbortError(parseErr) || options?.signal?.aborted || timeoutController.signal.aborted) {
            throw parseErr;
          }
          return {};
        });
        json = isPlainObject(parsedJson) ? (parsedJson as GenerateJson) : {};
      } catch (err) {
        if (options?.signal?.aborted) {
          const abortErr = new Error('処理が中断されました。');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        if (isAbortError(err)) {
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
  }

  if (!response || !response.ok) {
    throw new GeminiApiError('Gemini TTS API リクエストに失敗しました。', {
      status: 502,
      retryable: true,
    });
  }

  const parts = json.candidates?.[0]?.content?.parts || [];
  const audioPart = parts.find((p) => typeof p.inlineData?.data === 'string' && p.inlineData.data.length > 0);
  if (!audioPart?.inlineData?.data) {
    const finishReason = json.candidates?.[0]?.finishReason;
    const rawBlockReason = json.promptFeedback?.blockReason;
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

  const rawBytes = Buffer.from(audioPart.inlineData.data, 'base64');
  if (rawBytes.length === 0) {
    throw new GeminiApiError('空の音声データが返却されました。再試行してください。', {
      status: 502,
      retryable: true,
    });
  }
  const wav = normalizeGeminiAudioToWav(rawBytes, audioPart.inlineData.mimeType);

  return {
    wav,
    compiledStyle: payload.compiledStyle,
    latencyMs,
    seedApplied: 'seed' in generationConfig,
  };
}

interface RawApiVoice {
  id?: string;
  type?: string;
  display_name?: string;
  language_code?: string;
  model?: string;
  expire_time?: string;
  prompted?: {
    input?: string;
    base_voice?: string;
  };
  sample_audio?: {
    mime_type?: string;
    data?: string;
  };
}

function mapCustomVoice(raw: RawApiVoice): CustomVoiceInfo {
  return {
    id: raw.id || '',
    displayName: raw.display_name || raw.id || 'カスタムボイス',
    prompt: raw.prompted?.input || '',
    languageCode: raw.language_code || 'ja-JP',
    model: (raw.model || 'gemini-3.8-flash-tts').replace(/^models\//, ''),
    baseVoice: raw.prompted?.base_voice || undefined,
    expireTime: raw.expire_time || undefined,
  };
}

export async function listCustomVoices(): Promise<CustomVoiceInfo[]> {
  const apiKey = getApiKey();
  if (!apiKey) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let res: Response;
  let parsed: unknown;
  try {
    res = await fetch(`${GEMINI_API_BASE}/voices?pageSize=200`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: controller.signal,
    });
    parsed = await res.json().catch((parseErr: unknown) => {
      if (isAbortError(parseErr) || controller.signal.aborted) {
        throw parseErr;
      }
      return {};
    });
  } catch (err) {
    if (isAbortError(err)) {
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

  if (!res.ok) {
    throw parseGeminiErrorResponse(res.status, res.headers.get('retry-after'), parsed);
  }

  const data = isPlainObject(parsed) ? (parsed as { voices?: RawApiVoice[] }) : {};
  return (Array.isArray(data.voices) ? data.voices : [])
    .filter((v) => v.id && (v.type === 'prompted' || v.id.startsWith('voice_')))
    .map(mapCustomVoice);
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
  let data: RawApiVoice & { error?: { message?: string } };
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
      return {};
    });
    data = isPlainObject(parsedDesign) ? (parsedDesign as typeof data) : {};
  } catch (err) {
    if (isAbortError(err)) {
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
  if (typeof data.sample_audio?.data === 'string' && data.sample_audio.data.length > 0) {
    const raw = Buffer.from(data.sample_audio.data, 'base64');
    if (raw.length > 0) {
      const wav = normalizeGeminiAudioToWav(raw, data.sample_audio.mime_type);
      sampleAudioUrl = `data:audio/wav;base64,${wav.buffer.toString('base64')}`;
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
      data = {};
    } else {
      const parsedDelete: unknown = await res.json().catch((parseErr: unknown) => {
        if (isAbortError(parseErr) || controller.signal.aborted) {
          throw parseErr;
        }
        return {};
      });
      data = isPlainObject(parsedDelete) ? (parsedDelete as typeof data) : {};
    }
  } catch (err) {
    if (isAbortError(err)) {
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
