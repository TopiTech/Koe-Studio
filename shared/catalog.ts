import { cloneStability, DEFAULT_STABILITY } from './stability';
import type { PrebuiltVoiceInfo, TtsModelOption, VoiceControls, VoicePreset } from './types';

export const DEFAULT_TTS_MODELS: TtsModelOption[] = [
  {
    id: 'gemini-3.8-flash-tts',
    displayName: 'Gemini 3.8 Flash TTS',
    badge: '推奨',
    description: '高表現力・最新のTTSモデル。細かな演出指示やボーカルタグに強い',
    family: 'gemini-3.8',
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    displayName: 'Gemini 3.8 Flash Lite TTS',
    badge: '高速',
    description: '軽量・低遅延な3.8系TTS。大量の試聴や素早い反復に最適',
    family: 'gemini-3.8',
  },
  {
    id: 'gemini-3.1-flash-tts-preview',
    displayName: 'Gemini 3.1 Flash TTS Preview',
    badge: 'Preview',
    description: '3.1世代のFlash TTSプレビューモデル',
    family: 'gemini-3.1',
  },
  {
    id: 'gemini-2.5-flash-preview-tts',
    displayName: 'Gemini 2.5 Flash Preview TTS',
    badge: '2.5 Flash',
    description: 'ディレクターズ・ノート形式で幅広く使われる定番TTSモデル',
    family: 'gemini-2.5',
  },
  {
    id: 'gemini-2.5-pro-preview-tts',
    displayName: 'Gemini 2.5 Pro Preview TTS',
    badge: '2.5 Pro',
    description: '長文や複雑な抑揚コントロールに強いPro品質TTSモデル',
    family: 'gemini-2.5',
  },
];

