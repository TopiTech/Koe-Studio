import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidDatasetFormatId } from '../shared/datasetFormats';
import { resolveSpeakerName, sanitizeSpeakerLabel } from '../shared/promptCompiler';
import { canonicalEmotionIds, sanitizeStability } from '../shared/stability';
import type {
  DatasetFormatId,
  DesignVoiceRequest,
  GenerateTtsRequest,
  TakeRecord,
} from '../shared/types';
import { detectFfmpeg } from './audio';
import {
  DatasetHttpError,
  DatasetJobManager,
  type DatasetJobDeps,
  type PreparedDatasetZip,
} from './datasetJob';
import { getErrnoCode, isPlainObject } from './fsUtil';
import {
  createDesignedVoice,
  deleteCustomVoice,
  GeminiApiError,
  hasConfiguredApiKey,
  listAvailableTtsModels,
  listCustomVoices,
} from './gemini';
import { LocalStore, StoreValidationError } from './store';
import { generateStabilizedTts } from './ttsService';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const MAX_IMPORT_PRESETS = 500;
const MAX_SCRIPT_CHARS = 100000;
const MAX_PROMPT_CHARS = 10000;
const MAX_FIELD_CHARS = 2000;
const MAX_STYLE_CHARS = 8000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function parseHostHeaderHostname(hostHeader: string): string | null {
  if (/[@/\\?#\s]/.test(hostHeader)) {
    return null;
  }
  try {
    const parsed = new URL(`http://${hostHeader}`);
    if (parsed.username || parsed.password) return null;
    return parsed.hostname;
  } catch {
    return null;
  }
}

function sendDatasetError(res: express.Response, err: unknown, fallback: string): void {
  if (err instanceof DatasetHttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error(fallback, err);
  res.status(500).json({ error: fallback });
}

function mapGeminiErrorStatus(err: GeminiApiError): number {
  if (err.code === 'MISSING_API_KEY') return 500;
  if (err.status === 408) return 504;
  if (err.status === 0) return 502;
  if (err.status >= 400 && err.status < 600) return err.status;
  return 502;
}

function sanitizeUpstreamMessage(message: string): string {
  return message.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').slice(0, 500);
}

function sendGeminiError(res: express.Response, err: unknown, fallback: string): void {
  if (err instanceof GeminiApiError) {
    res.status(mapGeminiErrorStatus(err)).json({ error: sanitizeUpstreamMessage(err.message) });
    return;
  }
  console.error(fallback, err);
  res.status(500).json({ error: fallback });
}

function sendStoreError(res: express.Response, err: unknown, fallback: string): void {
  if (err instanceof StoreValidationError) {
    res.status(400).json({ error: err.message });
    return;
  }
  console.error(fallback, err);
  res.status(500).json({ error: fallback });
}

async function fileAccessible(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath);
    return true;
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') return false;
    throw err;
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function sendAudioFile(res: express.Response, filePath: string): void {
  res.setHeader('Content-Type', 'audio/wav');
  res.sendFile(filePath, (err) => {
    if (!err || res.destroyed || res.writableEnded) return;
    const code = getErrnoCode(err);
    if (res.headersSent) {
      res.destroy();
      if (code !== 'ECONNABORTED') {
        console.error('Failed to stream audio file:', err);
      }
      return;
    }
    res.removeHeader('Content-Type');
    res.removeHeader('Cache-Control');
    const isNotFound = code === 'ENOENT';
    if (!isNotFound) {
      console.error('Failed to send audio file:', err);
    }
    res
      .status(isNotFound ? 404 : 500)
      .json({ error: isNotFound ? '音声ファイルが見つかりません' : '音声ファイルの読み込みに失敗しました' });
  });
}

function getHttpErrorMetadata(err: unknown): {
  status?: number;
  statusCode?: number;
  type?: string;
} {
  if (typeof err !== 'object' || err === null) return {};
  const record = err as { status?: unknown; statusCode?: unknown; type?: unknown };
  return {
    status: typeof record.status === 'number' ? record.status : undefined,
    statusCode: typeof record.statusCode === 'number' ? record.statusCode : undefined,
    type: typeof record.type === 'string' ? record.type : undefined,
  };
}

function boundedText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

function toDesignVoiceRequest(body: Record<string, unknown>): DesignVoiceRequest {
  return {
    displayName: boundedText(body.displayName, MAX_FIELD_CHARS).trim(),
    prompt: boundedText(body.prompt, MAX_PROMPT_CHARS),
    model: typeof body.model === 'string' ? boundedText(body.model, MAX_FIELD_CHARS) : undefined,
    languageCode:
      typeof body.languageCode === 'string'
        ? boundedText(body.languageCode, MAX_FIELD_CHARS)
        : undefined,
    baseVoice:
      typeof body.baseVoice === 'string' ? boundedText(body.baseVoice, MAX_FIELD_CHARS) : undefined,
  };
}

function toGenerateTtsRequest(body: Record<string, unknown>): GenerateTtsRequest | string {
  if (typeof body.model !== 'string' || !body.model.trim()) {
    return 'model の指定が必要です';
  }
  if (typeof body.script !== 'string' || !body.script.trim()) {
    return '読み上げテキストを入力してください';
  }
  if (body.script.length > MAX_SCRIPT_CHARS) {
    return `読み上げテキストは ${MAX_SCRIPT_CHARS} 文字以内で入力してください`;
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
    emotions: canonicalEmotionIds(c.emotions),
    role: boundedText(c.role, MAX_FIELD_CHARS),
    accent: boundedText(c.accent, MAX_STYLE_CHARS),
    customStyle: boundedText(c.customStyle, MAX_STYLE_CHARS),
  };

  const speakers = Array.isArray(body.speakers)
    ? body.speakers.filter(isPlainObject).map((s, idx) => ({
        id: sanitizeSpeakerLabel(s.id) || `s${idx + 1}`,
        label: sanitizeSpeakerLabel(s.label),
        voiceName: boundedText(s.voiceName, MAX_FIELD_CHARS).trim() || 'Kore',
        styleNote: boundedText(s.styleNote, MAX_STYLE_CHARS),
      }))
    : [];

  if (body.mode === 'multi' && speakers.length >= 2) {
    const first = resolveSpeakerName(speakers[0], 0).toLowerCase();
    const second = resolveSpeakerName(speakers[1], 1).toLowerCase();
    if (first === second) {
      return '2話者モードでは異なる話者名を指定してください';
    }
  }

  if (body.mode === 'multi' && speakers.length < 2) {
    return '2話者モードには話者が2つ必要です。話者を追加してください。';
  }

  const manualStyleOverride = boundedText(body.manualStyleOverride, MAX_STYLE_CHARS);
  if (typeof body.manualStyleOverride === 'string' && body.manualStyleOverride.length > MAX_STYLE_CHARS) {
    return `手動演出プロンプトは ${MAX_STYLE_CHARS} 文字以内で入力してください`;
  }

  return {
    presetId: typeof body.presetId === 'string' ? boundedText(body.presetId, MAX_FIELD_CHARS) : null,
    presetName:
      typeof body.presetName === 'string'
        ? boundedText(body.presetName, MAX_FIELD_CHARS)
        : undefined,
    model: boundedText(body.model, MAX_FIELD_CHARS),
    mode: body.mode,
    voiceName: boundedText(body.voiceName, MAX_FIELD_CHARS).trim() || 'Kore',
    speakers,
    temperature:
      typeof body.temperature === 'number' && Number.isFinite(body.temperature)
        ? Math.max(0, Math.min(2, Number(body.temperature.toFixed(2))))
        : 0.7,
    useTemperature: Boolean(body.useTemperature),
    controls,
    useManualStyleOverride: Boolean(body.useManualStyleOverride),
    manualStyleOverride,
    script: body.script,
    saveToHistory: body.saveToHistory === false ? false : true,
    stability:
      body.stability === undefined
        ? undefined
        : isPlainObject(body.stability)
          ? sanitizeStability(body.stability)
          : null,
  };
}

function toCreateDatasetJobInput(body: Record<string, unknown>): Record<string, unknown> {
  return body;
}

export function createApp(baseDir = ROOT_DIR, options?: { datasetDeps?: DatasetJobDeps }) {
  const app = express();
  const store = new LocalStore(baseDir);
  const datasetManager = new DatasetJobManager(baseDir, store, options?.datasetDeps);
  const datasetReady = datasetManager.initialize().catch((err) => {
    console.error('Initial dataset store load failed (will retry on request):', err);
  });
  const checkFfmpeg = options?.datasetDeps?.detectFfmpeg ?? detectFfmpeg;

  app.locals.store = store;
  app.locals.datasetManager = datasetManager;
  app.locals.datasetReady = datasetReady;

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const hostHeader = req.headers.host;
    const hostname =
      typeof hostHeader === 'string' && hostHeader.trim()
        ? parseHostHeaderHostname(hostHeader.trim())
        : null;
    if (!hostname || !isLoopbackHostname(hostname)) {
      res.status(403).json({ error: 'ローカルホスト以外からのアクセスは許可されていません' });
      return;
    }

    if (req.path.startsWith('/api/') && STATE_CHANGING_METHODS.has(req.method)) {
      const originHeader = req.headers.origin;
      if (typeof originHeader === 'string' && originHeader.trim()) {
        try {
          const originUrl = new URL(originHeader);
          if (
            (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') ||
            originUrl.username ||
            originUrl.password ||
            !isLoopbackHostname(originUrl.hostname)
          ) {
            res.status(403).json({ error: '外部オリジンからの変更リクエストは許可されていません' });
            return;
          }
        } catch {
          res.status(403).json({ error: '不正な Origin ヘッダーです' });
          return;
        }
      }
    }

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
      console.error('Health check failed:', err);
      res.status(500).json({ error: 'ヘルスチェックに失敗しました' });
    }
  });

  app.get('/api/voices', async (_req, res) => {
    try {
      const voices = await listCustomVoices();
      res.json({ voices });
    } catch (err) {
      sendGeminiError(res, err, 'カスタムボイスの取得に失敗しました');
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
      sendStoreError(res, err, 'プリセットの読み込みに失敗しました');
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
      sendStoreError(res, err, 'プリセットの作成に失敗しました');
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
      sendStoreError(res, err, 'プリセットの更新に失敗しました');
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
      sendStoreError(res, err, 'プリセットの削除に失敗しました');
    }
  });

  app.post('/api/presets/import', async (req, res) => {
    try {
      if (!isPlainObject(req.body) || !Array.isArray(req.body.presets)) {
        res.status(400).json({ error: 'presets 配列が必要です' });
        return;
      }
      if (req.body.replace !== undefined && typeof req.body.replace !== 'boolean') {
        res.status(400).json({ error: 'replace は boolean である必要があります' });
        return;
      }
      if (req.body.presets.length > MAX_IMPORT_PRESETS) {
        res.status(400).json({ error: `一度にインポートできるプリセットは最大 ${MAX_IMPORT_PRESETS} 件です` });
        return;
      }
      const presets = await store.importPresets(req.body.presets, req.body.replace === true);
      res.json({ presets });
    } catch (err) {
      sendStoreError(res, err, 'インポートに失敗しました');
    }
  });

  app.get('/api/takes', async (_req, res) => {
    try {
      const takes = await store.listTakes();
      res.json({ takes });
    } catch (err) {
      sendStoreError(res, err, '履歴の読み込みに失敗しました');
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
      sendStoreError(res, err, 'テイクの削除に失敗しました');
    }
  });

  app.get('/api/audio/:filename', async (req, res) => {
    try {
      const filePath = store.resolveAudioPath(req.params.filename);
      if (!filePath || !(await fileAccessible(filePath))) {
        res.status(404).json({ error: '音声ファイルが見つかりません' });
        return;
      }
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      sendAudioFile(res, filePath);
    } catch (err) {
      console.error('Failed to serve audio file:', err);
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

      // Older clients may omit stability: fall back to the saved preset's config.
      // An explicit stability: null disables stabilization and must be respected.
      if (
        normalizedReq.stability === undefined &&
        typeof normalizedReq.presetId === 'string' &&
        normalizedReq.presetId
      ) {
        try {
          const presets = await store.listPresets();
          const preset = presets.find((p) => p.id === normalizedReq.presetId);
          if (preset?.stability) {
            normalizedReq.stability = preset.stability;
          }
        } catch (err) {
          console.warn('Best-effort preset stability lookup failed:', err);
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

      if (abortController.signal.aborted) {
        return;
      }

      let take: TakeRecord;
      try {
        take = await store.saveTake(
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
      } catch (err) {
        if (isAbortError(err) || abortController.signal.aborted || res.destroyed) {
          return;
        }
        sendStoreError(res, err, '生成音声の保存に失敗しました');
        return;
      }

      if (!abortController.signal.aborted && !res.destroyed && !res.headersSent) {
        res.json({ take });
      }
    } catch (err) {
      if (isAbortError(err) || abortController.signal.aborted || res.destroyed || res.headersSent) {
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
      await datasetManager.initialize();
      res.json({ jobs: datasetManager.listJobs() });
    } catch (err) {
      sendDatasetError(res, err, 'データセットジョブ一覧の取得に失敗しました');
    }
  });

  app.post('/api/datasets', async (req, res) => {
    try {
      await datasetManager.initialize();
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
      await datasetManager.initialize();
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
      await datasetManager.initialize();
      const job = await datasetManager.pauseJob(req.params.id);
      res.json({ job });
    } catch (err) {
      sendDatasetError(res, err, '一時停止に失敗しました');
    }
  });

  app.post('/api/datasets/:id/resume', async (req, res) => {
    try {
      await datasetManager.initialize();
      const job = await datasetManager.resumeJob(req.params.id);
      res.json({ job });
    } catch (err) {
      sendDatasetError(res, err, '再開に失敗しました');
    }
  });

  app.post('/api/datasets/:id/cancel', async (req, res) => {
    try {
      await datasetManager.initialize();
      const job = await datasetManager.cancelJob(req.params.id);
      res.json({ job });
    } catch (err) {
      sendDatasetError(res, err, '中止に失敗しました');
    }
  });

  app.post('/api/datasets/:id/retry', async (req, res) => {
    try {
      await datasetManager.initialize();
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ error: 'リクエストボディはオブジェクトである必要があります' });
        return;
      }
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
      await datasetManager.initialize();
      const filePath = datasetManager.resolveUtteranceWavPath(req.params.id, req.params.utteranceId);
      if (!filePath || !(await fileAccessible(filePath))) {
        res.status(404).json({ error: '音声ファイルが見つかりません' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      sendAudioFile(res, filePath);
    } catch (err) {
      console.error('Failed to serve dataset utterance wav:', err);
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
    const onResponseError = (err: Error) => {
      abortController.abort();
      console.warn('Dataset ZIP response stream error:', err.message);
    };
    res.on('close', onClose);
    res.on('error', onResponseError);

    let prepared: PreparedDatasetZip | null = null;
    try {
      await datasetManager.initialize();
      let formats: DatasetFormatId[] | undefined;
      if (req.query.formats !== undefined) {
        if (typeof req.query.formats !== 'string') {
          res.status(400).json({ error: 'formats パラメータはカンマ区切りの文字列で指定してください' });
          return;
        }
        if (req.query.formats.trim().length > 0) {
          const tokens = req.query.formats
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
      }

      let sbv2SampleRate: 24000 | 44100 | undefined;
      if (req.query.sbv2Rate !== undefined && req.query.sbv2Rate !== '') {
        const raw = req.query.sbv2Rate;
        if (raw === '24000' || raw === '44100') {
          sbv2SampleRate = raw === '44100' ? 44100 : 24000;
        } else {
          res.status(400).json({ error: 'sbv2Rate は 24000 または 44100 である必要があります' });
          return;
        }
      }

      let rvcSampleRate: 24000 | 40000 | 48000 | undefined;
      if (req.query.rvcRate !== undefined && req.query.rvcRate !== '') {
        const raw = req.query.rvcRate;
        if (raw === '24000' || raw === '40000' || raw === '48000') {
          rvcSampleRate = raw === '40000' ? 40000 : raw === '48000' ? 48000 : 24000;
        } else {
          res.status(400).json({ error: 'rvcRate は 24000, 40000, 48000 のいずれかである必要があります' });
          return;
        }
      }

      const speakerSlug =
        typeof req.query.speakerSlug === 'string' ? req.query.speakerSlug : undefined;

      prepared = await datasetManager.prepareDatasetZip(
        req.params.id,
        {
          formats,
          sbv2SampleRate,
          rvcSampleRate,
          speakerSlug,
        },
        abortController.signal
      );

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
        // Preparation/early-stream errors may have set ZIP headers without
        // flushing them; clear them so a JSON error is not saved as a .zip.
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Disposition');
        res.removeHeader('Cache-Control');
        sendDatasetError(res, err, 'データセットZIPの生成に失敗しました');
      } else if (!res.destroyed) {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      if (prepared) {
        datasetManager.releaseDatasetZip(prepared);
      }
      res.off('close', onClose);
      res.off('error', onResponseError);
    }
  });

  app.delete('/api/datasets/:id', async (req, res) => {
    try {
      await datasetManager.initialize();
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
      const status = meta.status ?? meta.statusCode;
      if (err instanceof SyntaxError && status === 400) {
        res.status(400).json({ error: '不正な JSON 形式です' });
        return;
      }
      if (meta.type === 'entity.too.large' || status === 413) {
        res.status(413).json({ error: 'リクエストサイズが大きすぎます（上限 4MB）' });
        return;
      }
      if (meta.type === 'charset.unsupported' || status === 415) {
        res.status(415).json({ error: 'サポートされていない Content-Type / 文字コードです' });
        return;
      }
      if (err instanceof URIError || (status !== undefined && status >= 400 && status < 500)) {
        res.status(status === 404 ? 404 : 400).json({ error: '不正なリクエストです' });
        return;
      }
      console.error('Unhandled server error:', err);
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
    const storeInstance = app.locals.store as LocalStore | undefined;
    void (async () => {
      if (manager) {
        await manager.shutdown();
      }
      server.closeIdleConnections?.();
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 5000)),
      ]);
      if (storeInstance) {
        await storeInstance.flush();
      }
      process.exit(0);
    })().catch((err) => {
      console.error('Graceful shutdown failed:', err);
      process.exit(1);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
