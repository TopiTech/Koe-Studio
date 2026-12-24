import { resolveStabilityRuntime, sanitizeStability } from './stability';
import type {
  DatasetFormatId,
  DatasetJobDetail,
  DatasetJobSummary,
  DatasetUtterance,
} from './types';

export interface DatasetFormatOption {
  id: DatasetFormatId;
  label: string;
  shortLabel: string;
  description: string;
  outputHint: string;
  requiresFfmpeg: boolean;
}

export const DATASET_FORMAT_CATALOG: DatasetFormatOption[] = [
  {
    id: 'sbv2',
    label: 'Style-Bert-VITS2',
    shortLabel: 'SBV2',
    description: 'Data/<speaker>/raw/ + esd.list (raw/id.wav|speaker|JP|text)',
    outputHint: '24kHz / 44.1kHz',
    requiresFfmpeg: false,
  },
  {
    id: 'gpt-sovits',
    label: 'GPT-SoVITS',
    shortLabel: 'GPT-SoVITS',
    description: 'wavs/ + train.list + 絶対パス置換用スクリプト (rewrite_paths.py)',
    outputHint: '24kHz',
    requiresFfmpeg: false,
  },
  {
    id: 'piper',
    label: 'Piper / LJSpeech',
    shortLabel: 'Piper',
    description: 'wavs/ + metadata.csv (2列) & metadata_ljspeech3.csv (3列)',
    outputHint: '22050Hz 必須',
    requiresFfmpeg: true,
  },
  {
    id: 'coeiroink',
    label: 'MYCOEIROINK / COEIROINK',
    shortLabel: 'COEIROINK',
    description: 'wavs/ + transcripts_utf8.txt (id:text)',
    outputHint: '44100Hz 必須',
    requiresFfmpeg: true,
  },
  {
    id: 'rvc',
    label: 'RVC',
    shortLabel: 'RVC',
    description: '個別クリップ clips/ + 0.3秒無音で結合した長尺WAV',
    outputHint: '24k / 40k / 48kHz',
    requiresFfmpeg: false,
  },
];

export const DEFAULT_DATASET_FORMATS: DatasetFormatId[] = ['sbv2', 'gpt-sovits', 'piper'];

export const DATASET_FORMAT_IDS: readonly DatasetFormatId[] = DATASET_FORMAT_CATALOG.map(
  (f) => f.id
);

export function isValidDatasetFormatId(value: string): value is DatasetFormatId {
  return DATASET_FORMAT_IDS.some((id) => id === value);
}

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeSpeakerSlug(input: string, fallback = 'speaker'): string {
  const clean = (raw: string) => {
    const normalized = raw
      .normalize('NFKC')
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[_-]+|[_-]+$/g, '')
      .slice(0, 40)
      .replace(/[_-]+$/g, '');
    if (!normalized) return '';
    return WINDOWS_RESERVED_NAME_RE.test(normalized) ? `spk_${normalized}` : normalized;
  };

  const primary = clean(input || '');
  if (primary) return primary;
  const secondary = clean(fallback || '');
  return secondary || 'speaker';
}

export function sanitizeListText(text: string): string {
  return text
    .replace(/\r\n|\r|\n|\t|\u0085|\u2028|\u2029/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\|/g, '｜')
    .trim();
}