export const PREBUILT_VOICES: PrebuiltVoiceInfo[] = [
  { name: 'Kore', traitEn: 'Firm', traitJa: '芯のある', category: 'firm', summary: '明瞭で信頼感のあるしっかりした声' },
  { name: 'Puck', traitEn: 'Upbeat', traitJa: '軽快', category: 'bright', summary: 'テンポよく親しみやすい陽気な声' },
  { name: 'Zephyr', traitEn: 'Bright', traitJa: '明るい', category: 'bright', summary: '抜けが良く爽やかなトーン' },
  { name: 'Charon', traitEn: 'Informative', traitJa: '知的', category: 'clear', summary: '落ち着いた解説・ドキュメンタリー向け' },
  { name: 'Fenrir', traitEn: 'Excitable', traitJa: 'エネルギッシュ', category: 'expressive', summary: '熱量と躍動感のあるダイナミックな声' },
  { name: 'Leda', traitEn: 'Youthful', traitJa: '若々しい', category: 'bright', summary: 'みずみずしく軽やかな響き' },
  { name: 'Orus', traitEn: 'Firm', traitJa: '重厚', category: 'firm', summary: '安定感と説得力のある落ち着いた声' },
  { name: 'Aoede', traitEn: 'Breezy', traitJa: '爽やか', category: 'warm', summary: '軽やかで自然な会話向きの声' },
  { name: 'Callirrhoe', traitEn: 'Easy-going', traitJa: '穏やか', category: 'warm', summary: '肩の力が抜けたリラックスした語り口' },
  { name: 'Autonoe', traitEn: 'Bright', traitJa: '華やか', category: 'bright', summary: '晴れやかで聞き取りやすいトーン' },
  { name: 'Enceladus', traitEn: 'Breathy', traitJa: '息混じり', category: 'soft', summary: '繊細で空気感のあるささやき寄り' },
  { name: 'Iapetus', traitEn: 'Clear', traitJa: 'クリア', category: 'clear', summary: '輪郭がはっきりしたアナウンス向き' },
  { name: 'Umbriel', traitEn: 'Easy-going', traitJa: '自然体', category: 'warm', summary: '気さくで聞き疲れしないトーン' },
  { name: 'Algieba', traitEn: 'Smooth', traitJa: '滑らか', category: 'warm', summary: '角のない上品で滑らかな響き' },
  { name: 'Despina', traitEn: 'Smooth', traitJa: 'しっとり', category: 'soft', summary: '柔らかく優雅なナレーション向き' },
  { name: 'Erinome', traitEn: 'Clear', traitJa: '端正', category: 'clear', summary: '雑味のない澄んだ発音' },
  { name: 'Algenib', traitEn: 'Gravelly', traitJa: 'ハスキー', category: 'expressive', summary: '少し掠れた渋みのある個性派' },
  { name: 'Rasalgethi', traitEn: 'Informative', traitJa: '解説向き', category: 'clear', summary: '論理的で聞きやすいニュース・教材向き' },
  { name: 'Laomedeia', traitEn: 'Upbeat', traitJa: '快活', category: 'bright', summary: '明るく弾むようなポジティブな声' },
  { name: 'Achernar', traitEn: 'Soft', traitJa: '優しい', category: 'soft', summary: '包み込むような柔らかい声質' },
  { name: 'Alnilam', traitEn: 'Firm', traitJa: '力強い', category: 'firm', summary: 'ブレのない力強い語り口' },
  { name: 'Schedar', traitEn: 'Even', traitJa: '均整', category: 'clear', summary: '癖が少なく長文朗読に安定感あり' },
  { name: 'Gacrux', traitEn: 'Mature', traitJa: '大人っぽい', category: 'firm', summary: '深みと余裕のある成熟したトーン' },
  { name: 'Pulcherrima', traitEn: 'Forward', traitJa: '前に出る', category: 'expressive', summary: 'はっきり前に届くプレゼン向き' },
  { name: 'Achird', traitEn: 'Friendly', traitJa: '親しみやすい', category: 'warm', summary: 'フレンドリーで距離の近い会話調' },
  { name: 'Zubenelgenubi', traitEn: 'Casual', traitJa: 'カジュアル', category: 'warm', summary: 'ラフで自然な日常会話スタイル' },
  { name: 'Vindemiatrix', traitEn: 'Gentle', traitJa: '穏和', category: 'soft', summary: '静かで安心感のある優しい語り' },
  { name: 'Sadachbia', traitEn: 'Lively', traitJa: '生き生き', category: 'expressive', summary: '表情豊かで活気あふれるトーン' },
  { name: 'Sadaltager', traitEn: 'Knowledgeable', traitJa: '博識', category: 'clear', summary: '知性と落ち着きのある講義・解説調' },
  { name: 'Sulafat', traitEn: 'Warm', traitJa: '温かみ', category: 'warm', summary: 'ぬくもりのあるストーリーテリング向き' },
];

export const VOICE_CATEGORY_LABELS: Record<PrebuiltVoiceInfo['category'] | 'all', string> = {
  all: 'すべて (30)',
  bright: '明るい・軽快',
  warm: '温かい・自然体',
  clear: 'クリア・知的',
  firm: '芯がある・重厚',
  soft: '柔らかい・繊細',
  expressive: '表現力・個性派',
};

export interface ChipOption {
  id: string;
  label: string;
  promptEn: string;
}

export const EMOTION_OPTIONS: ChipOption[] = [
  { id: 'cheerful', label: '明るく笑顔', promptEn: 'bright, warm vocal smile, cheerful' },
  { id: 'calm', label: '落ち着き・安心', promptEn: 'calm, reassuring, steady' },
  { id: 'serious', label: '真剣・重厚', promptEn: 'serious, grounded, authoritative' },
  { id: 'whisper', label: 'ささやき・親密', promptEn: 'soft whispered, intimate, close-mic' },
  { id: 'excited', label: 'ワクワク・高揚', promptEn: 'excited, enthusiastic, lively' },
  { id: 'melancholy', label: '切ない・儚い', promptEn: 'gentle melancholy, wistful, tender' },
  { id: 'curious', label: '知的・好奇心', promptEn: 'curious, thoughtful, engaging' },
  { id: 'playful', label: 'お茶目・軽妙', promptEn: 'playful, witty, light-hearted' },
  { id: 'tense', label: '緊張感・シリアス', promptEn: 'tense, suspenseful, hushed urgency' },
];

