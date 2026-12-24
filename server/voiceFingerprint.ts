import { extractPcmFromWav } from './audio';
import { FINGERPRINT_BAND_COUNT } from '../shared/stability';
import type { VoiceFingerprint } from '../shared/types';

const ACTIVE_RMS_THRESHOLD = 10 ** (-45 / 20);
const MIN_F0_HZ = 70;
const MAX_F0_HZ = 400;
const MIN_VOICED_CORRELATION = 0.5;
const MIN_CENTROID_HZ = 80;
const MAX_PITCH_FRAMES = 80;
const MAX_ANALYZED_SPECTRAL_FRAMES = 240;
const PITCH_ANALYSIS_RATE = 24000;

/** In-place iterative radix-2 Cooley-Tukey FFT. Length must be a power of two. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  // Bit reversal
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < len / 2; k++) {
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + len / 2] * curRe - im[i + k + len / 2] * curIm;
        const vIm = re[i + k + len / 2] * curIm + im[i + k + len / 2] * curRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + len / 2] = uRe - vRe;
        im[i + k + len / 2] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function toDb(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return -96;
  return Number((20 * Math.log10(value)).toFixed(2));
}

/**
 * Computes a compact, deterministic acoustic fingerprint of a rendered take.
 * The features deliberately ignore duration and absolute loudness (both are
 * normalized elsewhere) and focus on timbre + prosody traits that make a voice
 * recognizable: spectral envelope, brightness, pitch center and pitch spread.
 */
