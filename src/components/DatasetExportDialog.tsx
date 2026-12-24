import { AlertTriangle, ChevronDown, ChevronUp, FileUp, Loader2, Package, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CORPUS_PRESET_OPTIONS,
  isValidCorpusPresetId,
  resolveCorpusEntries,
} from '../../shared/corpus/ita';
import {
  DATASET_FORMAT_CATALOG,
  DEFAULT_DATASET_FORMATS,
  isValidDatasetFormatId,
  sanitizeSpeakerSlug,
} from '../../shared/datasetFormats';
import { MAX_STABILITY_CANDIDATES } from '../../shared/stability';
import type {
  CorpusPresetId,
  CreateDatasetJobRequest,
  CustomVoiceInfo,
  DatasetFormatId,
  VoicePreset,
} from '../../shared/types';
import { estimateDatasetGeneration } from '../utils/studioHelpers';
import { useModalFocusTrap } from './modalFocus';

const STORAGE_KEY_FORMATS = 'koe-studio:dataset-formats';
const MAX_CUSTOM_TXT_BYTES = 2 * 1024 * 1024;

function loadSavedFormats(): DatasetFormatId[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_FORMATS);
    if (!raw) return [...DEFAULT_DATASET_FORMATS];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_DATASET_FORMATS];
    const valid = parsed.filter(
      (f): f is DatasetFormatId => typeof f === 'string' && isValidDatasetFormatId(f)
    );
    return valid.length > 0 ? valid : [...DEFAULT_DATASET_FORMATS];
  } catch {
    return [...DEFAULT_DATASET_FORMATS];
  }
}

interface DatasetExportDialogProps {
  preset: VoicePreset;
  customVoices: CustomVoiceInfo[];
  hasFfmpeg: boolean;
  proMode?: boolean;
  onClose: () => void;
  onSubmit: (req: CreateDatasetJobRequest) => Promise<void>;
}

