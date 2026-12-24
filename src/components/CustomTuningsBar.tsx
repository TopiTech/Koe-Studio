import { Check, Pencil, Plus, RefreshCw, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import type { CustomTuningProfile } from '../../shared/types';
import {
  createCustomTuningFromDraft,
  resolveCustomTuningBarState,
  summarizeTuningProfile,
  tuningMatchesDraft,
  type TuningDraftSnapshot,
} from '../utils/studioHelpers';

interface CustomTuningsBarProps {
  tunings: CustomTuningProfile[];
  draftSnapshot: TuningDraftSnapshot;
  proMode: boolean;
  onApplyTuning: (tuning: CustomTuningProfile) => void;
  onAddTuning: (tuning: CustomTuningProfile) => void;
  onUpdateTuning: (tuning: CustomTuningProfile) => void;
  onRenameTuning: (id: string, name: string) => void;
  onDeleteTuning: (id: string) => void;
}

export function CustomTuningsBar({
  tunings,
  draftSnapshot,
  proMode,
  onApplyTuning,
  onAddTuning,
  onUpdateTuning,
  onRenameTuning,
  onDeleteTuning,
}: CustomTuningsBarProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [includeAdvanced, setIncludeAdvanced] = useState(true);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');

  const { activeTuning, editingTuning, isEditing, hasPendingChanges } =
    resolveCustomTuningBarState({
      tunings,
      draft: draftSnapshot,
      selectedId,
      editingId,
    });
  const effectiveIncludeAdvanced = proMode && includeAdvanced;

  const openCreator = () => {
    setRenamingId(null);
    setEditingId(null);
    setCreating((v) => !v);
    setNewName('');
  };

  const handleCreate = () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    const created = createCustomTuningFromDraft(trimmed, draftSnapshot, {
      includeAdvanced: effectiveIncludeAdvanced,
    });
    onAddTuning(created);
    setSelectedId(created.id);
    setEditingId(null);
    setNewName('');
    setCreating(false);
  };

  const handleSelect = (tuning: CustomTuningProfile) => {
    if (editingTuning?.id === tuning.id) return;
    setSelectedId(tuning.id);
    setEditingId(null);
    setRenamingId(null);
    onApplyTuning(tuning);
  };

  const startEdit = () => {
    if (!activeTuning) return;
    setCreating(false);
    setRenamingId(null);
    setEditingId(activeTuning.id);
  };

  const cancelEdit = () => {
    setEditingId(null);
  };

  const handleOverwrite = () => {
    if (!editingTuning || !hasPendingChanges) return;
    const hasAdvanced =
      editingTuning.temperature !== undefined ||
      editingTuning.useTemperature !== undefined ||
      editingTuning.useManualStyleOverride !== undefined ||
      editingTuning.manualStyleOverride !== undefined;
    const updated = createCustomTuningFromDraft(editingTuning.name, draftSnapshot, {
      existingId: editingTuning.id,
      includeAdvanced: hasAdvanced,
    });
    onUpdateTuning(updated);
    setSelectedId(updated.id);
    setEditingId(null);
  };

  const startRename = () => {
    if (!activeTuning) return;
    setCreating(false);
    setEditingId(null);
    setRenamingId(activeTuning.id);
    setRenameText(activeTuning.name);
  };

  const commitRename = () => {
    if (!renamingId) return;
    const trimmed = renameText.trim();
    if (!trimmed) return;
    onRenameTuning(renamingId, trimmed.slice(0, 80));
    setRenamingId(null);
    setRenameText('');
  };

  const handleDelete = () => {
    if (!activeTuning) return;
    onDeleteTuning(activeTuning.id);
    setSelectedId(null);
    setEditingId(null);
    setRenamingId(null);
  };

  return (
    <div
      className="custom-tunings-block"
      role="region"
      aria-label="プリセット固有のカスタムチューニング"
    >
      <div className="custom-tunings-head">
        <span className="custom-tunings-label">
          カスタム設定{tunings.length > 0 ? ` (${tunings.length})` : ''}
        </span>
        <button
          type="button"
          className={`btn btn-sm ${creating ? 'btn-primary' : ''}`}
          onClick={openCreator}
        >
          {creating ? <X size={12} /> : <Plus size={12} />}
          {creating ? '閉じる' : '今の設定を追加'}
        </button>
      </div>

      {creating && (
        <div className="custom-tuning-form">
          <input
            type="text"
            className="text-input"
            placeholder="設定名（例: バトル、ささやき、落ち着いた語り）"
            aria-label="新しいカスタム設定の名前"
            maxLength={80}
            value={newName}
            autoFocus
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                handleCreate();
              } else if (e.key === 'Escape') {
                setCreating(false);
              }
            }}
          />
          <div className="custom-tuning-preview">
            {summarizeTuningProfile(draftSnapshot.controls, {
              temperature: effectiveIncludeAdvanced ? draftSnapshot.temperature : undefined,
              useTemperature: effectiveIncludeAdvanced ? draftSnapshot.useTemperature : undefined,
              useManualStyleOverride: effectiveIncludeAdvanced
                ? draftSnapshot.useManualStyleOverride
                : undefined,
            })}
          </div>
          <div className="custom-tuning-form-footer">
            {proMode ? (
              <label className="manual-style-toggle" style={{ fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={includeAdvanced}
                  onChange={(e) => setIncludeAdvanced(e.target.checked)}
                />
                Temperature・手動プロンプトも含める
              </label>
            ) : (
              <span />
            )}
            <div className="custom-tuning-form-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setCreating(false)}
              >
                キャンセル
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!newName.trim()}
                onClick={handleCreate}
              >
                <Check size={12} />
                追加
              </button>
            </div>
          </div>
        </div>
      )}

      {tunings.length === 0 ? (
        !creating && (
          <div className="custom-tunings-empty">
            このプリセット専用の声のチューニングを名前付きで保存・切替できます。
          </div>
        )
      ) : (
        <>
          <div className="custom-tuning-chips">
            {tunings.map((tuning) => {
              const isMatched = tuningMatchesDraft(tuning, draftSnapshot);
              const isChipEditing = editingTuning?.id === tuning.id;
              const isSelected = activeTuning?.id === tuning.id && !isChipEditing;
              const summary = summarizeTuningProfile(tuning.controls, {
                temperature: tuning.temperature,
                useTemperature: tuning.useTemperature,
                useManualStyleOverride: tuning.useManualStyleOverride,
              });
              return (
                <button
                  key={tuning.id}
                  type="button"
                  className={`custom-tuning-chip ${isSelected ? 'selected' : ''} ${isChipEditing ? 'editing' : ''} ${isMatched ? 'matched' : ''}`}
                  aria-pressed={isSelected || isChipEditing}
                  onClick={() => handleSelect(tuning)}
                  title={`${tuning.name}\n${summary}`}
                >
                  <span className="custom-tuning-dot" aria-hidden="true" />
                  <span className="custom-tuning-chip-name">{tuning.name}</span>
                </button>
              );
            })}
          </div>

          {activeTuning && (
            <div className={`custom-tuning-actions ${isEditing ? 'is-editing' : ''}`}>
              {renamingId === activeTuning.id ? (
                <div className="custom-tuning-rename-row">
                  <input
                    type="text"
                    className="text-input"
                    maxLength={80}
                    autoFocus
                    aria-label="カスタム設定の新しい名前"
                    value={renameText}
                    onChange={(e) => setRenameText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitRename();
                      } else if (e.key === 'Escape') {
                        setRenamingId(null);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!renameText.trim()}
                    onClick={commitRename}
                  >
                    決定
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setRenamingId(null)}
                  >
                    取消
                  </button>
                </div>
              ) : isEditing ? (
                <>
                  <span className="custom-tuning-status">
                    <span className="badge badge-accent">編集中</span>
                    <strong>{activeTuning.name}</strong>
                    {hasPendingChanges ? (
                      <span className="badge badge-warn">変更あり</span>
                    ) : (
                      <span className="custom-tuning-edit-hint">調整して上書きできます</span>
                    )}
                  </span>
                  <div className="custom-tuning-action-btns">
                    <button
                      type="button"
                      className={`btn btn-sm ${hasPendingChanges ? 'btn-primary' : ''}`}
                      disabled={!hasPendingChanges}
                      onClick={handleOverwrite}
                      title="現在のスライダー・感情・演出設定で上書き更新"
                    >
                      <RefreshCw size={12} />
                      上書き
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={cancelEdit}
                      title="上書きせずに編集モードを終了"
                    >
                      <X size={12} />
                      編集終了
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <span className="custom-tuning-status">
                    選択中: <strong>{activeTuning.name}</strong>
                  </span>
                  <div className="custom-tuning-action-btns">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={startEdit}
                      title="このカスタム設定の編集モードを開始"
                    >
                      <SlidersHorizontal size={12} />
                      編集
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={startRename}
                      title="名前を変更"
                    >
                      <Pencil size={12} />
                      名前変更
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm danger-text"
                      onClick={handleDelete}
                      title="このカスタム設定を削除"
                    >
                      <Trash2 size={12} />
                      削除
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
