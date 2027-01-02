import type { Appearance } from './contracts';

export type VoicePhase = 'idle' | 'listening' | 'thinking' | 'speaking' | 'snoozed';
export type VoiceBrainChannel = 'gemini_web' | 'api';
export type VoiceScheduleBrain = 'auto' | 'gemini_web' | 'api';
export type VoiceTTSProvider = 'gemini_native' | 'openai_compatible' | 'fish' | 'local_mlx' | 'colab_studio';

export interface VoicePreset {
  id: string;
  title: string;
  provider: VoiceTTSProvider;
  model: string;
  voiceId: string;
}

export interface VoicePronunciationRule {
  id: string;
  display: string;
  spoken: string;
  enabled: boolean;
}

export type VoiceScheduleCalendarMode = 'weekdays' | 'cn_workday' | 'cn_offday';
export interface VoiceHolidayCalendar {
  years: number[];
  overrides: Record<string, boolean>;
}

export type VoiceSoundScene = 'bedtime' | 'night' | 'wake';
export interface VoiceSoundEntry {
  id: string;
  file: string;
  scene: VoiceSoundScene;
  title: string;
  source: string;
  license: string;
  loudnessLufs?: number;
}
export interface VoiceSoundCatalog {
  sounds: VoiceSoundEntry[];
  error: string | null;
}
export interface VoiceSoundChoice {
  id: string;
  volume: number;
}
export type VoiceScheduleSound = VoiceSoundChoice & {
  fadeInSeconds: number;
  fadeOutSeconds: number;
} & (
  | { scene: 'wake'; leadMinutes: number }
  | { scene: 'bedtime'; durationMinutes: number; night?: VoiceSoundChoice & { until: string } }
);

export const SPEECH_TARGET_RMS_DBFS = -17;
export const SPEECH_PEAK_CEILING_DBFS = -1;
export const SPEECH_ACTIVE_THRESHOLD_DBFS = -50;
export const SCENE_SOUND_REF_LUFS = -23;

function clamp(value: number, min: number, max: number, fallback = min): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

export function computeSpeechNormalizationGain(channels: ArrayLike<ArrayLike<number>>, {
  targetRmsDbfs = SPEECH_TARGET_RMS_DBFS,
  peakCeilingDbfs = SPEECH_PEAK_CEILING_DBFS,
  activeThresholdDbfs = SPEECH_ACTIVE_THRESHOLD_DBFS,
  minGain = 0.25,
  maxGain = 2.5
}: {
  targetRmsDbfs?: number;
  peakCeilingDbfs?: number;
  activeThresholdDbfs?: number;
  minGain?: number;
  maxGain?: number;
} = {}): number {
  const threshold = 10 ** (activeThresholdDbfs / 20);
  let peak = 0, totalEnergy = 0, count = 0, activeEnergy = 0, activeCount = 0;
  for (let c = 0; c < channels.length; c++) {
    const samples = channels[c];
    for (let i = 0; i < samples.length; i++) {
      const amplitude = Math.abs(samples[i]);
      if (!Number.isFinite(amplitude)) continue;
      peak = Math.max(peak, amplitude);
      const energy = amplitude * amplitude;
      totalEnergy += energy;
      count++;
      if (amplitude >= threshold) {
        activeEnergy += energy;
        activeCount++;
      }
    }
  }
  if (!peak) return 1;
  const rms = Math.sqrt(activeCount ? activeEnergy / activeCount : totalEnergy / count);
  const rawGain = 10 ** (targetRmsDbfs / 20) / rms;
  const peakLimit = 10 ** (peakCeilingDbfs / 20) / peak;
  if (!Number.isFinite(rawGain) || !Number.isFinite(peakLimit)) return 1;
  const gain = clamp(Math.min(rawGain, peakLimit), minGain, maxGain, 1);
  return Number.isFinite(gain) && gain > 0 ? gain : 1;
}

export function isSceneSoundLoudness(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= -60 && value <= 0;
}

export function computeSceneSoundAmplitude({ volume, loudnessLufs, rise = 1, fall = 1, duck = 1 }: {
  volume: number;
  loudnessLufs?: number;
  rise?: number;
  fall?: number;
  duck?: number;
}): number {
  const perceptual = Math.pow(clamp(volume, 0, 100, 0) / 100, 1.8);
  const loudnessGain = isSceneSoundLoudness(loudnessLufs)
    ? clamp(10 ** ((SCENE_SOUND_REF_LUFS - loudnessLufs) / 20), 0.25, 4, 1) : 1;
  const riseCurve = clamp(rise, 0, 1, 1) ** 2;
  return Math.min(1, perceptual * loudnessGain * riseCurve * clamp(duck, 0, 1, 1)) * clamp(fall, 0, 1, 1);
}

export function defaultScheduleSound(scene: 'wake' | 'bedtime', id: string): VoiceScheduleSound {
  return scene === 'wake'
    ? { scene, id, volume: 40, leadMinutes: 10, fadeInSeconds: 600, fadeOutSeconds: 5 }
    : { scene, id, volume: 30, durationMinutes: 45, fadeInSeconds: 10, fadeOutSeconds: 600 };
}

function normalizeScheduleRule(rule: VoiceScheduleRule): VoiceScheduleRule {
  let normalized = rule;
  if ('calendarMode' in rule) {
    const { calendarMode, ...rest } = rule;
    if (calendarMode === 'weekdays' || calendarMode === 'cn_workday' || calendarMode === 'cn_offday') {
      normalized = { ...rest, calendarMode };
    } else if (calendarMode === undefined) {
      normalized = rest;
    } else {
      normalized = { ...rest, calendarMode: 'weekdays' };
    }
  }
  return normalizeScheduleSound(normalized);
}