export function DatasetExportDialog({
  preset,
  customVoices,
  hasFfmpeg,
  proMode = false,
  onClose,
  onSubmit,
}: DatasetExportDialogProps) {
  const [selectedFormats, setSelectedFormats] = useState<DatasetFormatId[]>(() => {
    const saved = loadSavedFormats();
    if (hasFfmpeg) return saved;
    const filtered = saved.filter((f) => f !== 'piper' && f !== 'coeiroink');
    return filtered.length > 0 ? filtered : ['sbv2', 'gpt-sovits'];
  });
  const [corpusPreset, setCorpusPreset] = useState<CorpusPresetId>('ita-all-424');
  const [customText, setCustomText] = useState('');
  const [appendCustom, setAppendCustom] = useState(false);
  const [speakerSlug, setSpeakerSlug] = useState(() =>
    sanitizeSpeakerSlug(preset.name, preset.voiceName)
  );
  const [showAdvanced, setShowAdvanced] = useState(proMode);
  const [useTempOverride, setUseTempOverride] = useState(false);
  const [temperatureOverride, setTemperatureOverride] = useState(0.35);
  const [concurrency, setConcurrency] = useState(1);
  const [minIntervalMs, setMinIntervalMs] = useState(1500);
  const [stabilityCandidates, setStabilityCandidates] = useState(1);
  const [sbv2SampleRate, setSbv2SampleRate] = useState<24000 | 44100>(24000);
  const [rvcSampleRate, setRvcSampleRate] = useState<24000 | 40000 | 48000>(24000);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const submittingRef = useRef(false);
  const txtLoadSeqRef = useRef(0);
  const isMountedRef = useRef(true);
  const backdropMouseDownRef = useRef(false);
  const containerRef = useModalFocusTrap<HTMLDivElement>();

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, submitting]);

  const effectiveEntries = useMemo(
    () =>
      resolveCorpusEntries(
        corpusPreset,
        customText,
        corpusPreset !== 'custom' && appendCustom
      ),
    [corpusPreset, customText, appendCustom]
  );

  const customVoiceWarning = (() => {
    if (!preset.voiceName.startsWith('voice_')) return null;
    const match = customVoices.find((v) => v.id === preset.voiceName);
    if (!match?.expireTime) return null;
    const expireMs = Date.parse(match.expireTime);
    if (Number.isNaN(expireMs)) return null;
    const diffMs = expireMs - Date.now();
    if (diffMs <= 0) {
      return `カスタムボイス「${match.displayName}」の有効期限（${match.expireTime}）が切れています。生成に失敗する可能性があります。`;
    }
    if (diffMs <= 24 * 60 * 60 * 1000) {
      return `カスタムボイス「${match.displayName}」の有効期限まで24時間未満です（${match.expireTime}）。`;
    }
    return null;
  })();

  const toggleFormat = (id: DatasetFormatId) => {
    setSelectedFormats((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const customTextRef = useRef(customText);
  customTextRef.current = customText;
  const corpusPresetRef = useRef(corpusPreset);
  corpusPresetRef.current = corpusPreset;

  const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).length;

  const handleLoadTxt = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_CUSTOM_TXT_BYTES) {
      setError('テキストファイルが大きすぎます（上限 2MB）。');
      return;
    }
    const seq = ++txtLoadSeqRef.current;
    try {
      const text = await file.text();
      if (!isMountedRef.current || seq !== txtLoadSeqRef.current) return;
      const trimmedText = text.replace(/^\uFEFF/, '').trim();
      if (!trimmedText) {
        setError('テキストファイルが空です。');
        return;
      }
      const currentText = customTextRef.current;
      const nextText = currentText.trim() ? `${currentText.trim()}\n${trimmedText}` : trimmedText;
      if (utf8ByteLength(nextText) > MAX_CUSTOM_TXT_BYTES) {
        setError('独自台本の合計サイズが上限（2MB）を超えました。');
        return;
      }
      setCustomText(nextText);
      if (corpusPresetRef.current !== 'custom') {
        setAppendCustom(true);
      }
      setError(null);
    } catch {
      if (isMountedRef.current && seq === txtLoadSeqRef.current) {
        setError('テキストファイルの読み込みに失敗しました。');
      }
    }
  };

  const estimate = useMemo(
    () =>
      estimateDatasetGeneration({
        count: effectiveEntries.length,
        preset,
        useTempOverride,
        temperatureOverride,
        stabilityCandidates,
        concurrency,
        minIntervalMs,
      }),
    [
      effectiveEntries.length,
      preset,
      useTempOverride,
      temperatureOverride,
      stabilityCandidates,
      concurrency,
      minIntervalMs,
    ]
  );

  const normalizedSlug = sanitizeSpeakerSlug(speakerSlug, preset.voiceName);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    if (selectedFormats.length === 0) {
      submittingRef.current = false;
      setError('出力ツールを1つ以上選択してください。');
      return;
    }
    if (effectiveEntries.length === 0) {
      submittingRef.current = false;
      setError('読み上げる台本が0件です。');
      return;
    }
    if (
      (corpusPreset === 'custom' || appendCustom) &&
      utf8ByteLength(customText) > MAX_CUSTOM_TXT_BYTES
    ) {
      submittingRef.current = false;
      setError('独自台本の合計サイズが上限（2MB）を超えました。');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      try {
        const persisted = hasFfmpeg
          ? selectedFormats
          : [
              ...selectedFormats,
              ...loadSavedFormats().filter((f) => f === 'piper' || f === 'coeiroink'),
            ];
        localStorage.setItem(STORAGE_KEY_FORMATS, JSON.stringify([...new Set(persisted)]));
      } catch {
        // Ignore storage quota errors
      }
      await onSubmit({
        presetId: preset.id,
        speakerSlug: normalizedSlug,
        formats: selectedFormats,
        corpusPreset,
        customText: corpusPreset === 'custom' || appendCustom ? customText : undefined,
        appendCustomToCorpus: corpusPreset !== 'custom' && appendCustom,
        temperatureOverride: useTempOverride ? temperatureOverride : null,
        concurrency,
        minIntervalMs,
        sbv2SampleRate,
        rvcSampleRate,
        stabilityCandidates,
      });
      if (isMountedRef.current) {
        onClose();
      }
    } catch (err) {
      if (isMountedRef.current) {
        setError(err instanceof Error ? err.message : 'ジョブの作成に失敗しました。');
      }
    } finally {
      submittingRef.current = false;
      if (isMountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  return (
    <div
      ref={containerRef}
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dataset-dialog-title"
      onMouseDown={(e) => {
        backdropMouseDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropMouseDownRef.current && e.target === e.currentTarget && !submitting) {
          onClose();
        }
        backdropMouseDownRef.current = false;
      }}
    >
      <form
        className="modal-card"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-head">
          <div>
            <h2 id="dataset-dialog-title" className="modal-title">
              <Package size={16} />
              音声モデル用データセット出力
            </h2>
            <div className="section-hint" style={{ marginTop: 2 }}>
              対象: <strong>{preset.name}</strong>（{preset.voiceName} / {preset.model}）
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onClose}
            disabled={submitting}
            aria-label="閉じる"
          >
            <X size={16} />
          </button>
        </div>

        <fieldset className="export-form-fields" disabled={submitting}>
        <div className="modal-body">
          {customVoiceWarning && (
            <div className="warn-banner" style={{ marginBottom: 12 }}>
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>{customVoiceWarning}</span>
            </div>
          )}

          <div className="dialog-field">
            <label className="field-label" htmlFor="dataset-speaker-slug">
              話者ID（ZIP内フォルダ名・英数字推奨）
            </label>
            <div className="speaker-slug-row">
              <input
                id="dataset-speaker-slug"
                type="text"
                className="text-input mono"
                data-modal-autofocus="true"
                value={speakerSlug}
                onChange={(e) => setSpeakerSlug(e.target.value)}
                placeholder="例: my_voice"
              />
              <span className="badge mono slug-normalized">
                → {normalizedSlug}
              </span>
            </div>
          </div>

          <div className="dialog-field">
            <div className="section-head" style={{ marginBottom: 6 }}>
              <span className="field-label" style={{ marginBottom: 0 }}>
                出力ツール（複数選択可・あとから再選択して再ダウンロード可能）
              </span>
              {!hasFfmpeg && (
                <span className="badge badge-warn">ffmpeg 未検出</span>
              )}
            </div>
            <div className="format-grid">
              {DATASET_FORMAT_CATALOG.map((fmt) => {
                const disabledByFfmpeg = fmt.requiresFfmpeg && !hasFfmpeg;
                const checked = selectedFormats.includes(fmt.id);
                return (
                  <label
                    key={fmt.id}
                    className={`format-card ${checked ? 'selected' : ''} ${disabledByFfmpeg ? 'disabled' : ''}`}
                    title={
                      disabledByFfmpeg
                        ? 'この形式のリサンプリングには ffmpeg が必要です'
                        : fmt.description
                    }
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabledByFfmpeg}
                      onChange={() => toggleFormat(fmt.id)}
                    />
                    <div className="format-card-body">
                      <div className="format-card-top">
                        <span className="format-card-title">{fmt.label}</span>
                        <span className="badge mono">{fmt.outputHint}</span>
                      </div>
                      <div className="format-card-desc">{fmt.description}</div>
                      {disabledByFfmpeg && (
                        <div className="format-card-note">ffmpeg が必要なため無効</div>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="dialog-field">
            <label className="field-label" htmlFor="dataset-corpus-select">
              読み上げコーパス
            </label>
            <select
              id="dataset-corpus-select"
              className="text-input"
              value={corpusPreset}
              onChange={(e) => {
                const next = e.target.value;
                if (isValidCorpusPresetId(next)) {
                  setCorpusPreset(next);
                }
              }}
            >
              {CORPUS_PRESET_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label} — {opt.description}
                </option>
              ))}
            </select>

            <div style={{ marginTop: 8 }}>
              <div className="corpus-tools">
                {corpusPreset === 'custom' ? (
                  <span className="section-hint">
                    1行1発話（または <span className="mono">ID:本文</span> 形式）で入力
                  </span>
                ) : (
                  <label className="inline-check">
                    <input
                      type="checkbox"
                      checked={appendCustom}
                      onChange={(e) => setAppendCustom(e.target.checked)}
                    />
                    ITAコーパスに独自台本を追加する
                  </label>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FileUp size={12} />
                  .txt 読込
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,text/plain"
                  hidden
                  onChange={handleLoadTxt}
                />
              </div>

              {(corpusPreset === 'custom' || appendCustom) && (
                <textarea
                  className="text-area mono"
                  aria-label="独自台本テキスト"
                  rows={4}
                  placeholder={'CUSTOM_001:こんにちは、よろしくお願いします。\n今日もいい天気ですね。'}
                  value={customText}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    if (utf8ByteLength(nextVal) > MAX_CUSTOM_TXT_BYTES) {
                      setError('独自台本の合計サイズが上限（2MB）を超えました。');
                      return;
                    }
                    setError(null);
                    setCustomText(nextVal);
                  }}
                />
              )}
            </div>
          </div>

          <div className="dialog-field">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ paddingLeft: 0 }}
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              詳細設定（Temperature / 並列数 / 間隔 / サンプルレート）
            </button>

            {showAdvanced && (
              <div className="advanced-box">
                <div className="field-grid-2">
                  <div>
                    <label className="inline-check" style={{ marginBottom: 6 }}>
                      <input
                        type="checkbox"
                        checked={useTempOverride}
                        onChange={(e) => setUseTempOverride(e.target.checked)}
                      />
                      Temperature を上書き（推奨 0.3〜0.5）
                    </label>
                    <div className="temperature-override-row">
                      <input
                        type="range"
                        className="studio-range"
                        aria-label="Temperature 上書き値"
                        min={0}
                        max={2}
                        step={0.05}
                        disabled={!useTempOverride}
                        value={temperatureOverride}
                        onChange={(e) => setTemperatureOverride(Number(e.target.value))}
                      />
                      <span className="mono" style={{ fontSize: 12, minWidth: 36, textAlign: 'right' }}>
                        {temperatureOverride.toFixed(2)}
                      </span>
                    </div>
                  </div>

                  <div>
                    <label className="field-label" htmlFor="dataset-concurrency">
                      同時並列数（1〜3）
                    </label>
                    <select
                      id="dataset-concurrency"
                      className="text-input"
                      value={concurrency}
                      onChange={(e) => setConcurrency(Number(e.target.value))}
                    >
                      <option value={1}>1（推奨・RPM制限に安全）</option>
                      <option value={2}>2</option>
                      <option value={3}>3</option>
                    </select>
                  </div>

                  <div>
                    <label className="field-label" htmlFor="dataset-min-interval">
                      リクエスト最小間隔 (ms)
                    </label>
                    <input
                      id="dataset-min-interval"
                      type="number"
                      className="text-input mono"
                      min={0}
                      max={60000}
                      step={1}
                      value={minIntervalMs}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        const clamped = Number.isFinite(raw)
                          ? Math.max(0, Math.min(60000, Math.floor(raw)))
                          : 0;
                        setMinIntervalMs(clamped);
                      }}
                    />
                  </div>

                  <div>
                    <label className="field-label" htmlFor="dataset-stability-candidates">
                      声質安定化の候補数（1発話あたりの生成回数）
                    </label>
                    <select
                      id="dataset-stability-candidates"
                      className="text-input"
                      value={stabilityCandidates}
                      onChange={(e) => setStabilityCandidates(Number(e.target.value))}
                    >
                      {Array.from({ length: MAX_STABILITY_CANDIDATES }, (_, i) => i + 1).map((n) => (
                        <option key={n} value={n}>
                          {n}本（API {n}倍）
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="sample-rate-grid">
                    <div>
                      <label className="field-label" htmlFor="dataset-sbv2-rate">
                        SBV2 レート
                      </label>
                      <select
                        id="dataset-sbv2-rate"
                        className="text-input mono"
                        value={sbv2SampleRate}
                        onChange={(e) =>
                          setSbv2SampleRate(Number(e.target.value) === 44100 ? 44100 : 24000)
                        }
                      >
                        <option value={24000}>24kHz</option>
                        <option value={44100} disabled={!hasFfmpeg}>
                          44.1kHz{!hasFfmpeg ? ' (ffmpeg要)' : ''}
                        </option>
                      </select>
                    </div>
                    <div>
                      <label className="field-label" htmlFor="dataset-rvc-rate">
                        RVC レート
                      </label>
                      <select
                        id="dataset-rvc-rate"
                        className="text-input mono"
                        value={rvcSampleRate}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          setRvcSampleRate(raw === 40000 || raw === 48000 ? raw : 24000);
                        }}
                      >
                        <option value={24000}>24kHz</option>
                        <option value={40000} disabled={!hasFfmpeg}>
                          40kHz{!hasFfmpeg ? ' (ffmpeg要)' : ''}
                        </option>
                        <option value={48000} disabled={!hasFfmpeg}>
                          48kHz{!hasFfmpeg ? ' (ffmpeg要)' : ''}
                        </option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="estimate-bar">
            <span>
              発話数: <strong className="mono">{effectiveEntries.length}</strong> 件 / API回数:{' '}
              <strong className="mono">{estimate.apiCalls}</strong> 回
            </span>
            <span>
              所要時間目安: <strong className="mono">約 {estimate.estimatedMinutes} 分</strong>
            </span>
            <span>
              マスター容量目安: <strong className="mono">約 {estimate.estimatedSizeMb} MB</strong>
            </span>
          </div>

          <div className="warn-banner" style={{ marginTop: 10 }}>
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>
              <strong>利用規約上の注意:</strong> Gemini API 追加利用規約では「Gemini API や Google AI Studio と競合するモデルの開発」への利用が制限されています。
              また API の1日上限（RPD）に達した場合は自動で一時停止し、リセット後に続きから再開できます。
            </span>
          </div>

          {error && <div className="error-banner">{error}</div>}
        </div>
        </fieldset>

        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            キャンセル
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting || selectedFormats.length === 0 || effectiveEntries.length === 0}
          >
            {submitting ? (
              <>
                <Loader2 size={14} className="spin" />
                ジョブを作成中...
              </>
            ) : (
              <>
                <Package size={14} />
                データセット生成を開始（{effectiveEntries.length}文）
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
