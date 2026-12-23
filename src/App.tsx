import {
  AudioWaveform,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Loader2,
  Package,
  Play,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Target,
  Trash2,
  Upload,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_CONTROLS,
  DEFAULT_TTS_MODELS,
  EMOTION_OPTIONS,
  ROLE_OPTIONS,
  VOCAL_CUES,
} from '../shared/catalog';
import { buildGeminiTtsPayload, clampSlider, compileStyleInstruction } from '../shared/promptCompiler';
import {
  cloneStability,
  DEFAULT_STABILITY,
  MAX_STABILITY_CANDIDATES,
  MAX_STABILITY_SEED,
  resolveStabilityRuntime,
} from '../shared/stability';
import type {
  CreateDatasetJobRequest,
  CustomVoiceInfo,
  DatasetJobSummary,
  SpeakerMode,
  StabilitySettings,
  TakeRecord,
  TtsModelOption,
  VoiceControls,
  VoicePreset,
} from '../shared/types';
import { api } from './api';
import { DatasetExportDialog } from './components/DatasetExportDialog';
import { DatasetJobsPanel } from './components/DatasetJobsPanel';
import { PresetSidebar } from './components/PresetSidebar';
import { VoicePicker } from './components/VoicePicker';
import { WaveformPlayer } from './components/WaveformPlayer';

const PACE_LABELS = ['とてもゆっくり', 'ゆっくり', '標準', 'やや速め', '早口'];
const TONE_LABELS = ['深く落ち着いた', 'やや低め', '自然', '明るい', '華やか'];
const ENERGY_LABELS = ['ささやき', '静か', '標準', '張りがある', '熱量高め'];
const EXPR_LABELS = ['淡々・フラット', '控えめ', '自然', '表現豊か', 'ドラマチック'];
const INTIMACY_LABELS = ['マイク近く・親密', 'スタジオ標準', '会場アナウンス'];
const MAX_IMPORT_JSON_BYTES = 4 * 1024 * 1024;

function sanitizeDownloadFilename(name: string, fallback = 'audio'): string {
  const cleaned = name
    .replace(/[^\w\u3040-\u30ff\u4e00-\u9faf-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function createBlankDraft(defaultModel: string): Omit<VoicePreset, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    name: '新しい声プリセット',
    description: '',
    tags: [],
    favorite: false,
    model: defaultModel,
    mode: 'single',
    voiceName: 'Kore',
    speakers: [
      { id: 's1', label: '話者A', voiceName: 'Kore', styleNote: '落ち着いて明瞭に' },
      { id: 's2', label: '話者B', voiceName: 'Puck', styleNote: '軽快で親しみやすく' },
    ],
    temperature: 0.7,
    useTemperature: true,
    controls: { ...DEFAULT_CONTROLS, emotions: ['calm'] },
    useManualStyleOverride: false,
    manualStyleOverride: '',
    sampleText: 'こんにちは。これは声プリセットのテスト音声です。',
    stability: cloneStability(DEFAULT_STABILITY),
  };
}

function toDraft(preset: VoicePreset): Omit<VoicePreset, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    name: preset.name,
    description: preset.description,
    tags: [...preset.tags],
    favorite: preset.favorite,
    model: preset.model,
    mode: preset.mode,
    voiceName: preset.voiceName,
    speakers: preset.speakers.map((s) => ({ ...s })),
    temperature: preset.temperature,
    useTemperature: preset.useTemperature,
    controls: { ...preset.controls, emotions: [...preset.controls.emotions] },
    useManualStyleOverride: preset.useManualStyleOverride,
    manualStyleOverride: preset.manualStyleOverride,
    sampleText: preset.sampleText,
    stability: cloneStability(preset.stability),
  };
}

