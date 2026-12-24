import { Keyboard, X } from 'lucide-react';
import { useEffect, useRef, type RefObject } from 'react';
import { useModalFocusTrap } from './modalFocus';

interface ShortcutsModalProps {
  onClose: () => void;
  returnFocusTo?: RefObject<HTMLElement | null>;
}

const SHORTCUT_ITEMS: Array<{ keys: string[]; label: string }> = [
  { keys: ['Ctrl', 'Enter'], label: '音声を生成' },
  { keys: ['Ctrl', 'S'], label: '現在のプリセットを保存' },
  { keys: ['Space'], label: '音声の再生 / 一時停止（入力欄フォーカス外）' },
  { keys: ['Alt', 'P'], label: '標準モード / プロモードを切り替え' },
  { keys: ['Alt', 'A'], label: 'A/B比較の A テイクへ切り替え' },
  { keys: ['Alt', 'B'], label: 'A/B比較の B テイクへ切り替え' },
  { keys: ['Esc'], label: '開いているメニュー・ダイアログを閉じる' },
];

export function ShortcutsModal({ onClose, returnFocusTo }: ShortcutsModalProps) {
  const backdropMouseDownRef = useRef(false);
  const containerRef = useModalFocusTrap<HTMLDivElement>(returnFocusTo);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      ref={containerRef}
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shortcuts-modal-title"
      onMouseDown={(e) => {
        backdropMouseDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropMouseDownRef.current && e.target === e.currentTarget) {
          onClose();
        }
        backdropMouseDownRef.current = false;
      }}
    >
      <div className="modal-card modal-narrow" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <h2 id="shortcuts-modal-title" className="modal-title">
              <Keyboard size={16} />
              キーボードショートカット
            </h2>
            <div className="section-hint" style={{ marginTop: 2 }}>
              macOS では Ctrl の代わりに Cmd を使用できます
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onClose}
            aria-label="閉じる"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="shortcut-list">
            {SHORTCUT_ITEMS.map((item) => (
              <div key={item.label} className="shortcut-row">
                <span className="shortcut-label">{item.label}</span>
                <span className="shortcut-keys">
                  {item.keys.map((key) => (
                    <kbd key={key} className="kbd mono">
                      {key}
                    </kbd>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