export function sanitizeUtteranceId(id: string, fallback = 'utt'): string {
  const cleaned = String(id ?? '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^[-]+/, '')
    .slice(0, 64);
  if (!cleaned) return fallback;
  return WINDOWS_RESERVED_NAME_RE.test(cleaned) ? `utt_${cleaned}`.slice(0, 64) : cleaned;
}

export function buildSbv2EsdList(
  utterances: DatasetUtterance[],
  speakerSlug: string
): string {
  const slug = sanitizeSpeakerSlug(speakerSlug);
  const lines = utterances.map(
    (u) => `raw/${sanitizeUtteranceId(u.id)}.wav|${slug}|JP|${sanitizeListText(u.text)}`
  );
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function buildGptSovitsTrainList(
  utterances: DatasetUtterance[],
  speakerSlug: string
): string {
  const slug = sanitizeSpeakerSlug(speakerSlug);
  const lines = utterances.map(
    (u) => `wavs/${sanitizeUtteranceId(u.id)}.wav|${slug}|ja|${sanitizeListText(u.text)}`
  );
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function buildGptSovitsRewriteScript(speakerSlug: string): string {
  const slug = sanitizeSpeakerSlug(speakerSlug);
  return `#!/usr/bin/env python3
"""
Rewrite relative wavs/... paths in train.list to absolute paths for GPT-SoVITS.
Usage:
  python rewrite_paths.py [base_dir]
If base_dir is omitted, the directory containing this script is used.
Output: train_abs.list (UTF-8, LF)
"""
from pathlib import Path
import sys

script_dir = Path(__file__).resolve().parent
base_dir = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else script_dir
src = script_dir / "train.list"
dst = script_dir / "train_abs.list"

lines = []
for raw in src.read_text(encoding="utf-8").splitlines():
    if not raw.strip():
        continue
    parts = raw.split("|", 3)
    if len(parts) != 4:
        continue
    rel_path, speaker, lang, text = parts
    rel_candidate = Path(rel_path)
    if rel_candidate.is_absolute():
        continue
    abs_wav = (base_dir / rel_candidate).resolve()
    try:
        abs_wav.relative_to(base_dir)
    except ValueError:
        continue
    lines.append(f"{abs_wav.as_posix()}|{speaker}|{lang}|{text}")

with open(dst, "w", encoding="utf-8", newline="\\n") as f:
    f.write(("\\n".join(lines) + "\\n") if lines else "")
print(f"Wrote {len(lines)} lines for speaker '${slug}' -> {dst}")
`;
}

export function buildPiperMetadataCsv(utterances: DatasetUtterance[]): string {
  const lines = utterances.map((u) => `${sanitizeUtteranceId(u.id)}|${sanitizeListText(u.text)}`);
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function buildLjspeech3MetadataCsv(utterances: DatasetUtterance[]): string {
  const lines = utterances.map((u) => {
    const t = sanitizeListText(u.text);
    return `${sanitizeUtteranceId(u.id)}|${t}|${t}`;
  });
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function buildCoeiroinkTranscripts(utterances: DatasetUtterance[]): string {
  const lines = utterances.map((u) => `${sanitizeUtteranceId(u.id)}:${sanitizeListText(u.text)}`);
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function buildTranscriptsJsonl(utterances: DatasetUtterance[]): string {
  const lines = utterances.map((u) =>
    JSON.stringify({
      id: u.id,
      subset: u.subset,
      text: u.text,
      ...(u.kana ? { kana: u.kana } : {}),
      durationSec: u.durationSec ?? null,
      rmsDb: u.rmsDb ?? null,
      peakDb: u.peakDb ?? null,
      clippingRatio: u.clippingRatio ?? null,
      flags: u.flags,
    }).replace(/\u2028|\u2029/g, (ch) => (ch === '\u2028' ? '\\u2028' : '\\u2029'))
  );
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

export function buildDatasetManifest(
  job: DatasetJobSummary | DatasetJobDetail,
  selectedFormats: DatasetFormatId[],
  includedUtterances: DatasetUtterance[],
  exportOptions?: { sbv2SampleRate: number; rvcSampleRate: number; speakerSlug: string }
): string {
  const totalDurationSec = Number(
    includedUtterances.reduce((acc, u) => acc + (u.durationSec ?? 0), 0).toFixed(2)
  );
  const flaggedCount = includedUtterances.filter((u) => u.flags.length > 0).length;

  const safeSpeakerSlug = sanitizeSpeakerSlug(
    exportOptions?.speakerSlug ?? job.options.speakerSlug,
    job.options.speakerSlug
  );
  const manifest = {
    schemaVersion: 1,
    generatedBy: 'Koe Studio',
    exportedAt: new Date().toISOString(),
    jobId: job.id,
    jobStatus: job.status,
    speakerSlug: safeSpeakerSlug,
    selectedFormats,
    sampleRates: {
      master: 24000,
      sbv2: exportOptions?.sbv2SampleRate ?? job.options.sbv2SampleRate,
      gptSovits: 24000,
      piper: 22050,
      coeiroink: 44100,
      rvc: exportOptions?.rvcSampleRate ?? job.options.rvcSampleRate,
    },
    preset: job.preset,
    options: job.options,
    stats: {
      totalInJob: job.stats.total,
      includedCount: includedUtterances.length,
      failedInJob: job.stats.failed,
      flaggedInExport: flaggedCount,
      totalDurationSec,
    },
    corpusAttribution:
      includedUtterances.some((u) => u.subset !== 'custom') ||
      (includedUtterances.length === 0 && job.options.corpusPreset !== 'custom')
        ? {
            name: 'ITA Corpus (Inter-field Task Accelerating Corpus)',
            source: 'https://github.com/mmorise/ita-corpus',
            license: 'Public Domain (text only)',
          }
        : {
            name: 'Custom User Corpus',
            source: 'user-provided',
            license: 'User-provided',
          },
    termsNotice:
      'Gemini API Additional Terms of Service restrict using the Services to develop models that compete with Gemini API / Google AI Studio.',
    utterances: includedUtterances.map((u) => ({
      id: u.id,
      subset: u.subset,
      text: u.text,
      durationSec: u.durationSec ?? null,
      flags: u.flags,
    })),
  };

  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function buildDatasetReadme(
  job: DatasetJobSummary | DatasetJobDetail,
  selectedFormats: DatasetFormatId[],
  speakerSlug: string,
  sampleRates?: { sbv2SampleRate: number; rvcSampleRate: number }
): string {
  const safeSlug = sanitizeSpeakerSlug(speakerSlug, job.options.speakerSlug);
  const sbv2Rate = sampleRates?.sbv2SampleRate ?? job.options.sbv2SampleRate;
  const rvcRate = sampleRates?.rvcSampleRate ?? job.options.rvcSampleRate;
  const tempOverride = job.options.temperatureOverride;
  const hasTempOverride = typeof tempOverride === 'number' && Number.isFinite(tempOverride);
  const baseStability = sanitizeStability(job.preset.stability ?? null);
  const effectiveStability = {
    ...baseStability,
    temperatureCap: hasTempOverride
      ? Math.max(baseStability.temperatureCap, Math.max(0, Math.min(2, tempOverride)))
      : baseStability.temperatureCap,
  };
  const runtime = resolveStabilityRuntime({
    stability: effectiveStability,
    model: job.preset.model,
    mode: job.preset.mode,
    voiceName: job.preset.voiceName,
    speakers: [],
    controls: job.preset.controls,
    useManualStyleOverride: job.preset.useManualStyleOverride,
    manualStyleOverride: job.preset.manualStyleOverride,
    temperature: hasTempOverride ? tempOverride : job.preset.temperature,
    useTemperature: hasTempOverride ? true : job.preset.useTemperature,
  });
  const temperatureLabel =
    runtime.temperature === null ? 'default' : runtime.temperature.toFixed(2);
  const lines: string[] = [
    '============================================================',
    'Koe Studio - Voice Dataset Export',
    '============================================================',
    `Job ID:        ${job.id}`,
    `Preset Name:   ${job.preset.name}`,
    `Speaker Slug:  ${safeSlug}`,
    `Model:         ${job.preset.model}`,
    `Voice:         ${job.preset.voiceName}`,
    `Temperature:   ${temperatureLabel}`,
    `Corpus:        ${job.options.corpusPreset}`,
    `Formats:       ${selectedFormats.join(', ')}`,
    `Exported At:   ${new Date().toISOString()}`,
    '',
    '--- 共通ファイル ---',
    '- manifest.json      : プリセット複製・演出プロンプト・設定・統計情報',
    '- transcripts.jsonl  : 1行1発話の書き起こしと品質指標 (flags 等)',
    '- README.txt         : 本ファイル',
    '',
    '--- 同梱ツール別フォルダの使い方 ---',
  ];

  if (selectedFormats.includes('sbv2')) {
    lines.push(
      `[Style-Bert-VITS2] (${sbv2Rate}Hz / mono / 16bit)`,
      `  1. style-bert-vits2/Data/${safeSlug}/ を Style-Bert-VITS2 の Data/ 配下へコピー`,
      `  2. esd.list 内の形式は "raw/<id>.wav|${safeSlug}|JP|<text>" (UTF-8, LF)`,
      '  3. WebUI または preprocess_text.py から前処理を開始してください。',
      ''
    );
  }
  if (selectedFormats.includes('gpt-sovits')) {
    lines.push(
      '[GPT-SoVITS] (24000Hz / mono / 16bit)',
      '  1. gpt-sovits/ フォルダを学習環境の英数字パスに配置してください。',
      '  2. train.list は相対パス "wavs/<id>.wav|speaker|ja|text" です。',
      '  3. 絶対パスが必要な場合は gpt-sovits/ 内で "python rewrite_paths.py" を実行すると train_abs.list が生成されます。',
      ''
    );
  }
  if (selectedFormats.includes('piper')) {
    lines.push(
      '[Piper / LJSpeech] (22050Hz / mono / 16bit)',
      '  1. Piper 単話者形式: piper/metadata.csv (<id>|<text>, 2列)',
      '  2. Coqui TTS / VITS 等向け: piper/metadata_ljspeech3.csv (<id>|<text>|<text>, 3列)',
      '  3. 音声は Piper 標準の 22050Hz にリサンプリング済みです。',
      ''
    );
  }
  if (selectedFormats.includes('coeiroink')) {
    lines.push(
      '[MYCOEIROINK / COEIROINK] (44100Hz / mono / 16bit)',
      '  1. coeiroink/wavs/ に 44.1kHz / 16bit / mono の WAV を格納しています。',
      '  2. coeiroink/transcripts_utf8.txt は "<id>:<text>" (UTF-8, BOMなし) です。',
      ''
    );
  }
  if (selectedFormats.includes('rvc')) {
    lines.push(
      `[RVC] (${rvcRate}Hz / mono / 16bit)`,
      `  1. rvc/clips/ に個別発話 WAV、rvc/${safeSlug}_full.wav に 0.3秒無音挟みの結合 WAV を収録しています。`,
      '  2. RVC 学習ではテキスト書き起こしは不要です。',
      ''
    );
  }

  lines.push(
    '--- 品質フラグ (transcripts.jsonl / manifest.json) ---',
    '- too_short   : 文字数に対して音声が短すぎる（途中切れの疑い）',
    '- too_long    : 文字数に対して音声が長すぎる（余計な発話や無音残りの疑い）',
    '- near_silent : 音量が極端に小さい／無音',
    '- clipping    : 音割れ（クリッピング）率が高い',
    '',
    ...(job.options.corpusPreset !== 'custom'
      ? [
          '--- コーパス出典 ---',
          'ITA Corpus (Inter-field Task Accelerating Corpus)',
          'https://github.com/mmorise/ita-corpus (Public Domain / テキストのみ)',
          '',
        ]
      : ['--- コーパス出典 ---', 'ユーザー独自のカスタム台本', '']),
    '--- 利用規約上の注意 ---',
    'Gemini API 追加利用規約には「Gemini API や Google AI Studio と競合するモデルの開発に本サービスを使用してはならない」という制限があります。',
    '生成データの利用・モデル学習・配布が規約に適合するかの最終判断は利用者ご自身で行ってください。',
    ''
  );

  return lines.join('\n');
}