function normalizeScheduleSound(rule: VoiceScheduleRule): VoiceScheduleRule {
  if (!('sound' in rule)) return rule;
  const { sound, ...rest } = rule;
  if (rule.actionKind === 'review_invite' || !sound || typeof sound.id !== 'string' || !sound.id.trim() ||
      (sound.scene !== 'wake' && sound.scene !== 'bedtime')) return rest;
  const defaults = defaultScheduleSound(sound.scene, sound.id);
  const limit = (value: number, fallback: number, max: number, min = 0) =>
    Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
  const common = {
    id: sound.id, volume: limit(sound.volume, defaults.volume, 100),
    fadeInSeconds: limit(sound.fadeInSeconds, defaults.fadeInSeconds, 86400),
    fadeOutSeconds: limit(sound.fadeOutSeconds, defaults.fadeOutSeconds, 86400)
  };
  if (sound.scene === 'wake') {
    return { ...rest, sound: { ...common, scene: 'wake', leadMinutes: limit(sound.leadMinutes, 10, 1439, 1) } };
  }
  const night = sound.night;
  return { ...rest, sound: {
    ...common, scene: 'bedtime', durationMinutes: limit(sound.durationMinutes, 45, 1440, 1),
    ...(typeof night?.id === 'string' && night.id.trim() ? { night: {
      id: night.id, volume: limit(night.volume, 12, 100),
      until: /^([01]\d|2[0-3]):[0-5]\d$/.test(night.until) ? night.until : '07:00'
    } } : {})
  } };
}

export type VoiceSoundCommand =
  | { kind: 'play'; token: string; url: string; volume: number; loudnessLufs?: number; fadeInMs: number; fadeAt?: number; endAt?: number }
  | { kind: 'stop'; token: string; fadeMs: number }
  | { kind: 'duck'; active: boolean };

export interface VoiceScheduleRule {
  sound?: VoiceScheduleSound;
  id: string;
  name: string;
  actionKind?: 'broadcast' | 'review_invite';
  enabled: boolean;
  /** 0 = Sunday ... 6 = Saturday */
  daysOfWeek: number[];
  calendarMode?: VoiceScheduleCalendarMode;
  hour: number;
  minute: number;
  prewarmMinutes: number;
  graceMinutes: number;
  brainChannel: VoiceScheduleBrain;
  externalGreetingSlot: string;
  promptTemplate: string;
  includeNews: boolean;
  audioOutputName: string;
  bluetoothTarget: string;
  fallbackOutputName: string;
  connectTimeoutSeconds: number;
  targetVolume: number;
  listenAfterSpeak: boolean;
  retryOnNoReplyMinutes: number;
}

export interface VoiceConfig {
  schemaVersion: 2;
  enabled: boolean;
  defaultLanguage?: VoiceLanguage;
  personaName: string;
  userName: string;
  proxyUrl: string;
  brains: {
    interactiveChannel: VoiceBrainChannel;
    geminiWeb: {
      enabled: boolean;
      targetUrl: string;
      model: string;
      effort: string;
      temporaryChat: boolean;
      reuseConversationForInteractive: boolean;
      streamSpeakBySentence: boolean;
    };
    api: {
      enabled: boolean;
      baseUrl: string;
      model: string;
      fallbackModel: string;
    };
  };
  asr: {
    baseUrl: string;
    model: string;
    englishModel?: string;
    englishLanguageHint?: string;
  };
  tts: {
    activePresetId: string;
    styleInstruction: string;
    englishStyleInstruction?: string;
    fishBaseUrl: string;
    openaiBaseUrl: string;
    colabStudioBaseUrl: string;
    presets: VoicePreset[];
  };
  pronunciationRules: VoicePronunciationRule[];
  schedules: VoiceScheduleRule[];
  sources: {
    newsEnabled: boolean;
    newsFeeds: string[];
    external: {
      enabled: boolean;
      kind: 'personal_review' | 'generic_json';
      baseUrl: string;
      usePrewrittenGreetings: boolean;
    };
  };
}

export type VoiceSecretKey =
  | 'geminiApiKey'
  | 'llmApiKey'
  | 'asrApiKey'
  | 'fishApiKey'
  | 'openaiTtsApiKey'
  | 'colabStudioApiKey'
  | 'externalSourceToken';

export type VoiceSecretStatus = Record<VoiceSecretKey, 'stored' | 'env' | 'missing'>;

export interface VoiceChatTurn {
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
}

export interface VoiceMemory {
  facts: string[];
  recentTurns: VoiceChatTurn[];
  prewarmedKeys: Record<string, string>;
  triggeredKeys: Record<string, string>;
  completedReviewKeys: Record<string, string>;
}

export type VoiceReviewKind = 'daily' | 'weekly';
export type VoiceLanguage = 'zh' | 'en';
export interface VoiceReviewOptions { kind: VoiceReviewKind; date?: string; lang?: VoiceLanguage }
export interface VoiceFullReview {
  reviewId: string;
  kind: VoiceReviewKind;
  date: string;
  content: string;
  stageSummary: string;
}
export interface VoicePendingReviewSummary {
  reviewId: string;
  kind: VoiceReviewKind;
  date: string;
  bullets: string[];
  memoryCandidates: string[];
  clientSessionId: string;
  saving: boolean;
  saveError: string | null;
}
export interface VoiceSessionRecord {
  id: string;
  kind: 'chat' | 'daily_review' | 'weekly_review';
  language: VoiceLanguage;
  reviewDate?: string;
  reviewId?: string;
  startedAt: string;
  endedAt: string;
  turns: VoiceChatTurn[];
  savedToReview: boolean;
  savedBullets: string[];
  memoryProposals: Array<{ content: string; ok: boolean }>;
  englishPolish?: {
    status: 'idle' | 'pending' | 'ready' | 'error';
    items: Array<{ original: string; better: string; reason: string }>;
    error?: string;
  };
}

export interface VoiceAttachmentPreview {
  path: string;
  thumbnail: string;
  label: string;
}

export interface VoiceShellState {
  phase: VoicePhase;
  level: number;
  personaName: string;
  activePresetTitle: string;
  activeChannelLabel: string;
  statusText: string;
  subtitle: string;
  sessionTitle: string;
  isScheduledSession: boolean;
  snoozeUntilIso: string | null;
  attachment: VoiceAttachmentPreview | null;
  lastError: string | null;
  sessionMode?: 'chat' | 'review' | 'review_invite' | 'review_confirm';
  sessionLanguage?: VoiceLanguage;
  reviewProgress?: { kind: VoiceReviewKind; date: string; step: 1 | 2 | 3; stepLabel: string } | null;
  pendingReviewSummary?: VoicePendingReviewSummary | null;
  fonts?: Appearance;
}

