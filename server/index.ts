import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidDatasetFormatId } from '../shared/datasetFormats';
import { sanitizeStability } from '../shared/stability';
import type {
  DatasetFormatId,
  DesignVoiceRequest,
  GenerateTtsRequest,
  StabilitySettings,
} from '../shared/types';
import { detectFfmpeg } from './audio';
import {
  DatasetHttpError,
  DatasetJobManager,
  type DatasetJobDeps,
} from './datasetJob';
import { isPlainObject } from './fsUtil';
import {
  createDesignedVoice,
  deleteCustomVoice,
  GeminiApiError,
  hasConfiguredApiKey,
  listAvailableTtsModels,
  listCustomVoices,
} from './gemini';
import { LocalStore } from './store';
import { generateStabilizedTts } from './ttsService';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const MAX_IMPORT_PRESETS = 500;

function sendDatasetError(res: express.Response, err: unknown, fallback: string): void {
  if (err instanceof DatasetHttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : fallback;
  res.status(500).json({ error: message });
}

function mapGeminiErrorStatus(err: GeminiApiError): number {
  if (err.message.includes('GEMINI_API_KEY')) return 500;
  if (err.status === 408) return 504;
  if (err.status === 0) return 502;
  if (err.status >= 400 && err.status < 600) return err.status;
  return 502;
}

function sendGeminiError(res: express.Response, err: unknown, fallback: string): void {
  if (err instanceof GeminiApiError) {
    res.status(mapGeminiErrorStatus(err)).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : fallback;
  res.status(500).json({ error: message });
}

async function fileAccessible(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function sendAudioFile(res: express.Response, filePath: string): void {
  res.setHeader('Content-Type', 'audio/wav');
  res.sendFile(filePath, (err) => {
    if (!err || res.headersSent) return;
    res.status(404).json({ error: '音声ファイルが見つかりません' });
  });
}

function getHttpErrorMetadata(err: unknown): { status?: number; type?: string } {
  if (typeof err !== 'object' || err === null) return {};
  const record = err as { status?: unknown; type?: unknown };
  return {
    status: typeof record.status === 'number' ? record.status : undefined,
    type: typeof record.type === 'string' ? record.type : undefined,
  };
}

function toDesignVoiceRequest(body: Record<string, unknown>): DesignVoiceRequest {
  return {
    displayName: typeof body.displayName === 'string' ? body.displayName : '',
    prompt: typeof body.prompt === 'string' ? body.prompt : '',
    model: typeof body.model === 'string' ? body.model : undefined,
    languageCode: typeof body.languageCode === 'string' ? body.languageCode : undefined,
    baseVoice: typeof body.baseVoice === 'string' ? body.baseVoice : undefined,
  };
}

function toGenerateTtsRequest(body: Record<string, unknown>): GenerateTtsRequest | string {
  if (typeof body.model !== 'string' || !body.model.trim()) {
    return 'model の指定が必要です';
  }
  if (typeof body.script !== 'string' || !body.script.trim()) {
    return '読み上げテキストを入力してください';
  }
  if (body.mode !== 'single' && body.mode !== 'multi') {
    return 'mode は single または multi である必要があります';
  }
  if (!isPlainObject(body.controls)) {
    return 'controls の指定が必要です';
  }

  const c = body.controls;
  const controls = {
    pace: typeof c.pace === 'number' ? c.pace : 0,
    pitchTone: typeof c.pitchTone === 'number' ? c.pitchTone : 0,
    energy: typeof c.energy === 'number' ? c.energy : 0,
    expressiveness: typeof c.expressiveness === 'number' ? c.expressiveness : 0,
    intimacy: typeof c.intimacy === 'number' ? c.intimacy : 0,
    emotions: Array.isArray(c.emotions)
      ? c.emotions.filter((e): e is string => typeof e === 'string')
      : [],
    role: typeof c.role === 'string' ? c.role : '',
    accent: typeof c.accent === 'string' ? c.accent : '',
    customStyle: typeof c.customStyle === 'string' ? c.customStyle : '',
  };

  const speakers = Array.isArray(body.speakers)
    ? body.speakers.filter(isPlainObject).map((s, idx) => ({
        id: typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `s${idx + 1}`,
        label: typeof s.label === 'string' ? s.label : '',
        voiceName: typeof s.voiceName === 'string' && s.voiceName.trim() ? s.voiceName.trim() : 'Kore',
        styleNote: typeof s.styleNote === 'string' ? s.styleNote : '',
      }))
    : [];

  return {
    presetId: typeof body.presetId === 'string' ? body.presetId : null,
    presetName: typeof body.presetName === 'string' ? body.presetName : undefined,
    model: body.model,
    mode: body.mode,
    voiceName:
      typeof body.voiceName === 'string' && body.voiceName.trim() ? body.voiceName.trim() : 'Kore',
    speakers,
    temperature:
      typeof body.temperature === 'number' && Number.isFinite(body.temperature)
        ? body.temperature
        : 0.7,
    useTemperature: Boolean(body.useTemperature),
    controls,
    useManualStyleOverride: Boolean(body.useManualStyleOverride),
    manualStyleOverride:
      typeof body.manualStyleOverride === 'string' ? body.manualStyleOverride : '',
    script: body.script,
    saveToHistory: body.saveToHistory === false ? false : true,
    stability: isPlainObject(body.stability) ? sanitizeStability(body.stability) : null,
  };
}

function toCreateDatasetJobInput(body: Record<string, unknown>): Record<string, unknown> {
  return body;
}

export function createApp(baseDir = ROOT_DIR, options?: { datasetDeps?: DatasetJobDeps }) {
  const app = express();
  const store = new LocalStore(baseDir);
  const datasetManager = new DatasetJobManager(baseDir, store, options?.datasetDeps);
  const datasetReady = datasetManager.initialize();
  const checkFfmpeg = options?.datasetDeps?.detectFfmpeg ?? detectFfmpeg;

  app.locals.datasetManager = datasetManager;
  app.locals.datasetReady = datasetReady;

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', async (_req, res) => {
    try {
      const [models, hasFfmpeg] = await Promise.all([listAvailableTtsModels(), checkFfmpeg()]);
      res.json({
        ok: true,
        hasApiKey: hasConfiguredApiKey(),
        hasFfmpeg,
        models,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'ヘルスチェックに失敗しました' });
    }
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
      if (!isPlainObject(req.body)) {
        res.status(400).json({ error: 'リクエストボディはオブジェクトである必要があります' });
        return;
      }
      const result = await createDesignedVoice(toDesignVoiceRequest(req.body));
      res.status(201).json(result);
    } catch (err) {
      sendGeminiError(res, err, 'カスタムボイスの作成に失敗しました');
    }
  });

  app.delete('/api/voices/:id', async (req, res) => {
    try {
      await deleteCustomVoice(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      sendGeminiError(res, err, 'カスタムボイスの削除に失敗しました');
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
      if (!isPlainObject(req.body)) {
        res.status(400).json({ error: 'プリセットデータはオブジェクトである必要があります' });
        return;
      }
      const preset = await store.createPreset(req.body);
      res.status(201).json({ preset });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'プリセットの作成に失敗しました' });
    }
  });

  app.put('/api/presets/:id', async (req, res) => {
    try {
      if (!isPlainObject(req.body)) {
        res.status(400).json({ error: '更新データはオブジェクトである必要があります' });
        return;
      }
      const updated = await store.updatePreset(req.params.id, req.body);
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
      if (!isPlainObject(req.body) || !Array.isArray(req.body.presets)) {
        res.status(400).json({ error: 'presets 配列が必要です' });
        return;
      }
      if (req.body.presets.length > MAX_IMPORT_PRESETS) {
        res.status(400).json({ error: `一度にインポートできるプリセットは最大 ${MAX_IMPORT_PRESETS} 件です` });
        return;
      }
      const presets = await store.importPresets(req.body.presets, Boolean(req.body.replace));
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

  app.get('/api/audio/:filename', async (req, res) => {
    try {
      const filePath = store.resolveAudioPath(req.params.filename);
      if (!filePath || !(await fileAccessible(filePath))) {
        res.status(404).json({ error: '音声ファイルが見つかりません' });
        return;
      }
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      sendAudioFile(res, filePath);
    } catch {
      res.status(500).json({ error: '音声ファイルの読み込みに失敗しました' });
    }
  });

  app.post('/api/tts/generate', async (req, res) => {
    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onClose);

    try {
      if (!isPlainObject(req.body)) {
        res.status(400).json({ error: 'リクエストボディはオブジェクトである必要があります' });
        return;
      }
      const parsed = toGenerateTtsRequest(req.body);
      if (typeof parsed === 'string') {
        res.status(400).json({ error: parsed });
        return;
      }
      const normalizedReq = parsed;
      const safeSpeakers = normalizedReq.speakers;

      // Older clients may omit stability: fall back to the saved preset's config
      // so preset-driven generation is always stabilized.
      if (!normalizedReq.stability && typeof normalizedReq.presetId === 'string' && normalizedReq.presetId) {
        try {
          const presets = await store.listPresets();
          const preset = presets.find((p) => p.id === normalizedReq.presetId);
          if (preset?.stability) {
            normalizedReq.stability = preset.stability as StabilitySettings;
          }
        } catch {
          // Preset lookup is best-effort; generation continues unstabilized.
        }
      }

      const result = await generateStabilizedTts(normalizedReq, { signal: abortController.signal });
      if (abortController.signal.aborted || res.destroyed) {
        return;
      }

      const voiceSummary =
        normalizedReq.mode === 'multi' && safeSpeakers.length >= 2
          ? `${safeSpeakers[0].voiceName} / ${safeSpeakers[1].voiceName}`
          : normalizedReq.voiceName;

      if (normalizedReq.saveToHistory === false) {
        const audioDataUrl = `data:audio/wav;base64,${result.wav.buffer.toString('base64')}`;
        res.json({
          preview: {
            audioUrl: audioDataUrl,
            durationSec: result.wav.durationSec,
            latencyMs: result.latencyMs,
            byteLength: result.wav.buffer.length,
            compiledStyle: result.compiledStyle,
            fingerprint: result.fingerprint ?? null,
            stability: result.stability ?? null,
          },
        });
        return;
      }

      const take = await store.saveTake(
        {
          presetId: typeof normalizedReq.presetId === 'string' ? normalizedReq.presetId : null,
          presetName:
            typeof normalizedReq.presetName === 'string' && normalizedReq.presetName.trim()
              ? normalizedReq.presetName.trim()
              : 'カスタム設定',
          model: normalizedReq.model,
          mode: normalizedReq.mode,
          voiceSummary,
          temperature: normalizedReq.useTemperature ? normalizedReq.temperature : null,
          script: normalizedReq.script.trim(),
          compiledStyle: result.compiledStyle,
          durationSec: result.wav.durationSec,
          latencyMs: result.latencyMs,
          fingerprint: result.fingerprint ?? null,
          seed: result.stability?.seed ?? null,
          effectiveTemperature: result.stability?.applied
            ? result.stability.temperature
            : null,
          stability: result.stability ?? null,
        },
        result.wav.buffer
      );

      if (!res.destroyed && !res.headersSent) {
        res.json({ take });
      }
    } catch (err) {
      if (isAbortError(err) || res.destroyed || res.headersSent) {
        return;
      }
      sendGeminiError(res, err, '音声生成に失敗しました');
    } finally {
      res.off('close', onClose);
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
      if (!isPlainObject(req.body)) {
        res.status(400).json({ error: 'リクエストボディはオブジェクトである必要があります' });
        return;
      }
      const job = await datasetManager.createJob(toCreateDatasetJobInput(req.body));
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
      const body = isPlainObject(req.body) ? req.body : {};
      let scope: 'failed' | 'flagged' = 'failed';
      if (body.scope !== undefined) {
        if (body.scope !== 'failed' && body.scope !== 'flagged') {
          res.status(400).json({ error: 'scope は failed または flagged である必要があります' });
          return;
        }
        scope = body.scope;
      }
      const job = await datasetManager.retryJob(req.params.id, scope);
      res.json({ job });
    } catch (err) {
      sendDatasetError(res, err, '再生成の開始に失敗しました');
    }
  });

  app.get('/api/datasets/:id/wav/:utteranceId', async (req, res) => {
    try {
      await datasetReady;
      const filePath = datasetManager.resolveUtteranceWavPath(req.params.id, req.params.utteranceId);
      if (!filePath || !(await fileAccessible(filePath))) {
        res.status(404).json({ error: '音声ファイルが見つかりません' });
        return;
      }
      sendAudioFile(res, filePath);
    } catch {
      res.status(500).json({ error: '音声ファイルの読み込みに失敗しました' });
    }
  });

  app.get('/api/datasets/:id/download', async (req, res) => {
    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onClose);

    try {
      await datasetReady;
      const rawFormats = typeof req.query.formats === 'string' ? req.query.formats : '';
      let formats: DatasetFormatId[] | undefined;
      if (rawFormats.trim().length > 0) {
        const tokens = rawFormats
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const invalid = tokens.find((t) => !isValidDatasetFormatId(t));
        if (invalid) {
          res.status(400).json({ error: `不正な出力形式が指定されました: ${invalid}` });
          return;
        }
        formats = tokens.filter((s): s is DatasetFormatId => isValidDatasetFormatId(s));
        if (formats.length === 0) {
          res.status(400).json({ error: 'ダウンロードする出力ツールを1つ以上選択してください。' });
          return;
        }
      }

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
        formats,
        sbv2SampleRate,
        rvcSampleRate,
        speakerSlug,
      });

      const asciiName = prepared.filename.replace(/[^\x20-\x7e]|["\\;\r\n]/g, '_');
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(prepared.filename)}`
      );
      res.setHeader('Cache-Control', 'no-store');

      await datasetManager.streamDatasetZip(prepared, res, abortController.signal);
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (err) {
      if (isAbortError(err)) {
        if (!res.destroyed) res.destroy();
        return;
      }
      if (!res.headersSent) {
        sendDatasetError(res, err, 'データセットZIPの生成に失敗しました');
      } else if (!res.destroyed) {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      res.off('close', onClose);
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

  // Unknown API routes return JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: '指定されたAPIエンドポイントが見つかりません' });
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

  // Centralized error handler (never leaks stack traces)
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (res.headersSent) return;
      const meta = getHttpErrorMetadata(err);
      if (err instanceof SyntaxError && meta.status === 400) {
        res.status(400).json({ error: '不正な JSON 形式です' });
        return;
      }
      if (meta.type === 'entity.too.large' || meta.status === 413) {
        res.status(413).json({ error: 'リクエストサイズが大きすぎます（上限 4MB）' });
        return;
      }
      res.status(500).json({ error: 'サーバー内部エラーが発生しました' });
    }
  );

  return app;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase();

if (isMain) {
  const rawPort = Number(process.env.PORT || 3456);
  const port =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 3456;
  const app = createApp();
  const server = app.listen(port, '127.0.0.1', () => {
    console.log(`Koe Studio API listening on http://127.0.0.1:${port}`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const manager = app.locals.datasetManager as DatasetJobManager | undefined;
    void (async () => {
      if (manager) {
        await manager.shutdown();
      }
      server.closeIdleConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      process.exit(0);
    })();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
