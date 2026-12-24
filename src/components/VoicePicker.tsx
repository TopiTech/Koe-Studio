import { ChevronDown, ChevronUp, Loader2, Play, Search, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { PREBUILT_VOICES, VOICE_CATEGORY_LABELS } from '../../shared/catalog';
import { isCustomVoiceId } from '../../shared/promptCompiler';
import type { CustomVoiceInfo, PrebuiltVoiceInfo } from '../../shared/types';

interface VoicePickerProps {
  selectedVoice: string;
  customVoices: CustomVoiceInfo[];
  onSelectVoice: (voiceName: string) => void;
  onAuditionVoice: (voiceName: string, label?: string) => void;
  onDesignVoice: (displayName: string, prompt: string) => Promise<boolean>;
  onDeleteCustomVoice: (voiceId: string) => Promise<void>;
  auditioningVoice: string | null;
  deletingVoiceId: string | null;
  designingVoice: boolean;
  compactLabel?: string;
}

type CategoryFilter = PrebuiltVoiceInfo['category'] | 'all' | 'custom';

const CATEGORY_ORDER: CategoryFilter[] = [
  'custom',
  'all',
  'bright',
  'warm',
  'clear',
  'firm',
  'soft',
  'expressive',
];

export function VoicePicker({
  selectedVoice,
  customVoices,
  onSelectVoice,
  onAuditionVoice,
  onDesignVoice,
  onDeleteCustomVoice,
  auditioningVoice,
  deletingVoiceId,
  designingVoice,
  compactLabel,
}: VoicePickerProps) {
  const [expanded, setExpanded] = useState(false);
  const [category, setCategory] = useState<CategoryFilter>(
    isCustomVoiceId(selectedVoice) ? 'custom' : 'all'
  );
  const [query, setQuery] = useState('');
  const [showCreator, setShowCreator] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const customMatch = customVoices.find((v) => v.id === selectedVoice);
  const prebuiltMatch = PREBUILT_VOICES.find(
    (v) => v.name.toLowerCase() === selectedVoice.toLowerCase()
  );
  const isCustomSelected = isCustomVoiceId(selectedVoice);

  useEffect(() => {
    setCategory((prev) => {
      if (isCustomSelected && prev !== 'custom' && prev !== 'all') return 'custom';
      if (!isCustomSelected && prev === 'custom') return 'all';
      return prev;
    });
  }, [isCustomSelected]);

  const filteredCustomVoices = useMemo(() => {
    const q = query.trim().toLowerCase();
    return customVoices.filter((v) => {
      if (!q) return true;
      return (
        v.displayName.toLowerCase().includes(q) ||
        v.id.toLowerCase().includes(q) ||
        v.prompt.toLowerCase().includes(q)
      );
    });
  }, [customVoices, query]);

  const filteredPrebuiltVoices = useMemo(() => {
    if (category === 'custom') return [];
    const q = query.trim().toLowerCase();
    return PREBUILT_VOICES.filter((v) => {
      if (category !== 'all' && v.category !== category) return false;
      if (!q) return true;
      return (
        v.name.toLowerCase().includes(q) ||
        v.traitEn.toLowerCase().includes(q) ||
        v.traitJa.toLowerCase().includes(q) ||
        v.summary.toLowerCase().includes(q)
      );
    });
  }, [category, query]);

  const creatingRef = useRef(false);
  const deletingRef = useRef(false);

  const handleCreateSubmit = async () => {
    if (!newPrompt.trim() || designingVoice || creatingRef.current) return;
    creatingRef.current = true;
    try {
      const ok = await onDesignVoice(newName.trim() || 'オリジナルボイス', newPrompt.trim());
      if (!ok || !isMountedRef.current) return;
      setNewName('');
      setNewPrompt('');
      setShowCreator(false);
      setCategory('custom');
    } finally {
      creatingRef.current = false;
    }
  };

  const handleDeleteClick = (voiceId: string) => {
    if (deletingVoiceId !== null || deletingRef.current) return;
    deletingRef.current = true;
    void Promise.resolve(onDeleteCustomVoice(voiceId)).finally(() => {
      deletingRef.current = false;
    });
  };

  return (
    <div>
      <div className="voice-slot">
        <div className="voice-slot-main">
          <div className="voice-slot-name">
            {compactLabel && <span className="badge">{compactLabel}</span>}
            <span>
              {isCustomSelected
                ? customMatch?.displayName || selectedVoice
                : prebuiltMatch?.name || selectedVoice}
            </span>
            {isCustomSelected ? (
              <>
                <span className="badge badge-accent">0から作成</span>
                <span className="badge mono">{selectedVoice}</span>
              </>
            ) : prebuiltMatch ? (
              <>
                <span className="badge badge-accent">{prebuiltMatch.traitJa}</span>
                <span className="badge">{prebuiltMatch.traitEn}</span>
              </>
            ) : null}
          </div>
          <div className="voice-slot-desc">
            {isCustomSelected
              ? customMatch?.prompt || 'Voice Design API で作成したカスタムボイス'
              : prebuiltMatch?.summary || ''}
          </div>
        </div>

        <div className="voice-slot-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              onAuditionVoice(
                selectedVoice,
                isCustomSelected ? customMatch?.displayName || selectedVoice : selectedVoice
              )
            }
            disabled={auditioningVoice !== null}
            title="このボイスを短いサンプルで試聴"
          >
            {auditioningVoice === selectedVoice ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <Play size={13} />
            )}
            試聴
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            {expanded ? '閉じる' : '声を変更 / 0から作成'}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="voice-drawer">
          <div className="voice-picker-tools">
            <div className="search-input-wrap voice-search">
              <Search size={13} className="search-icon" />
              <input
                type="text"
                className="text-input search-input"
                aria-label="声の名前・特徴で検索"
                placeholder="声の名前・特徴で検索 (例: Kore, 優しい, ハスキー)"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              aria-expanded={showCreator}
              onClick={() => setShowCreator((v) => !v)}
            >
              <Sparkles size={13} />
              0から声を作成
            </button>
          </div>

          {showCreator && (
            <div className="voice-creator-box">
              <div className="voice-creator-title">
                Voice Design（ベースボイスなしで0からオリジナルボイスを生成）
              </div>
              <input
                type="text"
                className="text-input"
                aria-label="カスタムボイスの表示名"
                placeholder="ボイスの表示名（例: オリジナルナレーター）"
                value={newName}
                disabled={designingVoice}
                onChange={(e) => setNewName(e.target.value)}
              />
              <textarea
                className="text-area"
                aria-label="カスタムボイスの声質プロンプト"
                style={{ minHeight: 62 }}
                placeholder="声質・トーン・話し方を英語または日本語で記述（例: A cool, poised, ladylike Japanese female voice with a clear mid-low timbre... ※未成年年齢の数字指定は避けてください）"
                value={newPrompt}
                disabled={designingVoice}
                onChange={(e) => setNewPrompt(e.target.value)}
              />
              <div className="voice-creator-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setShowCreator(false)}
                  disabled={designingVoice}
                >
                  キャンセル
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={handleCreateSubmit}
                  disabled={designingVoice || !newPrompt.trim()}
                >
                  {designingVoice ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                  {designingVoice ? '生成中...' : '生成して選択'}
                </button>
              </div>
            </div>
          )}

          <div className="category-chips">
            {CATEGORY_ORDER.map((cat) => (
              <button
                key={cat}
                type="button"
                className={`chip ${category === cat ? 'selected' : ''}`}
                aria-pressed={category === cat}
                onClick={() => setCategory(cat)}
              >
                {cat === 'custom'
                  ? `カスタム (${customVoices.length})`
                  : VOICE_CATEGORY_LABELS[cat]}
              </button>
            ))}
          </div>

          <div className="voice-grid">
            {(category === 'custom' || category === 'all') &&
              filteredCustomVoices.map((voice) => {
                const isSelected = voice.id === selectedVoice;
                const isAuditioning = auditioningVoice === voice.id;
                return (
                  <div key={voice.id} className={`voice-card ${isSelected ? 'selected' : ''}`}>
                    <button
                      type="button"
                      className="voice-card-select custom"
                      onClick={() => onSelectVoice(voice.id)}
                      aria-pressed={isSelected}
                    >
                      <span className="voice-card-name">{voice.displayName}</span>
                      <span className="voice-card-badges">
                        <span className="badge badge-accent">0から作成</span>
                        <span className="badge mono">{voice.id.slice(0, 12)}</span>
                      </span>
                      <span
                        className="voice-card-summary"
                        style={{ maxHeight: 34, overflow: 'hidden' }}
                        title={voice.prompt || 'カスタムボイス'}
                      >
                        {voice.prompt || 'カスタムボイス'}
                      </span>
                    </button>
                    <div className="voice-card-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '2px 4px' }}
                        disabled={auditioningVoice !== null}
                        onClick={() => onAuditionVoice(voice.id, voice.displayName)}
                        title={`${voice.displayName} を試聴`}
                        aria-label={`${voice.displayName} を試聴`}
                      >
                        {isAuditioning ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '2px 4px' }}
                        disabled={deletingVoiceId !== null}
                        onClick={() => handleDeleteClick(voice.id)}
                        title="このカスタムボイスを削除"
                        aria-label={`${voice.displayName} を削除`}
                      >
                        {deletingVoiceId === voice.id ? (
                          <Loader2 size={12} className="spin" />
                        ) : (
                          <Trash2 size={12} />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}

            {filteredPrebuiltVoices.map((voice) => {
              const isSelected = voice.name.toLowerCase() === selectedVoice.toLowerCase();
              const isAuditioning = auditioningVoice === voice.name;
              return (
                <div key={voice.name} className={`voice-card ${isSelected ? 'selected' : ''}`}>
                  <button
                    type="button"
                    className="voice-card-select"
                    onClick={() => onSelectVoice(voice.name)}
                    aria-pressed={isSelected}
                  >
                    <span className="voice-card-name">{voice.name}</span>
                    <span className="voice-card-badges">
                      <span className="badge badge-accent">{voice.traitJa}</span>
                      <span className="badge">{voice.traitEn}</span>
                    </span>
                    <span className="voice-card-summary">{voice.summary}</span>
                  </button>
                  <div className="voice-card-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm touch-icon-button"
                      style={{ padding: '2px 5px' }}
                      disabled={auditioningVoice !== null}
                      onClick={() => onAuditionVoice(voice.name, voice.name)}
                      title={`${voice.name} を試聴`}
                      aria-label={`${voice.name} を試聴`}
                    >
                      {isAuditioning ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                    </button>
                  </div>
                </div>
              );
            })}
            {(category === 'all' || category === 'custom' ? filteredCustomVoices.length : 0) +
              filteredPrebuiltVoices.length ===
              0 && (
              <div className="section-hint" style={{ gridColumn: '1 / -1', padding: '10px 4px' }}>
                条件に一致するボイスが見つかりません。
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