export const ROLE_OPTIONS: ChipOption[] = [
  { id: '', label: '指定なし', promptEn: '' },
  { id: 'narrator', label: 'ナレーター', promptEn: 'professional documentary narrator' },
  { id: 'news', label: 'ニュースキャスター', promptEn: 'clear broadcast news anchor' },
  { id: 'radio', label: '深夜ラジオDJ', promptEn: 'late-night radio host speaking softly to a listener' },
  { id: 'audiobook', label: '朗読・語り部', promptEn: 'expressive audiobook storyteller' },
  { id: 'teacher', label: '講師・解説者', promptEn: 'clear, patient educator explaining concepts' },
  { id: 'character', label: 'アニメ・キャラ演技', promptEn: 'expressive voice actor performing a character line' },
  { id: 'assistant', label: '案内・コンシェルジュ', promptEn: 'polite, attentive concierge guide' },
];

export interface VocalCueOption {
  tag: string;
  label: string;
}

export const VOCAL_CUES: VocalCueOption[] = [
  { tag: '<short pause>', label: '短い間' },
  { tag: '<long pause>', label: '長い間' },
  { tag: '<breath>', label: '息継ぎ' },
  { tag: '<sigh>', label: 'ため息' },
  { tag: '<gasp>', label: 'ハッとする' },
  { tag: '<laugh>', label: '笑い声' },
  { tag: '<chuckle>', label: 'くすっと笑う' },
];

export interface QuickVibeOption {
  id: string;
  label: string;
  description: string;
  controls: Partial<VoiceControls>;
}

export const QUICK_VIBES: QuickVibeOption[] = [
  {
    id: 'neutral',
    label: '標準',
    description: 'フラットで素直なバランス',
    controls: {
      pace: 0,
      pitchTone: 0,
      energy: 0,
      expressiveness: 0,
      intimacy: 0,
      emotions: ['calm'],
      role: 'narrator',
    },
  },
  {
    id: 'calm_read',
    label: '落ち着き朗読',
    description: 'ゆったり穏やかで聴き疲れしない語り口',
    controls: {
      pace: -1,
      pitchTone: 0,
      energy: -1,
      expressiveness: 1,
      intimacy: 0,
      emotions: ['calm'],
      role: 'audiobook',
    },
  },
  {
    id: 'bright',
    label: '明るく軽快',
    description: '笑顔が浮かぶ前向きで軽やかなトーン',
    controls: {
      pace: 1,
      pitchTone: 1,
      energy: 1,
      expressiveness: 1,
      intimacy: 0,
      emotions: ['cheerful'],
      role: 'assistant',
    },
  },
  {
    id: 'whisper',
    label: 'ささやき親密',
    description: 'マイクに近い距離感の静かな語り',
    controls: {
      pace: -1,
      pitchTone: -1,
      energy: -2,
      expressiveness: 1,
      intimacy: -1,
      emotions: ['whisper', 'calm'],
      role: 'radio',
    },
  },
  {
    id: 'news',
    label: 'ニュース明瞭',
    description: '輪郭がはっきりした信頼感のある報道調',
    controls: {
      pace: 0,
      pitchTone: 1,
      energy: 1,
      expressiveness: 0,
      intimacy: 0,
      emotions: ['calm'],
      role: 'news',
    },
  },
  {
    id: 'dramatic',
    label: 'ドラマチック',
    description: '抑揚と熱量のある印象的な演技',
    controls: {
      pace: 0,
      pitchTone: 0,
      energy: 2,
      expressiveness: 2,
      intimacy: 1,
      emotions: ['excited'],
      role: 'character',
    },
  },
];

export interface SampleScriptOption {
  id: string;
  label: string;
  mode: 'single' | 'multi';
  text: string;
}

