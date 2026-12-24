import type {
  ApiHealthResponse,
  CreateDatasetJobRequest,
  CustomVoiceInfo,
  DatasetFormatId,
  DatasetJobDetail,
  DatasetJobSummary,
  DesignVoiceRequest,
  GenerateTtsRequest,
  TakeRecord,
  TakeStabilitySummary,
  VoiceFingerprint,
  VoicePreset,
} from '../shared/types';

const DEFAULT_TIMEOUT_MS = 30000;
const LONG_TIMEOUT_MS = 110000;

function extractErrorMessage(body: unknown): string | undefined {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const errVal = (body as { error?: unknown }).error;
    if (typeof errVal === 'string' && errVal.trim()) {
      return errVal;
    }
  }
  return undefined;
}

function combineSignals(
  callerSignal: AbortSignal | null | undefined,
  timeoutSignal: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  if (!callerSignal) return { signal: timeoutSignal, cleanup: () => undefined };
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal.reason);
  const onTimeoutAbort = () => controller.abort(timeoutSignal.reason);
  if (callerSignal.aborted) onCallerAbort();
  else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  if (timeoutSignal.aborted) onTimeoutAbort();
  else timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      callerSignal.removeEventListener('abort', onCallerAbort);
      timeoutSignal.removeEventListener('abort', onTimeoutAbort);
    },
  };
}

