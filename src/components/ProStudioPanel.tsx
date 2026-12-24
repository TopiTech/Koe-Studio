import {
  Activity,
  Check,
  Code2,
  Copy,
  Dices,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Target,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  fingerprintDistance,
  MAX_STABILITY_CANDIDATES,
  MAX_STABILITY_SEED,
  type StabilityRuntime,
} from '../../shared/stability';
import type { StabilitySettings, TakeRecord, VoiceFingerprint } from '../../shared/types';

export type ProTabId = 'stability' | 'prompt' | 'fingerprint';

interface ProStudioPanelProps {
  temperature: number;
  useTemperature: boolean;
  stability: StabilitySettings;
  stabilityPreview: StabilityRuntime;
  useManualStyleOverride: boolean;
  manualStyleOverride: string;
  compiledStyle: string;
  compiledPayloadPreview: string;
  activeTake: TakeRecord | null;
  previewFingerprint: VoiceFingerprint | null;
  compareFingerprint: VoiceFingerprint | null;
  compareLabel: string | null;
  canPinAnchor: boolean;
  updatingAnchor: boolean;
  onChangeTemperature: (temperature: number) => void;
  onChangeUseTemperature: (useTemperature: boolean) => void;
  onUpdateStability: (patch: Partial<StabilitySettings>) => void;
  onChangeManualOverride: (enabled: boolean, value?: string) => void;
  onPinAnchor: (take: TakeRecord) => void;
  onClearAnchor: () => void;
  onToast: (msg: string) => void;
}

const BAND_LABELS = [
  '100Hz',
  '150',
  '220',
  '330',
  '490',
  '720',
  '1.1k',
  '1.6k',
  '2.4k',
  '3.6k',
  '5.4k',
  '8kHz',
];

