import { EMOTION_OPTIONS, ROLE_OPTIONS } from './catalog';
import {
  canonicalEmotionIds,
  canonicalizeText,
  isSpeakerLabelValid,
  MAX_SPEAKER_LABEL_LENGTH,
  resolveSpeakerName,
  resolveSpeakerNames,
  resolveStabilityRuntime,
  sanitizeSpeakerLabel,
} from './stability';

export {
  isSpeakerLabelValid,
  MAX_SPEAKER_LABEL_LENGTH,
  resolveSpeakerName,
  resolveSpeakerNames,
  sanitizeSpeakerLabel,
};
import type { SpeakerMode, SpeakerSlot, StabilitySettings, VoiceControls } from './types';

const PACE_MAP: Record<number, string> = {
  [-2]: 'very slow, deliberate pacing with generous pauses',
  [-1]: 'unhurried, measured pacing',
  0: 'natural conversational pacing',
  1: 'brisk, upbeat pacing',
  2: 'fast, energetic rapid-fire pacing',
};

const TONE_MAP: Record<number, string> = {
  [-2]: 'deep, low-pitched, resonant timbre',
  [-1]: 'slightly lower, mellow and grounded tone',
  0: 'balanced natural vocal register',
  1: 'bright, clear, slightly lifted tone',
  2: 'very bright, radiant, high-clarity tone',
};

const ENERGY_MAP: Record<number, string> = {
  [-2]: 'soft whispered delivery, very gentle volume',
  [-1]: 'quiet, subdued, relaxed vocal energy',
  0: 'moderate, steady vocal projection',
  1: 'confident, projected, lively energy',
  2: 'high-energy, passionate, strong projection',
};

const EXPRESSIVENESS_MAP: Record<number, string> = {
  [-2]: 'flat, deadpan, minimal pitch variation',
  [-1]: 'restrained, subtle inflection',
  0: 'natural, well-balanced inflection',
  1: 'expressive, dynamic intonation',
  2: 'highly dramatic, theatrical, vivid emotional range',
};

const INTIMACY_MAP: Record<number, string> = {
  [-1]: 'close-mic, intimate proximity as if speaking right beside the listener',
  0: 'clean studio broadcast distance',
  1: 'open hall announcement projection',
};

