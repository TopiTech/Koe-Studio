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

export async function generateGeminiTts(req: GenerateTtsRequest): Promise<TtsGenerationResult> {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY が .env に設定されていません。');
  }
  if (!req.script || !req.script.trim()) {
    throw new Error('読み上げテキストを入力してください。');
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);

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
        signal: controller.signal,
      }
    );
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Gemini TTS API の応答がタイムアウトしました（90秒）。テキストを短くして再試行してください。');
    }
    throw new Error(`Gemini API への接続に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
  }
  clearTimeout(timer);

  const latencyMs = Date.now() - startedAt;
  const json = (await response.json()) as {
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
    const apiMsg = json.error?.message || `HTTP ${response.status}`;
    throw new Error(`Gemini API エラー (${response.status}): ${apiMsg}`);
  }

  const parts = json.candidates?.[0]?.content?.parts || [];
  const audioPart = parts.find((p) => p.inlineData?.data);
  if (!audioPart?.inlineData?.data) {
    const finishReason = json.candidates?.[0]?.finishReason;
    throw new Error(
      `音声データが返却されませんでした${finishReason ? ` (finishReason: ${finishReason})` : ''}。プロンプトやテキストを見直してください。`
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