export interface VoiceGeminiStatus {
  loggedIn: boolean;
  ready: boolean;
  currentUrl: string;
  pageTitle: string;
  lastCheckedAt: string | null;
  error: string | null;
}

export interface VoiceGeminiCatalog {
  models: Array<{ id: string; label: string }>;
  efforts: Array<{ id: string; label: string }>;
}

export interface VoiceAudioOutput {
  id: number;
  uid: string;
  name: string;
  isDefault: boolean;
}

export interface VoiceExternalSnapshot {
  fetchedAt: string;
  stageSummary: string;
  latestSummary: string;
}

export interface VoiceNewsSnapshot {
  fetchedAt: string;
  headlines: string[];
}

export interface VoiceSnapshot {
  playingSound: { ruleId: string; scene: VoiceSoundScene; id: string; preview: boolean } | null;
  soundError: string | null;
  config: VoiceConfig;
  history: VoiceSessionRecord[];
  personaMarkdown: string;
  memory: VoiceMemory;
  secretStatus: VoiceSecretStatus;
  shell: VoiceShellState;
  geminiStatus: VoiceGeminiStatus;
  externalSnapshot: VoiceExternalSnapshot | null;
  newsSnapshot: VoiceNewsSnapshot | null;
  recentLogs: string[];
}

export interface VoiceStartListenPayload {
  requestId: string;
  maxInitialWaitMs: number;
  trailingSilenceMs: number;
  maxTotalDurationMs: number;
}

export interface VoicePlayChunkPayload {
  chunkId: string;
  audioBase64: string;
  mimeType: string;
  subtitle: string;
}

export interface VoiceBrainReply {
  spokenText: string;
  displayText: string;
  intent: 'continue' | 'end' | 'snooze';
  snoozeMinutes?: number;
  remember?: string[];
}

export interface VoiceCapsuleAPI {
  getShell(): Promise<VoiceShellState>;
  triggerTalk(): Promise<void>;
  toggleSessionLanguage(): Promise<void>;
  cancel(): Promise<void>;
  skipReviewTopic(): Promise<void>;
  finishReviewNow(): Promise<void>;
  acceptReviewInvite(lang?: VoiceLanguage): Promise<void>;
  confirmSaveReviewNote(): Promise<void>;
  dismissSaveReviewNote(): Promise<void>;
  continueReviewFromConfirm(): Promise<void>;
  snooze(minutes: number): Promise<void>;
  attachClipboardImage(): Promise<{ error: string | null }>;
  captureAreaForVoice(): Promise<{ error: string | null }>;
  clearAttachment(): Promise<void>;
  openRecordingPanel(): Promise<void>;
  openVoiceSettings(): Promise<void>;
  sendRecordedAudio(requestId: string, wavBase64: string | null): void;
  sendAudioLevel(phase: 'listening' | 'speaking', level: number, heardSpeech?: boolean): void;
  sendPlaybackChunkDone(chunkId: string): void;
  sendPlaybackQueueEmpty(): void;
  onShellState(cb: (state: VoiceShellState) => void): () => void;
  onStartListen(cb: (payload: VoiceStartListenPayload) => void): () => void;
  onStopListen(cb: (keepAudio: boolean) => void): () => void;
  onSound(cb: (command: VoiceSoundCommand) => void): () => void;
  soundEnded(token: string, error?: string): void;
  onPlayChunk(cb: (payload: VoicePlayChunkPayload) => void): () => void;
  onStopPlayback(cb: () => void): () => void;
}

export const DEFAULT_VOICE_PERSONA = `你是一个自然、聪明、温和又有主见的桌面语音伙伴。
说话用现代口语，短句为主，不端着、不打官腔，也不用客服套话。
早安叫醒时自然串联今天最重要的安排和一两条值得聊的新鲜事；睡前提醒时温和但坚定地劝用户放下屏幕早点休息。
所有回复会直接念出来：不使用编号列表、Markdown 符号或括号里的舞台动作。`;

export const DEFAULT_VOICE_PRESETS: VoicePreset[] = [
  {
    id: 'gemini-38-leda',
    title: 'Gemini 原生 · 清爽灵动 (Leda)',
    provider: 'gemini_native',
    model: 'gemini-3.8-flash-tts',
    voiceId: 'Leda'
  },
  {
    id: 'gemini-38-sulafat',
    title: 'Gemini 原生 · 温润柔和 (Sulafat)',
    provider: 'gemini_native',
    model: 'gemini-3.8-flash-tts',
    voiceId: 'Sulafat'
  },
  {
    id: 'openai-tts-nova',
    title: '开放语音接口 · 自然女声 (Nova)',
    provider: 'openai_compatible',
    model: 'gpt-4o-mini-tts',
    voiceId: 'nova'
  }
];

export const DEFAULT_VOICE_SCHEDULES: VoiceScheduleRule[] = [
  {
    id: 'morning-wakeup',
    name: '工作日早安叫醒',
    enabled: false,
    daysOfWeek: [1, 2, 3, 4, 5],
    hour: 8,
    minute: 20,
    prewarmMinutes: 5,
    graceMinutes: 15,
    brainChannel: 'auto',
    externalGreetingSlot: 'morning',
    promptTemplate:
      '现在是 {{time}}，请用自然亲切的现代短句口语叫 {{userName}} 起床（120～180 字，不要列编号）：先温柔唤醒，再顺口提一句今天最优先的 1～2 件正事，最后带一两条今天值得关注的新鲜事，结尾留一句轻松的话等他回应。',
    includeNews: true,
    audioOutputName: '',
    bluetoothTarget: '',
    fallbackOutputName: '',
    connectTimeoutSeconds: 7,
    targetVolume: 55,
    listenAfterSpeak: true,
    retryOnNoReplyMinutes: 8
  },
  {
    id: 'bedtime-reminder',
    name: '每晚睡前提醒',
    enabled: false,
    daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    hour: 23,
    minute: 30,
    prewarmMinutes: 5,
    graceMinutes: 20,
    brainChannel: 'auto',
    externalGreetingSlot: 'bedtime',
    promptTemplate:
      '现在是 {{time}}，到了睡前提醒时间。请用温柔又拿捏得住分寸的口语提醒 {{userName}} 放下手机和电脑去洗漱睡觉（60～100 字），结尾等他应一声。',
    includeNews: false,
    audioOutputName: '',
    bluetoothTarget: '',
    fallbackOutputName: '',
    connectTimeoutSeconds: 7,
    targetVolume: 45,
    listenAfterSpeak: true,
    retryOnNoReplyMinutes: 10
  },
  {
    id: 'evening-review-invite', name: '每晚复盘邀约', actionKind: 'review_invite', enabled: false,
    daysOfWeek: [0, 1, 2, 3, 4, 5, 6], hour: 22, minute: 30, prewarmMinutes: 0,
    graceMinutes: 20, brainChannel: 'auto', externalGreetingSlot: '', promptTemplate: '',
    includeNews: false, audioOutputName: '', bluetoothTarget: '', fallbackOutputName: '',
    connectTimeoutSeconds: 7, targetVolume: 35, listenAfterSpeak: true, retryOnNoReplyMinutes: 0
  }
];