export function computeVoiceFingerprint(wavBuffer: Buffer): VoiceFingerprint {
  const { pcm, sampleRate, channels, bitDepth, audioFormat } = extractPcmFromWav(wavBuffer);
  if (
    audioFormat !== 1 ||
    bitDepth !== 16 ||
    channels < 1 ||
    sampleRate < 8000 ||
    sampleRate > 192000
  ) {
    return emptyFingerprint();
  }
  const frameCount = Math.floor(pcm.length / 2 / channels);
  if (frameCount === 0) {
    return emptyFingerprint();
  }

  const mono = new Float64Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += pcm.readInt16LE((i * channels + c) * 2) / 32768;
    }
    mono[i] = sum / channels;
  }

  // Active (non-silent) region
  const windowSamples = Math.max(1, Math.round(sampleRate * 0.01));
  let activeStart = -1;
  let activeEnd = -1;
  for (let startIdx = 0; startIdx < frameCount; startIdx += windowSamples) {
    const stopIdx = Math.min(frameCount, startIdx + windowSamples);
    let sumSq = 0;
    for (let i = startIdx; i < stopIdx; i++) sumSq += mono[i] * mono[i];
    if (Math.sqrt(sumSq / (stopIdx - startIdx)) > ACTIVE_RMS_THRESHOLD) {
      if (activeStart === -1) activeStart = startIdx;
      activeEnd = stopIdx;
    }
  }
  if (activeStart === -1) {
    activeStart = 0;
    activeEnd = frameCount;
  }
  const activeLen = activeEnd - activeStart;

  // Global stats over the active region
  let sumSq = 0;
  let peak = 0;
  let zeroCrossings = 0;
  for (let i = activeStart; i < activeEnd; i++) {
    const v = mono[i];
    sumSq += v * v;
    const abs = Math.abs(v);
    if (abs > peak) peak = abs;
    if (i > activeStart && ((mono[i - 1] < 0 && v >= 0) || (mono[i - 1] >= 0 && v < 0))) {
      zeroCrossings += 1;
    }
  }
  const rms = Math.sqrt(sumSq / Math.max(1, activeLen));
  const zcr = Number((zeroCrossings / Math.max(1, activeLen - 1)).toFixed(4));

  // Spectral envelope (accumulated power over Hann-windowed frames)
  const fftSize = activeLen >= 2048 ? 2048 : activeLen >= 1024 ? 1024 : activeLen >= 512 ? 512 : 256;
  const hop = Math.max(1, Math.floor(fftSize / 2));
  const power = new Float64Array(fftSize / 2 + 1);
  const window = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / fftSize);
  }
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  let analyzedFrames = 0;
  const maxSpectralOffset = activeEnd - fftSize;
  const spectralSpan = maxSpectralOffset - activeStart;
  const spectralStride =
    spectralSpan > hop
      ? Math.max(
          hop,
          Math.floor(spectralSpan / Math.max(1, MAX_ANALYZED_SPECTRAL_FRAMES - 1))
        )
      : hop;
  for (let offset = activeStart; offset <= maxSpectralOffset; offset += spectralStride) {
    let frameSumSq = 0;
    for (let i = 0; i < fftSize; i++) {
      const s = mono[offset + i];
      frameSumSq += s * s;
      re[i] = s * window[i];
      im[i] = 0;
    }
    if (Math.sqrt(frameSumSq / fftSize) <= ACTIVE_RMS_THRESHOLD && analyzedFrames > 0) continue;
    fft(re, im);
    for (let k = 0; k <= fftSize / 2; k++) {
      power[k] += re[k] * re[k] + im[k] * im[k];
    }
    analyzedFrames += 1;
  }
  // Very short clips: analyze the whole active region zero-padded
  if (analyzedFrames === 0 && activeLen > 0) {
    for (let i = 0; i < fftSize; i++) {
      const s = activeStart + i < activeEnd ? mono[activeStart + i] : 0;
      re[i] = s * window[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k <= fftSize / 2; k++) {
      power[k] += re[k] * re[k] + im[k] * im[k];
    }
    analyzedFrames = 1;
  }

  const binHz = sampleRate / fftSize;
  const upperHz = Math.min(8000, (sampleRate / 2) * 0.96);
  const bandEnergies = new Array<number>(FINGERPRINT_BAND_COUNT).fill(0);
  const bandEdges: number[] = [];
  if (upperHz > MIN_CENTROID_HZ) {
    for (let b = 0; b <= FINGERPRINT_BAND_COUNT; b++) {
      const ratio = b / FINGERPRINT_BAND_COUNT;
      bandEdges.push(MIN_CENTROID_HZ * (upperHz / MIN_CENTROID_HZ) ** ratio);
    }
  }

  let totalPower = 0;
  let weightedHz = 0;
  if (bandEdges.length === FINGERPRINT_BAND_COUNT + 1) {
    for (let k = 1; k <= fftSize / 2; k++) {
      const hz = k * binHz;
      if (hz < MIN_CENTROID_HZ || hz > upperHz) continue;
      const p = power[k];
      if (!Number.isFinite(p) || p <= 0) continue;
      totalPower += p;
      weightedHz += hz * p;
      let bandIdx = FINGERPRINT_BAND_COUNT - 1;
      for (let b = 0; b < FINGERPRINT_BAND_COUNT; b++) {
        if (hz <= bandEdges[b + 1]) {
          bandIdx = b;
          break;
        }
      }
      bandEnergies[bandIdx] += p;
    }
  }

  const normalizedBands =
    totalPower > 0
      ? bandEnergies.map((v) => Number((v / totalPower).toFixed(6)))
      : new Array<number>(FINGERPRINT_BAND_COUNT).fill(0);
  const spectralCentroidHz = totalPower > 0 ? Number((weightedHz / totalPower).toFixed(1)) : 0;

  // Pitch (autocorrelation on evenly spaced frames; decimate high-rate audio to
  // bound CPU cost while preserving the >=32ms analysis window)
  const decimation = Math.max(1, Math.round(sampleRate / PITCH_ANALYSIS_RATE));
  const pitchRate = sampleRate / decimation;
  const pitchWindow = Math.max(768, Math.round(pitchRate * 0.032));
  const lagMin = Math.max(1, Math.floor(pitchRate / MAX_F0_HZ));
  const lagMax = Math.min(pitchWindow - 2, Math.ceil(pitchRate / MIN_F0_HZ));
  const pitchSamples: number[] = [];
  const requiredSamples = pitchWindow * decimation;
  if (activeLen >= requiredSamples) {
    const usable = activeLen - requiredSamples;
    const stride = Math.max(
      Math.floor(requiredSamples / 2),
      Math.floor(usable / Math.max(1, MAX_PITCH_FRAMES - 1)) || 1
    );
    for (let offset = activeStart; offset + requiredSamples <= activeEnd; offset += stride) {
      let mean = 0;
      for (let i = 0; i < pitchWindow; i++) mean += mono[offset + i * decimation];
      mean /= pitchWindow;
      const frame = new Float64Array(pitchWindow);
      let frameSumSq = 0;
      for (let i = 0; i < pitchWindow; i++) {
        const v = mono[offset + i * decimation] - mean;
        frame[i] = v;
        frameSumSq += v * v;
      }
      if (Math.sqrt(frameSumSq / pitchWindow) <= ACTIVE_RMS_THRESHOLD) continue;
      if (frameSumSq <= 1e-9) continue;

      let bestLag = -1;
      let bestCorr = 0;
      for (let lag = lagMin; lag <= lagMax; lag++) {
        let corr = 0;
        let overlapEnergy = 0;
        for (let i = 0; i + lag < pitchWindow; i++) {
          corr += frame[i] * frame[i + lag];
          overlapEnergy += frame[i] * frame[i];
        }
        const denominator = Math.sqrt(frameSumSq * Math.max(1e-9, overlapEnergy));
        const norm = corr / denominator;
        if (norm > bestCorr) {
          bestCorr = norm;
          bestLag = lag;
        }
      }
      if (bestLag > 0 && bestCorr >= MIN_VOICED_CORRELATION) {
        const f0 = pitchRate / bestLag;
        if (f0 >= MIN_F0_HZ && f0 <= MAX_F0_HZ) {
          pitchSamples.push(f0);
        }
      }
      if (pitchSamples.length >= MAX_PITCH_FRAMES * 2) break;
    }
  }

  const pitchMedianHz = pitchSamples.length > 0 ? Number(median(pitchSamples).toFixed(1)) : 0;
  let pitchIqrSemitones = 0;
  if (pitchSamples.length >= 3) {
    const sorted = [...pitchSamples].sort((a, b) => a - b);
    const q25 = quantile(sorted, 0.25);
    const q75 = quantile(sorted, 0.75);
    if (q25 > 0 && q75 > 0) {
      pitchIqrSemitones = Number(Math.max(0, 12 * Math.log2(q75 / q25)).toFixed(3));
    }
  }

  return {
    version: 1,
    durationSec: Number((frameCount / sampleRate).toFixed(2)),
    rmsDb: toDb(rms),
    peakDb: toDb(peak),
    spectralCentroidHz,
    zcr,
    pitchMedianHz,
    pitchIqrSemitones,
    bandEnergies: normalizedBands,
  };
}

export function emptyFingerprint(): VoiceFingerprint {
  return {
    version: 1,
    durationSec: 0,
    rmsDb: -96,
    peakDb: -96,
    spectralCentroidHz: 0,
    zcr: 0,
    pitchMedianHz: 0,
    pitchIqrSemitones: 0,
    bandEnergies: new Array<number>(FINGERPRINT_BAND_COUNT).fill(0),
  };
}
