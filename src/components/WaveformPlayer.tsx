import { Download, Pause, Play, Repeat, Volume2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { TakeRecord, VoiceFingerprint } from '../../shared/types';

export interface ComparePair {
  a: TakeRecord | null;
  b: TakeRecord | null;
  activeSlot: 'a' | 'b' | null;
  onSelectSlot: (slot: 'a' | 'b') => void;
  onClear: () => void;
}

interface WaveformPlayerProps {
  audioUrl: string | null;
  title: string;
  subtitle?: string;
  downloadName?: string;
  autoPlayKey?: string | number;
  proMode?: boolean;
  fingerprint?: VoiceFingerprint | null;
  comparePair?: ComparePair | null;
  togglePlaySignal?: number;
}

const SPEEDS = [0.75, 1, 1.25, 1.5];

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00.0';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const tenth = Math.floor((sec % 1) * 10);
  return `${m}:${String(s).padStart(2, '0')}.${tenth}`;
}

function getAudioContextCtor(): (new () => AudioContext) | null {
  if (typeof window === 'undefined') return null;
  if (typeof window.AudioContext === 'function') {
    return window.AudioContext;
  }
  if ('webkitAudioContext' in window) {
    const candidate = (window as { webkitAudioContext?: unknown }).webkitAudioContext;
    if (typeof candidate === 'function') {
      return candidate as new () => AudioContext;
    }
  }
  return null;
}