export function defaultVoiceConfig(): VoiceConfig {
  return {
    schemaVersion: 2,
    enabled: true,
    defaultLanguage: 'zh',
    personaName: '小伴',
    userName: '朋友',
    proxyUrl: '',
    brains: {
      interactiveChannel: 'gemini_web',
      geminiWeb: {
        enabled: true,
        targetUrl: 'https://gemini.google.com/app',
        model: '',
        effort: '',
        temporaryChat: false,
        reuseConversationForInteractive: true,
        streamSpeakBySentence: true
      },
      api: {
        enabled: false,
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        fallbackModel: ''
      }
    },
    asr: {
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'FunAudioLLM/SenseVoiceSmall',
      englishModel: '',
      englishLanguageHint: 'en'
    },
    tts: {
      activePresetId: 'gemini-38-leda',
      styleInstruction:
        'close-mic, warm, soft, relaxed natural conversational voice, unhurried cadence, never news-anchor or robotic',
      englishStyleInstruction: 'close-mic, warm, natural conversational English, clear relaxed pace, never robotic',
      fishBaseUrl: 'https://api.fish.audio',
      openaiBaseUrl: 'https://api.openai.com/v1',
      colabStudioBaseUrl: '',
      presets: structuredClone(DEFAULT_VOICE_PRESETS)
    },
    pronunciationRules: [],
    schedules: structuredClone(DEFAULT_VOICE_SCHEDULES),
    sources: {
      newsEnabled: true,
      newsFeeds: [],
      external: {
        enabled: false,
        kind: 'personal_review',
        baseUrl: '',
        usePrewrittenGreetings: true
      }
    }
  };
}

function calcPrewarmMinutes(targetH: number, targetM: number, preH?: number, preM?: number): number {
  if (typeof preH !== 'number' || typeof preM !== 'number') return 5;
  const diff = targetH * 60 + targetM - (preH * 60 + preM);
  return diff > 0 && diff <= 60 ? diff : 5;
}

