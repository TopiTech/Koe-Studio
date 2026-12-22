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

  async listDatasetJobs(): Promise<DatasetJobSummary[]> {
    const res = await requestJson<{ jobs: DatasetJobSummary[] }>('/api/datasets');
    return res.jobs;
  },

  async createDatasetJob(req: CreateDatasetJobRequest): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>('/api/datasets', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    return res.job;
  },

  async getDatasetJob(id: string): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(`/api/datasets/${encodeURIComponent(id)}`);
    return res.job;
  },

  async pauseDatasetJob(id: string): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(
      `/api/datasets/${encodeURIComponent(id)}/pause`,
      { method: 'POST' }
    );
    return res.job;
  },

  async resumeDatasetJob(id: string): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(
      `/api/datasets/${encodeURIComponent(id)}/resume`,
      { method: 'POST' }
    );
    return res.job;
  },

  async cancelDatasetJob(id: string): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(
      `/api/datasets/${encodeURIComponent(id)}/cancel`,
      { method: 'POST' }
    );
    return res.job;
  },

  async retryDatasetJob(id: string, scope: 'failed' | 'flagged'): Promise<DatasetJobDetail> {
    const res = await requestJson<{ job: DatasetJobDetail }>(
      `/api/datasets/${encodeURIComponent(id)}/retry`,
      {
        method: 'POST',
        body: JSON.stringify({ scope }),
      }
    );
    return res.job;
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