export function ProStudioPanel({
  temperature,
  useTemperature,
  stability,
  stabilityPreview,
  useManualStyleOverride,
  manualStyleOverride,
  compiledStyle,
  compiledPayloadPreview,
  activeTake,
  previewFingerprint,
  compareFingerprint,
  compareLabel,
  canPinAnchor,
  updatingAnchor,
  onChangeTemperature,
  onChangeUseTemperature,
  onUpdateStability,
  onChangeManualOverride,
  onPinAnchor,
  onClearAnchor,
  onToast,
}: ProStudioPanelProps) {
  const [tab, setTab] = useState<ProTabId>('stability');
  const [copiedKey, setCopiedKey] = useState<'style' | 'json' | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const currentFingerprint = previewFingerprint ?? activeTake?.fingerprint ?? null;
  const currentSourceLabel = previewFingerprint
    ? '試聴プレビュー'
    : activeTake
      ? activeTake.presetName
      : null;
  const anchorFingerprint = stability.anchorFingerprint;
  const overlayFingerprint = anchorFingerprint ?? compareFingerprint;
  const overlayLabel = anchorFingerprint
    ? '基準アンカー'
    : compareFingerprint
      ? compareLabel || '比較対象'
      : null;

  const anchorDistance = useMemo(() => {
    if (!currentFingerprint || !anchorFingerprint) return null;
    return fingerprintDistance(currentFingerprint, anchorFingerprint);
  }, [currentFingerprint, anchorFingerprint]);

  const compareDistance = useMemo(() => {
    if (!currentFingerprint || !compareFingerprint || anchorFingerprint) return null;
    return fingerprintDistance(currentFingerprint, compareFingerprint);
  }, [currentFingerprint, compareFingerprint, anchorFingerprint]);

  const maxBandValue = useMemo(() => {
    const values: number[] = [];
    if (currentFingerprint) values.push(...currentFingerprint.bandEnergies);
    if (overlayFingerprint) values.push(...overlayFingerprint.bandEnergies);
    const finiteValues = values.filter(Number.isFinite);
    return Math.max(0.18, ...finiteValues);
  }, [currentFingerprint, overlayFingerprint]);

  const copyText = async (text: string, key: 'style' | 'json', label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      if (!isMountedRef.current) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (isMountedRef.current) setCopiedKey(null);
      }, 1800);
      onToast(`${label}をコピーしました`);
    } catch {
      if (isMountedRef.current) {
        onToast('クリップボードへのコピーに失敗しました');
      }
    }
  };

  const handleRandomSeed = () => {
    const next = Math.floor(Math.random() * (MAX_STABILITY_SEED + 1));
    onUpdateStability({ seed: next });
    onToast(`シードを ${next} に設定しました`);
  };

  const activeDrift = anchorDistance ?? compareDistance;
  const driftExceeded =
    anchorDistance !== null && stability.driftGuard && anchorDistance > stability.maxDrift;
  const driftGaugePct =
    activeDrift !== null ? Math.min(100, Math.round((activeDrift / 0.6) * 100)) : 0;
  const thresholdPct = Math.min(100, Math.round((stability.maxDrift / 0.6) * 100));

  const tabOrder: Array<'stability' | 'prompt' | 'fingerprint'> = [
    'stability',
    'prompt',
    'fingerprint',
  ];
  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = tabOrder.indexOf(tab);
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabOrder.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabOrder.length - 1;
    else return;
    e.preventDefault();
    const nextTab = tabOrder[nextIdx];
    setTab(nextTab);
    document.getElementById(`pro-tab-${nextTab}`)?.focus();
  };

  return (
    <section className="pro-console" aria-label="プロモード詳細コンソール">
      <div className="pro-console-head">
        <div className="pro-console-title-wrap">
          <span className="pro-tag">PRO</span>
          <span className="pro-console-title">詳細コンソール</span>
        </div>

        <div
          className="pro-tabs"
          role="tablist"
          aria-label="プロ詳細タブ"
          onKeyDown={handleTabKeyDown}
        >
          <button
            type="button"
            role="tab"
            id="pro-tab-stability"
            aria-controls="pro-tabpanel-stability"
            aria-selected={tab === 'stability'}
            tabIndex={tab === 'stability' ? 0 : -1}
            className={`pro-tab ${tab === 'stability' ? 'active' : ''}`}
            onClick={() => setTab('stability')}
          >
            <SlidersHorizontal size={12} />
            安定化 & 生成
          </button>
          <button
            type="button"
            role="tab"
            id="pro-tab-prompt"
            aria-controls="pro-tabpanel-prompt"
            aria-selected={tab === 'prompt'}
            tabIndex={tab === 'prompt' ? 0 : -1}
            className={`pro-tab ${tab === 'prompt' ? 'active' : ''}`}
            onClick={() => setTab('prompt')}
          >
            <Code2 size={12} />
            プロンプト & API
          </button>
          <button
            type="button"
            role="tab"
            id="pro-tab-fingerprint"
            aria-controls="pro-tabpanel-fingerprint"
            aria-selected={tab === 'fingerprint'}
            tabIndex={tab === 'fingerprint' ? 0 : -1}
            className={`pro-tab ${tab === 'fingerprint' ? 'active' : ''}`}
            onClick={() => setTab('fingerprint')}
          >
            <Activity size={12} />
            声紋アナライザ
          </button>
        </div>
      </div>

      <div
        className="pro-console-body"
        role="tabpanel"
        id={`pro-tabpanel-${tab}`}
        aria-labelledby={`pro-tab-${tab}`}
      >
        {tab === 'stability' && (
          <div className="pro-stack">
            {/* Temperature */}
            <div className="pro-subblock">
              <div className="subblock-head">
                <span className="subblock-label">Temperature（表現のゆらぎ）</span>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={useTemperature}
                    onChange={(e) => onChangeUseTemperature(e.target.checked)}
                  />
                  <span className="toggle-track" aria-hidden="true" />
                  <span className="toggle-text">API送信</span>
                </label>
              </div>
              <div className="fader-row" style={{ opacity: useTemperature ? 1 : 0.45 }}>
                <div className="fader-top">
                  <span className="section-hint">
                    低いほど再現性が高く、高いほど抑揚の揺らぎが増えます（推奨 0.50〜1.00）
                  </span>
                  <span className="fader-readout mono">{temperature.toFixed(2)}</span>
                </div>
                <div className="fader-track-wrap">
                  <span className="fader-end mono">0.00</span>
                  <input
                    type="range"
                    className="studio-range"
                    aria-label="Temperature（表現のゆらぎ）"
                    min={0}
                    max={2}
                    step={0.05}
                    disabled={!useTemperature}
                    value={temperature}
                    onChange={(e) => onChangeTemperature(Number(e.target.value))}
                  />
                  <span className="fader-end right mono">2.00</span>
                </div>
              </div>
            </div>

            {/* Stability Controls */}
            <div className="pro-subblock">
              <div className="subblock-head">
                <span className="subblock-label">声質安定化（ブレ抑制）</span>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={stability.enabled}
                    onChange={(e) => onUpdateStability({ enabled: e.target.checked })}
                  />
                  <span className="toggle-track" aria-hidden="true" />
                  <span className="toggle-text">{stability.enabled ? '有効' : '無効'}</span>
                </label>
              </div>

              <fieldset
                disabled={!stability.enabled}
                className="pro-fieldset"
                style={{ opacity: stability.enabled ? 1 : 0.45 }}
              >
                <div className="status-chip-row">
                  <span className="badge badge-pro mono">
                    実効 T={stabilityPreview.temperature === null ? 'なし' : stabilityPreview.temperature.toFixed(2)}
                  </span>
                  <span className="badge mono">seed {stabilityPreview.seed ?? '—'}</span>
                  <span className="badge mono">候補 {stabilityPreview.candidates}本</span>
                  {anchorFingerprint ? (
                    <span className="badge badge-accent">
                      <ShieldCheck size={11} /> アンカー固定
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
                      value={stability.candidates}
                      onChange={(e) => onUpdateStability({ candidates: Number(e.target.value) })}
                    >
                      {Array.from({ length: MAX_STABILITY_CANDIDATES }, (_, i) => i + 1).map((n) => (
                        <option key={n} value={n}>
                          {n}本{n === 1 ? '（単発・最速）' : n === 3 ? '（推奨・中央値）' : ''}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="field-label" htmlFor="stability-seed">
                      固定シード（空欄で自動導出）
                    </label>
                    <div className="seed-input-row">
                      <input
                        id="stability-seed"
                        type="number"
                        min={0}
                        max={MAX_STABILITY_SEED}
                        step={1}
                        className="text-input mono"
                        placeholder={`自動: ${stabilityPreview.seed ?? ''}`}
                        value={stability.seed === null ? '' : String(stability.seed)}
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          if (raw === '') {
                            onUpdateStability({ seed: null });
                            return;
                          }
                          const parsed = Math.floor(Number(raw));
                          if (Number.isFinite(parsed)) {
                            onUpdateStability({
                              seed: Math.max(0, Math.min(MAX_STABILITY_SEED, parsed)),
                            });
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-sm btn-icon"
                        onClick={handleRandomSeed}
                        title="ランダムシードを生成"
                        aria-label="ランダムシードを生成"
                      >
                        <Dices size={13} />
                      </button>
                      {stability.seed !== null && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm btn-icon"
                          onClick={() => onUpdateStability({ seed: null })}
                          title="自動導出に戻す"
                          aria-label="自動導出に戻す"
                        >
                          <RotateCcw size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="fader-row">
                  <div className="fader-top">
                    <span className="section-hint">
                      Temperature 上限（0.00 で完全固定・最も安定）
                    </span>
                    <span className="fader-readout mono">
                      {stability.temperatureCap.toFixed(2)}
                    </span>
                  </div>
                  <div className="fader-track-wrap">
                    <span className="fader-end mono">0.00</span>
                    <input
                      type="range"
                      className="studio-range"
                      aria-label="Temperature 上限"
                      min={0}
                      max={1}
                      step={0.05}
                      value={stability.temperatureCap}
                      onChange={(e) =>
                        onUpdateStability({ temperatureCap: Number(e.target.value) })
                      }
                    />
                    <span className="fader-end right mono">1.00</span>
                  </div>
                  <div className="inline-actions-row">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onUpdateStability({ temperatureCap: 0 })}
                      disabled={stability.temperatureCap === 0}
                    >
                      0.00 に固定（完全決定論）
                    </button>
                  </div>
                </div>

                <div className="checkbox-stack">
                  <label className="manual-style-toggle">
                    <input
                      type="checkbox"
                      checked={stability.loudnessNormalize}
                      onChange={(e) =>
                        onUpdateStability({ loudnessNormalize: e.target.checked })
                      }
                    />
                    ラウドネス・無音トリムを統一する（推奨）
                  </label>
                  <label className="manual-style-toggle">
                    <input
                      type="checkbox"
                      checked={stability.driftGuard}
                      onChange={(e) => onUpdateStability({ driftGuard: e.target.checked })}
                    />
                    声紋ドリフトガード（アンカー / 候補中央値で逸脱検知）
                  </label>
                </div>

                <div className="fader-row" style={{ opacity: stability.driftGuard ? 1 : 0.45 }}>
                  <div className="fader-top">
                    <span className="section-hint">許容ドリフトしきい値（小さいほど厳格）</span>
                    <span className="fader-readout mono">{stability.maxDrift.toFixed(2)}</span>
                  </div>
                  <div className="fader-track-wrap">
                    <span className="fader-end mono">0.10</span>
                    <input
                      type="range"
                      className="studio-range"
                      aria-label="許容ドリフトしきい値"
                      min={0.1}
                      max={0.6}
                      step={0.01}
                      disabled={!stability.driftGuard}
                      value={stability.maxDrift}
                      onChange={(e) => onUpdateStability({ maxDrift: Number(e.target.value) })}
                    />
                    <span className="fader-end right mono">0.60</span>
                  </div>
                </div>

                {anchorFingerprint && (
                  <div className="anchor-summary-bar">
                    <span className="section-hint mono">
                      基準声紋: 重心 {Math.round(anchorFingerprint.spectralCentroidHz)}Hz / ピッチ{' '}
                      {Math.round(anchorFingerprint.pitchMedianHz)}Hz
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={updatingAnchor}
                      onClick={onClearAnchor}
                    >
                      アンカー解除
                    </button>
                  </div>
                )}

                <div className="section-hint">
                  候補数×生成回数分のAPIリクエストを消費します。Temperature 0.00 のときは決定論的なため自動で1本になります。
                </div>
              </fieldset>
            </div>
          </div>
        )}

        {tab === 'prompt' && (
          <div className="pro-stack">
            <div className="pro-subblock">
              <div className="subblock-head">
                <label className="manual-style-toggle">
                  <input
                    type="checkbox"
                    checked={useManualStyleOverride}
                    onChange={(e) =>
                      onChangeManualOverride(
                        e.target.checked,
                        manualStyleOverride || compiledStyle
                      )
                    }
                  />
                  演出プロンプトを手動で直接上書きする
                </label>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() =>
                    void copyText(
                      useManualStyleOverride && manualStyleOverride.trim()
                        ? manualStyleOverride
                        : compiledStyle,
                      'style',
                      '演出プロンプト'
                    )
                  }
                >
                  {copiedKey === 'style' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'style' ? 'コピー済' : 'コピー'}
                </button>
              </div>

              {useManualStyleOverride ? (
                <>
                  <textarea
                    className="text-area mono"
                    aria-label="演出プロンプト手動上書き"
                    style={{ minHeight: 84, fontSize: 12 }}
                    value={manualStyleOverride}
                    onChange={(e) => onChangeManualOverride(true, e.target.value)}
                    placeholder="Gemini TTS に渡すスタイル指示を直接入力"
                  />
                  {!manualStyleOverride.trim() && (
                    <div className="section-hint">
                      空欄の間は自動生成プロンプトが適用されます: {compiledStyle}
                    </div>
                  )}
                </>
              ) : (
                <div className="compiled-preview">{compiledStyle}</div>
              )}
            </div>

            <div className="pro-subblock">
              <div className="subblock-head">
                <span className="subblock-label">API 送信ペイロード（generateContent）</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void copyText(compiledPayloadPreview, 'json', 'JSONペイロード')}
                >
                  {copiedKey === 'json' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'json' ? 'コピー済' : 'JSONコピー'}
                </button>
              </div>
              <pre className="compiled-preview payload-preview">{compiledPayloadPreview}</pre>
            </div>
          </div>
        )}

        {tab === 'fingerprint' && (
          <div className="pro-stack">
            {!currentFingerprint && !overlayFingerprint ? (
              <div className="analyzer-empty">
                <Activity size={18} />
                <div>
                  音声を生成するか履歴からテイクを選ぶと、12バンドスペクトル包絡・ピッチ・ドリフト距離を可視化できます。
                </div>
              </div>
            ) : (
              <>
                <div className="analyzer-head">
                  <div className="analyzer-legend">
                    {currentFingerprint && (
                      <span className="legend-item">
                        <span className="legend-swatch current" />
                        {currentSourceLabel || '現在のテイク'}
                      </span>
                    )}
                    {overlayFingerprint && overlayLabel && (
                      <span className="legend-item">
                        <span className="legend-swatch overlay" />
                        {overlayLabel}
                      </span>
                    )}
                  </div>

                  {!previewFingerprint && activeTake?.fingerprint && canPinAnchor && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={updatingAnchor}
                      onClick={() => onPinAnchor(activeTake)}
                    >
                      <Target size={12} />
                      このテイクをアンカーに固定
                    </button>
                  )}
                </div>

                {/* 12-band spectral envelope chart */}
                <div className="spectrum-chart" role="img" aria-label="12バンド声紋スペクトル包絡">
                  {BAND_LABELS.map((label, idx) => {
                    const curVal = currentFingerprint?.bandEnergies[idx] ?? 0;
                    const ovVal = overlayFingerprint?.bandEnergies[idx] ?? 0;
                    const curPct = Math.round((curVal / maxBandValue) * 100);
                    const ovPct = Math.round((ovVal / maxBandValue) * 100);
                    return (
                      <div key={label} className="spectrum-col" title={`${label}: ${(curVal * 100).toFixed(1)}%${overlayFingerprint ? ` / ${overlayLabel}: ${(ovVal * 100).toFixed(1)}%` : ''}`}>
                        <div className="spectrum-track">
                          {overlayFingerprint && (
                            <div
                              className="spectrum-bar overlay"
                              style={{ height: `${Math.max(2, ovPct)}%` }}
                            />
                          )}
                          {currentFingerprint && (
                            <div
                              className="spectrum-bar current"
                              style={{ height: `${Math.max(2, curPct)}%` }}
                            />
                          )}
                        </div>
                        <span className="spectrum-label mono">{label}</span>
                      </div>
                    );
                  })}
                </div>

                {/* Drift gauge */}
                {activeDrift !== null && (
                  <div className="drift-meter-box">
                    <div className="subblock-head" style={{ marginBottom: 6 }}>
                      <span className="subblock-label">
                        {anchorDistance !== null ? 'アンカーからのドリフト距離' : `${compareLabel || '比較対象'}との距離`}
                      </span>
                      <span className={`badge mono ${driftExceeded ? 'badge-warn' : 'badge-accent'}`}>
                        {driftExceeded ? <ShieldAlert size={11} /> : <ShieldCheck size={11} />}
                        {activeDrift.toFixed(3)}
                        {anchorDistance !== null ? ` / 上限 ${stability.maxDrift.toFixed(2)}` : ''}
                      </span>
                    </div>
                    <div className="drift-gauge-track">
                      <div
                        className={`drift-gauge-fill ${driftExceeded ? 'warn' : ''}`}
                        style={{ width: `${driftGaugePct}%` }}
                      />
                      {anchorDistance !== null && (
                        <div
                          className="drift-gauge-threshold"
                          style={{ left: `${thresholdPct}%` }}
                          title={`上限 ${stability.maxDrift.toFixed(2)}`}
                        />
                      )}
                    </div>
                  </div>
                )}

                {/* Numeric telemetry grid */}
                {currentFingerprint && (
                  <div className="telemetry-grid">
                    <div className="telemetry-cell">
                      <span className="telemetry-label">ピッチ中央値</span>
                      <span className="telemetry-value mono">
                        {currentFingerprint.pitchMedianHz > 0
                          ? `${Math.round(currentFingerprint.pitchMedianHz)} Hz`
                          : '無声'}
                      </span>
                    </div>
                    <div className="telemetry-cell">
                      <span className="telemetry-label">ピッチ幅 (IQR)</span>
                      <span className="telemetry-value mono">
                        {currentFingerprint.pitchIqrSemitones.toFixed(2)} 半音
                      </span>
                    </div>
                    <div className="telemetry-cell">
                      <span className="telemetry-label">スペクトル重心</span>
                      <span className="telemetry-value mono">
                        {Math.round(currentFingerprint.spectralCentroidHz)} Hz
                      </span>
                    </div>
                    <div className="telemetry-cell">
                      <span className="telemetry-label">RMS / Peak</span>
                      <span className="telemetry-value mono">
                        {currentFingerprint.rmsDb.toFixed(1)} / {currentFingerprint.peakDb.toFixed(1)} dB
                      </span>
                    </div>
                    <div className="telemetry-cell">
                      <span className="telemetry-label">ZCR (ゼロ交差率)</span>
                      <span className="telemetry-value mono">{currentFingerprint.zcr.toFixed(4)}</span>
                    </div>
                    <div className="telemetry-cell">
                      <span className="telemetry-label">長さ</span>
                      <span className="telemetry-value mono">
                        {currentFingerprint.durationSec.toFixed(2)} s
                      </span>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