export function normalizeVoiceConfig(raw: unknown): VoiceConfig {
  const base = defaultVoiceConfig();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;

  if (obj.schemaVersion === 2) {
    const incoming = raw as Partial<VoiceConfig>;
    return {
      ...base,
      ...incoming,
      schemaVersion: 2,
      enabled: typeof incoming.enabled === 'boolean' ? incoming.enabled : true,
      defaultLanguage: incoming.defaultLanguage === 'en' ? 'en' : 'zh',
      brains: {
        interactiveChannel: incoming.brains?.interactiveChannel ?? base.brains.interactiveChannel,
        geminiWeb: { ...base.brains.geminiWeb, ...(incoming.brains?.geminiWeb ?? {}) },
        api: { ...base.brains.api, ...(incoming.brains?.api ?? {}) }
      },
      asr: {
        ...base.asr, ...(incoming.asr ?? {}),
        englishModel: typeof incoming.asr?.englishModel === 'string' ? incoming.asr.englishModel : base.asr.englishModel,
        englishLanguageHint: typeof incoming.asr?.englishLanguageHint === 'string' ? incoming.asr.englishLanguageHint : base.asr.englishLanguageHint
      },
      tts: {
        ...base.tts,
        ...(incoming.tts ?? {}),
        englishStyleInstruction: typeof incoming.tts?.englishStyleInstruction === 'string' ? incoming.tts.englishStyleInstruction : base.tts.englishStyleInstruction,
        presets: incoming.tts?.presets?.length ? incoming.tts.presets : base.tts.presets
      },
      pronunciationRules: Array.isArray(incoming.pronunciationRules) ? incoming.pronunciationRules : [],
      schedules: Array.isArray(incoming.schedules)
        ? [...incoming.schedules.map(normalizeScheduleRule), ...base.schedules.filter(s => s.id === 'evening-review-invite' && !incoming.schedules!.some(x => x.id === s.id))]
        : base.schedules,
      sources: {
        newsEnabled: incoming.sources?.newsEnabled ?? base.sources.newsEnabled,
        newsFeeds: Array.isArray(incoming.sources?.newsFeeds) ? incoming.sources.newsFeeds : [],
        external: { ...base.sources.external, ...(incoming.sources?.external ?? {}) }
      }
    };
  }

  // Legacy Swift VoicePet v1 config migration
  const v1 = raw as {
    personaName?: string;
    userName?: string;
    llm?: { baseURL?: string; model?: string; fallbackModel?: string };
    asr?: { baseURL?: string; model?: string };
    review?: { enabled?: boolean; baseURL?: string };
    tts?: {
      activePresetId?: string;
      fishBaseURL?: string;
      colabStudioBaseURL?: string;
      proxyURL?: string;
      presets?: Array<{ id: string; title: string; provider: string; model: string; voiceId: string }>;
    };
    wakeup?: {
      enabled?: boolean;
      weekdaysOnly?: boolean;
      prewarmHour?: number;
      prewarmMinute?: number;
      wakeHour?: number;
      wakeMinute?: number;
      graceMinutes?: number;
      targetVolume?: number;
      bluetoothAddress?: string;
      bluetoothName?: string;
      fallbackSpeaker?: string;
      connectTimeoutSeconds?: number;
    };
    bedtime?: {
      enabled?: boolean;
      weekdaysOnly?: boolean;
      prewarmHour?: number;
      prewarmMinute?: number;
      remindHour?: number;
      remindMinute?: number;
      graceMinutes?: number;
      targetVolume?: number;
    };
  };

  const presets: VoicePreset[] = (v1.tts?.presets ?? []).map(p => ({
    id: p.id,
    title: p.title,
    provider: (['gemini_native', 'openai_compatible', 'fish', 'local_mlx', 'colab_studio'].includes(p.provider)
      ? p.provider
      : 'gemini_native') as VoiceTTSProvider,
    model: p.model,
    voiceId: p.voiceId
  }));
  const wake = v1.wakeup;
  const bed = v1.bedtime;

  return {
    ...base,
    enabled: true,
    personaName: v1.personaName || base.personaName,
    userName: v1.userName || base.userName,
    proxyUrl: v1.tts?.proxyURL || '',
    brains: {
      interactiveChannel: 'gemini_web',
      geminiWeb: { ...base.brains.geminiWeb, enabled: true },
      api: {
        enabled: Boolean(v1.llm?.baseURL),
        baseUrl: v1.llm?.baseURL || base.brains.api.baseUrl,
        model: v1.llm?.model || base.brains.api.model,
        fallbackModel: v1.llm?.fallbackModel || ''
      }
    },
    asr: {
      ...base.asr,
      baseUrl: v1.asr?.baseURL || base.asr.baseUrl,
      model: v1.asr?.model || base.asr.model
    },
    tts: {
      ...base.tts,
      activePresetId: v1.tts?.activePresetId || (presets[0]?.id ?? base.tts.activePresetId),
      fishBaseUrl: v1.tts?.fishBaseURL || base.tts.fishBaseUrl,
      colabStudioBaseUrl: v1.tts?.colabStudioBaseURL || '',
      presets: presets.length ? presets : base.tts.presets
    },
    schedules: [
      {
        ...DEFAULT_VOICE_SCHEDULES[0],
        enabled: wake?.enabled ?? true,
        daysOfWeek: wake?.weekdaysOnly === false ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5],
        hour: wake?.wakeHour ?? 8,
        minute: wake?.wakeMinute ?? 20,
        prewarmMinutes: calcPrewarmMinutes(wake?.wakeHour ?? 8, wake?.wakeMinute ?? 20, wake?.prewarmHour, wake?.prewarmMinute),
        graceMinutes: wake?.graceMinutes ?? 15,
        targetVolume: wake?.targetVolume ?? 55,
        audioOutputName: wake?.bluetoothName ?? '',
        bluetoothTarget: wake?.bluetoothAddress || wake?.bluetoothName || '',
        fallbackOutputName: wake?.fallbackSpeaker ?? '',
        connectTimeoutSeconds: wake?.connectTimeoutSeconds ?? 7
      },
      {
        ...DEFAULT_VOICE_SCHEDULES[1],
        enabled: bed?.enabled ?? true,
        daysOfWeek: bed?.weekdaysOnly ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6],
        hour: bed?.remindHour ?? 23,
        minute: bed?.remindMinute ?? 30,
        prewarmMinutes: calcPrewarmMinutes(bed?.remindHour ?? 23, bed?.remindMinute ?? 30, bed?.prewarmHour, bed?.prewarmMinute),
        graceMinutes: bed?.graceMinutes ?? 20,
        targetVolume: bed?.targetVolume ?? 45,
        audioOutputName: wake?.bluetoothName ?? '',
        bluetoothTarget: wake?.bluetoothAddress || wake?.bluetoothName || '',
        fallbackOutputName: wake?.fallbackSpeaker ?? '',
        connectTimeoutSeconds: wake?.connectTimeoutSeconds ?? 7
      },
      { ...DEFAULT_VOICE_SCHEDULES[2] }
    ],
    sources: {
      newsEnabled: true,
      newsFeeds: [],
      external: {
        enabled: Boolean(v1.review?.enabled && v1.review?.baseURL),
        kind: 'personal_review',
        baseUrl: v1.review?.baseURL || '',
        usePrewrittenGreetings: true
      }
    }
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripSpeechArtifacts(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[[^\]]+\]/g, '')
    .replace(/[*_`#>~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripAcousticEmoji(text: string): string {
  return [...text]
    .filter(ch => {
      const cp = ch.codePointAt(0) ?? 0;
      return !(cp >= 0x1f300 && cp <= 0x1faff) && !(cp >= 0x2600 && cp <= 0x27bf);
    })
    .join('')
    .trim();
}

export function applyPronunciationForSpeech(text: string, rules: VoicePronunciationRule[], language: VoiceLanguage = 'zh'): string {
  let out = stripSpeechArtifacts(text);
  if (language === 'en') return out;
  const active = rules
    .filter(r => r.enabled && r.display.trim() && r.spoken.trim() && r.display !== r.spoken)
    .sort((a, b) => b.display.length - a.display.length);
  for (const rule of active) {
    out = out.replace(new RegExp(escapeRegExp(rule.display.trim()), 'g'), rule.spoken.trim());
  }
  return out;
}

export function applyPronunciationForDisplay(text: string, rules: VoicePronunciationRule[], language: VoiceLanguage = 'zh'): string {
  let out = stripSpeechArtifacts(text);
  if (language === 'en') return out;
  const active = rules
    .filter(r => r.enabled && r.display.trim() && r.spoken.trim() && r.display !== r.spoken)
    .sort((a, b) => b.spoken.length - a.spoken.length);
  for (const rule of active) {
    out = out.replace(new RegExp(escapeRegExp(rule.spoken.trim()), 'g'), rule.display.trim());
  }
  return out;
}

export function inferIntentFromPlainText(text: string): VoiceBrainReply['intent'] {
  const trimmed = text.trim();
  if (/再(?:睡|眯|宽限).{0,6}分钟|过会儿再叫你|晚点再提醒/i.test(trimmed)) return 'snooze';
  if (/(?:晚安|拜拜|先挂了|挂啦|去忙吧|回聊|早点睡[哦吧呀啊]?)[，,。.！!~～]{0,8}$/i.test(trimmed)) return 'end';
  if (/\b(?:bye|good\s*night|that['’]s all|wrap up|let['’]s end here)[.!\s]*$/i.test(trimmed)) return 'end';
  return 'continue';
}

export function inferSnoozeMinutesFromUserSpeech(text: string): number | null {
  const m = text.match(/(?:再睡|再眯|宽限|过|等)\s*([0-9一二两三四五六七八九十]+)\s*分钟/);
  if (!m) return null;
  const numeric = Number(m[1]);
  if (Number.isFinite(numeric) && numeric >= 1 && numeric <= 60) return numeric;
  const map: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十五: 15, 二十: 20, 三十: 30
  };
  return map[m[1]] ?? 10;
}

export function parseVoiceBrainReply(rawContent: string, rules: VoicePronunciationRule[] = [], language: VoiceLanguage = 'zh'): VoiceBrainReply {
  const cleaned = rawContent
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  try {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
      const rawSpoken = typeof parsed.spoken_text === 'string' ? parsed.spoken_text : '';
      const rawDisplay = typeof parsed.display_text === 'string' ? parsed.display_text : rawSpoken;
      if (rawSpoken.trim()) {
        const intentRaw = typeof parsed.intent === 'string' ? parsed.intent : 'continue';
        const intent: VoiceBrainReply['intent'] =
          intentRaw === 'end' || intentRaw === 'snooze' ? intentRaw : 'continue';
        const snoozeMinutes =
          typeof parsed.snooze_minutes === 'number' && Number.isFinite(parsed.snooze_minutes)
            ? Math.max(1, Math.min(60, Math.round(parsed.snooze_minutes)))
            : undefined;
        const remember = Array.isArray(parsed.remember)
          ? parsed.remember.filter((item): item is string => typeof item === 'string' && item.trim().length >= 3)
          : undefined;
        return {
          spokenText: applyPronunciationForSpeech(rawSpoken, rules, language),
          displayText: applyPronunciationForDisplay(rawDisplay, rules, language),
          intent,
          snoozeMinutes,
          remember
        };
      }
    }
  } catch {
    // Plain-text fallback
  }
  return {
    spokenText: applyPronunciationForSpeech(cleaned, rules, language),
    displayText: applyPronunciationForDisplay(cleaned, rules, language),
    intent: inferIntentFromPlainText(cleaned)
  };
}

const ENGLISH_ABBREVIATIONS = new Set(['mr.', 'mrs.', 'ms.', 'dr.', 'prof.', 'sr.', 'jr.', 'st.', 'vs.', 'etc.', 'e.g.', 'i.e.', 'a.m.', 'p.m.', 'u.s.', 'no.', 'e.', 'i.', 'a.', 'p.', 'u.']);

export class StreamingSentenceSplitter {
  private buffer = '';
  private emittedCount = 0;
  constructor(private readonly options: { language?: VoiceLanguage } = {}) {}

  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    const ready: string[] = [];
    while (true) {
      const minLen = this.emittedCount === 0 ? 10 : 18;
      const boundary = this.findNextBoundary(this.buffer, minLen);
      if (boundary === -1) break;
      const piece = stripSpeechArtifacts(this.buffer.slice(0, boundary));
      this.buffer = this.buffer.slice(boundary).trimStart();
      if (piece.length >= 2) {
        ready.push(piece);
        this.emittedCount += 1;
      }
    }
    return ready;
  }

  flush(): string[] {
    const rest = stripSpeechArtifacts(this.buffer);
    this.buffer = '';
    return rest.length >= 1 ? [rest] : [];
  }

  private findNextBoundary(text: string, minLen: number): number {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      // A chunk ending in a numeric dot or dotted-abbreviation prefix is ambiguous
      // ("3." + "5", "e." + "g."). Keep it until lookahead or the final flush.
      if (ch === '.' && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
        const token = text.slice(0, i + 1).match(/([a-z]+(?:\.[a-z]+)*\.)$/i)?.[1]?.toLowerCase();
        const abbreviation = token && ENGLISH_ABBREVIATIONS.has(token);
        if (!abbreviation && !(i + 1 === text.length && /\d/.test(text[i - 1] ?? ''))) return i + 1;
      }
      if (ch === '\n' && this.options.language === 'en') {
        const previous = text.slice(0, i).trimEnd().match(/([a-z]+(?:\.[a-z]+)*\.)$/i)?.[1]?.toLowerCase();
        if (previous && ENGLISH_ABBREVIATIONS.has(previous)) continue;
      }
      if (this.options.language === 'en' && '!?'.includes(ch)) return i + 1;
      if ('。！？!?…\n'.includes(ch) && i + 1 >= minLen) return i + 1;
      if ('，,；;：:'.includes(ch) && ((this.emittedCount === 0 && i + 1 >= 18) || i + 1 >= 46)) {
        return i + 1;
      }
    }
    return -1;
  }
}

export function renderVoiceTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? '');
}

export function formatVoiceDayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function isChinaOffDay(date: Date, calendar?: VoiceHolidayCalendar | null): boolean | null {
  const dayKey = formatVoiceDayKey(date);
  const year = date.getFullYear();
  if (calendar?.overrides && Object.prototype.hasOwnProperty.call(calendar.overrides, dayKey)) {
    return calendar.overrides[dayKey];
  }
  if (calendar?.years.includes(year)) {
    const day = date.getDay();
    return day === 0 || day === 6;
  }
  return null;
}

export function matchesVoiceScheduleDay(
  rule: Pick<VoiceScheduleRule, 'daysOfWeek' | 'calendarMode'>,
  date: Date,
  calendar?: VoiceHolidayCalendar | null
): boolean {
  const mode = rule.calendarMode ?? 'weekdays';
  if (mode === 'cn_workday') {
    const off = isChinaOffDay(date, calendar);
    if (off !== null) return !off;
    return rule.daysOfWeek.length ? rule.daysOfWeek.includes(date.getDay()) : (date.getDay() >= 1 && date.getDay() <= 5);
  }
  if (mode === 'cn_offday') {
    const off = isChinaOffDay(date, calendar);
    if (off !== null) return off;
    return rule.daysOfWeek.length ? rule.daysOfWeek.includes(date.getDay()) : (date.getDay() === 0 || date.getDay() === 6);
  }
  return rule.daysOfWeek.includes(date.getDay());
}

/** The lead-in belongs to the alarm date, which can be tomorrow. Prewarm stays independent. */
export function evaluateDueWakeSound(
  rules: VoiceScheduleRule[],
  now: Date,
  hasTriggered: (id: string, dayKey: string) => boolean,
  calendar?: VoiceHolidayCalendar | null
): { rule: VoiceScheduleRule; target: Date; dayKey: string } | null {
  for (const rule of rules) {
    if (!rule.enabled || rule.actionKind === 'review_invite' || rule.sound?.scene !== 'wake') continue;
    const target = new Date(now);
    target.setHours(rule.hour, rule.minute, 0, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
    if (!matchesVoiceScheduleDay(rule, target, calendar) || target.getTime() - now.getTime() > rule.sound.leadMinutes * 60_000) continue;
    const dayKey = formatVoiceDayKey(target);
    if (!hasTriggered(rule.id, dayKey)) return { rule, target, dayKey };
  }
  return null;
}

export function bedtimeSoundTiming(start: Date, sound: Extract<VoiceScheduleSound, { scene: 'bedtime' }>) {
  const endAt = start.getTime() + sound.durationMinutes * 60_000;
  const fadeAt = Math.max(start.getTime(), endAt - sound.fadeOutSeconds * 1000);
  let nightEndAt: number | null = null;
  if (sound.night) {
    const [hour, minute] = sound.night.until.split(':').map(Number);
    const cutoff = new Date(start);
    cutoff.setHours(hour, minute, 0, 0);
    if (cutoff <= start) cutoff.setDate(cutoff.getDate() + 1);
    // A cutoff already passed during the bedtime track must not add another day.
    if (cutoff.getTime() > endAt) nightEndAt = cutoff.getTime();
  }
  return { fadeAt, endAt, nightEndAt };
}

export function evaluateDueVoiceSchedules(
  rules: VoiceScheduleRule[],
  now: Date,
  hasPrewarmed: (scheduleId: string, dayKey: string) => boolean,
  hasTriggered: (scheduleId: string, dayKey: string) => boolean,
  calendar?: VoiceHolidayCalendar | null
): { action: 'prewarm' | 'trigger'; rule: VoiceScheduleRule; dayKey: string } | null {
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const dayKey = formatVoiceDayKey(now);

  for (const rule of rules) {
    if (!rule.enabled || !matchesVoiceScheduleDay(rule, now, calendar)) continue;
    const targetMinutes = rule.hour * 60 + rule.minute;
    const prewarmLead = Math.max(0, Math.min(60, rule.prewarmMinutes));
    const prewarmStart = Math.max(0, targetMinutes - prewarmLead);
    const graceEnd = targetMinutes + Math.max(0, rule.graceMinutes);

    if (prewarmLead > 0 && nowMinutes >= prewarmStart && nowMinutes < targetMinutes && !hasPrewarmed(rule.id, dayKey)) {
      return { action: 'prewarm', rule, dayKey };
    }
    if (nowMinutes >= targetMinutes && nowMinutes <= graceEnd && !hasTriggered(rule.id, dayKey)) {
      return { action: 'trigger', rule, dayKey };
    }
  }
  return null;
}

export function extractVoiceRssTitles(xml: string, limit: number): string[] {
  const titles: string[] = [];
  const itemPattern = /<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi;
  const titlePattern = /<title(?:\s[^>]*)?>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))\s*<\/title>/i;
  for (const itemMatch of xml.matchAll(itemPattern)) {
    const tMatch = itemMatch[0].match(titlePattern);
    if (!tMatch) continue;
    const raw = (tMatch[1] ?? tMatch[2] ?? '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
    if (raw.length >= 6) {
      titles.push(raw);
      if (titles.length >= limit) break;
    }
  }
  return titles;
}

export function deduplicateVoiceHeadlines(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const cleaned = item.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 6) continue;
    const coreKey = cleaned.split('-')[0].trim().toLowerCase();
    if (seen.has(coreKey)) continue;
    seen.add(coreKey);
    out.push(cleaned);
  }
  return out;
}


export function voiceReviewDate(kind: VoiceReviewKind, date?: string, now = new Date()): string {
  if (date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T12:00:00Z`)) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date)) {
    throw new Error('复盘日期格式无效。');
  }
  const day = date ? new Date(`${date}T12:00:00`) : new Date(now);
  if (kind === 'weekly') day.setDate(day.getDate() - (day.getDay() + 6) % 7);
  return formatVoiceDayKey(day);
}

