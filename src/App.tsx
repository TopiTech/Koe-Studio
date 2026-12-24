import {
  AudioWaveform,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Keyboard,
  Loader2,
  MoreHorizontal,
  Package,
  PanelLeftOpen,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_CONTROLS,
  DEFAULT_TTS_MODELS,
  EMOTION_OPTIONS,
  QUICK_VIBES,
  ROLE_OPTIONS,
  SAMPLE_SCRIPTS,
  VOCAL_CUES,
  type QuickVibeOption,
} from '../shared/catalog';
import { buildGeminiTtsPayload, clampSlider, compileStyleInstruction } from '../shared/promptCompiler';
import {
  cloneStability,
  DEFAULT_STABILITY,
  MAX_SPEAKER_LABEL_LENGTH,
  resolveStabilityRuntime,
} from '../shared/stability';
import type {
  CreateDatasetJobRequest,
  CustomTuningProfile,
  CustomVoiceInfo,
  DatasetJobSummary,
  SpeakerMode,
  StabilitySettings,
  TakeRecord,
  TtsModelOption,
  VoiceControls,
  VoiceFingerprint,
  VoicePreset,
} from '../shared/types';
import { api } from './api';
import { CustomTuningsBar } from './components/CustomTuningsBar';
import { DatasetExportDialog } from './components/DatasetExportDialog';
import { DatasetJobsPanel } from './components/DatasetJobsPanel';
import { PresetSidebar } from './components/PresetSidebar';
import { ProStudioPanel } from './components/ProStudioPanel';
import { ShortcutsModal } from './components/ShortcutsModal';
import { TakeHistoryPanel } from './components/TakeHistoryPanel';
import { VoicePicker } from './components/VoicePicker';
import { WaveformPlayer } from './components/WaveformPlayer';
import {
  cloneCustomTuning,
  ENERGY_LABELS,
  EXPR_LABELS,
  formatSampleScript,
  getActiveProSettingLabels,
  INTIMACY_LABELS,
  PACE_LABELS,
  sanitizeDownloadFilename,
  shouldConfirmDiscard,
  TONE_LABELS,
} from './utils/studioHelpers';

const MAX_IMPORT_JSON_BYTES = 4 * 1024 * 1024;
const STORAGE_KEY_UI_MODE = 'koe-studio:ui-mode';

function loadInitialProMode(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY_UI_MODE) === 'pro';
  } catch {
    return false;
  }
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
    customTunings: [],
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
    customTunings: Array.isArray(preset.customTunings)
      ? preset.customTunings.map(cloneCustomTuning)
      : [],
  };
}

