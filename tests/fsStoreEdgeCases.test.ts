import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupOrphanedTempFiles,
  quarantineCorruptFile,
  writeFileAtomic,
} from '../server/fsUtil';
import { LocalStore, StoreValidationError } from '../server/store';
import { extractPcmFromWav, wrapPcmAsWav } from '../server/audio';
import { removeTempDirs } from './testHelpers';

const makeTake = (id: string) => ({
  id,
  createdAt: '2026-01-01T00:00:00.000Z',
  presetId: 'p1',
  presetName: 'Test',
  model: 'gemini-3.8-flash-tts',
  mode: 'single' as const,
  voiceSummary: 'Kore',
  temperature: 0.5,
  script: 'hello',
  compiledStyle: 'natural',
  audioUrl: `/api/audio/${id}.wav`,
  byteLength: 44,
  durationSec: 0,
  latencyMs: 10,
});

describe('fsUtil', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await removeTempDirs(tempDirs);
  });

  it('writes atomically with exclusive temp creation and removes orphaned temp files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-fsutil-'));
    tempDirs.push(dir);
    const target = path.join(dir, 'state.json');

    await Promise.all(
      Array.from({ length: 10 }, (_, i) => writeFileAtomic(target, `payload-${i}`))
    );
    expect(await fs.readFile(target, 'utf8')).toMatch(/^payload-\d$/);
    expect((await fs.readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    await fs.writeFile(path.join(dir, `state.json.${'a'.repeat(12)}.tmp`), 'stale');
    await fs.writeFile(path.join(dir, `state.json.${'b'.repeat(8)}.tmp`), 'stale');
    expect(await cleanupOrphanedTempFiles(dir)).toBe(2);
    expect(await fs.readdir(dir)).toEqual(['state.json']);
  });

  it('prunes old corruption backups beyond the retention limit', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-fsutil-backups-'));
    tempDirs.push(dir);
    const target = path.join(dir, 'presets.json');
    for (let i = 0; i < 24; i++) {
      await fs.writeFile(`${target}.corrupt.${1700000000000 + i}-abc${String(i % 10)}`, '{}');
    }
    await fs.writeFile(target, '{bad');
    const backup = await quarantineCorruptFile(target);
    expect(backup).toContain('.corrupt.');
    const backups = (await fs.readdir(dir)).filter((f) => f.includes('.corrupt.'));
    expect(backups.length).toBeLessThanOrEqual(20);
    if (backup === null) throw new Error('Expected quarantine backup path');
    expect(backups).toContain(path.basename(backup));
  });
});