export function App() {
  const [models, setModels] = useState<TtsModelOption[]>(DEFAULT_TTS_MODELS);
  const [hasApiKey, setHasApiKey] = useState<boolean | null>(null);
  const [hasFfmpeg, setHasFfmpeg] = useState(false);
  const [customVoices, setCustomVoices] = useState<CustomVoiceInfo[]>([]);
  const [designingVoice, setDesigningVoice] = useState(false);
  const [datasetJobs, setDatasetJobs] = useState<DatasetJobSummary[]>([]);
  const [rightTab, setRightTab] = useState<'takes' | 'datasets'>('takes');
  const [showDatasetDialog, setShowDatasetDialog] = useState(false);

  const [presets, setPresets] = useState<VoicePreset[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Omit<VoicePreset, 'id' | 'createdAt' | 'updatedAt'>>(() =>
    createBlankDraft(DEFAULT_TTS_MODELS[0].id)
  );
  const [tagsInput, setTagsInput] = useState('');

  const [takes, setTakes] = useState<TakeRecord[]>([]);
  const [activeTake, setActiveTake] = useState<TakeRecord | null>(null);
  const [previewAudio, setPreviewAudio] = useState<{
    audioUrl: string;
    title: string;
    subtitle: string;
  } | null>(null);
  const [autoPlayKey, setAutoPlayKey] = useState(0);

  const [generating, setGenerating] = useState(false);
  const [auditioningVoice, setAuditioningVoice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [updatingAnchor, setUpdatingAnchor] = useState(false);
  const [deletingTakeId, setDeletingTakeId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [showInspector, setShowInspector] = useState(false);

  const scriptRef = useRef<HTMLTextAreaElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const busyFavoriteIdsRef = useRef(new Set<string>());
  const activePresetIdRef = useRef<string | null>(activePresetId);
  activePresetIdRef.current = activePresetId;

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 2600);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Initial load
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    (async () => {
      try {
        const [health, loadedPresets, loadedTakes, loadedVoices, loadedJobs] = await Promise.all([
          api.getHealth(controller.signal),
          api.listPresets(controller.signal),
          api.listTakes(controller.signal),
          api.listCustomVoices(controller.signal),
          api.listDatasetJobs(controller.signal).catch(() => []),
        ]);
        if (cancelled) return;
        setHasApiKey(health.hasApiKey);
        setHasFfmpeg(Boolean(health.hasFfmpeg));
        if (health.models.length > 0) {
          setModels(health.models);
        }
        setCustomVoices(loadedVoices);
        setPresets(loadedPresets);
        setTakes(loadedTakes);
        setDatasetJobs(loadedJobs);
        if (loadedPresets.length > 0) {
          setActivePresetId(loadedPresets[0].id);
          setDraft(toDraft(loadedPresets[0]));
          setTagsInput(loadedPresets[0].tags.join(', '));
        }
        if (loadedTakes.length > 0) {
          setActiveTake(loadedTakes[0]);
        }
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        setErrorMsg(err instanceof Error ? err.message : '初期化に失敗しました');
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  const hasActiveDatasetJob = useMemo(
    () => datasetJobs.some((j) => j.status === 'running' || j.status === 'queued'),
    [datasetJobs]
  );

  const refreshDatasetJobs = async (signal?: AbortSignal) => {
    try {
      const jobs = await api.listDatasetJobs(signal);
      if (!signal?.aborted) {
        setDatasetJobs(jobs);
      }
    } catch {
      // Ignore transient polling failures
    }
  };

  useEffect(() => {
    if (!hasActiveDatasetJob) return;
    let cancelled = false;
    let timerId: number | null = null;
    const controller = new AbortController();

    const poll = async () => {
      await refreshDatasetJobs(controller.signal);
      if (!cancelled) {
        timerId = window.setTimeout(() => {
          void poll();
        }, 1500);
      }
    };

    timerId = window.setTimeout(() => {
      void poll();
    }, 1500);

    return () => {
      cancelled = true;
      controller.abort();
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [hasActiveDatasetJob]);

  const handleCreateDatasetJob = async (req: CreateDatasetJobRequest) => {
    const job = await api.createDatasetJob(req);
    await refreshDatasetJobs();
    setRightTab('datasets');
    showToast(`データセット生成を開始しました（${job.stats.total}文）`);
  };

  const handlePlayDatasetUtterance = (
    jobId: string,
    jobName: string,
    utteranceId: string,
    text: string
  ) => {
    setPreviewAudio({
      audioUrl: `/api/datasets/${encodeURIComponent(jobId)}/wav/${encodeURIComponent(utteranceId)}`,
      title: `${jobName} — ${utteranceId}`,
      subtitle: text,
    });
    setAutoPlayKey((k) => k + 1);
  };

  const activePreset = useMemo(
    () => presets.find((p) => p.id === activePresetId) || null,
    [presets, activePresetId]
  );

  const isDirty = useMemo(() => {
    if (!activePreset) return true;
    return JSON.stringify(toDraft(activePreset)) !== JSON.stringify(draft);
  }, [activePreset, draft]);

  const compiledStyle = useMemo(
    () =>
      compileStyleInstruction(
        draft.controls,
        draft.useManualStyleOverride,
        draft.manualStyleOverride
      ),
    [draft.controls, draft.useManualStyleOverride, draft.manualStyleOverride]
  );

  const compiledPayloadPreview = useMemo(() => {
    const built = buildGeminiTtsPayload({
      model: draft.model,
      mode: draft.mode,
      voiceName: draft.voiceName,
      speakers: draft.speakers,
      temperature: draft.temperature,
      useTemperature: draft.useTemperature,
      controls: draft.controls,
      useManualStyleOverride: draft.useManualStyleOverride,
      manualStyleOverride: draft.manualStyleOverride,
      script: draft.sampleText || '(テキスト未入力)',
      stability: draft.stability,
    });
    return JSON.stringify(
      { contents: built.contents, generationConfig: built.generationConfig },
      null,
      2
    );
  }, [draft]);

  const stabilityPreview = useMemo(
    () =>
      resolveStabilityRuntime({
        stability: draft.stability,
        model: draft.model,
        mode: draft.mode,
        voiceName: draft.voiceName,
        speakers: draft.speakers,
        controls: draft.controls,
        useManualStyleOverride: draft.useManualStyleOverride,
        manualStyleOverride: draft.manualStyleOverride,
        temperature: draft.temperature,
        useTemperature: draft.useTemperature,
      }),
    [draft]
  );

  const updateStability = (patch: Partial<StabilitySettings>) => {
    setDraft((prev) => ({ ...prev, stability: { ...prev.stability, ...patch } }));
  };

  const updateControls = (patch: Partial<VoiceControls>) => {
    setDraft((prev) => ({
      ...prev,
      controls: { ...prev.controls, ...patch },
    }));
  };

  const toggleEmotion = (id: string) => {
    setDraft((prev) => {
      const exists = prev.controls.emotions.includes(id);
      const emotions = exists
        ? prev.controls.emotions.filter((e) => e !== id)
        : [...prev.controls.emotions, id];
      return { ...prev, controls: { ...prev.controls, emotions } };
    });
  };

  const selectPreset = (preset: VoicePreset) => {
    setActivePresetId(preset.id);
    setDraft(toDraft(preset));
    setTagsInput(preset.tags.join(', '));
    setErrorMsg(null);
  };

  const handleCreateNew = () => {
    const blank = createBlankDraft(models[0]?.id || DEFAULT_TTS_MODELS[0].id);
    setActivePresetId(null);
    setDraft(blank);
    setTagsInput('');
    setErrorMsg(null);
  };

  const parseTags = (raw: string): string[] =>
    raw
      .split(/[,、\s]+/)
      .map((t) => t.replace(/^#/, '').trim())
      .filter(Boolean);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setErrorMsg(null);
    const targetPresetId = activePresetId;
    try {
      const payload = { ...draft, tags: parseTags(tagsInput) };
      if (targetPresetId) {
        const updated = await api.updatePreset(targetPresetId, payload);
        setPresets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        if (activePresetIdRef.current === targetPresetId) {
          setDraft(toDraft(updated));
          setTagsInput(updated.tags.join(', '));
        }
        showToast(`「${updated.name}」を保存しました`);
      } else {
        const created = await api.createPreset(payload);
        setPresets((prev) => [created, ...prev]);
        if (activePresetIdRef.current === null) {
          setActivePresetId(created.id);
          setDraft(toDraft(created));
          setTagsInput(created.tags.join(', '));
        }
        showToast(`「${created.name}」を作成しました`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存に失敗しました');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAsNew = async () => {
    if (saving) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      const payload = {
        ...draft,
        name: `${draft.name.trim() || 'プリセット'} (コピー)`,
        tags: parseTags(tagsInput),
      };
      const created = await api.createPreset(payload);
      setPresets((prev) => [created, ...prev]);
      setActivePresetId(created.id);
      setDraft(toDraft(created));
      setTagsInput(created.tags.join(', '));
      showToast(`「${created.name}」として別名保存しました`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '別名保存に失敗しました');
    } finally {
      setSaving(false);
    }
  };

  const handleDeletePreset = async () => {
    if (!activePreset || saving) return;
    if (!window.confirm(`プリセット「${activePreset.name}」を削除しますか？`)) return;
    setSaving(true);
    const deletingId = activePreset.id;
    try {
      await api.deletePreset(deletingId);
      setPresets((prev) => {
        const next = prev.filter((p) => p.id !== deletingId);
        if (activePresetIdRef.current === deletingId) {
          if (next.length > 0) {
            setActivePresetId(next[0].id);
            setDraft(toDraft(next[0]));
            setTagsInput(next[0].tags.join(', '));
            setErrorMsg(null);
          } else {
            setActivePresetId(null);
            setDraft(createBlankDraft(models[0]?.id || DEFAULT_TTS_MODELS[0].id));
            setTagsInput('');
            setErrorMsg(null);
          }
        }
        return next;
      });
      showToast('プリセットを削除しました');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '削除に失敗しました');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleFavorite = async (preset: VoicePreset) => {
    if (busyFavoriteIdsRef.current.has(preset.id)) return;
    busyFavoriteIdsRef.current.add(preset.id);
    try {
      const updated = await api.updatePreset(preset.id, { favorite: !preset.favorite });
      setPresets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      if (activePresetIdRef.current === updated.id) {
        setDraft((prev) => ({ ...prev, favorite: updated.favorite }));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'お気に入り更新に失敗しました');
    } finally {
      busyFavoriteIdsRef.current.delete(preset.id);
    }
  };

  const handleSetAnchor = async (take: TakeRecord) => {
    const targetPreset = activePreset;
    if (!targetPreset || !take.fingerprint || updatingAnchor) return;
    setUpdatingAnchor(true);
    try {
      const nextStability: StabilitySettings = {
        ...cloneStability(targetPreset.stability),
        anchorFingerprint: take.fingerprint,
        driftGuard: true,
      };
      const updated = await api.updatePreset(targetPreset.id, { stability: nextStability });
      setPresets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      if (activePresetIdRef.current === targetPreset.id) {
        setDraft((prev) => ({
          ...prev,
          stability: {
            ...prev.stability,
            anchorFingerprint: updated.stability?.anchorFingerprint ?? take.fingerprint ?? null,
            driftGuard: true,
          },
        }));
      }
      showToast('このテイクの声質を基準（アンカー）に固定しました');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'アンカーの保存に失敗しました');
    } finally {
      setUpdatingAnchor(false);
    }
  };

  const handleClearAnchor = async () => {
    const targetPreset = activePreset;
    if (!targetPreset || updatingAnchor) return;
    setUpdatingAnchor(true);
    try {
      const nextStability: StabilitySettings = {
        ...cloneStability(targetPreset.stability),
        anchorFingerprint: null,
      };
      const updated = await api.updatePreset(targetPreset.id, { stability: nextStability });
      setPresets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      if (activePresetIdRef.current === targetPreset.id) {
        setDraft((prev) => ({
          ...prev,
          stability: { ...prev.stability, anchorFingerprint: null },
        }));
      }
      showToast('声紋アンカーを解除しました');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'アンカーの解除に失敗しました');
    } finally {
      setUpdatingAnchor(false);
    }
  };

  const handleExportPresets = () => {
    const blob = new Blob([JSON.stringify(presets, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `koe-studio-presets-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`${presets.length}件のプリセットを書き出しました`);
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_IMPORT_JSON_BYTES) {
      setErrorMsg('プリセットファイルが大きすぎます（上限 4MB）。');
      return;
    }
    try {
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'object' &&
            parsed !== null &&
            'presets' in parsed &&
            Array.isArray((parsed as { presets?: unknown }).presets)
          ? (parsed as { presets: Partial<VoicePreset>[] }).presets
          : null;
      if (!list) {
        throw new Error('JSON配列形式のプリセットファイルを選択してください。');
      }
      if (list.length === 0) {
        setErrorMsg('読み込むプリセットが0件です。');
        return;
      }
      const merged = await api.importPresets(list, false);
      setPresets(merged);
      showToast(`${list.length}件のプリセットを読み込みました`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'インポートに失敗しました');
    }
  };

  const handleGenerate = async () => {
    if (generating) return;
    if (!draft.sampleText.trim()) {
      setErrorMsg('読み上げテキストを入力してください。');
      return;
    }
    setGenerating(true);
    setErrorMsg(null);
    setPreviewAudio(null);
    try {
      const res = await api.generateTts({
        presetId: activePresetId,
        presetName: draft.name,
        model: draft.model,
        mode: draft.mode,
        voiceName: draft.voiceName,
        speakers: draft.speakers,
        temperature: draft.temperature,
        useTemperature: draft.useTemperature,
        controls: draft.controls,
        useManualStyleOverride: draft.useManualStyleOverride,
        manualStyleOverride: draft.manualStyleOverride,
        script: draft.sampleText,
        saveToHistory: true,
        stability: draft.stability,
      });
      const take = res.take;
      if (take) {
        setTakes((prev) => [take, ...prev].slice(0, 50));
        setActiveTake(take);
        setAutoPlayKey((k) => k + 1);
        const driftNote = take.stability?.driftWarning
          ? ' ⚠ 声質のドリフトを検知'
          : '';
        showToast(`音声を生成しました (${take.durationSec.toFixed(1)}秒)${driftNote}`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '音声生成に失敗しました');
    } finally {
      setGenerating(false);
    }
  };

  const handleAuditionVoice = async (voiceName: string, label?: string) => {
    if (auditioningVoice !== null) return;
    setAuditioningVoice(voiceName);
    setErrorMsg(null);
    const displayLabel = label || voiceName;
    const modelAtRequest = draft.model;
    try {
      const res = await api.generateTts({
        presetId: null,
        presetName: `試聴: ${displayLabel}`,
        model: modelAtRequest,
        mode: 'single',
        voiceName,
        speakers: draft.speakers,
        temperature: 0.6,
        useTemperature: true,
        controls: DEFAULT_CONTROLS,
        useManualStyleOverride: false,
        manualStyleOverride: '',
        script: `こんにちは、${displayLabel}の声です。自然なトーンでお話ししています。`,
        saveToHistory: false,
      });
      if (res.preview) {
        setPreviewAudio({
          audioUrl: res.preview.audioUrl,
          title: `ボイス試聴: ${displayLabel}`,
          subtitle: `${modelAtRequest} / ${res.preview.durationSec.toFixed(1)}秒`,
        });
        setAutoPlayKey((k) => k + 1);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '試聴の生成に失敗しました');
    } finally {
      setAuditioningVoice(null);
    }
  };

  const handleDesignVoice = async (
    displayName: string,
    prompt: string,
    speakerIndex?: number
  ): Promise<boolean> => {
    if (designingVoice) return false;
    setDesigningVoice(true);
    setErrorMsg(null);
    const targetPresetId = activePresetIdRef.current;
    try {
      const res = await api.designVoice({
        displayName,
        prompt,
        model: draft.model.includes('3.8') ? draft.model : 'gemini-3.8-flash-tts',
        languageCode: 'ja-JP',
      });
      setCustomVoices((prev) => [res.voice, ...prev.filter((v) => v.id !== res.voice.id)]);
      if (activePresetIdRef.current === targetPresetId) {
        if (typeof speakerIndex === 'number') {
          setDraft((prev) => ({
            ...prev,
            speakers: prev.speakers.map((s, i) =>
              i === speakerIndex ? { ...s, voiceName: res.voice.id } : s
            ),
          }));
        } else {
          setDraft((prev) => ({ ...prev, voiceName: res.voice.id }));
        }
      }
      if (res.sampleAudioUrl) {
        setPreviewAudio({
          audioUrl: res.sampleAudioUrl,
          title: `新規カスタムボイス: ${res.voice.displayName}`,
          subtitle: `${res.voice.id} / Voice Design`,
        });
        setAutoPlayKey((k) => k + 1);
      }
      showToast(`カスタムボイス「${res.voice.displayName}」を作成しました`);
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'カスタムボイスの作成に失敗しました');
      return false;
    } finally {
      setDesigningVoice(false);
    }
  };

  const handleDeleteCustomVoice = async (voiceId: string) => {
    const target = customVoices.find((v) => v.id === voiceId);
    if (!window.confirm(`カスタムボイス「${target?.displayName || voiceId}」を削除しますか？`)) {
      return;
    }
    try {
      await api.deleteCustomVoice(voiceId);
      setCustomVoices((prev) => prev.filter((v) => v.id !== voiceId));
      setDraft((prev) => ({
        ...prev,
        voiceName: prev.voiceName === voiceId ? 'Kore' : prev.voiceName,
        speakers: prev.speakers.map((s) =>
          s.voiceName === voiceId ? { ...s, voiceName: 'Kore' } : s
        ),
      }));
      showToast('カスタムボイスを削除しました');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'カスタムボイスの削除に失敗しました');
    }
  };

  const handleDeleteTake = async (id: string) => {
    if (deletingTakeId !== null) return;
    setDeletingTakeId(id);
    try {
      await api.deleteTake(id);
      setTakes((prev) => {
        const next = prev.filter((t) => t.id !== id);
        setActiveTake((curr) => (curr?.id === id ? next[0] || null : curr));
        return next;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '履歴の削除に失敗しました');
    } finally {
      setDeletingTakeId((curr) => (curr === id ? null : curr));
    }
  };

  const insertCueAtCursor = (tag: string) => {
    const el = scriptRef.current;
    if (!el) {
      setDraft((prev) => ({ ...prev, sampleText: `${prev.sampleText} ${tag} ` }));
      return;
    }
    const start = el.selectionStart ?? draft.sampleText.length;
    const end = el.selectionEnd ?? draft.sampleText.length;
    const nextText = `${draft.sampleText.slice(0, start)} ${tag} ${draft.sampleText.slice(end)}`;
    setDraft((prev) => ({ ...prev, sampleText: nextText }));
    window.requestAnimationFrame(() => {
      if (scriptRef.current !== el) return;
      el.focus();
      const pos = start + tag.length + 2;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleModeChange = (mode: SpeakerMode) => {
    setDraft((prev) => {
      const next = { ...prev, mode };
      if (mode === 'multi' && !prev.sampleText.includes(':') && !prev.sampleText.includes('：')) {
        const s1 = prev.speakers[0]?.label || '話者A';
        const s2 = prev.speakers[1]?.label || '話者B';
        next.sampleText = `${s1}: こんにちは！今日は声の掛け合いをテストしてみましょう。\n${s2}: いいですね！自然な会話になるか聴き比べてみます。`;
      }
      return next;
    });
  };

  const currentPlayer = previewAudio
    ? {
        audioUrl: previewAudio.audioUrl,
        title: previewAudio.title,
        subtitle: previewAudio.subtitle,
        downloadName: 'voice-preview.wav',
      }
    : activeTake
      ? {
          audioUrl: activeTake.audioUrl,
          title: activeTake.presetName,
          subtitle: `${activeTake.voiceSummary} / ${activeTake.model}${activeTake.temperature !== null ? ` / T=${activeTake.temperature.toFixed(2)}` : ''}`,
          downloadName: `${sanitizeDownloadFilename(activeTake.presetName, 'take')}-${activeTake.id}.wav`,
        }
      : {
          audioUrl: null,
          title: '再生待機中',
          subtitle: '右の「音声を生成」を押すとここに波形が表示されます',
          downloadName: 'gemini-tts.wav',
        };

  return (
    <div className="studio-shell">
      <header className="studio-header">
        <div className="brand">
          <div className="brand-mark">
            <AudioWaveform size={17} />
          </div>
          <div>
            <h1 className="brand-title">声研究 Studio</h1>
            <div className="brand-sub">Gemini TTS ボイスプリセット・ワークベンチ</div>
          </div>
        </div>

        <div className="header-controls">
          <div className="model-select-wrap">
            <span className="model-select-label">モデル</span>
            <select
              className="model-select"
              value={draft.model}
              onChange={(e) => setDraft((prev) => ({ ...prev, model: e.target.value }))}
            >
              {!models.some((m) => m.id === draft.model) && (
                <option value={draft.model}>{draft.model} (カスタム)</option>
              )}
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName} ({m.badge})
                </option>
              ))}
            </select>
          </div>

          <span className={`status-pill ${hasApiKey ? 'ok' : 'err'}`}>
            <span className="status-dot" />
            {hasApiKey === null ? '確認中...' : hasApiKey ? 'APIキー接続済' : 'APIキー未設定'}
          </span>

          <button type="button" className="btn btn-sm" onClick={handleExportPresets} title="全プリセットをJSONで保存">
            <Download size={13} />
            書き出し
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => importInputRef.current?.click()}
            title="JSONからプリセットを読み込む"
          >
            <Upload size={13} />
            読み込み
          </button>
          <input
            ref={importInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={handleImportFile}
          />
        </div>
      </header>

      <main className="workbench">
        {/* Left Pane: Preset Shelf */}
        <PresetSidebar
          presets={presets}
          activePresetId={activePresetId}
          onSelect={selectPreset}
          onCreateNew={handleCreateNew}
          onToggleFavorite={handleToggleFavorite}
        />

        {/* Center Pane: Voice Parameter Console */}
        <section className="pane editor-pane">
          <div className="editor-bar">
            <input
              type="text"
              className="preset-name-input"
              value={draft.name}
              onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
              placeholder="プリセット名を入力"
              aria-label="プリセット名"
            />

            <div className="editor-actions">
              {isDirty && <span className="badge badge-warn">未保存の変更</span>}
              <button type="button" className="btn btn-primary btn-sm" onClick={handleSave} disabled={saving}>
                <Save size={13} />
                {activePresetId ? '保存' : '新規保存'}
              </button>
              {activePresetId && (
                <button type="button" className="btn btn-sm" onClick={handleSaveAsNew} disabled={saving} title="現在の設定で新しいプリセットを作成">
                  <Copy size={13} />
                  別名保存
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowDatasetDialog(true)}
                disabled={!activePreset || isDirty || draft.mode === 'multi'}
                title={
                  draft.mode === 'multi'
                    ? 'データセット出力は1話者プリセットのみ対応しています'
                    : !activePreset || isDirty
                      ? '先にプリセットを保存してください'
                      : 'このプリセットから学習用データセットを生成・出力'
                }
              >
                <Package size={13} />
                データセット出力
              </button>
              {activePreset && isDirty && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm touch-icon-button"
                  onClick={() => selectPreset(activePreset)}
                  title="保存済みの状態に戻す"
                >
                  <RotateCcw size={13} />
                </button>
              )}
              {activePreset && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm touch-icon-button"
                  onClick={handleDeletePreset}
                  disabled={saving}
                  title="このプリセットを削除"
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>

          <div className="pane-scroll">
            {/* Metadata */}
            <div className="section-block">
              <div className="field-grid-2">
                <div>
                  <label className="field-label" htmlFor="preset-desc">
                    メモ・用途
                  </label>
                  <input
                    id="preset-desc"
                    type="text"
                    className="text-input"
                    placeholder="例: 朝のニュース向け・明瞭なトーン"
                    value={draft.description}
                    onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="preset-tags">
                    タグ（カンマ区切り）
                  </label>
                  <input
                    id="preset-tags"
                    type="text"
                    className="text-input"
                    placeholder="例: ナレーション, 落ち着き"
                    value={tagsInput}
                    onChange={(e) => {
                      setTagsInput(e.target.value);
                      setDraft((prev) => ({ ...prev, tags: parseTags(e.target.value) }));
                    }}
                  />
                </div>
              </div>
            </div>

            {/* Speaker Mode & Base Voice */}
            <div className="section-block">
              <div className="section-head">
                <h3 className="section-title">ベースボイス</h3>
                <div className="segmented" role="group" aria-label="話者モード">
                  <button
                    type="button"
                    className={draft.mode === 'single' ? 'active' : ''}
                    onClick={() => handleModeChange('single')}
                  >
                    1話者 (Single)
                  </button>
                  <button
                    type="button"
                    className={draft.mode === 'multi' ? 'active' : ''}
                    onClick={() => handleModeChange('multi')}
                  >
                    2話者対談 (Multi)
                  </button>
                </div>
              </div>

              {draft.mode === 'single' ? (
                <VoicePicker
                  selectedVoice={draft.voiceName}
                  customVoices={customVoices}
                  onSelectVoice={(voiceName) => setDraft((prev) => ({ ...prev, voiceName }))}
                  onAuditionVoice={handleAuditionVoice}
                  onDesignVoice={(name, prompt) => handleDesignVoice(name, prompt)}
                  onDeleteCustomVoice={handleDeleteCustomVoice}
                  auditioningVoice={auditioningVoice}
                  designingVoice={designingVoice}
                />
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {draft.speakers.slice(0, 2).map((speaker, idx) => (
                    <div key={speaker.id} className="speaker-box">
                      <div className="field-grid-2">
                        <div>
                          <label className="field-label">話者{idx + 1} の名前（台本と一致）</label>
                          <input
                            type="text"
                            className="text-input"
                            value={speaker.label}
                            onChange={(e) =>
                              setDraft((prev) => {
                                const next = prev.speakers.map((s, i) =>
                                  i === idx ? { ...s, label: e.target.value } : s
                                );
                                return { ...prev, speakers: next };
                              })
                            }
                          />
                        </div>
                        <div>
                          <label className="field-label">この話者の演出メモ</label>
                          <input
                            type="text"
                            className="text-input"
                            placeholder="例: 明るく軽快に"
                            value={speaker.styleNote}
                            onChange={(e) =>
                              setDraft((prev) => {
                                const next = prev.speakers.map((s, i) =>
                                  i === idx ? { ...s, styleNote: e.target.value } : s
                                );
                                return { ...prev, speakers: next };
                              })
                            }
                          />
                        </div>
                      </div>
                      <VoicePicker
                        compactLabel={`話者${idx + 1}`}
                        selectedVoice={speaker.voiceName}
                        customVoices={customVoices}
                        onSelectVoice={(voiceName) =>
                          setDraft((prev) => {
                            const next = prev.speakers.map((s, i) =>
                              i === idx ? { ...s, voiceName } : s
                            );
                            return { ...prev, speakers: next };
                          })
                        }
                        onAuditionVoice={handleAuditionVoice}
                        onDesignVoice={(name, prompt) => handleDesignVoice(name, prompt, idx)}
                        onDeleteCustomVoice={handleDeleteCustomVoice}
                        auditioningVoice={auditioningVoice}
                        designingVoice={designingVoice}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Intuitive Voice Sliders */}
            <div className="section-block">
              <div className="section-head">
                <h3 className="section-title">声のチューニング（直感スライダー）</h3>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => updateControls({ pace: 0, pitchTone: 0, energy: 0, expressiveness: 0, intimacy: 0 })}
                >
                  中央にリセット
                </button>
              </div>

              <div className="fader-list">
                <div className="fader-row">
                  <div className="fader-top">
                    <span className="fader-label">話すテンポ</span>
                    <span className="fader-readout">
                      {PACE_LABELS[clampSlider(draft.controls.pace, -2, 2) + 2]}
                    </span>
                  </div>
                  <div className="fader-track-wrap">
                    <span className="fader-end">ゆっくり</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={-2}
                      max={2}
                      step={1}
                      value={draft.controls.pace}
                      onChange={(e) => updateControls({ pace: Number(e.target.value) })}
                    />
                    <span className="fader-end right">早口</span>
                  </div>
                </div>

                <div className="fader-row">
                  <div className="fader-top">
                    <span className="fader-label">声のトーン・明るさ</span>
                    <span className="fader-readout">
                      {TONE_LABELS[clampSlider(draft.controls.pitchTone, -2, 2) + 2]}
                    </span>
                  </div>
                  <div className="fader-track-wrap">
                    <span className="fader-end">深く低い</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={-2}
                      max={2}
                      step={1}
                      value={draft.controls.pitchTone}
                      onChange={(e) => updateControls({ pitchTone: Number(e.target.value) })}
                    />
                    <span className="fader-end right">明るく華やか</span>
                  </div>
                </div>

                <div className="fader-row">
                  <div className="fader-top">
                    <span className="fader-label">声の張り・エネルギー</span>
                    <span className="fader-readout">
                      {ENERGY_LABELS[clampSlider(draft.controls.energy, -2, 2) + 2]}
                    </span>
                  </div>
                  <div className="fader-track-wrap">
                    <span className="fader-end">ささやき</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={-2}
                      max={2}
                      step={1}
                      value={draft.controls.energy}
                      onChange={(e) => updateControls({ energy: Number(e.target.value) })}
                    />
                    <span className="fader-end right">熱量高め</span>
                  </div>
                </div>

                <div className="fader-row">
                  <div className="fader-top">
                    <span className="fader-label">抑揚・感情の振れ幅</span>
                    <span className="fader-readout">
                      {EXPR_LABELS[clampSlider(draft.controls.expressiveness, -2, 2) + 2]}
                    </span>
                  </div>
                  <div className="fader-track-wrap">
                    <span className="fader-end">淡々</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={-2}
                      max={2}
                      step={1}
                      value={draft.controls.expressiveness}
                      onChange={(e) => updateControls({ expressiveness: Number(e.target.value) })}
                    />
                    <span className="fader-end right">ドラマチック</span>
                  </div>
                </div>

                <div className="fader-row">
                  <div className="fader-top">
                    <span className="fader-label">マイク距離感・空気感</span>
                    <span className="fader-readout">
                      {INTIMACY_LABELS[clampSlider(draft.controls.intimacy, -1, 1) + 1]}
                    </span>
                  </div>
                  <div className="fader-track-wrap">
                    <span className="fader-end">親密・近接</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={-1}
                      max={1}
                      step={1}
                      value={draft.controls.intimacy}
                      onChange={(e) => updateControls({ intimacy: Number(e.target.value) })}
                    />
                    <span className="fader-end right">会場・広がり</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Emotion & Role Chips */}
            <div className="section-block">
              <div className="section-head">
                <h3 className="section-title">感情・キャラクター演出</h3>
                <span className="section-hint">複数選択可</span>
              </div>

              <div className="field-label">感情・ムード</div>
              <div className="category-chips" style={{ marginBottom: 14 }}>
                {EMOTION_OPTIONS.map((opt) => {
                  const selected = draft.controls.emotions.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`chip ${selected ? 'selected' : ''}`}
                      onClick={() => toggleEmotion(opt.id)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <div className="field-label">話し方の役割（ロール）</div>
              <div className="category-chips" style={{ marginBottom: 14 }}>
                {ROLE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id || 'none'}
                    type="button"
                    className={`chip ${draft.controls.role === opt.id ? 'selected' : ''}`}
                    onClick={() => updateControls({ role: opt.id })}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="field-grid-2">
                <div>
                  <label className="field-label" htmlFor="accent-input">
                    アクセント・話し方の癖
                  </label>
                  <input
                    id="accent-input"
                    type="text"
                    className="text-input"
                    placeholder="例: 関西風、少し英語なまり"
                    value={draft.controls.accent}
                    onChange={(e) => updateControls({ accent: e.target.value })}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="custom-style-input">
                    追加のディレクション（自由記述）
                  </label>
                  <input
                    id="custom-style-input"
                    type="text"
                    className="text-input"
                    placeholder="例: 語尾を柔らかく、微笑みながら"
                    value={draft.controls.customStyle}
                    onChange={(e) => updateControls({ customStyle: e.target.value })}
                  />
                </div>
              </div>
            </div>

            {/* Temperature & Inspector */}
            <div className="section-block">
              <div className="section-head">
                <h3 className="section-title">Temperature（表現のゆらぎ）</h3>
                <label className="inline-check temperature-toggle" style={{ gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={draft.useTemperature}
                    onChange={(e) => setDraft((prev) => ({ ...prev, useTemperature: e.target.checked }))}
                  />
                  APIに送信する
                </label>
              </div>

              <div className="fader-row" style={{ opacity: draft.useTemperature ? 1 : 0.45 }}>
                <div className="fader-top">
                  <span className="section-hint">
                    低いほど安定・再現性が高く、高いほど感情の揺らぎが増えます（推奨: 0.50〜1.00）
                  </span>
                  <span className="fader-readout mono">{draft.temperature.toFixed(2)}</span>
                </div>
                <div className="fader-track-wrap">
                  <span className="fader-end mono">0.00</span>
                  <input
                    type="range"
                    className="studio-range"
                    min={0}
                    max={2}
                    step={0.05}
                    disabled={!draft.useTemperature}
                    value={draft.temperature}
                    onChange={(e) => setDraft((prev) => ({ ...prev, temperature: Number(e.target.value) }))}
                  />
                  <span className="fader-end right mono">2.00</span>
                </div>
              </div>

              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border-seam)' }}>
                <div className="manual-style-head">
                  <label className="manual-style-toggle">
                    <input
                      type="checkbox"
                      checked={draft.useManualStyleOverride}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          useManualStyleOverride: e.target.checked,
                          manualStyleOverride: prev.manualStyleOverride || compiledStyle,
                        }))
                      }
                    />
                    演出プロンプトを手動で直接上書きする
                  </label>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setShowInspector((v) => !v)}
                  >
                    {showInspector ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                    送信ペイロード確認
                  </button>
                </div>

                {draft.useManualStyleOverride ? (
                  <textarea
                    className="text-area mono"
                    style={{ marginTop: 8, minHeight: 72, fontSize: 12 }}
                    value={draft.manualStyleOverride}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, manualStyleOverride: e.target.value }))
                    }
                    placeholder="Gemini TTS に渡すスタイル指示を直接入力"
                  />
                ) : (
                  <div className="compiled-preview">{compiledStyle}</div>
                )}

                {showInspector && (
                  <pre className="compiled-preview" style={{ maxHeight: 220, overflow: 'auto' }}>
                    {compiledPayloadPreview}
                  </pre>
                )}
              </div>
            </div>

            {/* Voice consistency guard */}
            <div className="section-block">
              <div className="section-head">
                <h3 className="section-title">声質安定化（ブレ抑制）</h3>
                <label className="inline-check temperature-toggle" style={{ gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={draft.stability.enabled}
                    onChange={(e) => updateStability({ enabled: e.target.checked })}
                  />
                  有効
                </label>
              </div>

              <div className="section-hint" style={{ marginBottom: 10 }}>
                シード固定・Temperature上限・ラウドネス統一・候補選抜・声紋アンカーで、同じプリセットから常に同じ声質を再現します。
              </div>

              <fieldset
                disabled={!draft.stability.enabled}
                style={{
                  border: 0,
                  padding: 0,
                  margin: 0,
                  minWidth: 0,
                  opacity: draft.stability.enabled ? 1 : 0.45,
                }}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
                  <span className="badge badge-accent mono">
                    実効 T={stabilityPreview.temperature === null ? 'なし' : stabilityPreview.temperature.toFixed(2)}
                  </span>
                  <span className="badge mono">seed {stabilityPreview.seed ?? '—'}</span>
                  <span className="badge mono">候補 {stabilityPreview.candidates}本</span>
                  {draft.stability.anchorFingerprint ? (
                    <span className="badge badge-accent">
                      <ShieldCheck size={11} /> アンカー固定済み
                    </span>
                  ) : (
                    <span className="badge">アンカー未設定</span>
                  )}
                </div>

                <div className="field-grid-2">
                  <div>
                    <label className="field-label" htmlFor="stability-candidates">
                      候補数（ベスト・オブ・N）
                    </label>
                    <select
                      id="stability-candidates"
                      className="text-input"
                      value={draft.stability.candidates}
                      onChange={(e) => updateStability({ candidates: Number(e.target.value) })}
                    >
                      {Array.from({ length: MAX_STABILITY_CANDIDATES }, (_, i) => i + 1).map((n) => (
                        <option key={n} value={n}>
                          {n}本{n === 1 ? '（単発・最速）' : n === 3 ? '（推奨・中央値選抜）' : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="field-label" htmlFor="stability-seed">
                      固定シード（空欄でプリセットから自動導出）
                    </label>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        id="stability-seed"
                        type="number"
                        min={0}
                        max={MAX_STABILITY_SEED}
                        step={1}
                        className="text-input mono"
                        placeholder={`自動: ${stabilityPreview.seed ?? ''}`}
                        value={draft.stability.seed === null ? '' : String(draft.stability.seed)}
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          if (raw === '') {
                            updateStability({ seed: null });
                            return;
                          }
                          const parsed = Math.floor(Number(raw));
                          if (Number.isFinite(parsed)) {
                            updateStability({
                              seed: Math.max(0, Math.min(MAX_STABILITY_SEED, parsed)),
                            });
                          }
                        }}
                      />
                      {draft.stability.seed !== null && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => updateStability({ seed: null })}
                          title="自動導出に戻す"
                        >
                          <RotateCcw size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="fader-row" style={{ marginTop: 12 }}>
                  <div className="fader-top">
                    <span className="section-hint">
                      Temperature 上限（0.00 で完全固定＝最も安定）
                    </span>
                    <span className="fader-readout mono">
                      {draft.stability.temperatureCap.toFixed(2)}
                    </span>
                  </div>
                  <div className="fader-track-wrap">
                    <span className="fader-end mono">0.00</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={draft.stability.temperatureCap}
                      onChange={(e) =>
                        updateStability({ temperatureCap: Number(e.target.value) })
                      }
                    />
                    <span className="fader-end right mono">1.00</span>
                  </div>
                  <div style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => updateStability({ temperatureCap: 0 })}
                      disabled={draft.stability.temperatureCap === 0}
                    >
                      0.00 に固定（完全決定論）
                    </button>
                  </div>
                </div>

                <div
                  style={{
                    marginTop: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <label className="manual-style-toggle">
                    <input
                      type="checkbox"
                      checked={draft.stability.loudnessNormalize}
                      onChange={(e) =>
                        updateStability({ loudnessNormalize: e.target.checked })
                      }
                    />
                    ラウドネス・無音トリムを統一する（推奨）
                  </label>
                  <label className="manual-style-toggle">
                    <input
                      type="checkbox"
                      checked={draft.stability.driftGuard}
                      onChange={(e) => updateStability({ driftGuard: e.target.checked })}
                    />
                    声紋ドリフトガード（アンカー / 候補中央値で逸脱を検知）
                  </label>
                </div>

                <div className="fader-row" style={{ marginTop: 8, opacity: draft.stability.driftGuard ? 1 : 0.45 }}>
                  <div className="fader-top">
                    <span className="section-hint">
                      許容ドリフトしきい値（小さいほど厳格）
                    </span>
                    <span className="fader-readout mono">
                      {draft.stability.maxDrift.toFixed(2)}
                    </span>
                  </div>
                  <div className="fader-track-wrap">
                    <span className="fader-end mono">0.10</span>
                    <input
                      type="range"
                      className="studio-range"
                      min={0.1}
                      max={0.6}
                      step={0.01}
                      disabled={!draft.stability.driftGuard}
                      value={draft.stability.maxDrift}
                      onChange={(e) => updateStability({ maxDrift: Number(e.target.value) })}
                    />
                    <span className="fader-end right mono">0.60</span>
                  </div>
                </div>

                {draft.stability.anchorFingerprint && (
                  <div
                    style={{
                      marginTop: 10,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <span className="section-hint mono">
                      基準声紋: 重心{' '}
                      {Math.round(draft.stability.anchorFingerprint.spectralCentroidHz)}Hz /
                      {' '}ピッチ{' '}
                      {Math.round(draft.stability.anchorFingerprint.pitchMedianHz)}Hz
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={updatingAnchor}
                      onClick={handleClearAnchor}
                    >
                      解除
                    </button>
                  </div>
                )}

                <div className="section-hint" style={{ marginTop: 10 }}>
                  候補数×生成回数分のAPIリクエストを消費します。Temperature 0.00 のときは完全貪欲サンプリングのため自動的に1本になります。
                </div>
              </fieldset>
            </div>
          </div>
        </section>

        {/* Right Pane: Script, Generate, Waveform & History */}
        <section className="pane studio-pane">
          <div className="pane-head">
            <h2 className="pane-title">台本 & 音声スタジオ</h2>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-secondary)' }}>
              {draft.sampleText.length} 文字
            </span>
          </div>

          <div className="pane-scroll">
            <div className="section-block">
              <div className="section-head" style={{ marginBottom: 8 }}>
                <label className="section-title" htmlFor="script-textarea">
                  読み上げテキスト
                </label>
                {draft.mode === 'multi' && (
                  <span className="section-hint">
                    「{draft.speakers[0]?.label}: セリフ」形式で入力
                  </span>
                )}
              </div>

              <textarea
                id="script-textarea"
                ref={scriptRef}
                className="text-area script-area"
                placeholder={
                  draft.mode === 'multi'
                    ? `${draft.speakers[0]?.label}: こんにちは！\n${draft.speakers[1]?.label}: やあ、元気？`
                    : 'ここに読み上げたいテキストを入力してください...'
                }
                value={draft.sampleText}
                onChange={(e) => setDraft((prev) => ({ ...prev, sampleText: e.target.value }))}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    if (!generating) handleGenerate();
                  }
                }}
              />

              <div className="cue-palette" aria-label="ボーカルタグ挿入">
                {VOCAL_CUES.map((cue) => (
                  <button
                    key={cue.tag}
                    type="button"
                    className="cue-btn"
                    onClick={() => insertCueAtCursor(cue.tag)}
                    title={`${cue.tag} をカーソル位置に挿入`}
                  >
                    + {cue.label}
                  </button>
                ))}
              </div>

              <div className="generate-bar">
                <button
                  type="button"
                  className="btn btn-primary generate-btn"
                  onClick={handleGenerate}
                  disabled={generating || !draft.sampleText.trim()}
                >
                  {generating ? (
                    <>
                      <Loader2 size={16} className="spin" />
                      Gemini TTS で生成中...
                    </>
                  ) : (
                    <>
                      <Sparkles size={16} />
                      音声を生成 (Ctrl+Enter)
                    </>
                  )}
                </button>
              </div>

              {errorMsg && <div className="error-banner">{errorMsg}</div>}
            </div>

            <div style={{ marginBottom: 14 }}>
              <WaveformPlayer
                audioUrl={currentPlayer.audioUrl}
                title={currentPlayer.title}
                subtitle={currentPlayer.subtitle}
                downloadName={currentPlayer.downloadName}
                autoPlayKey={autoPlayKey}
              />
            </div>

            <div className="section-block">
              <div className="section-head">
                <div className="panel-tabs" role="tablist" aria-label="出力パネル切替">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rightTab === 'takes'}
                    className={`panel-tab ${rightTab === 'takes' ? 'active' : ''}`}
                    onClick={() => setRightTab('takes')}
                  >
                    生成履歴 ({takes.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rightTab === 'datasets'}
                    className={`panel-tab ${rightTab === 'datasets' ? 'active' : ''}`}
                    onClick={() => {
                      setRightTab('datasets');
                      void refreshDatasetJobs();
                    }}
                  >
                    {hasActiveDatasetJob && <span className="tab-live-dot" />}
                    データセット ({datasetJobs.length})
                  </button>
                </div>
                <span className="section-hint">
                  {rightTab === 'takes' ? 'クリックで即再生' : '中断・再開・ZIP出力'}
                </span>
              </div>

              {rightTab === 'datasets' ? (
                <DatasetJobsPanel
                  jobs={datasetJobs}
                  hasFfmpeg={hasFfmpeg}
                  onRefresh={refreshDatasetJobs}
                  onPlayUtterance={handlePlayDatasetUtterance}
                  onToast={showToast}
                  onError={(msg) => setErrorMsg(msg)}
                />
              ) : takes.length === 0 ? (
                <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', padding: '6px 0' }}>
                  まだ生成された音声はありません。パラメータを調整して「音声を生成」を押してください。
                </div>
              ) : (
                <div className="take-list">
                  {takes.map((take) => {
                    const isSelected = !previewAudio && activeTake?.id === take.id;
                    return (
                      <div key={take.id} className={`take-row ${isSelected ? 'active' : ''}`}>
                        <div
                          className="take-main"
                          role="button"
                          tabIndex={0}
                          onClick={() => {
                            setPreviewAudio(null);
                            setActiveTake(take);
                            setAutoPlayKey((k) => k + 1);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setPreviewAudio(null);
                              setActiveTake(take);
                              setAutoPlayKey((k) => k + 1);
                            }
                          }}
                        >
                          <div className="take-title">{take.presetName}</div>
                          <div className="take-script">{take.script}</div>
                          <div className="take-meta">
                            <span className="badge badge-accent">{take.voiceSummary}</span>
                            <span className="mono">{take.durationSec.toFixed(1)}s</span>
                            {take.temperature !== null && (
                              <span className="mono">T={take.temperature.toFixed(2)}</span>
                            )}
                            {take.effectiveTemperature !== null &&
                              take.effectiveTemperature !== undefined &&
                              take.effectiveTemperature !== take.temperature && (
                                <span className="mono">実効T={take.effectiveTemperature.toFixed(2)}</span>
                              )}
                            {take.stability?.applied && (
                              <span className="badge badge-accent" title="声質安定化モードで生成">
                                <ShieldCheck size={11} /> 安定化
                              </span>
                            )}
                            {typeof take.seed === 'number' && (
                              <span className="mono">seed {take.seed}</span>
                            )}
                            {take.stability && take.stability.candidatesRequested > 1 && (
                              <span className="mono">
                                候補{take.stability.candidatesSucceeded}/{take.stability.candidatesRequested}
                              </span>
                            )}
                            {take.stability?.cacheHit && <span className="mono">再現キャッシュ</span>}
                            {take.stability?.driftWarning && (
                              <span
                                className="badge badge-warn"
                                title="基準声紋からの逸脱がしきい値を超えました"
                              >
                                <ShieldAlert size={11} /> ドリフト{' '}
                                {take.stability.driftDistance?.toFixed(3) ?? ''}
                              </span>
                            )}
                            <span className="mono">{(take.latencyMs / 1000).toFixed(1)}s生成</span>
                          </div>
                        </div>
                        <div className="take-actions">
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon"
                            title="再生"
                            onClick={() => {
                              setPreviewAudio(null);
                              setActiveTake(take);
                              setAutoPlayKey((k) => k + 1);
                            }}
                          >
                            <Play size={13} />
                          </button>
                          <a
                            href={take.audioUrl}
                            download={`${sanitizeDownloadFilename(take.presetName, 'take')}-${take.id}.wav`}
                            className="btn btn-ghost btn-icon"
                            title="WAVをダウンロード"
                          >
                            <Download size={13} />
                          </a>
                          {take.fingerprint && activePreset && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon"
                              title="このテイクの声質を基準（アンカー）に固定"
                              disabled={updatingAnchor}
                              onClick={() => handleSetAnchor(take)}
                            >
                              <Target size={13} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon"
                            title="削除"
                            disabled={deletingTakeId === take.id}
                            onClick={() => handleDeleteTake(take.id)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </section>
      </main>

      {showDatasetDialog && activePreset && (
        <DatasetExportDialog
          preset={activePreset}
          customVoices={customVoices}
          hasFfmpeg={hasFfmpeg}
          onClose={() => setShowDatasetDialog(false)}
          onSubmit={handleCreateDatasetJob}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
