import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createStarterPresets, DEFAULT_CONTROLS } from '../shared/catalog';
import type { TakeRecord, VoicePreset } from '../shared/types';

export class LocalStore {
  private readonly dataDir: string;
  private readonly presetsPath: string;
  private readonly historyPath: string;
  private readonly audioDir: string;

  constructor(baseDir: string) {
    this.dataDir = path.join(baseDir, 'data');
    this.presetsPath = path.join(this.dataDir, 'presets.json');
    this.historyPath = path.join(this.dataDir, 'history.json');
    this.audioDir = path.join(this.dataDir, 'audio');
  }

  async ensureInitialized(): Promise<void> {
    await fs.mkdir(this.audioDir, { recursive: true });
    try {
      await fs.access(this.presetsPath);
    } catch {
      const starters = createStarterPresets();
      await this.writeJson(this.presetsPath, starters);
    }
    try {
      await fs.access(this.historyPath);
    } catch {
      await this.writeJson(this.historyPath, []);
    }
  }

  private async writeJson(filePath: string, data: unknown): Promise<void> {
    const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(tmp, filePath);
  }

  async listPresets(): Promise<VoicePreset[]> {
    await this.ensureInitialized();
    const raw = await fs.readFile(this.presetsPath, 'utf8');
    const parsed = JSON.parse(raw) as VoicePreset[];
    return Array.isArray(parsed) ? parsed : [];
  }

  async createPreset(input: Partial<VoicePreset>): Promise<VoicePreset> {
    const presets = await this.listPresets();
    const now = new Date().toISOString();
    const preset: VoicePreset = {
      id: input.id?.trim() || `preset-${crypto.randomUUID().slice(0, 8)}`,
      name: input.name?.trim() || '新しい声プリセット',
      description: input.description?.trim() || '',
      tags: Array.isArray(input.tags) ? input.tags.filter(Boolean) : [],
      favorite: Boolean(input.favorite),
      model: input.model || 'gemini-3.8-flash-tts',
      mode: input.mode === 'multi' ? 'multi' : 'single',
      voiceName: input.voiceName || 'Kore',
      speakers:
        Array.isArray(input.speakers) && input.speakers.length >= 2
          ? input.speakers.slice(0, 2)
          : [
              { id: 's1', label: '話者A', voiceName: 'Kore', styleNote: '' },
              { id: 's2', label: '話者B', voiceName: 'Puck', styleNote: '' },
            ],
      temperature: typeof input.temperature === 'number' ? input.temperature : 0.7,
      useTemperature: input.useTemperature !== false,
      controls: { ...DEFAULT_CONTROLS, ...(input.controls || {}) },
      useManualStyleOverride: Boolean(input.useManualStyleOverride),
      manualStyleOverride: input.manualStyleOverride || '',
      sampleText: input.sampleText || 'こんにちは。声のプリセットをテストしています。',
      createdAt: now,
      updatedAt: now,
    };

    presets.unshift(preset);
    await this.writeJson(this.presetsPath, presets);
    return preset;
  }

  async updatePreset(id: string, patch: Partial<VoicePreset>): Promise<VoicePreset | null> {
    const presets = await this.listPresets();
    const idx = presets.findIndex((p) => p.id === id);
    if (idx === -1) return null;

    const existing = presets[idx];
    const updated: VoicePreset = {
      ...existing,
      ...patch,
      id: existing.id,
      controls: patch.controls ? { ...existing.controls, ...patch.controls } : existing.controls,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    };
    presets[idx] = updated;
    await this.writeJson(this.presetsPath, presets);
    return updated;
  }

  async deletePreset(id: string): Promise<boolean> {
    const presets = await this.listPresets();
    const next = presets.filter((p) => p.id !== id);
    if (next.length === presets.length) return false;
    await this.writeJson(this.presetsPath, next);
    return true;
  }

