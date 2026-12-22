import type {
  ApiHealthResponse,
  CustomVoiceInfo,
  DesignVoiceRequest,
  GenerateTtsRequest,
  TakeRecord,
  VoicePreset,
} from '../shared/types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getHealth(): Promise<ApiHealthResponse> {
    return requestJson<ApiHealthResponse>('/api/health');
  },

  async listCustomVoices(): Promise<CustomVoiceInfo[]> {
    const res = await requestJson<{ voices: CustomVoiceInfo[] }>('/api/voices');
    return res.voices;
  },

  designVoice(req: DesignVoiceRequest): Promise<{ voice: CustomVoiceInfo; sampleAudioUrl?: string }> {
    return requestJson('/api/voices/design', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  },

  async deleteCustomVoice(id: string): Promise<void> {
    await requestJson<{ ok: boolean }>(`/api/voices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async listPresets(): Promise<VoicePreset[]> {
    const res = await requestJson<{ presets: VoicePreset[] }>('/api/presets');
    return res.presets;
  },

  async createPreset(preset: Partial<VoicePreset>): Promise<VoicePreset> {
    const res = await requestJson<{ preset: VoicePreset }>('/api/presets', {
      method: 'POST',
      body: JSON.stringify(preset),
    });
    return res.preset;
  },

  async updatePreset(id: string, patch: Partial<VoicePreset>): Promise<VoicePreset> {
    const res = await requestJson<{ preset: VoicePreset }>(`/api/presets/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    return res.preset;
  },

  async deletePreset(id: string): Promise<void> {
    await requestJson<{ ok: boolean }>(`/api/presets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async importPresets(presets: Partial<VoicePreset>[], replace = false): Promise<VoicePreset[]> {
    const res = await requestJson<{ presets: VoicePreset[] }>('/api/presets/import', {
      method: 'POST',
      body: JSON.stringify({ presets, replace }),
    });
    return res.presets;
  },

  async listTakes(): Promise<TakeRecord[]> {
    const res = await requestJson<{ takes: TakeRecord[] }>('/api/takes');
    return res.takes;
  },

  async deleteTake(id: string): Promise<void> {
    await requestJson<{ ok: boolean }>(`/api/takes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async generateTts(req: GenerateTtsRequest): Promise<{
    take?: TakeRecord;
    preview?: {
      audioUrl: string;
      durationSec: number;
      latencyMs: number;
      byteLength: number;
      compiledStyle: string;
    };
  }> {
    return requestJson('/api/tts/generate', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  },
};