export function clampSlider(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return Math.max(min, Math.min(max, 0));
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Compiles intuitive UI controls into a concise, effective natural-language style string
 * used in Gemini 3.8 speechMetadata.style and Gemini 2.5 Director's Notes.
 */
export function compileStyleInstruction(
  controls: VoiceControls,
  useManualOverride = false,
  manualOverride = ''
): string {
  if (useManualOverride && typeof manualOverride === 'string' && manualOverride.trim()) {
    // Canonicalize whitespace so re-saved/imported overrides stay byte-identical.
    return canonicalizeText(manualOverride);
  }

  const segments: string[] = [];

  const roleId = typeof controls?.role === 'string' ? controls.role : '';
  const roleOpt = ROLE_OPTIONS.find((r) => r.id === roleId);
  if (roleOpt && roleOpt.promptEn) {
    segments.push(`Role: ${roleOpt.promptEn}`);
  }

  // Emotion selection order must never change the prompt text (voice drift guard).
  const emotions = canonicalEmotionIds(controls?.emotions);
  const emotionPrompts = emotions
    .map((id) => EMOTION_OPTIONS.find((e) => e.id === id)?.promptEn)
    .filter((v): v is string => Boolean(v));
  if (emotionPrompts.length > 0) {
    segments.push(`Mood: ${emotionPrompts.join('; ')}`);
  }

  segments.push(`Pace: ${PACE_MAP[clampSlider(Number(controls?.pace ?? 0), -2, 2)]}`);
  segments.push(`Tone: ${TONE_MAP[clampSlider(Number(controls?.pitchTone ?? 0), -2, 2)]}`);
  segments.push(`Energy: ${ENERGY_MAP[clampSlider(Number(controls?.energy ?? 0), -2, 2)]}`);
  segments.push(
    `Inflection: ${EXPRESSIVENESS_MAP[clampSlider(Number(controls?.expressiveness ?? 0), -2, 2)]}`
  );

  const intimacy = clampSlider(Number(controls?.intimacy ?? 0), -1, 1);
  if (intimacy !== 0) {
    segments.push(`Presence: ${INTIMACY_MAP[intimacy]}`);
  }

  const accent = canonicalizeText(controls?.accent);
  if (accent) {
    segments.push(`Accent/Diction: ${accent}`);
  }

  const customStyle = canonicalizeText(controls?.customStyle);
  if (customStyle) {
    segments.push(`Direction: ${customStyle}`);
  }

  return segments.join('. ');
}

export interface ParsedDialogueLine {
  speaker: string;
  text: string;
}

/**
 * Parses multi-speaker script lines formatted as "Speaker: dialogue text" (supports both : and ：).
 * When speakers are configured, only lines matching a configured speaker label switch turns;
 * lines like "時刻は12:30です" or "注意: テスト" attach to the previous speaker (or first speaker).
 * Continuation lines without a speaker prefix attach to the previous speaker (or first speaker).
 */
export function parseDialogueScript(script: string, speakers: SpeakerSlot[]): ParsedDialogueLine[] {
  const validLabels = resolveSpeakerNames(Array.isArray(speakers) ? speakers : []);
  const fallbackSpeaker = validLabels[0] || 'Speaker1';
  const hasConfiguredSpeakers = validLabels.length > 0;
  const lines = script
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const result: ParsedDialogueLine[] = [];

  for (const line of lines) {
    const match = line.match(/^([^:：]{1,32}?)\s*[:：]\s*(.+)$/);
    let matchedLabel: string | undefined;
    let dialogueText = '';

    if (match) {
      const rawSpeaker = match[1].trim();
      const candidateText = match[2].trim();
      const found = validLabels.find((l) => l.toLowerCase() === rawSpeaker.toLowerCase());
      if (found) {
        matchedLabel = found;
        dialogueText = candidateText;
      } else if (!hasConfiguredSpeakers) {
        matchedLabel = rawSpeaker;
        dialogueText = candidateText;
      }
    }

    if (matchedLabel !== undefined) {
      result.push({ speaker: matchedLabel, text: dialogueText });
    } else if (result.length > 0) {
      result[result.length - 1].text += `\n${line}`;
    } else {
      result.push({ speaker: fallbackSpeaker, text: line });
    }
  }

  return result;
}

export function isGemini38Family(model: string): boolean {
  const lower = model.toLowerCase();
  return lower.includes('gemini-3.8') || lower.includes('gemini-3.1');
}

export function isCustomVoiceId(voiceName: string): boolean {
  return voiceName.trim().startsWith('voice_');
}

function buildVoiceConfig(voiceName: string): Record<string, unknown> {
  const trimmed = voiceName.trim();
  if (isCustomVoiceId(trimmed)) {
    return { voice: trimmed };
  }
  return {
    prebuiltVoiceConfig: {
      voiceName: trimmed,
    },
  };
}

export interface CompiledGeminiPayload {
  contents: Array<{
    parts: Array<{
      text: string;
      speechMetadata?: {
        style?: string;
        speaker?: string;
      };
    }>;
  }>;
  generationConfig: {
    responseModalities: ['AUDIO'];
    temperature?: number;
    seed?: number;
    speechConfig: Record<string, unknown>;
  };
  compiledStyle: string;
  /** Resolved anti-variance parameters used for this payload */
  stability: {
    applied: boolean;
    seed: number | null;
    temperature: number | null;
    candidates: number;
  };
}

/**
 * Builds the exact Gemini REST generateContent payload adapted to both:
 * - Gemini 3.8 / 3.1 TTS models (supports speechMetadata.style and speechMetadata.speaker)
 * - Gemini 2.5 Preview TTS models (uses Director's Notes framing in text prompt)
 */
export function buildGeminiTtsPayload(params: {
  model: string;
  mode: SpeakerMode;
  voiceName: string;
  speakers: SpeakerSlot[];
  temperature: number;
  useTemperature: boolean;
  controls: VoiceControls;
  useManualStyleOverride: boolean;
  manualStyleOverride: string;
  script: string;
  stability?: StabilitySettings | null;
}): CompiledGeminiPayload {
  const compiledStyle = compileStyleInstruction(
    params.controls,
    params.useManualStyleOverride,
    params.manualStyleOverride
  );
  const runtime = resolveStabilityRuntime({
    stability: params.stability ?? null,
    model: params.model,
    mode: params.mode,
    voiceName: params.voiceName,
    speakers: params.speakers,
    controls: params.controls,
    useManualStyleOverride: params.useManualStyleOverride,
    manualStyleOverride: params.manualStyleOverride,
    temperature: params.temperature,
    useTemperature: params.useTemperature,
  });
  const use38 = isGemini38Family(params.model);
  const trimmedScript = params.script.trim();

  let contents: CompiledGeminiPayload['contents'];
  let speechConfig: Record<string, unknown>;

  if (params.mode === 'multi' && Array.isArray(params.speakers) && params.speakers.length >= 2) {
    const activeSpeakers = params.speakers.slice(0, 2);
    const speakerNames = resolveSpeakerNames(activeSpeakers);
    speechConfig = {
      multiSpeakerVoiceConfig: {
        speakerVoiceConfigs: activeSpeakers.map((s, i) => ({
          speaker: speakerNames[i],
          voiceConfig: buildVoiceConfig(s.voiceName),
        })),
      },
    };

    const rawParsedLines = parseDialogueScript(trimmedScript, activeSpeakers);
    const parsedLines =
      rawParsedLines.length > 0
        ? rawParsedLines
        : [{ speaker: speakerNames[0], text: trimmedScript }];

    if (use38) {
      const styleBySpeaker = new Map(
        activeSpeakers.map((s, i) => [
          speakerNames[i].toLowerCase(),
          canonicalizeText(s.styleNote),
        ])
      );
      contents = [
        {
          parts: parsedLines.map((line) => {
            const perSpeakerNote = styleBySpeaker.get(line.speaker.toLowerCase());
            const combinedStyle = [compiledStyle, perSpeakerNote].filter(Boolean).join('. ');
            return {
              text: line.text,
              speechMetadata: {
                speaker: line.speaker,
                ...(combinedStyle ? { style: combinedStyle } : {}),
              },
            };
          }),
        },
      ];
    } else {
      const speakerNotes = activeSpeakers
        .map((s, i) => `- ${speakerNames[i]}: ${canonicalizeText(s.styleNote) || 'natural delivery'}`)
        .join('\n');
      const dialogueBody = parsedLines.map((l) => `${l.speaker}: ${l.text}`).join('\n');
      const prompt = [
        '### DIRECTOR NOTES',
        compiledStyle,
        speakerNotes,
        '',
        '### TRANSCRIPT',
        `TTS the following conversation between ${speakerNames.join(' and ')}:`,
        dialogueBody,
      ].join('\n');
      contents = [{ parts: [{ text: prompt }] }];
    }
  } else {
    speechConfig = {
      voiceConfig: buildVoiceConfig(params.voiceName),
    };

    if (use38) {
      contents = [
        {
          parts: [
            {
              text: trimmedScript,
              ...(compiledStyle ? { speechMetadata: { style: compiledStyle } } : {}),
            },
          ],
        },
      ];
    } else {
      const prompt = [
        '### DIRECTOR NOTES',
        compiledStyle || 'Natural, clear speech.',
        '',
        '### TRANSCRIPT',
        'Read aloud the following transcript exactly as written:',
        trimmedScript,
      ].join('\n');
      contents = [{ parts: [{ text: prompt }] }];
    }
  }

  const generationConfig: CompiledGeminiPayload['generationConfig'] = {
    responseModalities: ['AUDIO'],
    speechConfig,
  };

  if (runtime.temperature !== null) {
    // Always sent explicitly while stability is enabled: omitting temperature
    // makes the API fall back to its high-variance default sampling.
    generationConfig.temperature = runtime.temperature;
  }
  if (runtime.seed !== null) {
    generationConfig.seed = runtime.seed;
  }

  return {
    contents,
    generationConfig,
    compiledStyle,
    stability: {
      applied: runtime.applied,
      seed: runtime.seed,
      temperature: runtime.temperature,
      candidates: runtime.candidates,
    },
  };
}
