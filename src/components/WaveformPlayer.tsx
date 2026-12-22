import { Download, Pause, Play, Repeat, Volume2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

interface WaveformPlayerProps {
  audioUrl: string | null;
  title: string;
  subtitle?: string;
  downloadName?: string;
  autoPlayKey?: string | number;
}

const SPEEDS = [0.75, 1, 1.25, 1.5];

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00.0';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const tenth = Math.floor((sec % 1) * 10);
  return `${m}:${String(s).padStart(2, '0')}.${tenth}`;
}

export function WaveformPlayer({
  audioUrl,
  title,
  subtitle,
  downloadName = 'gemini-tts.wav',
  autoPlayKey,
}: WaveformPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [peaks, setPeaks] = useState<number[]>([]);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const [speedIdx, setSpeedIdx] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  // Decode audio peaks for waveform canvas
  useEffect(() => {
    if (!audioUrl) {
      setPeaks([]);
      setCurrentTime(0);
      setDuration(0);
      setPlaying(false);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(audioUrl);
        const arrayBuf = await res.arrayBuffer();
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new AudioCtx();
        const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
        await ctx.close();
        if (cancelled) return;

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
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [audioUrl]);

  // Auto-play newly generated take
  useEffect(() => {
    if (!audioUrl || autoPlayKey === undefined) return;
    const el = audioRef.current;
    if (!el) return;
    el.currentTime = 0;
    el.playbackRate = SPEEDS[speedIdx];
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

  // Draw waveform canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 320;
    const height = canvas.clientHeight || 76;
    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#10161d';
    ctx.fillRect(0, 0, width, height);

    // Center hairline
    ctx.fillStyle = '#1e2936';
    ctx.fillRect(0, Math.floor(height / 2), width, 1);

    const bars = peaks.length > 0 ? peaks : Array.from({ length: 64 }, () => 0.08);
    const progress = duration > 0 ? Math.min(1, currentTime / duration) : 0;
    const gap = 2;
    const barWidth = Math.max(1.5, (width - 16 - gap * (bars.length - 1)) / bars.length);

    bars.forEach((amp, i) => {
      const x = 8 + i * (barWidth + gap);
      const barH = Math.max(4, amp * (height - 16));
      const y = (height - barH) / 2;
      const ratio = i / bars.length;
      ctx.fillStyle = audioUrl
        ? ratio <= progress
          ? '#4589ff'
          : '#3c4d63'
        : '#232f3e';
      ctx.fillRect(x, y, barWidth, barH);
    });

    if (audioUrl && duration > 0) {
      const headX = 8 + progress * (width - 16);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(headX - 1, 4, 2, height - 8);
    }
  }, [peaks, currentTime, duration, audioUrl]);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el || !audioUrl) return;
    if (el.paused) {
      el.play().catch(() => undefined);
    } else {
      el.pause();
    }
  };

  const handleSeek = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const el = audioRef.current;
    const canvas = canvasRef.current;
    if (!el || !canvas || !duration) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    el.currentTime = ratio * duration;
    setCurrentTime(el.currentTime);
  };

  return (
    <div className="player-deck">
      <div className="player-meta-row">
        <div>
          <div className="player-title">{title}</div>
          {subtitle && <div>{subtitle}</div>}
        </div>
        <div className="mono">
          {formatTime(currentTime)} / {formatTime(duration)}
        </div>
      </div>

      <canvas
        ref={canvasRef}
        className="waveform-canvas"
        onClick={handleSeek}
        title={audioUrl ? 'クリックして再生位置を移動' : '音声を生成すると波形が表示されます'}
      />

      <audio
        ref={audioRef}
        src={audioUrl || undefined}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
      />

      <div className="player-controls">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
    </div>
  );
}
