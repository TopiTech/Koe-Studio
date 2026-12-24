import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Square,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { DATASET_FORMAT_CATALOG } from '../../shared/datasetFormats';
import type {
  DatasetFormatId,
  DatasetJobDetail,
  DatasetJobStatus,
  DatasetJobSummary,
} from '../../shared/types';
import { api } from '../api';
import { computeDatasetProgress } from '../utils/studioHelpers';

interface DatasetJobsPanelProps {
  jobs: DatasetJobSummary[];
  hasFfmpeg: boolean;
  onRefresh: () => Promise<boolean>;
  onPlayUtterance: (
    jobId: string,
    jobName: string,
    utteranceId: string,
    text: string,
    updatedAt?: string
  ) => void;
  onToast: (msg: string) => void;
  onError: (msg: string) => void;
}

const STATUS_LABELS: Record<DatasetJobStatus, string> = {
  queued: '待機中',
  running: '生成中',
  paused: '一時停止',
  completed: '完了',
  failed: '失敗',
  cancelled: '中止',
};

const FLAG_LABELS: Record<string, string> = {
  too_short: '短すぎ',
  too_long: '長すぎ',
  near_silent: '無音',
  clipping: '音割れ',
};

function formatDuration(sec: number): string {
  const s = Number.isFinite(sec) ? Math.max(0, Math.round(sec)) : 0;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}分${String(r).padStart(2, '0')}秒` : `${r}秒`;
}

export function DatasetJobsPanel({
  jobs,
  hasFfmpeg,
  onRefresh,
  onPlayUtterance,
  onToast,
  onError,
}: DatasetJobsPanelProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, DatasetJobDetail>>({});
  const [loadingDetail, setLoadingDetail] = useState<string | null>(null);
  const [downloadFormatsMap, setDownloadFormatsMap] = useState<Record<string, DatasetFormatId[]>>({});
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({});
  const busySetRef = useRef(new Set<string>());
  const downloadingSetRef = useRef(new Set<string>());
  const downloadControllersRef = useRef(new Set<AbortController>());
  const isMountedRef = useRef(true);
  const detailsRef = useRef(details);
  detailsRef.current = details;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      for (const controller of downloadControllersRef.current) {
        controller.abort();
      }
      downloadControllersRef.current.clear();
    };
  }, []);

  const getDownloadFormats = (job: DatasetJobSummary): DatasetFormatId[] => {
    const custom = downloadFormatsMap[job.id];
    const base = custom ?? job.options.formats;
    return hasFfmpeg
      ? base
      : base.filter((f) => f !== 'piper' && f !== 'coeiroink');
  };

  const toggleDownloadFormat = (job: DatasetJobSummary, formatId: DatasetFormatId) => {
    const current = getDownloadFormats(job);
    const next = current.includes(formatId)
      ? current.filter((f) => f !== formatId)
      : [...current, formatId];
    setDownloadFormatsMap((prev) => ({ ...prev, [job.id]: next }));
  };

  const expandedJob = expandedId ? jobs.find((j) => j.id === expandedId) : undefined;
  const expandedJobUpdatedAt = expandedJob?.updatedAt;
  const hasExpandedJob = Boolean(expandedJob);

  useEffect(() => {
    if (!expandedId) {
      setLoadingDetail(null);
      return;
    }
    if (!hasExpandedJob) {
      setExpandedId(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setLoadingDetail(expandedId);
    api
      .getDatasetJob(expandedId, controller.signal)
      .then((detail) => {
        if (!cancelled) {
          setDetails((prev) => ({ ...prev, [expandedId]: detail }));
        }
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        if (!detailsRef.current[expandedId]) {
          onErrorRef.current(err instanceof Error ? err.message : '詳細の取得に失敗しました');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingDetail((prev) => (prev === expandedId ? null : prev));
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [expandedId, expandedJobUpdatedAt, hasExpandedJob]);

  const runAction = async (
    jobId: string,
    fn: () => Promise<unknown>,
    successMsg: string,
    opts?: { isDelete?: boolean }
  ) => {
    if (busySetRef.current.has(jobId)) return;
    busySetRef.current.add(jobId);
    setBusyIds((prev) => ({ ...prev, [jobId]: true }));
    try {
      await fn();
      if (isMountedRef.current && opts?.isDelete) {
        setExpandedId((prev) => (prev === jobId ? null : prev));
        setDetails((prev) => {
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
        setDownloadFormatsMap((prev) => {
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
      }
      const refreshed = await onRefresh();
      if (isMountedRef.current && refreshed) {
        onToast(successMsg);
      }
    } catch (err) {
      if (isMountedRef.current) {
        onError(err instanceof Error ? err.message : '操作に失敗しました');
      }
    } finally {
      busySetRef.current.delete(jobId);
      if (isMountedRef.current) {
        setBusyIds((prev) => {
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
      }
    }
  };

  const toggleExpand = (jobId: string) => {
    setExpandedId((prev) => (prev === jobId ? null : jobId));
  };

  const handleDownloadZip = async (job: DatasetJobSummary, formats: DatasetFormatId[]) => {
    if (formats.length === 0 || downloadingSetRef.current.has(job.id)) return;
    downloadingSetRef.current.add(job.id);
    const controller = new AbortController();
    downloadControllersRef.current.add(controller);
    const timeoutId = window.setTimeout(() => controller.abort(), 10 * 60 * 1000);
    setDownloadingIds((prev) => ({ ...prev, [job.id]: true }));
    try {
      const url = api.getDatasetDownloadUrl(
        job.id,
        formats,
        hasFfmpeg ? job.options.sbv2SampleRate : 24000,
        hasFfmpeg ? job.options.rvcSampleRate : 24000
      );
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        let errorMsg = `ZIPダウンロードに失敗しました (HTTP ${res.status})`;
        const text = await res.text().catch((readErr: unknown) => {
          if (controller.signal.aborted) {
            throw readErr;
          }
          return '';
        });
        if (text) {
          try {
            const parsed: unknown = JSON.parse(text);
            if (
              typeof parsed === 'object' &&
              parsed !== null &&
              'error' in parsed &&
              typeof (parsed as { error?: unknown }).error === 'string'
            ) {
              errorMsg = (parsed as { error: string }).error;
            }
          } catch {
            // Keep HTTP status fallback
          }
        }
        if (isMountedRef.current) {
          onError(errorMsg);
        }
        return;
      }

      const blob = await res.blob();
      if (!isMountedRef.current || controller.signal.aborted) return;
      let filename = `${job.options.speakerSlug}.zip`;
      const disposition = res.headers.get('content-disposition') || '';
      const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
      const asciiMatch = disposition.match(/filename="([^"]+)"/i);
      if (utf8Match?.[1]) {
        try {
          filename = decodeURIComponent(utf8Match[1]);
        } catch {
          // Keep default filename
        }
      } else if (asciiMatch?.[1]) {
        filename = asciiMatch[1];
      }
      filename = filename.replace(/[/\\\x00-\x1f\x7f]/g, '_').trim() || `${job.options.speakerSlug}.zip`;

      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Always let revocation run (never cancel on unmount) so the Blob is never leaked.
      window.setTimeout(() => {
        URL.revokeObjectURL(objectUrl);
      }, 1000);
      if (isMountedRef.current) {
        onToast(`データセット ZIP（${filename}）をダウンロードしました`);
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      if (err instanceof Error && err.name === 'AbortError') {
        onError(
          controller.signal.aborted
            ? 'ZIPダウンロードがタイムアウトしました。時間をおいて再試行してください。'
            : 'ZIPダウンロードが中断されました。'
        );
      } else {
        onError(err instanceof Error ? err.message : 'ZIPダウンロードに失敗しました');
      }
    } finally {
      window.clearTimeout(timeoutId);
      downloadControllersRef.current.delete(controller);
      downloadingSetRef.current.delete(job.id);
      if (isMountedRef.current) {
        setDownloadingIds((prev) => {
          const next = { ...prev };
          delete next[job.id];
          return next;
        });
      }
    }
  };

  if (jobs.length === 0) {
    return (
      <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', padding: '6px 0' }}>
        まだデータセット生成ジョブはありません。保存済みの1話者プリセットを選び、中央上部の「データセット出力」から開始してください。
      </div>
    );
  }

  return (
    <div className="job-list">
      {jobs.map((job) => {
        const { stats } = job;
        const { processedPct, donePct } = computeDatasetProgress(stats);
        const isActive = job.status === 'running' || job.status === 'queued';
        const isExpanded = expandedId === job.id;
        const detail = details[job.id];
        const dlFormats = getDownloadFormats(job);
        const busy = Boolean(busyIds[job.id]);
        const downloading = Boolean(downloadingIds[job.id]);

        return (
          <div key={job.id} className={`job-card ${isActive ? 'active' : ''}`}>
            <div className="job-card-head">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="job-title">{job.preset.name}</div>
                <div className="job-sub mono">
                  {job.options.speakerSlug} · {job.preset.voiceName} · {job.options.corpusPreset}
                </div>
              </div>
              <span className={`job-status status-${job.status}`}>
                {STATUS_LABELS[job.status]}
              </span>
            </div>

            <div
              className="progress-track"
              role="progressbar"
              aria-label="生成進捗"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={processedPct}
            >
              <div
                className={`progress-fill status-${job.status}`}
                style={{ width: `${processedPct}%` }}
              />
            </div>

            <div className="job-metrics mono">
              <span>
                {stats.done}/{stats.total} 完了 ({stats.failed > 0 ? `処理 ${processedPct}%` : `${donePct}%`})
              </span>
              {stats.failed > 0 && (
                <span style={{ color: 'var(--accent-record)' }}>失敗 {stats.failed}</span>
              )}
              {stats.flagged > 0 && (
                <span style={{ color: 'var(--accent-warn)' }}>警告 {stats.flagged}</span>
              )}
              <span>収録 {formatDuration(stats.totalDurationSec)}</span>
              {isActive && stats.etaSec !== null && (
                <span>残り約 {formatDuration(stats.etaSec)}</span>
              )}
            </div>

            {job.pauseReason && (
              <div className="warn-banner" style={{ marginTop: 8, padding: '6px 9px', fontSize: 11.5 }}>
                <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{job.pauseReason}</span>
              </div>
            )}

            {!job.pauseReason && job.lastError && job.status !== 'completed' && (
              <div className="error-banner" style={{ marginTop: 8, padding: '6px 9px', fontSize: 11.5 }}>
                {job.lastError}
              </div>
            )}

            <div className="job-actions">
              {isActive && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => runAction(job.id, () => api.pauseDatasetJob(job.id), '一時停止しました')}
                  >
                    <Pause size={12} />
                    一時停止
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm('このジョブを中止しますか？（完了済みの音声は残ります）')) return;
                      runAction(job.id, () => api.cancelDatasetJob(job.id), '中止しました');
                    }}
                  >
                    <Square size={11} />
                    中止
                  </button>
                </>
              )}

              {job.status === 'paused' && (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() => runAction(job.id, () => api.resumeDatasetJob(job.id), '生成を再開しました')}
                  >
                    <Play size={12} />
                    再開
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm('このジョブを中止しますか？')) return;
                      runAction(job.id, () => api.cancelDatasetJob(job.id), '中止しました');
                    }}
                  >
                    <Square size={11} />
                    中止
                  </button>
                </>
              )}

              {!isActive && job.status !== 'cancelled' && stats.failed > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() =>
                    runAction(
                      job.id,
                      () => api.retryDatasetJob(job.id, 'failed'),
                      '失敗分の再生成を開始しました'
                    )
                  }
                >
                  <RefreshCw size={12} />
                  失敗分を再生成
                </button>
              )}

              {!isActive && job.status !== 'cancelled' && stats.flagged > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() =>
                    runAction(
                      job.id,
                      () => api.retryDatasetJob(job.id, 'flagged'),
                      '警告分の再生成を開始しました'
                    )
                  }
                >
                  <RefreshCw size={12} />
                  警告分を再生成
                </button>
              )}

              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-expanded={isExpanded}
                aria-controls={`dataset-job-detail-${job.id}`}
                onClick={() => toggleExpand(job.id)}
              >
                {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                発話一覧
              </button>

              <button
                type="button"
                className="btn btn-ghost btn-icon job-delete-action"
                title="ジョブと生成音声を削除"
                aria-label={`ジョブ「${job.preset.name}」を削除`}
                disabled={busy}
                onClick={() => {
                  if (!window.confirm(`ジョブ「${job.preset.name}」と保存済みWAVを削除しますか？`)) {
                    return;
                  }
                  runAction(
                    job.id,
                    () => api.deleteDatasetJob(job.id),
                    'ジョブを削除しました',
                    { isDelete: true }
                  );
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>

            {stats.done > 0 && (
              <div className="job-download-box">
                <div className="format-pills">
                  {DATASET_FORMAT_CATALOG.map((fmt) => {
                    const disabledByFfmpeg = fmt.requiresFfmpeg && !hasFfmpeg;
                    const checked = dlFormats.includes(fmt.id);
                    return (
                      <label
                        key={fmt.id}
                        className={`format-pill ${checked ? 'selected' : ''} ${disabledByFfmpeg ? 'disabled' : ''}`}
                        title={disabledByFfmpeg ? 'ffmpeg が必要なため無効' : fmt.label}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabledByFfmpeg}
                          onChange={() => toggleDownloadFormat(job, fmt.id)}
                        />
                        {fmt.shortLabel}
                      </label>
                    );
                  })}
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={dlFormats.length === 0 || downloading}
                  onClick={() => void handleDownloadZip(job, dlFormats)}
                >
                  {downloading ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
                  {downloading ? '準備中...' : `ZIP (${stats.done}文)`}
                </button>
              </div>
            )}

            {isExpanded && (
              <div className="utterance-drawer" id={`dataset-job-detail-${job.id}`}>
                {loadingDetail === job.id && !detail ? (
                  <div className="section-hint">読み込み中...</div>
                ) : detail ? (
                  <div className="utterance-list">
                    {detail.utterances.map((u) => (
                      <div key={u.id} className="utterance-row">
                        <span className={`utt-dot status-${u.status}`} title={u.status} />
                        <span className="mono utt-id">{u.id}</span>
                        <span className="utt-text" title={u.text}>
                          {u.text}
                        </span>
                        <div className="utt-meta">
                          {u.flags.map((f) => (
                            <span key={f} className="badge badge-warn">
                              {FLAG_LABELS[f] || f}
                            </span>
                          ))}
                          {u.driftWarning && (
                            <span
                              className="badge badge-warn"
                              title={
                                typeof u.driftDistance === 'number'
                                  ? `基準声紋からのドリフト距離: ${u.driftDistance.toFixed(3)}`
                                  : '基準声紋からの逸脱を検知しました'
                              }
                            >
                              {typeof u.driftDistance === 'number'
                                ? `ドリフト ${u.driftDistance.toFixed(2)}`
                                : '声質ブレ'}
                            </span>
                          )}
                          {typeof u.durationSec === 'number' && (
                            <span className="mono">{u.durationSec.toFixed(1)}s</span>
                          )}
                          {u.status === 'failed' && u.error && (
                            <span className="badge" style={{ color: 'var(--accent-record)' }} title={u.error}>
                              エラー
                            </span>
                          )}
                          {u.status === 'done' && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon utterance-play"
                              title="試聴"
                              aria-label={`${u.id} を試聴`}
                              onClick={() =>
                                onPlayUtterance(job.id, job.preset.name, u.id, u.text, u.updatedAt)
                              }
                            >
                              <Play size={11} />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