describe('LocalStore edge cases', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await removeTempDirs(tempDirs);
  });

  it('quarantines non-array JSON roots instead of silently discarding them', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-nonarray-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'data'), { recursive: true });
    await fs.writeFile(path.join(dir, 'data', 'presets.json'), '{"not":"an array"}');
    await fs.writeFile(path.join(dir, 'data', 'history.json'), '"string"');

    const store = new LocalStore(dir);
    expect((await store.listPresets()).length).toBeGreaterThanOrEqual(5);
    expect(await store.listTakes()).toEqual([]);
    const files = await fs.readdir(path.join(dir, 'data'));
    expect(files.filter((f) => f.includes('.corrupt.'))).toHaveLength(2);
  });

  it('normalizes ISO timestamps and rejects take audioUrl/id mismatches', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-iso-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'data'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'data', 'presets.json'),
      JSON.stringify([
        {
          id: 'p1',
          name: 'Preset',
          createdAt: '2026-01-01T09:00:00+09:00',
          updatedAt: '2026-01-02T00:00:00Z',
        },
      ])
    );
    await fs.writeFile(
      path.join(dir, 'data', 'history.json'),
      JSON.stringify([
        makeTake('take-a'),
        { ...makeTake('take-b'), audioUrl: '/api/audio/take-a.wav' },
        { ...makeTake('take-c'), createdAt: '2026-01-01' },
      ])
    );

    const store = new LocalStore(dir);
    const presets = await store.listPresets();
    expect(presets[0].createdAt).toBe('2026-01-01T00:00:00.000Z');
    const takes = await store.listTakes();
    expect(takes.map((t) => t.id)).toEqual(['take-a']);
    expect(store.resolveAudioPath('CON.wav')).toBeNull();
    expect(store.resolveAudioPath('take-a.wav')).not.toBeNull();
  });

  it('cleans up orphaned WAV files on startup and preserves referenced ones', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-orphan-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'data', 'audio'), { recursive: true });
    await fs.writeFile(path.join(dir, 'data', 'history.json'), JSON.stringify([makeTake('take-a')]));
    const wav = wrapPcmAsWav(Buffer.alloc(4800), 24000, 1, 16).buffer;
    const referencedPath = path.join(dir, 'data', 'audio', 'take-a.wav');
    const orphanPath = path.join(dir, 'data', 'audio', 'take-orphan.wav');
    await fs.writeFile(referencedPath, wav);
    await fs.writeFile(orphanPath, wav);
    const old = new Date(Date.now() - 60000);
    await fs.utimes(orphanPath, old, old);
    await fs.utimes(referencedPath, old, old);

    const store = new LocalStore(dir);
    await store.listTakes();
    expect(await fs.readdir(path.join(dir, 'data', 'audio'))).toEqual(['take-a.wav']);
  });

  it('enforces string quotas on create and import', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koe-store-quota-'));
    tempDirs.push(dir);
    const store = new LocalStore(dir);
    const created = await store.createPreset({
      name: 'A'.repeat(500),
      description: 'B'.repeat(5000),
      tags: Array.from({ length: 50 }, (_, i) => `tag-${i}`),
      sampleText: 'C'.repeat(200000),
    });
    expect(created.name.length).toBe(120);
    expect(created.description.length).toBe(2000);
    expect(created.tags.length).toBe(20);
    expect(created.sampleText.length).toBe(100000);

    // updatePreset enforces the same length bounds, preserves omitted accent/customStyle, and allows clearing role
    const withFields = await store.updatePreset(created.id, {
      controls: {
        ...created.controls,
        role: 'narrator',
        accent: '関西風',
        customStyle: '落ち着いた声',
      },
    });
    expect(withFields?.controls.role).toBe('narrator');
    expect(withFields?.controls.accent).toBe('関西風');

    const clearedRole = await store.updatePreset(created.id, {
      name: 'Z'.repeat(500),
      description: 'Y'.repeat(5000),
      sampleText: 'X'.repeat(200000),
      controls: { role: '' } as unknown as typeof created.controls,
    });
    expect(clearedRole?.name.length).toBe(120);
    expect(clearedRole?.description.length).toBe(2000);
    expect(clearedRole?.sampleText.length).toBe(100000);
    expect(clearedRole?.controls.role).toBe('');
    expect(clearedRole?.controls.accent).toBe('関西風');
    expect(clearedRole?.controls.customStyle).toBe('落ち着いた声');

    // Non-replace import rejects overflow beyond MAX_PRESETS (500) instead of silently dropping existing presets
    const existingCount = (await store.listPresets()).length;
    const tooMany = Array.from({ length: 500 - existingCount + 1 }, (_, i) => ({
      name: `Overflow ${i}`,
    }));
    await expect(store.importPresets(tooMany, false)).rejects.toBeInstanceOf(StoreValidationError);
  });

  it('rejects WAV buffers with missing or truncated fmt chunks', () => {
    // WAV (>=44 bytes) with only a data chunk and no fmt chunk
    const dataOnly = Buffer.alloc(12 + 8 + 32);
    dataOnly.write('RIFF', 0, 'ascii');
    dataOnly.writeUInt32LE(dataOnly.length - 8, 4);
    dataOnly.write('WAVE', 8, 'ascii');
    dataOnly.write('data', 12, 'ascii');
    dataOnly.writeUInt32LE(32, 16);
    expect(() => extractPcmFromWav(dataOnly)).toThrow(/fmt/);

    // WAV (>=44 bytes) with a truncated fmt chunk (size 4) followed by a data chunk
    const truncFmt = Buffer.alloc(12 + 12 + 8 + 24);
    truncFmt.write('RIFF', 0, 'ascii');
    truncFmt.writeUInt32LE(truncFmt.length - 8, 4);
    truncFmt.write('WAVE', 8, 'ascii');
    truncFmt.write('fmt ', 12, 'ascii');
    truncFmt.writeUInt32LE(4, 16);
    truncFmt.write('data', 24, 'ascii');
    truncFmt.writeUInt32LE(24, 28);
    expect(() => extractPcmFromWav(truncFmt)).toThrow(/fmt/);
  });
});
