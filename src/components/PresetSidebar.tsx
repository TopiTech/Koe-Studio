import { PanelLeftClose, Plus, Search, ShieldCheck, Star, Users } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { VoicePreset } from '../../shared/types';

interface PresetSidebarProps {
  presets: VoicePreset[];
  activePresetId: string | null;
  proMode: boolean;
  onSelect: (preset: VoicePreset) => void;
  onCreateNew: () => void;
  onToggleFavorite: (preset: VoicePreset) => void;
  onCollapse: () => void;
}

type ShelfFilter = 'all' | 'fav' | 'multi';
type ShelfSort = 'updated' | 'fav' | 'name';

function isShelfSort(value: string): value is ShelfSort {
  return value === 'updated' || value === 'fav' || value === 'name';
}

function safeTimestamp(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export function PresetSidebar({
  presets,
  activePresetId,
  proMode,
  onSelect,
  onCreateNew,
  onToggleFavorite,
  onCollapse,
}: PresetSidebarProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ShelfFilter>('all');
  const [sort, setSort] = useState<ShelfSort>('updated');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = presets.filter((p) => {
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

    const sorted = [...list];
    if (sort === 'name') {
      sorted.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    } else if (sort === 'fav') {
      sorted.sort((a, b) => {
        if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
        return safeTimestamp(b.updatedAt) - safeTimestamp(a.updatedAt);
      });
    } else {
      sorted.sort((a, b) => safeTimestamp(b.updatedAt) - safeTimestamp(a.updatedAt));
    }
    return sorted;
  }, [presets, query, filter, sort]);

  return (
    <aside className="pane preset-pane">
      <div className="pane-head">
        <div className="pane-head-left">
          <h2 className="pane-title">プリセット</h2>
          <span className="count-pill mono">{presets.length}</span>
        </div>
        <div className="pane-head-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={onCreateNew}>
            <Plus size={13} />
            新規
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon sidebar-collapse-btn"
            onClick={onCollapse}
            title="サイドバーを折りたたむ"
            aria-label="サイドバーを折りたたむ"
          >
            <PanelLeftClose size={14} />
          </button>
        </div>
      </div>

      <div className="shelf-tools">
        <div className="search-input-wrap">
          <Search size={13} className="search-icon" />
          <input
            type="text"
            className="text-input search-input"
            placeholder="名前・タグ・声で検索"
            aria-label="プリセットを検索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="filter-sort-row">
          <div className="filter-row" role="group" aria-label="プリセットフィルタ">
            <button
              type="button"
              className={`pill-tab ${filter === 'all' ? 'active' : ''}`}
              aria-pressed={filter === 'all'}
              onClick={() => setFilter('all')}
            >
              すべて
            </button>
            <button
              type="button"
              className={`pill-tab ${filter === 'fav' ? 'active' : ''}`}
              aria-pressed={filter === 'fav'}
              aria-label="お気に入りのみ"
              onClick={() => setFilter('fav')}
            >
              ★
            </button>
            <button
              type="button"
              className={`pill-tab ${filter === 'multi' ? 'active' : ''}`}
              aria-pressed={filter === 'multi'}
              onClick={() => setFilter('multi')}
            >
              対談
            </button>
          </div>

          <select
            className="sort-select"
            aria-label="並び替え"
            value={sort}
            onChange={(e) => {
              if (isShelfSort(e.target.value)) {
                setSort(e.target.value);
              }
            }}
          >
            <option value="updated">更新順</option>
            <option value="fav">★優先</option>
            <option value="name">名前順</option>
          </select>
        </div>
      </div>

      <div className="preset-list">
        {filtered.length === 0 ? (
          <div className="preset-empty">一致するプリセットがありません。</div>
        ) : (
          filtered.map((preset) => {
            const isActive = preset.id === activePresetId;
            return (
              <div key={preset.id} className={`preset-item ${isActive ? 'active' : ''}`}>
                <button
                  type="button"
                  className="preset-item-select"
                  onClick={() => onSelect(preset)}
                  aria-current={isActive ? 'true' : undefined}
                >
                  <span className="preset-item-top">
                    <span className="preset-item-name">{preset.name}</span>
                  </span>

                  {preset.description && (
                    <span className="preset-item-desc">{preset.description}</span>
                  )}

                  <span className="preset-item-meta">
                    {preset.mode === 'multi' ? (
                      <span className="badge badge-accent">
                        <Users size={10} style={{ marginRight: 3 }} />
                        {preset.speakers[0]?.voiceName} / {preset.speakers[1]?.voiceName}
                      </span>
                    ) : (
                      <span className="badge badge-accent">{preset.voiceName}</span>
                    )}
                    {preset.stability?.anchorFingerprint && (
                      <span
                        className="badge badge-subtle"
                        role="img"
                        aria-label="声紋アンカー固定済み"
                        title="声紋アンカー固定済み"
                      >
                        <ShieldCheck size={10} />
                      </span>
                    )}
                    {proMode && preset.useTemperature && (
                      <span className="badge mono">T={preset.temperature.toFixed(2)}</span>
                    )}
                  </span>
                </button>
                <button
                  type="button"
                  className={`star-btn preset-star-btn ${preset.favorite ? 'fav' : ''}`}
                  title={preset.favorite ? 'お気に入り解除' : 'お気に入り登録'}
                  aria-label={`${preset.name} を${preset.favorite ? 'お気に入り解除' : 'お気に入り登録'}`}
                  aria-pressed={preset.favorite}
                  onClick={() => onToggleFavorite(preset)}
                >
                  <Star size={13} fill={preset.favorite ? 'currentColor' : 'none'} />
                </button>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
