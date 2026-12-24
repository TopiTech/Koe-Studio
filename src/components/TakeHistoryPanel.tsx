import {
  Download,
  FileText,
  Play,
  Search,
  ShieldAlert,
  ShieldCheck,
  Target,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { TakeRecord } from '../../shared/types';
import { sanitizeDownloadFilename } from '../utils/studioHelpers';

interface TakeHistoryPanelProps {
  takes: TakeRecord[];
  activeTakeId: string | null;
  hasPreviewAudio: boolean;
  activePresetId: string | null;
  proMode: boolean;
  compareAId: string | null;
  compareBId: string | null;
  updatingAnchor: boolean;
  deletingTakeId: string | null;
  onPlayTake: (take: TakeRecord) => void;
  onToggleCompare: (slot: 'a' | 'b', takeId: string) => void;
  onRestoreScript: (script: string) => void;
  onSetAnchor: (take: TakeRecord) => void;
  onDeleteTake: (id: string) => void;
}

export function TakeHistoryPanel({
  takes,
  activeTakeId,
  hasPreviewAudio,
  activePresetId,
  proMode,
  compareAId,
  compareBId,
  updatingAnchor,
  deletingTakeId,
  onPlayTake,
  onToggleCompare,
  onRestoreScript,
  onSetAnchor,
  onDeleteTake,
}: TakeHistoryPanelProps) {
  const [scope, setScope] = useState<'all' | 'preset'>('all');
  const [query, setQuery] = useState('');
  const effectiveScope = activePresetId ? scope : 'all';

  const filteredTakes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return takes.filter((take) => {
      if (effectiveScope === 'preset' && activePresetId && take.presetId !== activePresetId) {
        return false;
      }
      if (!q) return true;
      return (
        take.presetName.toLowerCase().includes(q) ||
        take.script.toLowerCase().includes(q) ||
        take.voiceSummary.toLowerCase().includes(q)
      );
    });
  }, [takes, effectiveScope, activePresetId, query]);

  if (takes.length === 0) {
    return (
      <div className="empty-hint">
        まだ生成された音声はありません。台本を入力して「音声を生成」を押すとここに並びます。
      </div>
    );
  }

  return (
    <div className="history-panel">
      {(activePresetId || takes.length >= 3 || query.trim()) && (
        <div className="history-toolbar">
          {activePresetId && (
            <div className="mini-segmented" role="group" aria-label="履歴フィルタ">
              <button
                type="button"
                className={effectiveScope === 'all' ? 'active' : ''}
                aria-pressed={effectiveScope === 'all'}
                onClick={() => setScope('all')}
              >
                すべて
              </button>
              <button
                type="button"
                className={effectiveScope === 'preset' ? 'active' : ''}
                aria-pressed={effectiveScope === 'preset'}
                onClick={() => setScope('preset')}
              >
                このプリセット
              </button>
            </div>
          )}

          {(takes.length >= 3 || query.trim()) && (
            <div className="search-input-wrap history-search">
              <Search size={12} className="search-icon" />
              <input
                type="text"
                className="text-input search-input compact"
                placeholder="履歴を検索..."
                aria-label="履歴を検索"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}
        </div>
      )}

      {filteredTakes.length === 0 ? (
        <div className="empty-hint">条件に一致する生成履歴はありません。</div>
      ) : (
        <div className="take-list">
          {filteredTakes.map((take) => {
            const isSelected = !hasPreviewAudio && activeTakeId === take.id;
            const isA = compareAId === take.id;
            const isB = compareBId === take.id;
            return (
              <div key={take.id} className={`take-row ${isSelected ? 'active' : ''}`}>
                <div
                  className="take-main"
                  role="button"
                  tabIndex={0}
                  aria-label={`${take.presetName} のテイクを再生`}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onPlayTake(take)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onPlayTake(take);
                    }
                  }}
                >
                  <div className="take-title-row">
                    <span className="take-title">{take.presetName}</span>
                    {isA && <span className="compare-badge slot-a">A</span>}
                    {isB && <span className="compare-badge slot-b">B</span>}
                  </div>
                  <div className="take-script">{take.script}</div>
                  <div className="take-meta">
                    <span className="badge badge-accent">{take.voiceSummary}</span>
                    <span className="mono">{take.durationSec.toFixed(1)}s</span>

                    {take.stability?.driftWarning && (
                      <span
                        className="badge badge-warn"
                        title="基準声紋からの逸脱がしきい値を超えました"
                      >
                        <ShieldAlert size={11} />
                        {proMode
                          ? `ドリフト ${take.stability.driftDistance?.toFixed(3) ?? ''}`
                          : '声質ブレ警告'}
                      </span>
                    )}

                    {proMode && (
                      <>
                        {typeof take.temperature === 'number' && Number.isFinite(take.temperature) && (
                          <span className="mono">T={take.temperature.toFixed(2)}</span>
                        )}
                        {typeof take.effectiveTemperature === 'number' &&
                          Number.isFinite(take.effectiveTemperature) &&
                          take.effectiveTemperature !== take.temperature && (
                            <span className="mono">
                              実効T={take.effectiveTemperature.toFixed(2)}
                            </span>
                          )}
                        {take.stability?.applied && (
                          <span className="badge badge-pro" title="声質安定化モードで生成">
                            <ShieldCheck size={10} /> 安定化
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
                        {take.stability?.cacheHit && <span className="badge">キャッシュ</span>}
                        <span className="mono">{(take.latencyMs / 1000).toFixed(1)}s生成</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="take-actions">
                  <button
                    type="button"
                    className={`ab-btn ${isA ? 'active-a' : ''}`}
                    title={isA ? '比較Aを解除' : '比較Aにセット (Alt+Aで再生)'}
                    aria-label={isA ? '比較Aを解除' : '比較Aにセット'}
                    aria-pressed={isA}
                    onClick={() => onToggleCompare('a', take.id)}
                  >
                    A
                  </button>
                  <button
                    type="button"
                    className={`ab-btn ${isB ? 'active-b' : ''}`}
                    title={isB ? '比較Bを解除' : '比較Bにセット (Alt+Bで再生)'}
                    aria-label={isB ? '比較Bを解除' : '比較Bにセット'}
                    aria-pressed={isB}
                    onClick={() => onToggleCompare('b', take.id)}
                  >
                    B
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    title="再生"
                    aria-label="このテイクを再生"
                    onClick={() => onPlayTake(take)}
                  >
                    <Play size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    title="この台本を入力欄に復元"
                    aria-label="台本を復元"
                    onClick={() => onRestoreScript(take.script)}
                  >
                    <FileText size={13} />
                  </button>
                  <a
                    href={take.audioUrl}
                    download={`${sanitizeDownloadFilename(take.presetName, 'take')}-${take.id}.wav`}
                    className="btn btn-ghost btn-icon"
                    title="WAVをダウンロード"
                    aria-label="WAVをダウンロード"
                  >
                    <Download size={13} />
                  </a>
                  {proMode &&
                    take.fingerprint &&
                    activePresetId !== null &&
                    take.presetId === activePresetId && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon"
                      title="このテイクの声質を基準（アンカー）に固定"
                      aria-label="声紋アンカーに固定"
                      disabled={updatingAnchor}
                      onClick={() => onSetAnchor(take)}
                    >
                      <Target size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    title="削除"
                    aria-label="このテイクを削除"
                    disabled={deletingTakeId !== null}
                    onClick={() => onDeleteTake(take.id)}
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
  );
}
