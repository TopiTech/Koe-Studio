import { Plus, Search, Star, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { VoicePreset } from '../../shared/types';

interface PresetSidebarProps {
  presets: VoicePreset[];
  activePresetId: string | null;
  onSelect: (preset: VoicePreset) => void;
  onCreateNew: () => void;
  onToggleFavorite: (preset: VoicePreset) => void;
}

type ShelfFilter = 'all' | 'fav' | 'multi';

export function PresetSidebar({
  presets,
  activePresetId,
  onSelect,
  onCreateNew,
  onToggleFavorite,
}: PresetSidebarProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ShelfFilter>('all');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return presets.filter((p) => {
      if (filter === 'fav' && !p.favorite) return false;
      if (filter === 'multi' && p.mode !== 'multi') return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.voiceName.toLowerCase().includes(q) ||
        p.speakers.some(
          (s) => s.voiceName.toLowerCase().includes(q) || s.label.toLowerCase().includes(q)
        ) ||
        p.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [presets, query, filter]);

  return (
    <aside className="pane preset-pane">
      <div className="pane-head">
        <h2 className="pane-title">プリセット ({presets.length})</h2>
        <button type="button" className="btn btn-primary btn-sm" onClick={onCreateNew}>
          <Plus size={14} />
          新規作成
        </button>
      </div>

      <div className="shelf-tools">
        <div className="search-input-wrap">
          <Search size={13} className="search-icon" />
          <input
            type="text"
            className="text-input search-input"
            placeholder="プリセット名・タグ・声で検索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="filter-row">
          <button
            type="button"
            className={`pill-tab ${filter === 'all' ? 'active' : ''}`}
            onClick={() => setFilter('all')}
          >
            すべて
          </button>
          <button
            type="button"
            className={`pill-tab ${filter === 'fav' ? 'active' : ''}`}
            onClick={() => setFilter('fav')}
          >
            ★ お気に入り
          </button>
          <button
            type="button"
            className={`pill-tab ${filter === 'multi' ? 'active' : ''}`}
            onClick={() => setFilter('multi')}
          >
            2話者
          </button>
        </div>
      </div>

      <div className="preset-list">
        {filtered.length === 0 ? (
          <div className="preset-empty" style={{ padding: 16, textAlign: 'center', color: 'var(--ink-secondary)', fontSize: 12.5 }}>
            一致するプリセットがありません。
          </div>
        ) : (
          filtered.map((preset) => {
            const isActive = preset.id === activePresetId;
            return (
              <div
                key={preset.id}
                role="button"
                tabIndex={0}
                className={`preset-item ${isActive ? 'active' : ''}`}
                onClick={() => onSelect(preset)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(preset);
                  }
                }}
              >
                <div className="preset-item-top">
                  <span className="preset-item-name">{preset.name}</span>
                  <button
                    type="button"
                    className={`star-btn ${preset.favorite ? 'fav' : ''}`}
                    title={preset.favorite ? 'お気に入り解除' : 'お気に入り登録'}
                    aria-label={`${preset.name} を${preset.favorite ? 'お気に入り解除' : 'お気に入り登録'}`}
                    aria-pressed={preset.favorite}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleFavorite(preset);
                    }}
                  >
                    <Star size={14} fill={preset.favorite ? 'currentColor' : 'none'} />
                  </button>
                </div>

                {preset.description && (
                  <div style={{ fontSize: 11.5, color: 'var(--ink-secondary)', lineHeight: 1.35 }}>
                    {preset.description}
                  </div>
                )}

                <div className="preset-item-meta">
                  {preset.mode === 'multi' ? (
                    <span className="badge badge-accent">
                      <Users size={11} style={{ marginRight: 3 }} />
                      {preset.speakers[0]?.voiceName} / {preset.speakers[1]?.voiceName}
                    </span>
                  ) : (
                    <span className="badge badge-accent">{preset.voiceName}</span>
                  )}
                  {preset.useTemperature && (
                    <span className="badge mono">T={preset.temperature.toFixed(2)}</span>
                  )}
                  {preset.tags.slice(0, 2).map((tag) => (
                    <span key={tag} className="badge">
                      #{tag}
                    </span>
                  ))}
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