export function WaveformPlayer({
  audioUrl,
  title,
  subtitle,
  downloadName = 'gemini-tts.wav',
  autoPlayKey,
  proMode = false,
  fingerprint = null,
  comparePair = null,
  togglePlaySignal = 0,
}: WaveformPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [peaks, setPeaks] = useState<number[]>([]);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const [speedIdx, setSpeedIdx] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [canvasRevision, setCanvasRevision] = useState(0);
  const speedRef = useRef(SPEEDS[1]);
  const prevToggleSignalRef = useRef(togglePlaySignal);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    speedRef.current = SPEEDS[speedIdx];
  }, [speedIdx]);

  // Observe canvas container resize so waveform stays sharp
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      setCanvasRevision((v) => v + 1);
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  // Decode audio peaks for waveform canvas
  useEffect(() => {
    setCurrentTime(0);
    setDuration(0);
    setPlaying(false);
    setAudioError(null);

    if (!audioUrl) {
      const el = audioRef.current;
      if (el) {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
      setPeaks([]);
      return;
    }

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 30000);
    let cancelled = false;
    let activeCtx: AudioContext | null = null;
    (async () => {
      try {
        const res = await fetch(audioUrl, { signal: controller.signal });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const arrayBuf = await res.arrayBuffer();
        if (cancelled) return;
        const AudioCtx = getAudioContextCtor();
        if (!AudioCtx) {
          setPeaks([]);
          return;
        }
        activeCtx = new AudioCtx();
        const decoded = await activeCtx.decodeAudioData(arrayBuf.slice(0));
        if (cancelled) return;
        if (decoded.numberOfChannels === 0) {
          setPeaks([]);
          return;
        }

        const channel = decoded.getChannelData(0);
        const barCount = 96;
        const step = Math.max(1, Math.floor(channel.length / barCount));
        const nextPeaks: number[] = [];
        for (let i = 0; i < barCount; i++) {
          let max = 0;
          const start = i * step;
          const end = Math.min(channel.length, start + step);
          for (let j = start; j < end; j++) {
            const v = Math.abs(channel[j]);
            if (v > max) max = v;
          }
          nextPeaks.push(max);
        }
        const ceiling = Math.max(0.15, ...nextPeaks);
        setPeaks(nextPeaks.map((p) => Math.max(0.06, p / ceiling)));
      } catch {
        if (!cancelled) {
          setPeaks([]);
        }
      } finally {
        window.clearTimeout(timeoutId);
        if (activeCtx) {
          const ctxToClose = activeCtx;
          activeCtx = null;
          await ctxToClose.close().catch(() => undefined);
        }
      }
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
      controller.abort();
      if (activeCtx) {
        const ctxToClose = activeCtx;
        activeCtx = null;
        void ctxToClose.close().catch(() => undefined);
      }
    };
  }, [audioUrl]);

  // Auto-play newly generated take (skip initial mount when autoPlayKey is 0 / empty)
  useEffect(() => {
    if (!audioUrl || !autoPlayKey) return;
    const el = audioRef.current;
    if (!el) return;
    if (el.readyState > 0) {
      el.currentTime = 0;
    }
    el.playbackRate = speedRef.current;
    el.play().catch(() => {
      // Browser autoplay policy may block until user interaction
    });
  }, [audioUrl, autoPlayKey]);

  // Sync playback rate & loop
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.loop = loop;
    el.playbackRate = SPEEDS[speedIdx];
  }, [loop, speedIdx]);

  // External Spacebar toggle
  useEffect(() => {
    if (togglePlaySignal === prevToggleSignalRef.current) return;
    prevToggleSignalRef.current = togglePlaySignal;
    const el = audioRef.current;
    if (!el || !audioUrl) return;
    if (el.paused) {
      setAudioError(null);
      el.play().catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (isMountedRef.current) {
          setAudioError('音声の再生を開始できませんでした。');
        }
      });
    } else {
      el.pause();
    }
  }, [togglePlaySignal, audioUrl]);

  // Draw waveform canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 320;
    const height = canvas.clientHeight || 76;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#0c1016';
    ctx.fillRect(0, 0, width, height);

    // Center hairline
    ctx.fillStyle = '#1f2937';
    ctx.fillRect(0, Math.floor(height / 2), width, 1);

    const sourceBars = peaks.length > 0 ? peaks : Array.from({ length: 64 }, () => 0.08);
    const progress =
      duration > 0 && Number.isFinite(currentTime)
        ? Math.max(0, Math.min(1, currentTime / duration))
        : 0;
    const availableWidth = Math.max(1, width - 16);
    const gap = sourceBars.length <= Math.floor((availableWidth + 2) / 3) ? 2 : 1;
    const maxBars = Math.max(1, Math.floor((availableWidth + gap) / (1 + gap)));
    const barCount = Math.min(sourceBars.length, maxBars);
    const bars = Array.from({ length: barCount }, (_, i) => {
      const start = Math.floor((i * sourceBars.length) / barCount);
      const end = Math.floor(((i + 1) * sourceBars.length) / barCount);
      let max = 0;
      for (let j = start; j < end; j++) {
        max = Math.max(max, sourceBars[j]);
      }
      return max;
    });
    const barWidth = (availableWidth - gap * (barCount - 1)) / barCount;
    const headX = 8 + progress * availableWidth;

    bars.forEach((amp, i) => {
      const x = 8 + i * (barWidth + gap);
      const barH = Math.max(4, amp * (height - 16));
      const y = (height - barH) / 2;
      ctx.fillStyle = audioUrl
        ? x <= headX
          ? '#2dd4bf'
          : '#334155'
        : '#1e293b';
      ctx.fillRect(x, y, barWidth, barH);
    });

    if (audioUrl && duration > 0) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(headX - 1, 4, 2, height - 8);
    }
  }, [peaks, currentTime, duration, audioUrl, canvasRevision]);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el || !audioUrl) return;
    if (el.paused) {
      setAudioError(null);
      el.play().catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (isMountedRef.current) {
          setAudioError('音声の再生を開始できませんでした。');
        }
      });
    } else {
      el.pause();
    }
  };

  const handleSeek = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const el = audioRef.current;
    const canvas = canvasRef.current;
    if (!el || !canvas || !duration || !Number.isFinite(el.duration) || el.duration <= 0) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(
      0,
      Math.min(1, (e.clientX - rect.left - 8) / Math.max(1, rect.width - 16))
    );
    el.currentTime = ratio * el.duration;
    setCurrentTime(el.currentTime);
  };

  const handleSeekKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    const el = audioRef.current;
    if (!el || !audioUrl || !duration || !Number.isFinite(el.duration) || el.duration <= 0) return;
    const step = e.shiftKey ? 5 : 2;
    let nextTime: number | null = null;
    if (e.key === 'ArrowLeft') {
      nextTime = Math.max(0, el.currentTime - step);
    } else if (e.key === 'ArrowRight') {
      nextTime = Math.min(el.duration, el.currentTime + step);
    } else if (e.key === 'Home') {
      nextTime = 0;
    } else if (e.key === 'End') {
      nextTime = el.duration;
    }
    if (nextTime !== null) {
      e.preventDefault();
      el.currentTime = nextTime;
      setCurrentTime(nextTime);
    }
  };

  const hasCompare = Boolean(comparePair && (comparePair.a || comparePair.b));
  const durationDiff =
    comparePair?.a && comparePair?.b
      ? comparePair.b.durationSec - comparePair.a.durationSec
      : null;

  return (
    <div className="player-deck">
      {hasCompare && comparePair && (
        <div className="compare-bar" role="group" aria-label="A/Bテイク比較">
          <div className="compare-slots">
            <button
              type="button"
              className={`compare-slot-btn ${comparePair.activeSlot === 'a' ? 'active-a' : ''}`}
              disabled={!comparePair.a}
              onClick={() => comparePair.onSelectSlot('a')}
              title="Aテイクを再生 (Alt+A)"
            >
              <span className="compare-letter">A</span>
              <span className="compare-slot-text">
                {comparePair.a
                  ? `${comparePair.a.voiceSummary} · ${comparePair.a.durationSec.toFixed(1)}s`
                  : '未設定'}
              </span>
            </button>
            <button
              type="button"
              className={`compare-slot-btn ${comparePair.activeSlot === 'b' ? 'active-b' : ''}`}
              disabled={!comparePair.b}
              onClick={() => comparePair.onSelectSlot('b')}
              title="Bテイクを再生 (Alt+B)"
            >
              <span className="compare-letter">B</span>
              <span className="compare-slot-text">
                {comparePair.b
                  ? `${comparePair.b.voiceSummary} · ${comparePair.b.durationSec.toFixed(1)}s`
                  : '未設定'}
              </span>
            </button>
          </div>
          <div className="compare-bar-end">
            {durationDiff !== null && (
              <span className="compare-diff mono">
                Δ{durationDiff >= 0 ? '+' : ''}
                {durationDiff.toFixed(1)}s
              </span>
            )}
            <button
              type="button"
              className="compare-clear-btn"
              onClick={comparePair.onClear}
              title="A/B比較を解除"
              aria-label="A/B比較を解除"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      <div className="player-meta-row">
        <div>
          <div className="player-title">{title}</div>
          {subtitle && <div className="player-subtitle">{subtitle}</div>}
        </div>
        <div className="player-time mono">
          {formatTime(currentTime)} / {formatTime(duration)}
        </div>
      </div>

      <canvas
        ref={canvasRef}
        className="waveform-canvas"
        role="slider"
        tabIndex={audioUrl ? 0 : -1}
        aria-label="音声の再生位置"
        aria-valuemin={0}
        aria-valuemax={Number(duration.toFixed(1))}
        aria-valuenow={Number(currentTime.toFixed(1))}
        aria-valuetext={`${formatTime(currentTime)} / ${formatTime(duration)}`}
        onClick={handleSeek}
        onKeyDown={handleSeekKeyDown}
        title={
          audioUrl
            ? 'クリックまたは左右矢印キーで再生位置を移動'
            : '音声を生成すると波形が表示されます'
        }
      />

      {audioError && (
        <div style={{ fontSize: 11.5, color: '#ff9b93' }} role="alert">
          {audioError}
        </div>
      )}

      <audio
        ref={audioRef}
        src={audioUrl || undefined}
        onPlay={() => {
          setAudioError(null);
          setPlaying(true);
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => {
          setPlaying(false);
          if (audioUrl) {
            setAudioError('音声ファイルの読み込みに失敗しました。');
          }
        }}
        onTimeUpdate={(e) => {
          if (Number.isFinite(e.currentTarget.currentTime)) {
            setCurrentTime(e.currentTarget.currentTime);
          }
        }}
        onLoadedMetadata={(e) => {
          e.currentTarget.playbackRate = speedRef.current;
          setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0);
        }}
      />

      <div className="player-controls">
        <div className="player-transport">
          <button
            type="button"
            className={`player-btn-dark ${playing ? 'active' : ''}`}
            onClick={togglePlay}
            disabled={!audioUrl}
          >
            {playing ? <Pause size={14} /> : <Play size={14} />}
            {playing ? '停止' : '再生'}
          </button>

          <button
            type="button"
            className={`player-btn-dark ${loop ? 'active' : ''}`}
            aria-pressed={loop}
            onClick={() => setLoop((v) => !v)}
            disabled={!audioUrl}
            title="ループ再生"
          >
            <Repeat size={13} />
            ループ
          </button>

          <button
            type="button"
            className="player-btn-dark mono"
            aria-label={`再生速度 ${SPEEDS[speedIdx].toFixed(2).replace(/\.00$/, '.0')}倍`}
            onClick={() => setSpeedIdx((i) => (i + 1) % SPEEDS.length)}
            disabled={!audioUrl}
            title="再生速度を切り替え"
          >
            <Volume2 size={13} />
            {SPEEDS[speedIdx].toFixed(2).replace(/\.00$/, '.0')}x
          </button>
        </div>

        {audioUrl && (
          <a
            href={audioUrl}
            download={downloadName}
            className="player-btn-dark"
            style={{ textDecoration: 'none' }}
          >
            <Download size={13} />
            WAV保存
          </a>
        )}
      </div>

      {proMode && fingerprint && (
        <div className="player-telemetry mono" aria-label="音響テレメトリ">
          <span>RMS {fingerprint.rmsDb.toFixed(1)}dB</span>
          <span>Peak {fingerprint.peakDb.toFixed(1)}dB</span>
          <span>
            F0 {fingerprint.pitchMedianHz > 0 ? `${Math.round(fingerprint.pitchMedianHz)}Hz` : '—'}
          </span>
          <span>Centroid {Math.round(fingerprint.spectralCentroidHz)}Hz</span>
        </div>
      )}
    </div>
  );
}