const INITIAL_NEW_DRAFT_JSON = JSON.stringify(createBlankDraft(DEFAULT_TTS_MODELS[0].id));

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function App() {
  const [proMode, setProMode] = useState<boolean>(loadInitialProMode);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [metaExpanded, setMetaExpanded] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [editorMenuOpen, setEditorMenuOpen] = useState(false);
  const [sampleMenuOpen, setSampleMenuOpen] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);

  const [models, setModels] = useState<TtsModelOption[]>(DEFAULT_TTS_MODELS);
  const [hasApiKey, setHasApiKey] = useState<boolean | null>(null);
  const [healthFailed, setHealthFailed] = useState(false);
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
    fingerprint?: VoiceFingerprint | null;
  } | null>(null);
  const [autoPlayKey, setAutoPlayKey] = useState(0);
  const [togglePlaySignal, setTogglePlaySignal] = useState(0);

  const [compareAId, setCompareAId] = useState<string | null>(null);
  const [compareBId, setCompareBId] = useState<string | null>(null);

  const [generating, setGenerating] = useState(false);
  const [auditioningVoice, setAuditioningVoice] = useState<string | null>(null);
  const [deletingVoiceId, setDeletingVoiceId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [updatingAnchor, setUpdatingAnchor] = useState(false);
  const [deletingTakeId, setDeletingTakeId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const scriptRef = useRef<HTMLTextAreaElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const generateAbortRef = useRef<AbortController | null>(null);
  const auditionAbortRef = useRef<AbortController | null>(null);
  const designVoiceAbortRef = useRef<AbortController | null>(null);
  const headerMenuRef = useRef<HTMLDivElement | null>(null);
  const headerMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const editorMenuRef = useRef<HTMLDivElement | null>(null);
  const sampleMenuRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);
  const busyFavoriteIdsRef = useRef(new Set<string>());
  const deletingVoiceIdRef = useRef<string | null>(null);
  const savingRef = useRef(false);
  const generatingRef = useRef(false);
  const auditioningRef = useRef(false);
  const designingVoiceRef = useRef(false);
  const updatingAnchorRef = useRef(false);
  const deletingTakeIdRef = useRef<string | null>(null);
  const deletedPresetIdsRef = useRef(new Set<string>());
  const deletedTakeIdsRef = useRef(new Set<string>());
  const deletedVoiceIdsRef = useRef(new Set<string>());
  const playbackIntentRef = useRef(0);
  const datasetFetchSeqRef = useRef(0);
  const presetMutationQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const localMutationCountRef = useRef(0);
  const activePresetIdRef = useRef<string | null>(activePresetId);
  activePresetIdRef.current = activePresetId;
  const newDraftBaselineJsonRef = useRef(INITIAL_NEW_DRAFT_JSON);
  const draftSessionRef = useRef(0);
  const presetsRef = useRef(presets);
  presetsRef.current = presets;
  const takesRef = useRef(takes);
  takesRef.current = takes;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const tagsInputRef = useRef(tagsInput);
  tagsInputRef.current = tagsInput;
  const compareAIdRef = useRef(compareAId);
  compareAIdRef.current = compareAId;
  const compareBIdRef = useRef(compareBId);
  compareBIdRef.current = compareBId;

  const showToast = useCallback((msg: string) => {
    if (!isMountedRef.current) return;
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      if (isMountedRef.current) setToast(null);
    }, 2600);
  }, []);

  const runPresetMutation = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    localMutationCountRef.current += 1;
    const task = presetMutationQueueRef.current.then(fn, fn);
    presetMutationQueueRef.current = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }, []);

  const setProModePersist = useCallback(
    (next: boolean, notify = false) => {
      setProMode(next);
      try {
        localStorage.setItem(STORAGE_KEY_UI_MODE, next ? 'pro' : 'standard');
      } catch {
        // Ignore storage quota errors
      }
      if (notify) {
        showToast(next ? 'プロモードに切り替えました' : '標準モードに切り替えました');
      }
    },
    [showToast]
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      generateAbortRef.current?.abort();
      auditionAbortRef.current?.abort();
      designVoiceAbortRef.current?.abort();
    };
  }, []);

  // Close popovers on outside click / Escape
  useEffect(() => {
    const hasOpenMenu = headerMenuOpen || editorMenuOpen || sampleMenuOpen;
    if (!hasOpenMenu) return;

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (headerMenuOpen && headerMenuRef.current && !headerMenuRef.current.contains(target)) {
        setHeaderMenuOpen(false);
      }
      if (editorMenuOpen && editorMenuRef.current && !editorMenuRef.current.contains(target)) {
        setEditorMenuOpen(false);
      }
      if (sampleMenuOpen && sampleMenuRef.current && !sampleMenuRef.current.contains(target)) {
        setSampleMenuOpen(false);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setHeaderMenuOpen(false);
        setEditorMenuOpen(false);
        setSampleMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [headerMenuOpen, editorMenuOpen, sampleMenuOpen]);

  // Initial load: fetch each endpoint independently and merge safely so slow
  // endpoints never wipe unsaved draft edits or clobber concurrent user mutations.
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const isActive = () => !cancelled && !controller.signal.aborted && isMountedRef.current;
    const reportStartupError = (label: string, err: unknown) => {
      if (!isActive() || isAbortError(err)) return;
      const msg = err instanceof Error ? `${label}: ${err.message}` : `${label}に失敗しました`;
      setErrorMsg((prev) => prev ?? msg);
    };

    void api
      .getHealth(controller.signal)
      .then((health) => {
        if (!isActive()) return;
        setHealthFailed(false);
        setHasApiKey(health.hasApiKey);
        setHasFfmpeg(Boolean(health.hasFfmpeg));
        if (health.models.length > 0) {
          setModels(health.models);
        }
      })
      .catch((err) => {
        if (!isActive() || isAbortError(err)) return;
        setHealthFailed(true);
        reportStartupError('接続確認', err);
      });

    void api
      .listPresets(controller.signal)
      .then((loadedPresets) => {
        if (!isActive()) return;
        const filtered = loadedPresets.filter((p) => !deletedPresetIdsRef.current.has(p.id));
        setPresets((prev) => {
          if (prev.length === 0) return filtered;
          const byId = new Map(prev.map((p) => [p.id, p]));
          const merged = [...prev];
          for (const p of filtered) {
            if (!byId.has(p.id)) merged.push(p);
          }
          return merged;
        });
        const untouchedBlankDraft =
          activePresetIdRef.current === null &&
          draftSessionRef.current === 0 &&
          tagsInputRef.current === '' &&
          JSON.stringify(draftRef.current) === newDraftBaselineJsonRef.current;
        if (untouchedBlankDraft && filtered.length > 0) {
          setActivePresetId(filtered[0].id);
          setDraft(toDraft(filtered[0]));
          setTagsInput(filtered[0].tags.join(', '));
        }
      })
      .catch((err) => reportStartupError('プリセット読込', err));

    void api
      .listTakes(controller.signal)
      .then((loadedTakes) => {
        if (!isActive()) return;
        const filtered = loadedTakes.filter((t) => !deletedTakeIdsRef.current.has(t.id));
        setTakes((prev) => {
          if (prev.length === 0) return filtered;
          const byId = new Map(prev.map((t) => [t.id, t]));
          const merged = [...prev];
          for (const t of filtered) {
            if (!byId.has(t.id)) merged.push(t);
          }
          return merged.slice(0, 50);
        });
        if (playbackIntentRef.current === 0 && filtered.length > 0) {
          setActiveTake((curr) => curr ?? filtered[0]);
        }
      })
      .catch((err) => reportStartupError('履歴読込', err));

    void api
      .listCustomVoices(controller.signal)
      .then((loadedVoices) => {
        if (!isActive()) return;
        const filtered = loadedVoices.filter((v) => !deletedVoiceIdsRef.current.has(v.id));
        setCustomVoices((prev) => {
          if (prev.length === 0) return filtered;
          const byId = new Map(prev.map((v) => [v.id, v]));
          const merged = [...prev];
          for (const v of filtered) {
            if (!byId.has(v.id)) merged.push(v);
          }
          return merged;
        });
      })
      .catch((err) => reportStartupError('カスタムボイス取得', err));

    void api
      .listDatasetJobs(controller.signal)
      .then((loadedJobs) => {
        if (!isActive()) return;
        setDatasetJobs((prev) => {
          if (prev.length === 0) return loadedJobs;
          const byId = new Map(prev.map((j) => [j.id, j]));
          const merged = [...prev];
          for (const j of loadedJobs) {
            if (!byId.has(j.id)) merged.push(j);
          }
          return merged;
        });
      })
      .catch((err) => reportStartupError('ジョブ一覧取得', err));

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  const hasActiveDatasetJob = useMemo(
    () => datasetJobs.some((j) => j.status === 'running' || j.status === 'queued'),
    [datasetJobs]
  );

  const refreshDatasetJobs = async (signal?: AbortSignal): Promise<boolean> => {
    const seq = ++datasetFetchSeqRef.current;
    try {
      const jobs = await api.listDatasetJobs(signal);
      if (!signal?.aborted && isMountedRef.current && seq === datasetFetchSeqRef.current) {
        setDatasetJobs(jobs);
      }
      return true;
    } catch (err) {
      if (signal === undefined && isMountedRef.current) {
        setErrorMsg(
          err instanceof Error ? err.message : 'データセットジョブ一覧の取得に失敗しました'
        );
      }
      return false;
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
    localMutationCountRef.current += 1;
    try {
      const job = await api.createDatasetJob(req);
      const { utterances: _utterances, ...summary } = job;
      if (!isMountedRef.current) return;
      setDatasetJobs((prev) => [summary, ...prev.filter((j) => j.id !== summary.id)]);
      void refreshDatasetJobs();
      setRightTab('datasets');
      showToast(`データセット生成を開始しました（${job.stats.total}文）`);
    } catch (err) {
      // A timed-out POST may still have created a job on the server; recover the list.
      void refreshDatasetJobs();
      throw err;
    }
  };

  const handlePlayDatasetUtterance = (
    jobId: string,
    jobName: string,
    utteranceId: string,
    text: string,
    updatedAt?: string
  ) => {
    const intent = ++playbackIntentRef.current;
    auditionAbortRef.current?.abort();
    const cacheBust = encodeURIComponent(updatedAt || String(intent));
    setPreviewAudio({
      audioUrl: `/api/datasets/${encodeURIComponent(jobId)}/wav/${encodeURIComponent(utteranceId)}?v=${cacheBust}`,
      title: `${jobName} — ${utteranceId}`,
      subtitle: text,
      fingerprint: null,
    });
    setAutoPlayKey((k) => k + 1);
  };

  const activePreset = useMemo(
    () => presets.find((p) => p.id === activePresetId) || null,
    [presets, activePresetId]
  );

  const currentModelInfo = useMemo(
    () => models.find((m) => m.id === draft.model) || null,
    [models, draft.model]
  );

  const isDirty = useMemo(() => {
    if (!activePreset) {
      // New unsaved preset: compare against the pristine blank session so an
      // untouched draft is not dirty, while real edits (including tags) are.
      if (tagsInput.trim() !== '') return true;
      return JSON.stringify(draft) !== newDraftBaselineJsonRef.current;
    }
    if (tagsInput !== activePreset.tags.join(', ')) return true;
    return JSON.stringify(toDraft(activePreset)) !== JSON.stringify(draft);
  }, [activePreset, draft, tagsInput]);

  // Warn before unloading the page whenever the current draft has unsaved
  // edits, including a brand-new preset that has no saved id yet.
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const activeProLabels = useMemo(
    () =>
      getActiveProSettingLabels({
        mode: draft.mode,
        controls: draft.controls,
        useTemperature: draft.useTemperature,
        useManualStyleOverride: draft.useManualStyleOverride,
        speakers: draft.speakers,
      }),
    [draft.mode, draft.controls, draft.useTemperature, draft.useManualStyleOverride, draft.speakers]
  );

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

  const compareATake = useMemo(
    () => takes.find((t) => t.id === compareAId) || null,
    [takes, compareAId]
  );
  const compareBTake = useMemo(
    () => takes.find((t) => t.id === compareBId) || null,
    [takes, compareBId]
  );
  const activeCompareSlot: 'a' | 'b' | null = previewAudio
    ? null
    : activeTake && activeTake.id === compareAId
      ? 'a'
      : activeTake && activeTake.id === compareBId
        ? 'b'
        : null;

  const updateStability = (patch: Partial<StabilitySettings>) => {
    setDraft((prev) => ({ ...prev, stability: { ...prev.stability, ...patch } }));
  };

  const updateControls = (patch: Partial<VoiceControls>) => {
    setDraft((prev) => ({
      ...prev,
      controls: { ...prev.controls, ...patch },
    }));
  };

  const applyQuickVibe = (vibe: QuickVibeOption) => {
    setDraft((prev) => ({
      ...prev,
      controls: {
        ...prev.controls,
        ...vibe.controls,
        emotions: vibe.controls.emotions ? [...vibe.controls.emotions] : [...prev.controls.emotions],
      },
    }));
    showToast(`「${vibe.label}」の方向性を適用しました`);
  };

  const handleApplyCustomTuning = (tuning: CustomTuningProfile) => {
    setDraft((prev) => ({
      ...prev,
      controls: {
        ...tuning.controls,
        emotions: [...tuning.controls.emotions],
      },
      ...(tuning.temperature !== undefined ? { temperature: tuning.temperature } : {}),
      ...(tuning.useTemperature !== undefined ? { useTemperature: tuning.useTemperature } : {}),
      ...(tuning.useManualStyleOverride !== undefined
        ? { useManualStyleOverride: tuning.useManualStyleOverride }
        : {}),
      ...(tuning.manualStyleOverride !== undefined
        ? { manualStyleOverride: tuning.manualStyleOverride }
        : {}),
    }));
    showToast(`カスタム設定「${tuning.name}」を適用しました`);
  };

  const handleAddCustomTuning = (tuning: CustomTuningProfile) => {
    setDraft((prev) => ({
      ...prev,
      customTunings: [...prev.customTunings, cloneCustomTuning(tuning)],
    }));
    showToast(`カスタム設定「${tuning.name}」を追加しました（「保存」で確定）`);
  };

  const handleUpdateCustomTuning = (tuning: CustomTuningProfile) => {
    setDraft((prev) => ({
      ...prev,
      customTunings: prev.customTunings.map((t) =>
        t.id === tuning.id ? cloneCustomTuning(tuning) : t
      ),
    }));
    showToast(`カスタム設定「${tuning.name}」を上書き更新しました（「保存」で確定）`);
  };

  const handleRenameCustomTuning = (id: string, name: string) => {
    setDraft((prev) => ({
      ...prev,
      customTunings: prev.customTunings.map((t) => (t.id === id ? { ...t, name } : t)),
    }));
    showToast(`カスタム設定名を「${name}」に変更しました（「保存」で確定）`);
  };

  const handleDeleteCustomTuning = (id: string) => {
    const target = draftRef.current.customTunings.find((t) => t.id === id);
    setDraft((prev) => ({
      ...prev,
      customTunings: prev.customTunings.filter((t) => t.id !== id),
    }));
    showToast(
      target
        ? `カスタム設定「${target.name}」を削除しました（「保存」で確定）`
        : 'カスタム設定を削除しました'
    );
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

  const confirmDiscardIfDirty = (targetPresetId?: string | null): boolean => {
    if (shouldConfirmDiscard({ isDirty, activePresetId, targetPresetId })) {
      return window.confirm('未保存の変更があります。破棄して切り替えますか？');
    }
    return true;
  };

  const selectPreset = (preset: VoicePreset, skipConfirm = false) => {
    if (!skipConfirm && !confirmDiscardIfDirty(preset.id)) return;
    draftSessionRef.current += 1;
    setActivePresetId(preset.id);
    setDraft(toDraft(preset));
    setTagsInput(preset.tags.join(', '));
    setErrorMsg(null);
    setEditorMenuOpen(false);
  };

  const handleCreateNew = () => {
    if (!confirmDiscardIfDirty(null)) return;
    const blank = createBlankDraft(models[0]?.id || DEFAULT_TTS_MODELS[0].id);
    newDraftBaselineJsonRef.current = JSON.stringify(blank);
    draftSessionRef.current += 1;
    setActivePresetId(null);
    setDraft(blank);
    setTagsInput('');
    setMetaExpanded(true);
    setErrorMsg(null);
  };

  const parseTags = (raw: string): string[] =>
    raw
      .split(/[,、\s]+/)
      .map((t) => t.replace(/^#/, '').trim())
      .filter(Boolean);

  const handleSave = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setErrorMsg(null);
    const targetPresetId = activePresetId;
    const sessionAtSaveStart = draftSessionRef.current;
    const preSaveDraftJson = JSON.stringify(draft);
    const preSaveTagsInput = tagsInput;
    try {
      await runPresetMutation(async () => {
        const payload = { ...draft, tags: parseTags(tagsInput) };
        if (targetPresetId) {
          const updated = await api.updatePreset(targetPresetId, payload);
          if (!isMountedRef.current) return;
          setPresets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
          if (
            activePresetIdRef.current === targetPresetId &&
            JSON.stringify(draftRef.current) === preSaveDraftJson &&
            tagsInputRef.current === preSaveTagsInput
          ) {
            setDraft(toDraft(updated));
            setTagsInput(updated.tags.join(', '));
          }
          showToast(`「${updated.name}」を保存しました`);
        } else {
          const created = await api.createPreset(payload);
          if (!isMountedRef.current) return;
          setPresets((prev) => [created, ...prev]);
          if (
            activePresetIdRef.current === null &&
            draftSessionRef.current === sessionAtSaveStart
          ) {
            setActivePresetId(created.id);
            if (
              JSON.stringify(draftRef.current) === preSaveDraftJson &&
              tagsInputRef.current === preSaveTagsInput
            ) {
              setDraft(toDraft(created));
              setTagsInput(created.tags.join(', '));
            }
          }
          showToast(`「${created.name}」を作成しました`);
        }
      });
    } catch (err) {
      if (isMountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '保存に失敗しました');
      }
    } finally {
      savingRef.current = false;
      if (isMountedRef.current) setSaving(false);
    }
  };

  const handleSaveAsNew = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setEditorMenuOpen(false);
    setSaving(true);
    setErrorMsg(null);
    const targetPresetId = activePresetId;
    const sessionAtSaveStart = draftSessionRef.current;
    const preSaveDraftJson = JSON.stringify(draft);
    const preSaveTagsInput = tagsInput;
    try {
      await runPresetMutation(async () => {
        const payload = {
          ...draft,
          name: `${draft.name.trim() || 'プリセット'} (コピー)`,
          tags: parseTags(tagsInput),
        };
        const created = await api.createPreset(payload);
        if (!isMountedRef.current) return;
        setPresets((prev) => [created, ...prev]);
        if (
          activePresetIdRef.current === targetPresetId &&
          draftSessionRef.current === sessionAtSaveStart &&
          JSON.stringify(draftRef.current) === preSaveDraftJson &&
          tagsInputRef.current === preSaveTagsInput
        ) {
          setActivePresetId(created.id);
          setDraft(toDraft(created));
          setTagsInput(created.tags.join(', '));
        }
        showToast(`「${created.name}」として別名保存しました`);
      });
    } catch (err) {
      if (isMountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '別名保存に失敗しました');
      }
    } finally {
      savingRef.current = false;
      if (isMountedRef.current) setSaving(false);
    }
  };

  const handleDeletePreset = async () => {
    if (!activePreset || savingRef.current) return;
    setEditorMenuOpen(false);
    if (!window.confirm(`プリセット「${activePreset.name}」を削除しますか？`)) return;
    savingRef.current = true;
    setSaving(true);
    const deletingId = activePreset.id;
    try {
      await runPresetMutation(async () => {
        await api.deletePreset(deletingId);
        deletedPresetIdsRef.current.add(deletingId);
        if (!isMountedRef.current) return;
        const next = presetsRef.current.filter((p) => p.id !== deletingId);
        setPresets((prev) => prev.filter((p) => p.id !== deletingId));
        if (activePresetIdRef.current === deletingId) {
          if (next.length > 0) {
            draftSessionRef.current += 1;
            setActivePresetId(next[0].id);
            setDraft(toDraft(next[0]));
            setTagsInput(next[0].tags.join(', '));
            setErrorMsg(null);
          } else {
            const blank = createBlankDraft(models[0]?.id || DEFAULT_TTS_MODELS[0].id);
            newDraftBaselineJsonRef.current = JSON.stringify(blank);
            draftSessionRef.current += 1;
            setActivePresetId(null);
            setDraft(blank);
            setTagsInput('');
            setErrorMsg(null);
          }
        }
        showToast('プリセットを削除しました');
      });
    } catch (err) {
      if (isMountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '削除に失敗しました');
      }
    } finally {
      savingRef.current = false;
      if (isMountedRef.current) setSaving(false);
    }
  };

  const handleToggleFavorite = async (preset: VoicePreset) => {
    if (busyFavoriteIdsRef.current.has(preset.id)) return;
    busyFavoriteIdsRef.current.add(preset.id);
    try {
      await runPresetMutation(async () => {
        const latest = presetsRef.current.find((p) => p.id === preset.id);
        if (!latest) return;
        const updated = await api.updatePreset(preset.id, { favorite: !latest.favorite });
        if (!isMountedRef.current) return;
        setPresets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        if (activePresetIdRef.current === updated.id) {
          setDraft((prev) => ({ ...prev, favorite: updated.favorite }));
        }
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'お気に入り更新に失敗しました');
    } finally {
      busyFavoriteIdsRef.current.delete(preset.id);
    }
  };

  const handleSetAnchor = async (take: TakeRecord) => {
    const targetPreset = activePreset;
    if (!targetPreset || !take.fingerprint || updatingAnchorRef.current) return;
    const fingerprint = take.fingerprint;
    const sessionAtStart = draftSessionRef.current;
    updatingAnchorRef.current = true;
    setUpdatingAnchor(true);
    try {
      await runPresetMutation(async () => {
        const latest = presetsRef.current.find((p) => p.id === targetPreset.id);
        if (!latest) return;
        const nextStability: StabilitySettings = {
          ...cloneStability(latest.stability),
          anchorFingerprint: fingerprint,
          driftGuard: true,
        };
        const updated = await api.updatePreset(targetPreset.id, { stability: nextStability });
        if (!isMountedRef.current) return;
        setPresets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        if (
          activePresetIdRef.current === targetPreset.id &&
          draftSessionRef.current === sessionAtStart
        ) {
          setDraft((prev) => ({
            ...prev,
            stability: {
              ...prev.stability,
              anchorFingerprint: updated.stability?.anchorFingerprint ?? fingerprint,
              driftGuard: true,
            },
          }));
        }
        showToast('このテイクの声質を基準（アンカー）に固定しました');
      });
    } catch (err) {
      if (isMountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'アンカーの保存に失敗しました');
      }
    } finally {
      updatingAnchorRef.current = false;
      if (isMountedRef.current) setUpdatingAnchor(false);
    }
  };

  const handleClearAnchor = async () => {
    const targetPreset = activePreset;
    if (!targetPreset || updatingAnchorRef.current) return;
    const sessionAtStart = draftSessionRef.current;
    updatingAnchorRef.current = true;
    setUpdatingAnchor(true);
    try {
      await runPresetMutation(async () => {
        const latest = presetsRef.current.find((p) => p.id === targetPreset.id);
        if (!latest) return;
        const nextStability: StabilitySettings = {
          ...cloneStability(latest.stability),
          anchorFingerprint: null,
        };
        const updated = await api.updatePreset(targetPreset.id, { stability: nextStability });
        if (!isMountedRef.current) return;
        setPresets((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        if (
          activePresetIdRef.current === targetPreset.id &&
          draftSessionRef.current === sessionAtStart
        ) {
          setDraft((prev) => ({
            ...prev,
            stability: { ...prev.stability, anchorFingerprint: null },
          }));
        }
        showToast('声紋アンカーを解除しました');
      });
    } catch (err) {
      if (isMountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'アンカーの解除に失敗しました');
      }
    } finally {
      updatingAnchorRef.current = false;
      if (isMountedRef.current) setUpdatingAnchor(false);
    }
  };

  const handleExportPresets = () => {
    setHeaderMenuOpen(false);
    const json = JSON.stringify(presets, null, 2);
    if (new Blob([json]).size > MAX_IMPORT_JSON_BYTES) {
      setErrorMsg('書き出しサイズがインポート上限（4MB）を超えています。不要なプリセットを整理してください。');
      return;
    }
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `koe-studio-presets-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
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
      await runPresetMutation(async () => {
        const merged = await api.importPresets(list, false);
        if (!isMountedRef.current) return;
        setPresets((prev) => {
          const byId = new Map(prev.map((p) => [p.id, p]));
          for (const p of merged) byId.set(p.id, p);
          return [...byId.values()];
        });
        showToast(`${list.length}件のプリセットを読み込みました`);
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'インポートに失敗しました');
    }
  };

  const handleGenerate = async () => {
    if (generatingRef.current) return;
    if (!draft.sampleText.trim()) {
      setErrorMsg('読み上げテキストを入力してください。');
      return;
    }
    generatingRef.current = true;
    generateAbortRef.current?.abort();
    const controller = new AbortController();
    generateAbortRef.current = controller;
    auditionAbortRef.current?.abort();
    const myPlaybackIntent = ++playbackIntentRef.current;
    setGenerating(true);
    setErrorMsg(null);
    setPreviewAudio(null);
    try {
      const res = await api.generateTts(
        {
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
        },
        controller.signal
      );
      if (!isMountedRef.current) return;
      const take = res.take;
      if (take) {
        setTakes((prev) => [take, ...prev.filter((t) => t.id !== take.id)].slice(0, 50));
        if (playbackIntentRef.current === myPlaybackIntent) {
          setPreviewAudio(null);
          setActiveTake(take);
          setAutoPlayKey((k) => k + 1);
        }
        const driftNote = take.stability?.driftWarning ? ' ⚠ 声質のブレを検知' : '';
        showToast(`音声を生成しました (${take.durationSec.toFixed(1)}秒)${driftNote}`);
      } else {
        setErrorMsg('音声生成結果を取得できませんでした。再試行してください。');
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      if (isAbortError(err)) {
        showToast('生成をキャンセルしました');
      } else {
        setErrorMsg(err instanceof Error ? err.message : '音声生成に失敗しました');
      }
    } finally {
      if (generateAbortRef.current === controller) {
        generateAbortRef.current = null;
      }
      generatingRef.current = false;
      if (isMountedRef.current) setGenerating(false);
    }
  };

  const handleCancelGenerate = () => {
    generateAbortRef.current?.abort();
  };

  const handleAuditionVoice = async (voiceName: string, label?: string) => {
    if (auditioningRef.current) return;
    auditioningRef.current = true;
    auditionAbortRef.current?.abort();
    const controller = new AbortController();
    auditionAbortRef.current = controller;
    const myPlaybackIntent = ++playbackIntentRef.current;
    setAuditioningVoice(voiceName);
    setErrorMsg(null);
    const displayLabel = label || voiceName;
    const modelAtRequest = draft.model;
    try {
      const res = await api.generateTts(
        {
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
        },
        controller.signal
      );
      if (
        isMountedRef.current &&
        res.preview &&
        !controller.signal.aborted &&
        playbackIntentRef.current === myPlaybackIntent
      ) {
        setPreviewAudio({
          audioUrl: res.preview.audioUrl,
          title: `ボイス試聴: ${displayLabel}`,
          subtitle: `${modelAtRequest} / ${res.preview.durationSec.toFixed(1)}秒`,
          fingerprint: res.preview.fingerprint ?? null,
        });
        setAutoPlayKey((k) => k + 1);
      }
    } catch (err) {
      if (isMountedRef.current && !isAbortError(err)) {
        setErrorMsg(err instanceof Error ? err.message : '試聴の生成に失敗しました');
      }
    } finally {
      if (auditionAbortRef.current === controller) {
        auditionAbortRef.current = null;
      }
      auditioningRef.current = false;
      if (isMountedRef.current) setAuditioningVoice(null);
    }
  };

  const handleDesignVoice = async (
    displayName: string,
    prompt: string,
    speakerIndex?: number
  ): Promise<boolean> => {
    if (designingVoiceRef.current) return false;
    designingVoiceRef.current = true;
    designVoiceAbortRef.current?.abort();
    const controller = new AbortController();
    designVoiceAbortRef.current = controller;
    setDesigningVoice(true);
    setErrorMsg(null);
    const targetPresetId = activePresetIdRef.current;
    const sessionAtStart = draftSessionRef.current;
    try {
      const res = await api.designVoice(
        {
          displayName,
          prompt,
          model: draft.model.includes('3.8') ? draft.model : 'gemini-3.8-flash-tts',
          languageCode: 'ja-JP',
        },
        controller.signal
      );
      if (!isMountedRef.current) return false;
      setCustomVoices((prev) => [res.voice, ...prev.filter((v) => v.id !== res.voice.id)]);
      if (
        activePresetIdRef.current === targetPresetId &&
        draftSessionRef.current === sessionAtStart
      ) {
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
        playbackIntentRef.current += 1;
        auditionAbortRef.current?.abort();
        setPreviewAudio({
          audioUrl: res.sampleAudioUrl,
          title: `新規カスタムボイス: ${res.voice.displayName}`,
          subtitle: `${res.voice.id} / Voice Design`,
          fingerprint: null,
        });
        setAutoPlayKey((k) => k + 1);
      }
      showToast(`カスタムボイス「${res.voice.displayName}」を作成しました`);
      return true;
    } catch (err) {
      if (isMountedRef.current && !isAbortError(err)) {
        setErrorMsg(err instanceof Error ? err.message : 'カスタムボイスの作成に失敗しました');
      }
      return false;
    } finally {
      if (designVoiceAbortRef.current === controller) {
        designVoiceAbortRef.current = null;
      }
      designingVoiceRef.current = false;
      if (isMountedRef.current) setDesigningVoice(false);
    }
  };

  const handleDeleteCustomVoice = async (voiceId: string) => {
    if (deletingVoiceIdRef.current !== null) return;
    const target = customVoices.find((v) => v.id === voiceId);
    if (!window.confirm(`カスタムボイス「${target?.displayName || voiceId}」を削除しますか？`)) {
      return;
    }
    deletingVoiceIdRef.current = voiceId;
    setDeletingVoiceId(voiceId);
    try {
      await api.deleteCustomVoice(voiceId);
      deletedVoiceIdsRef.current.add(voiceId);
      if (!isMountedRef.current) return;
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
      if (isMountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'カスタムボイスの削除に失敗しました');
      }
    } finally {
      if (deletingVoiceIdRef.current === voiceId) {
        deletingVoiceIdRef.current = null;
        if (isMountedRef.current) setDeletingVoiceId(null);
      }
    }
  };

  const handleDeleteTake = async (id: string) => {
    if (deletingTakeIdRef.current !== null) return;
    deletingTakeIdRef.current = id;
    setDeletingTakeId(id);
    try {
      await api.deleteTake(id);
      deletedTakeIdsRef.current.add(id);
      if (!isMountedRef.current) return;
      const nextFallback = takesRef.current.filter((t) => t.id !== id)[0] || null;
      setTakes((prev) => prev.filter((t) => t.id !== id));
      setActiveTake((curr) => (curr?.id === id ? nextFallback : curr));
      setCompareAId((curr) => (curr === id ? null : curr));
      setCompareBId((curr) => (curr === id ? null : curr));
    } catch (err) {
      if (isMountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '履歴の削除に失敗しました');
      }
    } finally {
      if (deletingTakeIdRef.current === id) {
        deletingTakeIdRef.current = null;
        if (isMountedRef.current) setDeletingTakeId((curr) => (curr === id ? null : curr));
      }
    }
  };

  const handleToggleCompare = (slot: 'a' | 'b', takeId: string) => {
    if (slot === 'a') {
      if (compareAIdRef.current === takeId) {
        setCompareAId(null);
      } else {
        setCompareAId(takeId);
        if (compareBIdRef.current === takeId) {
          setCompareBId(null);
        }
      }
    } else if (compareBIdRef.current === takeId) {
      setCompareBId(null);
    } else {
      setCompareBId(takeId);
      if (compareAIdRef.current === takeId) {
        setCompareAId(null);
      }
    }
  };

  const handleSelectCompareSlot = useCallback(
    (slot: 'a' | 'b') => {
      const target = slot === 'a' ? compareATake : compareBTake;
      if (!target) return;
      playbackIntentRef.current += 1;
      auditionAbortRef.current?.abort();
      setPreviewAudio(null);
      setActiveTake(target);
      setAutoPlayKey((k) => k + 1);
    },
    [compareATake, compareBTake]
  );

  const insertCueAtCursor = (tag: string) => {
    const el = scriptRef.current;
    if (!el) {
      setDraft((prev) => ({ ...prev, sampleText: `${prev.sampleText} ${tag} ` }));
      return;
    }
    const selStart = el.selectionStart;
    const selEnd = el.selectionEnd;
    setDraft((prev) => {
      const len = prev.sampleText.length;
      const start = Math.max(0, Math.min(len, selStart ?? len));
      const end = Math.max(start, Math.min(len, selEnd ?? len));
      const nextText = `${prev.sampleText.slice(0, start)} ${tag} ${prev.sampleText.slice(end)}`;
      return { ...prev, sampleText: nextText };
    });
    window.requestAnimationFrame(() => {
      if (scriptRef.current !== el) return;
      el.focus();
      const base = selStart ?? el.value.length;
      const pos = Math.min(el.value.length, base + tag.length + 2);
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

  const handleApplySampleScript = (template: string) => {
    const text = formatSampleScript(
      template,
      draft.speakers[0]?.label,
      draft.speakers[1]?.label
    );
    setDraft((prev) => ({ ...prev, sampleText: text }));
    setSampleMenuOpen(false);
    showToast('サンプル台本を入力しました');
  };

  // Global keyboard shortcuts
  const shortcutState = {
    handleGenerate,
    handleSave,
    handleSelectCompareSlot,
    proMode,
    setProModePersist,
    hasCompareA: Boolean(compareATake),
    hasCompareB: Boolean(compareBTake),
    showModal: showDatasetDialog || showShortcuts,
  };
  const shortcutStateRef = useRef(shortcutState);
  shortcutStateRef.current = shortcutState;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const state = shortcutStateRef.current;
      const isMod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (isMod && key === 's' && !state.showModal) {
        e.preventDefault();
        void state.handleSave();
        return;
      }

      if (isMod && e.key === 'Enter' && !state.showModal) {
        e.preventDefault();
        void state.handleGenerate();
        return;
      }

      if (e.altKey && !isMod && e.code === 'KeyP' && !state.showModal) {
        e.preventDefault();
        state.setProModePersist(!state.proMode, true);
        return;
      }

      if (e.altKey && !isMod && e.code === 'KeyA' && !state.showModal && state.hasCompareA) {
        e.preventDefault();
        state.handleSelectCompareSlot('a');
        return;
      }

      if (e.altKey && !isMod && e.code === 'KeyB' && !state.showModal && state.hasCompareB) {
        e.preventDefault();
        state.handleSelectCompareSlot('b');
        return;
      }

      if (e.key === ' ' && !isMod && !e.altKey && !e.shiftKey && !state.showModal) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        const isEditable =
          tag === 'input' ||
          tag === 'textarea' ||
          tag === 'select' ||
          tag === 'button' ||
          tag === 'a' ||
          Boolean(target?.isContentEditable) ||
          Boolean(target?.closest('[role="button"], [role="tab"], [role="menuitem"]'));
        if (!isEditable) {
          e.preventDefault();
          setTogglePlaySignal((s) => s + 1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const currentPlayer = previewAudio
    ? {
        audioUrl: previewAudio.audioUrl,
        title: previewAudio.title,
        subtitle: previewAudio.subtitle,
        downloadName: 'voice-preview.wav',
        fingerprint: previewAudio.fingerprint ?? null,
      }
    : activeTake
      ? {
          audioUrl: activeTake.audioUrl,
          title: activeTake.presetName,
          subtitle: proMode
            ? `${activeTake.voiceSummary} / ${activeTake.model}${typeof activeTake.temperature === 'number' && Number.isFinite(activeTake.temperature) ? ` / T=${activeTake.temperature.toFixed(2)}` : ''}`
            : `${activeTake.voiceSummary} · ${activeTake.durationSec.toFixed(1)}s`,
          downloadName: `${sanitizeDownloadFilename(activeTake.presetName, 'take')}-${activeTake.id}.wav`,
          fingerprint: activeTake.fingerprint ?? null,
        }
      : {
          audioUrl: null,
          title: '再生待機中',
          subtitle: '「音声を生成」を押すと波形が表示されます',
          downloadName: 'gemini-tts.wav',
          fingerprint: null,
        };

  const analyzerCompareTake =
    activeCompareSlot === 'a'
      ? compareBTake
      : activeCompareSlot === 'b'
        ? compareATake
        : compareBTake && compareBTake.id !== activeTake?.id
          ? compareBTake
          : null;
  const analyzerCompareLabel =
    analyzerCompareTake && compareATake?.id === analyzerCompareTake.id
      ? '比較 A'
      : analyzerCompareTake && compareBTake?.id === analyzerCompareTake.id
        ? '比較 B'
        : null;

  const availableSamples = useMemo(
    () => SAMPLE_SCRIPTS.filter((s) => s.mode === draft.mode),
    [draft.mode]
  );

  const metaSummaryText = useMemo(() => {
    const parts: string[] = [];
    if (draft.description.trim()) parts.push(draft.description.trim());
    if (draft.tags.length > 0) parts.push(draft.tags.map((t) => `#${t}`).join(' '));
    return parts.join(' — ');
  }, [draft.description, draft.tags]);

  return (
    <div className={`studio-shell ${proMode ? 'is-pro' : ''}`}>
      <header className="studio-header">
        <div className="brand">
          {sidebarCollapsed && (
            <button
              type="button"
              className="btn btn-ghost btn-icon sidebar-expand-btn"
              onClick={() => setSidebarCollapsed(false)}
              title="プリセット一覧を開く"
              aria-label="プリセット一覧を開く"
            >
              <PanelLeftOpen size={15} />
            </button>
          )}
          <div className="brand-mark">
            <AudioWaveform size={16} />
          </div>
          <div className="brand-copy">
            <h1 className="brand-title">声研究 Studio</h1>
          </div>
        </div>

        <div className="header-controls">
          <div className="mode-switch" role="group" aria-label="表示モード切替">
            <button
              type="button"
              className={!proMode ? 'active' : ''}
              aria-pressed={!proMode}
              onClick={() => setProModePersist(false, true)}
              title="基本操作だけのシンプルな画面 (Alt+P)"
            >
              標準
            </button>
            <button
              type="button"
              className={proMode ? 'active pro' : ''}
              aria-pressed={proMode}
              onClick={() => setProModePersist(true, true)}
              title="詳細パラメータ・API・声紋分析を表示 (Alt+P)"
            >
              プロ
            </button>
          </div>

          {proMode ? (
            <div className="model-select-wrap">
              <span className="model-select-label">モデル</span>
              <select
                className="model-select"
                aria-label="TTSモデル"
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
          ) : (
            <button
              type="button"
              className="model-chip"
              onClick={() => setProModePersist(true, true)}
              title="クリックしてプロモードでモデルを変更"
            >
              {currentModelInfo?.displayName || draft.model}
            </button>
          )}

          <span
            className={`status-pill ${healthFailed ? 'err' : hasApiKey === null ? '' : hasApiKey ? 'ok' : 'err'}`}
            title={
              healthFailed
                ? 'サーバーに接続できません。APIサーバーの起動を確認し、再読み込みしてください。'
                : hasApiKey === null
                  ? 'APIキー接続確認中'
                  : hasApiKey
                    ? 'APIキー接続済'
                    : 'APIキー未設定'
            }
          >
            <span className="status-dot" />
            <span className="status-text">
              {healthFailed
                ? '接続失敗'
                : hasApiKey === null
                  ? '確認中'
                  : hasApiKey
                    ? '接続済'
                    : '未設定'}
            </span>
          </span>

          <div className="menu-anchor" ref={headerMenuRef}>
            <button
              ref={headerMenuBtnRef}
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => setHeaderMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={headerMenuOpen}
              aria-label="その他メニュー"
              title="書き出し・読み込み・ショートカット"
            >
              <MoreHorizontal size={16} />
            </button>
            {headerMenuOpen && (
              <div className="popover-menu right" role="menu">
                <button
                  type="button"
                  className="popover-item"
                  role="menuitem"
                  onClick={handleExportPresets}
                >
                  <Download size={14} />
                  プリセットを書き出し (JSON)
                </button>
                <button
                  type="button"
                  className="popover-item"
                  role="menuitem"
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    importInputRef.current?.click();
                  }}
                >
                  <Upload size={14} />
                  プリセットを読み込み (JSON)
                </button>
                <div className="popover-sep" />
                <button
                  type="button"
                  className="popover-item"
                  role="menuitem"
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    setShowShortcuts(true);
                  }}
                >
                  <Keyboard size={14} />
                  キーボードショートカット
                </button>
              </div>
            )}
          </div>

          <input
            ref={importInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={handleImportFile}
          />
        </div>
      </header>

      <main className={`workbench ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
        {/* Left Pane: Preset Shelf */}
        {!sidebarCollapsed && (
          <PresetSidebar
            presets={presets}
            activePresetId={activePresetId}
            proMode={proMode}
            onSelect={(p) => selectPreset(p)}
            onCreateNew={handleCreateNew}
            onToggleFavorite={handleToggleFavorite}
            onCollapse={() => setSidebarCollapsed(true)}
          />
        )}

        {/* Center Pane: Voice Parameter Console */}
        <section className="pane editor-pane">
          <div className="editor-bar">
            <div className="preset-name-wrap">
              <input
                type="text"
                className="preset-name-input"
                value={draft.name}
                onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                placeholder="プリセット名を入力"
                aria-label="プリセット名"
              />
              {isDirty && (
                <span className="dirty-dot" title="未保存の変更があります" aria-label="未保存" />
              )}
            </div>

            <div className="editor-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleSave}
                disabled={saving}
                title="保存 (Ctrl+S)"
              >
                <Save size={13} />
                {activePresetId ? '保存' : '新規保存'}
              </button>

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
                      : '学習用データセットを生成・出力'
                }
              >
                <Package size={13} />
                データセット
              </button>

              <div className="menu-anchor" ref={editorMenuRef}>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon touch-icon-button"
                  onClick={() => setEditorMenuOpen((v) => !v)}
                  aria-haspopup="menu"
                  aria-expanded={editorMenuOpen}
                  aria-label="プリセット操作メニュー"
                  title="別名保存・元に戻す・削除"
                >
                  <MoreHorizontal size={15} />
                </button>
                {editorMenuOpen && (
                  <div className="popover-menu right" role="menu">
                    <button
                      type="button"
                      className="popover-item"
                      role="menuitem"
                      disabled={saving}
                      onClick={handleSaveAsNew}
                    >
                      <Copy size={14} />
                      別名保存（コピー）
                    </button>
                    {activePreset && isDirty && (
                      <button
                        type="button"
                        className="popover-item"
                        role="menuitem"
                        onClick={() => selectPreset(activePreset, true)}
                      >
                        <RotateCcw size={14} />
                        保存済みの状態に戻す
                      </button>
                    )}
                    {activePreset && (
                      <>
                        <div className="popover-sep" />
                        <button
                          type="button"
                          className="popover-item danger"
                          role="menuitem"
                          disabled={saving}
                          onClick={handleDeletePreset}
                        >
                          <Trash2 size={14} />
                          このプリセットを削除
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="pane-scroll console-scroll">
            {/* Collapsible Metadata Strip */}
            <div className="meta-strip">
              <button
                type="button"
                className="meta-toggle"
                onClick={() => setMetaExpanded((v) => !v)}
                aria-expanded={metaExpanded}
              >
                {metaExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span className="meta-toggle-label">メモ・タグ</span>
                {!metaExpanded && (
                  <span className="meta-toggle-summary">
                    {metaSummaryText || '用途や検索用タグを追加'}
                  </span>
                )}
              </button>

              {metaExpanded && (
                <div className="field-grid-2 meta-fields">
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
              )}
            </div>

            {/* Section: Base Voice */}
            <div className="console-section">
              <div className="section-head">
                <h3 className="section-title">ベースボイス</h3>
                <div className="segmented" role="group" aria-label="話者モード">
                  <button
                    type="button"
                    className={draft.mode === 'single' ? 'active' : ''}
                    aria-pressed={draft.mode === 'single'}
                    onClick={() => handleModeChange('single')}
                  >
                    1話者
                  </button>
                  <button
                    type="button"
                    className={draft.mode === 'multi' ? 'active' : ''}
                    aria-pressed={draft.mode === 'multi'}
                    onClick={() => handleModeChange('multi')}
                  >
                    2話者対談
                  </button>
                </div>
              </div>

              {draft.mode === 'single' ? (
                <VoicePicker
                  key={activePresetId ?? 'new'}
                  selectedVoice={draft.voiceName}
                  customVoices={customVoices}
                  onSelectVoice={(voiceName) => setDraft((prev) => ({ ...prev, voiceName }))}
                  onAuditionVoice={handleAuditionVoice}
                  onDesignVoice={(name, prompt) => handleDesignVoice(name, prompt)}
                  onDeleteCustomVoice={handleDeleteCustomVoice}
                  auditioningVoice={auditioningVoice}
                  deletingVoiceId={deletingVoiceId}
                  designingVoice={designingVoice}
                />
              ) : (
                <div className="speaker-stack">
                  {draft.speakers.slice(0, 2).map((speaker, idx) => (
                    <div key={speaker.id} className="speaker-box">
                      <div className={proMode ? 'field-grid-2' : ''}>
                        <div>
                          <label className="field-label" htmlFor={`speaker-label-${idx}`}>
                            話者{idx + 1} の名前（台本と一致）
                          </label>
                          <input
                            id={`speaker-label-${idx}`}
                            type="text"
                            className="text-input"
                            maxLength={MAX_SPEAKER_LABEL_LENGTH}
                            value={speaker.label}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                speakers: prev.speakers.map((s, i) =>
                                  i === idx
                                    ? { ...s, label: e.target.value.replace(/[:：]/g, '') }
                                    : s
                                ),
                              }))
                            }
                          />
                        </div>
                        {proMode && (
                          <div>
                            <label className="field-label" htmlFor={`speaker-note-${idx}`}>
                              演出メモ <span className="pro-inline-mark">PRO</span>
                            </label>
                            <input
                              id={`speaker-note-${idx}`}
                              type="text"
                              className="text-input"
                              placeholder="例: 明るく軽快に"
                              value={speaker.styleNote}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  speakers: prev.speakers.map((s, i) =>
                                    i === idx ? { ...s, styleNote: e.target.value } : s
                                  ),
                                }))
                              }
                            />
                          </div>
                        )}
                      </div>
                      <VoicePicker
                        key={`${activePresetId ?? 'new'}-${speaker.id}`}
                        compactLabel={`話者${idx + 1}`}
                        selectedVoice={speaker.voiceName}
                        customVoices={customVoices}
                        onSelectVoice={(voiceName) =>
                          setDraft((prev) => ({
                            ...prev,
                            speakers: prev.speakers.map((s, i) =>
                              i === idx ? { ...s, voiceName } : s
                            ),
                          }))
                        }
                        onAuditionVoice={handleAuditionVoice}
                        onDesignVoice={(name, prompt) => handleDesignVoice(name, prompt, idx)}
                        onDeleteCustomVoice={handleDeleteCustomVoice}
                        auditioningVoice={auditioningVoice}
                        deletingVoiceId={deletingVoiceId}
                        designingVoice={designingVoice}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Section: Voice Tuning */}
            <div className="console-section">
              <div className="section-head">
                <h3 className="section-title">声のチューニング</h3>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() =>
                    updateControls({
                      pace: 0,
                      pitchTone: 0,
                      energy: 0,
                      ...(proMode ? { expressiveness: 0, intimacy: 0 } : {}),
                    })
                  }
                >
                  標準に戻す
                </button>
              </div>

              <CustomTuningsBar
                key={activePresetId ?? 'new'}
                tunings={draft.customTunings}
                draftSnapshot={{
                  controls: draft.controls,
                  temperature: draft.temperature,
                  useTemperature: draft.useTemperature,
                  useManualStyleOverride: draft.useManualStyleOverride,
                  manualStyleOverride: draft.manualStyleOverride,
                }}
                proMode={proMode}
                onApplyTuning={handleApplyCustomTuning}
                onAddTuning={handleAddCustomTuning}
                onUpdateTuning={handleUpdateCustomTuning}
                onRenameTuning={handleRenameCustomTuning}
                onDeleteTuning={handleDeleteCustomTuning}
              />

              <div className="vibe-section-label">共通テンプレート</div>
              <div className="vibe-row" aria-label="クイック雰囲気プリセット">
                {QUICK_VIBES.map((vibe) => (
                  <button
                    key={vibe.id}
                    type="button"
                    className="vibe-chip"
                    onClick={() => applyQuickVibe(vibe)}
                    title={vibe.description}
                  >
                    {vibe.label}
                  </button>
                ))}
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
                      className="studio-range has-center"
                      aria-label="話すテンポ"
                      aria-valuetext={PACE_LABELS[clampSlider(draft.controls.pace, -2, 2) + 2]}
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
                      className="studio-range has-center"
                      aria-label="声のトーン・明るさ"
                      aria-valuetext={TONE_LABELS[clampSlider(draft.controls.pitchTone, -2, 2) + 2]}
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
                      className="studio-range has-center"
                      aria-label="声の張り・エネルギー"
                      aria-valuetext={ENERGY_LABELS[clampSlider(draft.controls.energy, -2, 2) + 2]}
                      min={-2}
                      max={2}
                      step={1}
                      value={draft.controls.energy}
                      onChange={(e) => updateControls({ energy: Number(e.target.value) })}
                    />
                    <span className="fader-end right">熱量高め</span>
                  </div>
                </div>

                {proMode && (
                  <>
                    <div className="fader-row is-pro-field">
                      <div className="fader-top">
                        <span className="fader-label">
                          抑揚・感情の振れ幅 <span className="pro-inline-mark">PRO</span>
                        </span>
                        <span className="fader-readout">
                          {EXPR_LABELS[clampSlider(draft.controls.expressiveness, -2, 2) + 2]}
                        </span>
                      </div>
                      <div className="fader-track-wrap">
                        <span className="fader-end">淡々</span>
                        <input
                          type="range"
                          className="studio-range has-center"
                          aria-label="抑揚・感情の振れ幅"
                          aria-valuetext={EXPR_LABELS[clampSlider(draft.controls.expressiveness, -2, 2) + 2]}
                          min={-2}
                          max={2}
                          step={1}
                          value={draft.controls.expressiveness}
                          onChange={(e) =>
                            updateControls({ expressiveness: Number(e.target.value) })
                          }
                        />
                        <span className="fader-end right">ドラマチック</span>
                      </div>
                    </div>

                    <div className="fader-row is-pro-field">
                      <div className="fader-top">
                        <span className="fader-label">
                          マイク距離感・空気感 <span className="pro-inline-mark">PRO</span>
                        </span>
                        <span className="fader-readout">
                          {INTIMACY_LABELS[clampSlider(draft.controls.intimacy, -1, 1) + 1]}
                        </span>
                      </div>
                      <div className="fader-track-wrap">
                        <span className="fader-end">親密・近接</span>
                        <input
                          type="range"
                          className="studio-range has-center"
                          aria-label="マイク距離感・空気感"
                          aria-valuetext={INTIMACY_LABELS[clampSlider(draft.controls.intimacy, -1, 1) + 1]}
                          min={-1}
                          max={1}
                          step={1}
                          value={draft.controls.intimacy}
                          onChange={(e) => updateControls({ intimacy: Number(e.target.value) })}
                        />
                        <span className="fader-end right">会場・広がり</span>
                      </div>
                    </div>
                  </>
                )}
              </div>

              {!proMode && activeProLabels.length > 0 && (
                <button
                  type="button"
                  className="pro-notice-link"
                  onClick={() => setProModePersist(true, true)}
                >
                  プロ詳細設定が適用中: {activeProLabels.join('・')} — 編集するにはプロモードへ
                </button>
              )}
            </div>

            {/* Section: Emotion & Style */}
            <div className="console-section">
              <div className="section-head">
                <h3 className="section-title">感情・スタイル</h3>
                <span className="section-hint">複数選択可</span>
              </div>

              <div className="category-chips">
                {EMOTION_OPTIONS.map((opt) => {
                  const selected = draft.controls.emotions.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`chip ${selected ? 'selected' : ''}`}
                      aria-pressed={selected}
                      onClick={() => toggleEmotion(opt.id)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <div className={proMode ? 'field-grid-2' : 'field-grid-role'}>
                <div>
                  <label className="field-label" htmlFor="role-select">
                    話し方の役割（ロール）
                  </label>
                  <select
                    id="role-select"
                    className="text-input"
                    value={draft.controls.role}
                    onChange={(e) => updateControls({ role: e.target.value })}
                  >
                    {ROLE_OPTIONS.map((opt) => (
                      <option key={opt.id || 'none'} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                {proMode && (
                  <div>
                    <label className="field-label" htmlFor="accent-input">
                      アクセント・話し方の癖 <span className="pro-inline-mark">PRO</span>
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
                )}

                <div className={proMode ? 'span-full' : ''}>
                  <label className="field-label" htmlFor="custom-style-input">
                    演出ディレクション（自由記述）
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

            {/* Section: Standard Stability Strip OR Pro Studio Console */}
            <div className="console-section console-section-last">
              {!proMode ? (
                <div className="simple-stability-strip">
                  <div className="simple-stability-main">
                    <label className="toggle-switch">
                      <input
                        type="checkbox"
                        checked={draft.stability.enabled}
                        onChange={(e) => updateStability({ enabled: e.target.checked })}
                      />
                      <span className="toggle-track" aria-hidden="true" />
                      <span className="toggle-text strong">声質を安定化</span>
                    </label>
                    <span className="section-hint">
                      {draft.stability.enabled
                        ? draft.stability.anchorFingerprint
                          ? 'アンカー固定済みで同じ声質を再現します'
                          : 'シード固定・音量統一・候補選抜がオンです'
                        : 'オフ（より自由な表現になります）'}
                    </span>
                    {draft.stability.enabled && draft.stability.anchorFingerprint && (
                      <span className="badge badge-accent">
                        <ShieldCheck size={11} /> 基準固定
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setProModePersist(true, true)}
                  >
                    プロモードで詳細調整
                  </button>
                </div>
              ) : (
                <ProStudioPanel
                  temperature={draft.temperature}
                  useTemperature={draft.useTemperature}
                  stability={draft.stability}
                  stabilityPreview={stabilityPreview}
                  useManualStyleOverride={draft.useManualStyleOverride}
                  manualStyleOverride={draft.manualStyleOverride}
                  compiledStyle={compiledStyle}
                  compiledPayloadPreview={compiledPayloadPreview}
                  activeTake={activeTake}
                  previewFingerprint={previewAudio?.fingerprint ?? null}
                  compareFingerprint={analyzerCompareTake?.fingerprint ?? null}
                  compareLabel={analyzerCompareLabel}
                  canPinAnchor={Boolean(activePreset && activeTake?.presetId === activePreset.id)}
                  updatingAnchor={updatingAnchor}
                  onChangeTemperature={(temperature) =>
                    setDraft((prev) => ({ ...prev, temperature }))
                  }
                  onChangeUseTemperature={(useTemperature) =>
                    setDraft((prev) => ({ ...prev, useTemperature }))
                  }
                  onUpdateStability={updateStability}
                  onChangeManualOverride={(enabled, value) =>
                    setDraft((prev) => ({
                      ...prev,
                      useManualStyleOverride: enabled,
                      manualStyleOverride: value !== undefined ? value : prev.manualStyleOverride,
                    }))
                  }
                  onPinAnchor={(take) => void handleSetAnchor(take)}
                  onClearAnchor={() => void handleClearAnchor()}
                  onToast={showToast}
                />
              )}
            </div>
          </div>
        </section>

        {/* Right Pane: Script, Generate, Waveform & History */}
        <section className="pane studio-pane">
          <div className="pane-scroll studio-scroll">
            <div className="studio-script-area">
              <div className="section-head" style={{ marginBottom: 8 }}>
                <div className="script-head-left">
                  <label className="section-title" htmlFor="script-textarea">
                    読み上げテキスト
                  </label>
                  <span className="char-count mono">{draft.sampleText.length}文字</span>
                </div>

                <div className="menu-anchor" ref={sampleMenuRef}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setSampleMenuOpen((v) => !v)}
                    aria-haspopup="menu"
                    aria-expanded={sampleMenuOpen}
                  >
                    サンプル文
                    <ChevronDown size={12} />
                  </button>
                  {sampleMenuOpen && (
                    <div className="popover-menu right" role="menu">
                      {availableSamples.map((sample) => (
                        <button
                          key={sample.id}
                          type="button"
                          className="popover-item"
                          role="menuitem"
                          onClick={() => handleApplySampleScript(sample.text)}
                        >
                          {sample.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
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
                  onClick={() => void handleGenerate()}
                  disabled={generating || !draft.sampleText.trim()}
                >
                  {generating ? (
                    <>
                      <Loader2 size={15} className="spin" />
                      生成中...
                    </>
                  ) : (
                    <>
                      <Sparkles size={15} />
                      音声を生成 (Ctrl+Enter)
                    </>
                  )}
                </button>
                {generating && (
                  <button
                    type="button"
                    className="btn btn-danger cancel-btn"
                    onClick={handleCancelGenerate}
                    title="進行中の生成を中断"
                  >
                    <Square size={13} />
                    キャンセル
                  </button>
                )}
              </div>

              {errorMsg && (
                <div className="error-banner" role="alert">
                  {errorMsg}
                </div>
              )}
            </div>

            <div className="studio-player-wrap">
              <WaveformPlayer
                audioUrl={currentPlayer.audioUrl}
                title={currentPlayer.title}
                subtitle={currentPlayer.subtitle}
                downloadName={currentPlayer.downloadName}
                autoPlayKey={autoPlayKey}
                proMode={proMode}
                fingerprint={currentPlayer.fingerprint}
                togglePlaySignal={togglePlaySignal}
                comparePair={
                  compareATake || compareBTake
                    ? {
                        a: compareATake,
                        b: compareBTake,
                        activeSlot: activeCompareSlot,
                        onSelectSlot: handleSelectCompareSlot,
                        onClear: () => {
                          setCompareAId(null);
                          setCompareBId(null);
                        },
                      }
                    : null
                }
              />
            </div>

            <div className="studio-output-area">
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
                  {rightTab === 'takes' ? 'クリックで再生 / A・Bで比較' : '中断・再開・ZIP出力'}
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
              ) : (
                <TakeHistoryPanel
                  takes={takes}
                  activeTakeId={activeTake?.id ?? null}
                  hasPreviewAudio={Boolean(previewAudio)}
                  activePresetId={activePresetId}
                  proMode={proMode}
                  compareAId={compareAId}
                  compareBId={compareBId}
                  updatingAnchor={updatingAnchor}
                  deletingTakeId={deletingTakeId}
                  onPlayTake={(take) => {
                    playbackIntentRef.current += 1;
                    auditionAbortRef.current?.abort();
                    setPreviewAudio(null);
                    setActiveTake(take);
                    setAutoPlayKey((k) => k + 1);
                  }}
                  onToggleCompare={handleToggleCompare}
                  onRestoreScript={(script) => {
                    setDraft((prev) => ({ ...prev, sampleText: script }));
                    showToast('台本を入力欄に復元しました');
                  }}
                  onSetAnchor={(take) => void handleSetAnchor(take)}
                  onDeleteTake={(id) => void handleDeleteTake(id)}
                />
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
          proMode={proMode}
          onClose={() => setShowDatasetDialog(false)}
          onSubmit={handleCreateDatasetJob}
        />
      )}

      {showShortcuts && (
        <ShortcutsModal
          onClose={() => setShowShortcuts(false)}
          returnFocusTo={headerMenuBtnRef}
        />
      )}

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}