async function requestJson<T>(
  url: string,
  init?: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T> {
  const timeoutController = new AbortController();
  const timer = window.setTimeout(() => timeoutController.abort(), timeoutMs);
  const combined = combineSignals(init?.signal, timeoutController.signal);
  const signal = combined.signal;

  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res: Response;
  let rawText: string;
  try {
    res = await fetch(url, {
      ...init,
      headers,
      signal,
    });
    rawText = await res.text();
  } catch (err) {
    if (init?.signal?.aborted) {
      throw err;
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('サーバーからの応答がタイムアウトしました。');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    combined.cleanup();
  }
  if (!res.ok) {
    let errorMsg: string | undefined;
    if (rawText) {
      try {
        errorMsg = extractErrorMessage(JSON.parse(rawText));
      } catch {
        // Non-JSON error response; fall back to HTTP status
      }
    }
    throw new Error(errorMsg || `HTTP ${res.status}`);
  }

  if (!rawText) {
    throw new Error(`サーバーから空の応答が返されました (HTTP ${res.status})`);
  }

  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new Error('サーバー応答の JSON 解析に失敗しました。');
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertObjectField<T>(res: unknown, field: string): T {
  if (!isObject(res) || !isObject(res[field])) {
    throw new Error(`サーバー応答に有効な ${field} が含まれていません。`);
  }
  return res[field] as T;
}

function assertArrayField<T>(res: unknown, field: string): T[] {
  if (!isObject(res) || !Array.isArray(res[field]) || !res[field].every(isObject)) {
    throw new Error(`サーバー応答に有効な ${field} が含まれていません。`);
  }
  return res[field] as T[];
}

function isTtsModelOption(value: unknown): value is ApiHealthResponse['models'][number] {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.displayName === 'string' &&
    typeof value.badge === 'string' &&
    typeof value.description === 'string' &&
    (value.family === 'gemini-3.8' || value.family === 'gemini-3.1' || value.family === 'gemini-2.5')
  );
}

export const api = {
  async getHealth(signal?: AbortSignal): Promise<ApiHealthResponse> {
    const res = await requestJson<unknown>('/api/health', { signal });
    if (
      !isObject(res) ||
      typeof res.ok !== 'boolean' ||
      typeof res.hasApiKey !== 'boolean' ||
      !Array.isArray(res.models) ||
      !res.models.every(isTtsModelOption)
    ) {
      throw new Error('サーバーのヘルスチェック応答が不正です。');
    }
    return {
      ok: res.ok,
      hasApiKey: res.hasApiKey,
      hasFfmpeg: typeof res.hasFfmpeg === 'boolean' ? res.hasFfmpeg : undefined,
      models: res.models,
    };
  },

  async listCustomVoices(signal?: AbortSignal): Promise<CustomVoiceInfo[]> {
    const res = await requestJson<unknown>('/api/voices', { signal });
    return assertArrayField<CustomVoiceInfo>(res, 'voices');
  },

  async designVoice(
    req: DesignVoiceRequest,
    signal?: AbortSignal
  ): Promise<{ voice: CustomVoiceInfo; sampleAudioUrl?: string }> {
    const res = await requestJson<unknown>(
      '/api/voices/design',
      {
        method: 'POST',
        body: JSON.stringify(req),
        signal,
      },
      LONG_TIMEOUT_MS
    );
    const voice = assertObjectField<CustomVoiceInfo>(res, 'voice');
    const sampleAudioUrl =
      isObject(res) && typeof res.sampleAudioUrl === 'string' ? res.sampleAudioUrl : undefined;
    return { voice, sampleAudioUrl };
  },

  async deleteCustomVoice(id: string): Promise<void> {
    await requestJson<{ ok: boolean }>(`/api/voices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async listPresets(signal?: AbortSignal): Promise<VoicePreset[]> {
    const res = await requestJson<unknown>('/api/presets', { signal });
    return assertArrayField<VoicePreset>(res, 'presets');
  },

  async createPreset(preset: Partial<VoicePreset>): Promise<VoicePreset> {
    const res = await requestJson<{ preset: VoicePreset }>('/api/presets', {
      method: 'POST',
      body: JSON.stringify(preset),
    });
    return assertObjectField<VoicePreset>(res, 'preset');
  },

  async updatePreset(id: string, patch: Partial<VoicePreset>): Promise<VoicePreset> {
    const res = await requestJson<{ preset: VoicePreset }>(
      `/api/presets/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(patch),
      }
    );
    return assertObjectField<VoicePreset>(res, 'preset');
  },

  async deletePreset(id: string): Promise<void> {
    await requestJson<{ ok: boolean }>(`/api/presets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async importPresets(presets: Partial<VoicePreset>[], replace = false): Promise<VoicePreset[]> {
    const res = await requestJson<unknown>('/api/presets/import', {
      method: 'POST',
      body: JSON.stringify({ presets, replace }),
    });
    return assertArrayField<VoicePreset>(res, 'presets');
  },

  async listTakes(signal?: AbortSignal): Promise<TakeRecord[]> {
    const res = await requestJson<unknown>('/api/takes', { signal });
    return assertArrayField<TakeRecord>(res, 'takes');
  },

  async deleteTake(id: string): Promise<void> {
    await requestJson<{ ok: boolean }>(`/api/takes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async generateTts(
    req: GenerateTtsRequest,
    signal?: AbortSignal
  ): Promise<{
    take?: TakeRecord;
    preview?: {
      audioUrl: string;
      durationSec: number;
      latencyMs: number;
      byteLength: number;
      compiledStyle: string;
      fingerprint?: VoiceFingerprint | null;
      stability?: TakeStabilitySummary | null;
    };
  }> {
    const res = await requestJson<unknown>(
      '/api/tts/generate',
      {
        method: 'POST',
        body: JSON.stringify(req),
        signal,
      },
      LONG_TIMEOUT_MS
    );
    if (!isObject(res)) {
      throw new Error('サーバーから不正なTTSレスポンス形式を受信しました。');
    }
    const take = isObject(res.take) ? (res.take as unknown as TakeRecord) : undefined;
    const preview = isObject(res.preview)
      ? (res.preview as unknown as {
          audioUrl: string;
          durationSec: number;
          latencyMs: number;
          byteLength: number;
          compiledStyle: string;
          fingerprint?: VoiceFingerprint | null;
          stability?: TakeStabilitySummary | null;
        })
      : undefined;
    if (!take && !preview) {
      throw new Error('サーバーから音声生成結果が返却されませんでした。');
    }
    return { take, preview };
  },

  async listDatasetJobs(signal?: AbortSignal): Promise<DatasetJobSummary[]> {
    const res = await requestJson<unknown>('/api/datasets', { signal });
    return assertArrayField<DatasetJobSummary>(res, 'jobs');
  },

  async createDatasetJob(req: CreateDatasetJobRequest): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>('/api/datasets', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    return assertObjectField<DatasetJobDetail>(res, 'job');
  },

  async getDatasetJob(id: string, signal?: AbortSignal): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(
      `/api/datasets/${encodeURIComponent(id)}`,
      { signal }
    );
    return assertObjectField<DatasetJobDetail>(res, 'job');
  },

  async pauseDatasetJob(id: string): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(
      `/api/datasets/${encodeURIComponent(id)}/pause`,
      { method: 'POST' }
    );
    return assertObjectField<DatasetJobDetail>(res, 'job');
  },

  async resumeDatasetJob(id: string): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(
      `/api/datasets/${encodeURIComponent(id)}/resume`,
      { method: 'POST' }
    );
    return assertObjectField<DatasetJobDetail>(res, 'job');
  },

  async cancelDatasetJob(id: string): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(
      `/api/datasets/${encodeURIComponent(id)}/cancel`,
      { method: 'POST' }
    );
    return assertObjectField<DatasetJobDetail>(res, 'job');
  },

  async retryDatasetJob(id: string, scope: 'failed' | 'flagged'): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(
      `/api/datasets/${encodeURIComponent(id)}/retry`,
      {
        method: 'POST',
        body: JSON.stringify({ scope }),
      }
    );
    return assertObjectField<DatasetJobDetail>(res, 'job');
  },

  async deleteDatasetJob(id: string): Promise<void> {
    await requestJson<{ ok: boolean }>(`/api/datasets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  getDatasetDownloadUrl(
    id: string,
    formats: DatasetFormatId[],
    sbv2SampleRate: 24000 | 44100,
    rvcSampleRate: 24000 | 40000 | 48000
  ): string {
    const params = new URLSearchParams({
      formats: formats.join(','),
      sbv2Rate: String(sbv2SampleRate),
      rvcRate: String(rvcSampleRate),
    });
    return `/api/datasets/${encodeURIComponent(id)}/download?${params.toString()}`;
  },
};