export const SAMPLE_SCRIPTS: SampleScriptOption[] = [
  {
    id: 'single-news',
    label: '朝のニュース原稿',
    mode: 'single',
    text: 'おはようございます。時刻は午前7時になりました。全国的に晴れる見込みですが、午後はにわか雨にご注意ください。',
  },
  {
    id: 'single-story',
    label: '物語のひと節',
    mode: 'single',
    text: '窓の外では細い雨が街灯の光を静かに揺らしていた。<short pause> 彼女は熱い紅茶をひと口含み、古い手帳を開いた。',
  },
  {
    id: 'single-emotion',
    label: '感情の変化・タグ入り',
    mode: 'single',
    text: 'えっ、本当なの？ <gasp> ずっと待っていたんだよ。<short pause> <chuckle> なんだか、まだ夢を見ているみたいだ。',
  },
  {
    id: 'single-whisper',
    label: '深夜ラジオ風',
    mode: 'single',
    text: 'こんばんは。<short pause> 今日も一日、本当におつかれさまでした。少しだけ肩の力を抜いて、ゆっくり休んでくださいね。',
  },
  {
    id: 'single-articulation',
    label: '滑舌・テンポ確認',
    mode: 'single',
    text: '本日のプロジェクト進捗会議では、音声合成の再現性とノイズ低減、さらにデータセット出力手順の見直しを行います。',
  },
  {
    id: 'multi-podcast',
    label: 'ポッドキャスト対談',
    mode: 'multi',
    text: '{A}: こんにちは！今日も声づくりの話をお届けします。\n{B}: よろしくお願いします！テンポや抑揚を少し変えるだけで、印象がガラッと変わりますよね。\n{A}: ほんとそうですよね。まずは聞き比べから試してみましょう。',
  },
  {
    id: 'multi-banter',
    label: '軽快な掛け合い',
    mode: 'multi',
    text: '{A}: ねえねえ、さっきの音声テスト聴いた？\n{B}: うん、すごく自然だったよ！ <chuckle> ちょっとテンション高すぎたかもだけど。\n{A}: いやいや、それくらい明るいほうが元気が出るって！',
  },
];

export const DEFAULT_CONTROLS: VoiceControls = {
  pace: 0,
  pitchTone: 0,
  energy: 0,
  expressiveness: 0,
  intimacy: 0,
  emotions: ['calm'],
  role: 'narrator',
  accent: '',
  customStyle: '',
};