export function parseLassoVoiceUrl(raw: string, now = new Date()): Required<VoiceReviewOptions> | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'lasso:' || url.hostname !== 'voice-review' || (url.pathname && url.pathname !== '/') || url.username || url.password || url.port) return null;
    const kind = url.searchParams.get('kind') ?? 'daily';
    const lang = url.searchParams.get('lang') ?? 'zh';
    if (!['daily', 'weekly'].includes(kind) || !['zh', 'en'].includes(lang)) return null;
    const date = url.searchParams.get('date');
    if (date === '') return null;
    return { kind: kind as VoiceReviewKind, date: voiceReviewDate(kind as VoiceReviewKind, date ?? undefined, now), lang: lang as VoiceLanguage };
  } catch { return null; }
}

export function extractRememberCommand(text: string): string | null {
  if (/[？?]$/.test(text.trim())) return null;
  const match = text.trim().match(/^(?:请(?:你)?(?:帮我)?|帮我|替我)?(?:记住|记一下|记下来)[，,:：\s]*(.+?)[。！!]*$/);
  const content = match?.[1]?.trim();
  if (!content || /^[，。！？,.!?：:\s]+$/.test(content) || /^(?:了吗|了么|没有|了没|吗)$/.test(content)) return null;
  return content;
}

export function voiceReviewCommand(text: string): 'skip' | 'finish' | 'accept' | 'reject' | 'continue' | null {
  const clean = text.trim().replace(/[，。！？、,.!?\s'’]/g, '').toLowerCase();
  if (/^(跳过(?:此项|这项|这个话题)?|下一项|skip|nexttopic)$/.test(clean)) return 'skip';
  if (/^(立刻收尾|现在收尾|收尾|结束复盘|finish|bye|goodbye|goodnight|thatsall|wrapup|letsendhere)$/.test(clean)) return 'finish';
  if (/^(不用(?:记|存|保存|写入)?|不要(?:记|存|保存|写入)?|不写入|不保存|取消|明天(?:吧|再说)?|算了|no|cancel)$/.test(clean)) return 'reject';
  if (/^(继续(?:聊|补充)?|再补充|continue)$/.test(clean)) return 'continue';
  if (/^(好(?:的|啊|呀)?|可以(?:保存|写入)?|同意|确认(?:保存|写入)?|保存|写入|开始(?:聊聊)?|yes|ok|okay)$/.test(clean)) return 'accept';
  return null;
}

export const VOICE_REVIEW_STEPS = ['速报对齐', '锐评与偏差', '明日／下周行动'] as const;
export function advanceVoiceReviewStep(step: 1 | 2 | 3): 1 | 2 | 3 | 'finish' {
  return step === 3 ? 'finish' : (step + 1) as 2 | 3;
}

/** One silent recheck, within the schedule's grace window. No repeated invitation. */
export function voiceReviewInviteDecision(opts: {
  nowMs: number; graceEndMs: number; retryAtMs?: number; hasReview: boolean; completed: boolean;
}): 'invite' | 'wait' | 'retry' | 'abandon' {
  if (opts.completed || opts.nowMs > opts.graceEndMs) return 'abandon';
  if (opts.retryAtMs !== undefined && opts.nowMs < opts.retryAtMs) return 'wait';
  if (opts.hasReview) return 'invite';
  return opts.retryAtMs === undefined && opts.nowMs < opts.graceEndMs ? 'retry' : 'abandon';
}

export const VOICE_PROXY_BYPASS_RULES =
  '<local>,localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,*.local';

export function shouldBypassVoiceProxy(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  } catch {
    return false;
  }
  if (!host) return false;
  if (host.includes(':')) return host === '::1' || /^(fe80|f[cd][\da-f]{2}):/.test(host);
  if (!host.includes('.') || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (!/^\d+(\.\d+){3}$/.test(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return host === '0.0.0.0' || first === 127 || first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) || (first === 169 && second === 254);
}

export function isProxyConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || ('name' in error && error.name === 'AbortError')) return false;
  const pattern = /\b(ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ECONNREFUSED)\b/;
  return [error, 'cause' in error && error.cause].some(item => {
    if (!item || typeof item !== 'object') return false;
    return ('message' in item && typeof item.message === 'string' && pattern.test(item.message)) ||
      ('code' in item && typeof item.code === 'string' && pattern.test(item.code));
  });
}

function waitForVoiceProxy(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runWithProxyFallback<T>(opts: {
  url: string;
  proxyUrl?: string;
  signal?: AbortSignal;
  retryDelaysMs?: number[];
  runProxy: () => Promise<T>;
  runDirect: () => Promise<T>;
}): Promise<T> {
  const { url, proxyUrl, signal, retryDelaysMs = [3000, 5000], runProxy, runDirect } = opts;
  signal?.throwIfAborted();
  if (!proxyUrl?.trim() || shouldBypassVoiceProxy(url)) return runDirect();
  for (let attempt = 0; ; attempt++) {
    try {
      return await runProxy();
    } catch (error) {
      if (signal?.aborted || !isProxyConnectionError(error)) throw error;
      if (attempt >= retryDelaysMs.length) return runDirect();
      await waitForVoiceProxy(retryDelaysMs[attempt], signal);
      signal?.throwIfAborted();
    }
  }
}

const K_IOPM_SYSTEM_CAPABILITY_AUDIO = 0x04;

export function parseSystemAudioCapable(ioregOutput: string): boolean | null {
  if (typeof ioregOutput !== 'string') return null;
  const match = ioregOutput.match(/"System Capabilities"\s*=\s*(0x[\da-f]+|\d+)(?=\s|$)/im);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return (value & K_IOPM_SYSTEM_CAPABILITY_AUDIO) !== 0;
}

export function estimateAudioDurationMs(buffer: Uint8Array, mimeType?: string): number {
  const fallback = () => {
    const estimatedMs = Math.round((buffer.byteLength / 16_000) * 1000);
    return Math.max(5_000, Math.min(180_000, estimatedMs));
  };
  if (buffer.byteLength < 12) return fallback();
  const isWavHint = !mimeType || /wav/i.test(mimeType);
  const tagAt = (pos: number) =>
    String.fromCharCode(buffer[pos], buffer[pos + 1], buffer[pos + 2], buffer[pos + 3]);

  if (isWavHint && tagAt(0) === 'RIFF' && tagAt(8) === 'WAVE') {
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    let offset = 12;
    let byteRate = 0;
    let dataBytes: number | null = null;
    while (offset + 8 <= buffer.byteLength) {
      const id = tagAt(offset);
      const chunkSize = view.getUint32(offset + 4, true);
      const payloadStart = offset + 8;
      if (id === 'fmt ' && chunkSize >= 12 && payloadStart + 12 <= buffer.byteLength) {
        byteRate = view.getUint32(payloadStart + 8, true);
      } else if (id === 'data') {
        const available = Math.max(0, buffer.byteLength - payloadStart);
        dataBytes = Math.min(chunkSize, available);
        if (byteRate > 0) break;
      }
      const next = payloadStart + chunkSize + (chunkSize & 1);
      if (next <= offset) break;
      offset = next;
    }
    if (byteRate > 0 && dataBytes !== null && dataBytes > 0) {
      return Math.round((dataBytes / byteRate) * 1000);
    }
  }
  return fallback();
}
