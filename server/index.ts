import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesignVoiceRequest, GenerateTtsRequest, VoicePreset } from '../shared/types';
import {
  createDesignedVoice,
  deleteCustomVoice,
  generateGeminiTts,
  hasConfiguredApiKey,
  listAvailableTtsModels,
  listCustomVoices,
} from './gemini';
import { LocalStore } from './store';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export function createApp(baseDir = ROOT_DIR) {
  const app = express();
  const store = new LocalStore(baseDir);

  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', async (_req, res) => {
    const models = await listAvailableTtsModels();
    res.json({
      ok: true,
      hasApiKey: hasConfiguredApiKey(),
      models,
    });
  });

  app.get('/api/voices', async (_req, res) => {
    try {
      const voices = await listCustomVoices();
      res.json({ voices });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'カスタムボイスの取得に失敗しました' });
    }
  });

  app.post('/api/voices/design', async (req, res) => {
    try {
      const result = await createDesignedVoice(req.body as DesignVoiceRequest);
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'カスタムボイスの作成に失敗しました' });
    }
  });

  app.delete('/api/voices/:id', async (req, res) => {
    try {
      await deleteCustomVoice(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'カスタムボイスの削除に失敗しました' });
    }
  });

  app.get('/api/presets', async (_req, res) => {
    try {
      const presets = await store.listPresets();
      res.json({ presets });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'プリセットの読み込みに失敗しました' });
    }
  });

  app.post('/api/presets', async (req, res) => {
    try {
      const preset = await store.createPreset(req.body as Partial<VoicePreset>);
      res.status(201).json({ preset });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'プリセットの作成に失敗しました' });
    }
  });

  app.put('/api/presets/:id', async (req, res) => {
    try {
      const updated = await store.updatePreset(req.params.id, req.body as Partial<VoicePreset>);
      if (!updated) {
        res.status(404).json({ error: '指定されたプリセットが見つかりません' });
        return;
      }
      res.json({ preset: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'プリセットの更新に失敗しました' });
    }
  });

  app.delete('/api/presets/:id', async (req, res) => {
    try {
      const ok = await store.deletePreset(req.params.id);
      if (!ok) {
        res.status(404).json({ error: '指定されたプリセットが見つかりません' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'プリセットの削除に失敗しました' });
    }
  });

  app.post('/api/presets/import', async (req, res) => {
    try {
      const body = req.body as { presets?: Partial<VoicePreset>[]; replace?: boolean };
      if (!Array.isArray(body.presets)) {
        res.status(400).json({ error: 'presets 配列が必要です' });
        return;
      }
      const presets = await store.importPresets(body.presets, Boolean(body.replace));
      res.json({ presets });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'インポートに失敗しました' });
    }
  });

  app.get('/api/takes', async (_req, res) => {
    try {
      const takes = await store.listTakes();
      res.json({ takes });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : '履歴の読み込みに失敗しました' });
    }
  });

  app.delete('/api/takes/:id', async (req, res) => {
    try {
      const ok = await store.deleteTake(req.params.id);
      if (!ok) {
        res.status(404).json({ error: '指定されたテイクが見つかりません' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'テイクの削除に失敗しました' });
    }
  });

  app.get('/api/audio/:filename', (req, res) => {
    const filePath = store.resolveAudioPath(req.params.filename);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: '音声ファイルが見つかりません' });
      return;
    }
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(filePath);
  });

  app.post('/api/tts/generate', async (req, res) => {
    try {
      const body = req.body as GenerateTtsRequest;
      const result = await generateGeminiTts(body);

      const voiceSummary =
        body.mode === 'multi' && Array.isArray(body.speakers) && body.speakers.length >= 2
          ? `${body.speakers[0].voiceName} / ${body.speakers[1].voiceName}`
          : body.voiceName;

      if (body.saveToHistory === false) {
        const audioDataUrl = `data:audio/wav;base64,${result.wav.buffer.toString('base64')}`;
        res.json({
          preview: {
            audioUrl: audioDataUrl,
            durationSec: result.wav.durationSec,
            latencyMs: result.latencyMs,
            byteLength: result.wav.buffer.length,
            compiledStyle: result.compiledStyle,
          },
        });
        return;
      }

      const take = await store.saveTake(
        {
          presetId: body.presetId ?? null,
          presetName: body.presetName?.trim() || 'カスタム設定',
          model: body.model,
          mode: body.mode,
          voiceSummary,
          temperature: body.useTemperature ? body.temperature : null,
          script: body.script.trim(),
          compiledStyle: result.compiledStyle,
          durationSec: result.wav.durationSec,
          latencyMs: result.latencyMs,
        },
        result.wav.buffer
      );

      res.json({ take });
    } catch (err) {
      const message = err instanceof Error ? err.message : '音声生成に失敗しました';
      const status = message.includes('GEMINI_API_KEY') ? 500 : 400;
      res.status(status).json({ error: message });
    }
  });

  // Serve built frontend when dist/ exists
  const distDir = path.join(baseDir, 'dist');
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir));
    app.get('/{*splat}', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.PORT || 3456);
  const app = createApp();
  app.listen(port, '127.0.0.1', () => {
    console.log(`Koe Studio API listening on http://127.0.0.1:${port}`);
  });
}