export function createStarterPresets(): VoicePreset[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'preset-morning-news',
      name: '朝のニュースキャスター',
      description: '明瞭で聞き取りやすく、爽やかな信頼感のある報道トーン',
      tags: ['ニュース', 'クリア', '標準'],
      favorite: true,
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Kore',
      speakers: [
        { id: 's1', label: 'キャスター', voiceName: 'Kore', styleNote: '明瞭で爽やかに' },
        { id: 's2', label: '解説員', voiceName: 'Charon', styleNote: '落ち着いて知的に' },
      ],
      temperature: 0.5,
      useTemperature: true,
      controls: {
        pace: 0,
        pitchTone: 1,
        energy: 1,
        expressiveness: 0,
        intimacy: 0,
        emotions: ['cheerful', 'calm'],
        role: 'news',
        accent: '標準的な日本語',
        customStyle: '語尾を明瞭に、爽やかな朝の空気感で',
      },
      useManualStyleOverride: false,
      manualStyleOverride: '',
      sampleText: 'おはようございます。時刻は午前7時になりました。最新のニュースと今日の天気をお伝えします。',
      stability: cloneStability(DEFAULT_STABILITY),
      customTunings: [],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'preset-midnight-radio',
      name: '深夜ラジオのささやき',
      description: 'マイクに近い距離感で、ゆったり語りかける親密なトーン',
      tags: ['ラジオ', 'ささやき', '癒やし'],
      favorite: true,
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Enceladus',
      speakers: [
        { id: 's1', label: 'パーソナリティ', voiceName: 'Enceladus', styleNote: '穏やかで親密に' },
        { id: 's2', label: 'ゲスト', voiceName: 'Sulafat', styleNote: '温かくリラックスして' },
      ],
      temperature: 0.85,
      useTemperature: true,
      controls: {
        pace: -1,
        pitchTone: -1,
        energy: -2,
        expressiveness: 1,
        intimacy: -1,
        emotions: ['whisper', 'calm'],
        role: 'radio',
        accent: '',
        customStyle: '息遣いを少し残し、静かな夜にそっと話しかけるように',
      },
      useManualStyleOverride: false,
      manualStyleOverride: '',
      sampleText: 'こんばんは。<short pause> 今日も一日、本当におつかれさまでした。少しだけ、肩の力を抜いて聴いてくださいね。',
      stability: cloneStability(DEFAULT_STABILITY),
      customTunings: [],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'preset-hype-narration',
      name: '熱量高め・イベント告知',
      description: 'ワクワク感と張りのある声で惹きつけるプロモーション調',
      tags: ['元気', '告知', 'ハイテンション'],
      favorite: false,
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Fenrir',
      speakers: [
        { id: 's1', label: 'MC', voiceName: 'Fenrir', styleNote: '熱量高く' },
        { id: 's2', label: 'アシスタント', voiceName: 'Zephyr', styleNote: '明るく軽快に' },
      ],
      temperature: 1.0,
      useTemperature: true,
      controls: {
        pace: 1,
        pitchTone: 1,
        energy: 2,
        expressiveness: 2,
        intimacy: 1,
        emotions: ['excited', 'cheerful'],
        role: 'character',
        accent: '',
        customStyle: 'メリハリのある抑揚で、聴衆の期待感を高めるように',
      },
      useManualStyleOverride: false,
      manualStyleOverride: '',
      sampleText: 'ついに開幕！<short pause> 今年のメインステージ、見逃せない瞬間が今ここから始まります！',
      stability: cloneStability(DEFAULT_STABILITY),
      customTunings: [],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'preset-audiobook-warm',
      name: '温かみのある物語朗読',
      description: '情景が浮かぶような抑揚と落ち着いたテンポのオーディオブック調',
      tags: ['朗読', '物語', '温かみ'],
      favorite: false,
      model: 'gemini-3.8-flash-tts',
      mode: 'single',
      voiceName: 'Sulafat',
      speakers: [
        { id: 's1', label: '語り手', voiceName: 'Sulafat', styleNote: '温かく丁寧に' },
        { id: 's2', label: '登場人物', voiceName: 'Leda', styleNote: 'みずみずしく' },
      ],
      temperature: 0.75,
      useTemperature: true,
      controls: {
        pace: -1,
        pitchTone: 0,
        energy: -1,
        expressiveness: 1,
        intimacy: 0,
        emotions: ['calm', 'melancholy'],
        role: 'audiobook',
        accent: '',
        customStyle: '句読点の間を大切にし、情景が目に浮かぶように丁寧に',
      },
      useManualStyleOverride: false,
      manualStyleOverride: '',
      sampleText: '窓の外では、細い雨が街灯の光を静かに揺らしていた。<short pause> 彼女は熱い紅茶をひと口含み、古い手帳を開いた。',
      stability: cloneStability(DEFAULT_STABILITY),
      customTunings: [],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'preset-podcast-duo',
      name: 'ポッドキャスト対談（2話者）',
      description: 'ホストとゲストが自然なテンポで掛け合うマルチスピーカー構成',
      tags: ['対談', '2話者', 'ポッドキャスト'],
      favorite: true,
      model: 'gemini-3.8-flash-tts',
      mode: 'multi',
      voiceName: 'Aoede',
      speakers: [
        { id: 's1', label: 'ミナ', voiceName: 'Aoede', styleNote: '明るく親しみやすい進行役' },
        { id: 's2', label: 'ケンジ', voiceName: 'Puck', styleNote: '軽快でリアクション豊かなゲスト' },
      ],
      temperature: 0.85,
      useTemperature: true,
      controls: {
        pace: 0,
        pitchTone: 1,
        energy: 1,
        expressiveness: 1,
        intimacy: 0,
        emotions: ['cheerful', 'playful'],
        role: 'radio',
        accent: '',
        customStyle: '自然な会話の掛け合い、リラックスしたスタジオ収録感',
      },
      useManualStyleOverride: false,
      manualStyleOverride: '',
      sampleText: 'ミナ: こんにちは！声研究ポッドキャストの時間です。今日はAIの声づくりについて話していきます。\nケンジ: よろしくおねがいします！声の印象って、テンポや息遣いひとつでガラッと変わりますよね。\nミナ: そうなんです。同じテキストでも演出次第で別人のように聞こえるのが面白いですよね。',
      stability: cloneStability(DEFAULT_STABILITY),
      customTunings: [],
      createdAt: now,
      updatedAt: now,
    },
  ];
}