  async importPresets(incoming: Partial<VoicePreset>[], replace = false): Promise<VoicePreset[]> {
    const existing = replace ? [] : await this.listPresets();
    const existingIds = new Set(existing.map((p) => p.id));
    const now = new Date().toISOString();

    const imported: VoicePreset[] = incoming.map((item) => {
      let id = item.id?.trim() || `preset-${crypto.randomUUID().slice(0, 8)}`;
      if (existingIds.has(id)) {
        id = `preset-${crypto.randomUUID().slice(0, 8)}`;
      }
      existingIds.add(id);
      return {
        id,
        name: item.name?.trim() || 'インポート済みプリセット',
        description: item.description?.trim() || '',
        tags: Array.isArray(item.tags) ? item.tags.filter(Boolean) : [],
        favorite: Boolean(item.favorite),
        model: item.model || 'gemini-3.8-flash-tts',
        mode: item.mode === 'multi' ? 'multi' : 'single',
        voiceName: item.voiceName || 'Kore',
        speakers:
          Array.isArray(item.speakers) && item.speakers.length >= 2
            ? item.speakers.slice(0, 2)
            : [
                { id: 's1', label: '話者A', voiceName: 'Kore', styleNote: '' },
                { id: 's2', label: '話者B', voiceName: 'Puck', styleNote: '' },
              ],
        temperature: typeof item.temperature === 'number' ? item.temperature : 0.7,
        useTemperature: item.useTemperature !== false,
        controls: { ...DEFAULT_CONTROLS, ...(item.controls || {}) },
        useManualStyleOverride: Boolean(item.useManualStyleOverride),
        manualStyleOverride: item.manualStyleOverride || '',
        sampleText: item.sampleText || 'こんにちは。声のプリセットをテストしています。',
        createdAt: item.createdAt || now,
        updatedAt: now,
      };
    });

    const merged = [...imported, ...existing];
    await this.writeJson(this.presetsPath, merged);
    return merged;
  }

  async listTakes(): Promise<TakeRecord[]> {
    await this.ensureInitialized();
    const raw = await fs.readFile(this.historyPath, 'utf8');
    const parsed = JSON.parse(raw) as TakeRecord[];
    return Array.isArray(parsed) ? parsed : [];
  }

  async saveTake(
    record: Omit<TakeRecord, 'id' | 'createdAt' | 'audioUrl' | 'byteLength'>,
    wavBuffer: Buffer
  ): Promise<TakeRecord> {
    await this.ensureInitialized();
    const id = `take-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const filename = `${id}.wav`;
    await fs.writeFile(path.join(this.audioDir, filename), wavBuffer);

    const take: TakeRecord = {
      ...record,
      id,
      createdAt: new Date().toISOString(),
      audioUrl: `/api/audio/${filename}`,
      byteLength: wavBuffer.length,
    };

    const takes = await this.listTakes();
    takes.unshift(take);
    // Keep up to 50 recent takes; prune older audio files
    const kept = takes.slice(0, 50);
    const pruned = takes.slice(50);
    for (const old of pruned) {
      const oldName = path.basename(old.audioUrl);
      await fs.unlink(path.join(this.audioDir, oldName)).catch(() => undefined);
    }
    await this.writeJson(this.historyPath, kept);
    return take;
  }

  async deleteTake(id: string): Promise<boolean> {
    const takes = await this.listTakes();
    const target = takes.find((t) => t.id === id);
    if (!target) return false;
    const next = takes.filter((t) => t.id !== id);
    await this.writeJson(this.historyPath, next);
    const filename = path.basename(target.audioUrl);
    await fs.unlink(path.join(this.audioDir, filename)).catch(() => undefined);
    return true;
  }

  resolveAudioPath(filename: string): string | null {
    // Strictly allow only safe take-*.wav filenames
    if (!/^[a-zA-Z0-9_-]+\.wav$/.test(filename)) {
      return null;
    }
    return path.join(this.audioDir, filename);
  }
}
