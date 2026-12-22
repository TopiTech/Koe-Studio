import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidDatasetFormatId } from '../shared/datasetFormats';
import type {
  CreateDatasetJobRequest,
  DatasetFormatId,
  DesignVoiceRequest,
  GenerateTtsRequest,
  VoicePreset,
} from '../shared/types';
import { detectFfmpeg } from './audio';
import {
  DatasetHttpError,
  DatasetJobManager,
  type DatasetJobDeps,
} from './datasetJob';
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

function sendDatasetError(res: express.Response, err: unknown, fallback: string): void {
  if (err instanceof DatasetHttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : fallback;
  res.status(500).json({ error: message });
}

export function createApp(baseDir = ROOT_DIR, options?: { datasetDeps?: DatasetJobDeps }) {
  const app = express();
  const store = new LocalStore(baseDir);
  const datasetManager = new DatasetJobManager(baseDir, store, options?.datasetDeps);
  const datasetReady = datasetManager.initialize();
  const checkFfmpeg = options?.datasetDeps?.detectFfmpeg ?? detectFfmpeg;

  app.locals.datasetManager = datasetManager;
  app.locals.datasetReady = datasetReady;

  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', async (_req, res) => {
    const [models, hasFfmpeg] = await Promise.all([listAvailableTtsModels(), checkFfmpeg()]);
    res.json({
      ok: true,
      hasApiKey: hasConfiguredApiKey(),
      hasFfmpeg,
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

  // ---- Dataset Export Jobs ----

  app.get('/api/datasets', async (_req, res) => {
    try {
      await datasetReady;
      res.json({ jobs: datasetManager.listJobs() });
    } catch (err) {
      sendDatasetError(res, err, 'データセットジョブ一覧の取得に失敗しました');
    }
  });

  app.post('/api/datasets', async (req, res) => {
    try {
      await datasetReady;
      const job = await datasetManager.createJob(req.body as CreateDatasetJobRequest);
      res.status(201).json({ job });
    } catch (err) {
      sendDatasetError(res, err, 'データセットジョブの作成に失敗しました');
    }
  });

  app.get('/api/datasets/:id', async (req, res) => {
    try {
      await datasetReady;
      const job = datasetManager.getJob(req.params.id);
      if (!job) {
        res.status(404).json({ error: '指定されたジョブが見つかりません' });
        return;
      }
      res.json({ job });
    } catch (err) {
      sendDatasetError(res, err, 'ジョブ詳細の取得に失敗しました');
    }
  });

  app.post('/api/datasets/:id/pause', async (req, res) => {
    try {
      await datasetReady;
      const job = await datasetManager.pauseJob(req.params.id);
      res.json({ job });
    } catch (err) {
      sendDatasetError(res, err, '一時停止に失敗しました');
    }
  });

  app.post('/api/datasets/:id/resume', async (req, res) => {
    try {
      await datasetReady;
      const job = await datasetManager.resumeJob(req.params.id);
      res.json({ job });
    } catch (err) {
      sendDatasetError(res, err, '再開に失敗しました');
    }
  });

  app.post('/api/datasets/:id/cancel', async (req, res) => {
    try {
      await datasetReady;
      const job = await datasetManager.cancelJob(req.params.id);
      res.json({ job });
    } catch (err) {
      sendDatasetError(res, err, '中止に失敗しました');
    }
  });

  app.post('/api/datasets/:id/retry', async (req, res) => {
    try {
      await datasetReady;
      const body = (req.body || {}) as { scope?: string };
      const scope = body.scope === 'flagged' ? 'flagged' : 'failed';
      const job = await datasetManager.retryJob(req.params.id, scope);
      res.json({ job });
    } catch (err) {
      sendDatasetError(res, err, '再生成の開始に失敗しました');
    }
  });

  app.get('/api/datasets/:id/wav/:utteranceId', async (req, res) => {
    await datasetReady;
    const filePath = datasetManager.resolveUtteranceWavPath(req.params.id, req.params.utteranceId);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: '音声ファイルが見つかりません' });
      return;
    }
    res.setHeader('Content-Type', 'audio/wav');
    res.sendFile(filePath);
  });

  app.get('/api/datasets/:id/download', async (req, res) => {
    try {
      await datasetReady;
      const rawFormats = typeof req.query.formats === 'string' ? req.query.formats : '';
      const formats = rawFormats
        .split(',')
        .map((s) => s.trim())
        .filter((s): s is DatasetFormatId => isValidDatasetFormatId(s));

      const rawSbv2Rate = Number(req.query.sbv2Rate);
      const sbv2SampleRate =
        rawSbv2Rate === 44100 ? 44100 : rawSbv2Rate === 24000 ? 24000 : undefined;

      const rawRvcRate = Number(req.query.rvcRate);
      const rvcSampleRate =
        rawRvcRate === 40000 || rawRvcRate === 48000 || rawRvcRate === 24000
          ? rawRvcRate
          : undefined;

      const speakerSlug =
        typeof req.query.speakerSlug === 'string' ? req.query.speakerSlug : undefined;

      const prepared = await datasetManager.prepareDatasetZip(req.params.id, {
        formats: formats.length > 0 ? formats : (datasetManager.getJob(req.params.id)?.options.formats ?? []),
        sbv2SampleRate,
        rvcSampleRate,
        speakerSlug,
      });

      const asciiName = prepared.filename.replace(/[^\x20-\x7e]/g, '_');
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(prepared.filename)}`
      );
      res.setHeader('Cache-Control', 'no-store');

      await datasetManager.streamDatasetZip(prepared, res);
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        sendDatasetError(res, err, 'データセットZIPの生成に失敗しました');
      } else {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });

  app.delete('/api/datasets/:id', async (req, res) => {
    try {
      await datasetReady;
      const ok = await datasetManager.deleteJob(req.params.id);
      if (!ok) {
        res.status(404).json({ error: '指定されたジョブが見つかりません' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      sendDatasetError(res, err, 'ジョブの削除に失敗しました');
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
