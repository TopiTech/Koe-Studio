import { DEFAULT_TTS_MODELS } from '../shared/catalog';
import { buildGeminiTtsPayload } from '../shared/promptCompiler';
import type {
  CustomVoiceInfo,
  DesignVoiceRequest,
  GenerateTtsRequest,
  TtsModelOption,
} from '../shared/types';
import { normalizeGeminiAudioToWav, type NormalizedWav } from './audio';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

let cachedModels: { expiresAt: number; models: TtsModelOption[] } | null = null;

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

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`${GEMINI_API_BASE}/models?pageSize=200`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: controller.signal,
    });
    clearTimeout(timer);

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
          family: id.includes('3.8') ? 'gemini-3.8' : id.includes('3.1') ? 'gemini-3.1' : 'gemini-2.5',
        });
      }
    }

    const finalModels = merged.length > 0 ? merged : DEFAULT_TTS_MODELS;
    cachedModels = { expiresAt: Date.now() + 5 * 60 * 1000, models: finalModels };
    return finalModels;
  } catch {
    return DEFAULT_TTS_MODELS;
  }
}

export interface TtsGenerationResult {
  wav: NormalizedWav;
  compiledStyle: string;
  latencyMs: number;
}

export class GeminiApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly quotaKind?: 'rpm' | 'rpd' | 'other';
  readonly retryAfterMs?: number;
  readonly apiStatus?: string;

  constructor(
    message: string,
    opts: {
      status: number;
      retryable: boolean;
      quotaKind?: 'rpm' | 'rpd' | 'other';
      retryAfterMs?: number;
      apiStatus?: string;
    }
  ) {
    super(message);
    this.name = 'GeminiApiError';
    this.status = opts.status;
    this.retryable = opts.retryable;
    this.quotaKind = opts.quotaKind;
    this.retryAfterMs = opts.retryAfterMs;
    this.apiStatus = opts.apiStatus;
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
  const body = (json && typeof json === 'object' ? json : {}) as RawGeminiErrorBody;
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
    quotaKind === 'rpd'
      ? false
      : status === 429 || status === 408 || status >= 500;

  return new GeminiApiError(`Gemini API エラー (${status}): ${apiMsg}`, {
    status,
    retryable,
    quotaKind,
    retryAfterMs,
    apiStatus,
  });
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
    });
  }
  if (!req.script || !req.script.trim()) {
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
  });

  const startedAt = Date.now();
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), 90000);
  const combinedSignal = options?.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal;

  let response: Response;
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
          generationConfig: payload.generationConfig,
        }),
        signal: combinedSignal,
      }
    );
  } catch (err) {
    clearTimeout(timer);
    if (options?.signal?.aborted) {
      const abortErr = new Error('処理が中断されました。');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (err instanceof Error && err.name === 'AbortError') {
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
  clearTimeout(timer);

  const latencyMs = Date.now() - startedAt;
  const json = (await response.json().catch(() => ({}))) as {
    error?: { code?: number; message?: string; status?: string };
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

  if (!response.ok) {
    throw parseGeminiErrorResponse(response.status, response.headers.get('retry-after'), json);
  }

  const parts = json.candidates?.[0]?.content?.parts || [];
  const audioPart = parts.find((p) => p.inlineData?.data);
  if (!audioPart?.inlineData?.data) {
    const finishReason = json.candidates?.[0]?.finishReason;
    throw new GeminiApiError(
      `音声データが返却されませんでした${finishReason ? ` (finishReason: ${finishReason})` : ''}。プロンプトやテキストを見直してください。`,
      { status: 502, retryable: true }
    );
  }

  const rawBytes = Buffer.from(audioPart.inlineData.data, 'base64');
  const wav = normalizeGeminiAudioToWav(rawBytes, audioPart.inlineData.mimeType);

  return {
    wav,
    compiledStyle: payload.compiledStyle,
    latencyMs,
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
  try {
    const res = await fetch(`${GEMINI_API_BASE}/voices?pageSize=200`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const data = (await res.json()) as { voices?: RawApiVoice[] };
    return (data.voices || [])
      .filter((v) => v.id && (v.type === 'prompted' || v.id.startsWith('voice_')))
      .map(mapCustomVoice);
  } catch {
    clearTimeout(timer);
    return [];
  }
}

export async function createDesignedVoice(
  req: DesignVoiceRequest
): Promise<{ voice: CustomVoiceInfo; sampleAudioUrl?: string }> {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY が .env に設定されていません。');
  }
  if (!req.prompt || !req.prompt.trim()) {
    throw new Error('声の特徴を表すプロンプトを入力してください。');
  }

  const prompted: Record<string, string> = { input: req.prompt.trim() };
  if (req.baseVoice?.trim()) {
    prompted.base_voice = req.baseVoice.trim();
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  let res: Response;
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
          model: req.model?.trim() || 'gemini-3.8-flash-tts',
          type: 'prompted',
          display_name: req.displayName?.trim() || 'カスタムボイス',
          language_code: req.languageCode?.trim() || 'ja-JP',
          prompted,
        },
      }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    throw new Error(`Voice Design API 接続エラー: ${err instanceof Error ? err.message : String(err)}`);
  }
  clearTimeout(timer);

  const data = (await res.json()) as RawApiVoice & { error?: { message?: string } };
  if (!res.ok) {
    throw new Error(`Voice Design API エラー (${res.status}): ${data.error?.message || `HTTP ${res.status}`}`);
  }

  const voice = mapCustomVoice(data);
  let sampleAudioUrl: string | undefined;
  if (data.sample_audio?.data) {
    const raw = Buffer.from(data.sample_audio.data, 'base64');
    const wav = normalizeGeminiAudioToWav(raw, data.sample_audio.mime_type);
    sampleAudioUrl = `data:audio/wav;base64,${wav.buffer.toString('base64')}`;
  }

  return { voice, sampleAudioUrl };
}

export async function deleteCustomVoice(voiceId: string): Promise<void> {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY が .env に設定されていません。');
  }
  if (!/^voice_[a-zA-Z0-9_-]+$/.test(voiceId)) {
    throw new Error('不正なカスタムボイスIDです。');
  }
  const res = await fetch(`${GEMINI_API_BASE}/voices/${encodeURIComponent(voiceId)}`, {
    method: 'DELETE',
    headers: { 'x-goog-api-key': apiKey },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(`カスタムボイス削除エラー (${res.status}): ${data.error?.message || `HTTP ${res.status}`}`);
  }
}
