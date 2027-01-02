import { BrowserWindow, globalShortcut, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Appearance } from '../../shared/contracts';
import {
  StreamingSentenceSplitter,
  advanceVoiceReviewStep,
  estimateAudioDurationMs,
  extractRememberCommand,
  parseLassoVoiceUrl,
  voiceReviewCommand,
  voiceReviewDate,
  voiceReviewInviteDecision,
  VOICE_REVIEW_STEPS,
  type VoiceFullReview,
  type VoiceLanguage,
  type VoiceReviewOptions,
  type VoiceSessionRecord,
  applyPronunciationForDisplay,
  applyPronunciationForSpeech,
  evaluateDueVoiceSchedules,
  evaluateDueWakeSound,
  matchesVoiceScheduleDay,
  bedtimeSoundTiming,
  type VoiceSoundScene,
  type VoiceSoundChoice,
  type VoiceScheduleSound,
  type VoiceSoundCommand,
  formatVoiceDayKey,
  inferIntentFromPlainText,
  inferSnoozeMinutesFromUserSpeech,
  renderVoiceTemplate,
  stripSpeechArtifacts,
  type VoiceAttachmentPreview,
  type VoiceBrainReply,
  type VoiceConfig,
  type VoiceExternalSnapshot,
  type VoiceHolidayCalendar,
  type VoiceNewsSnapshot,
  type VoicePlayChunkPayload,
  type VoiceScheduleRule,
  type VoiceSecretKey,
  type VoiceShellState,
  type VoiceSnapshot,
  type VoiceStartListenPayload
} from '../../shared/voice';
import { writeFileAtomic } from '../files';
import { IdleWindowTimer } from '../idle-sleep';
import type { ImageInput } from '../images';
import { fromMainFrame, result, sealLocal } from '../ipc';
import type { SecretBox } from '../local-secrets';
import {
  VoiceSourcesClient,
  callVoiceApiBrain,
  ENGLISH_VOICE_INSTRUCTIONS,
  generateEnglishPolish,
  summarizeVoiceReview,
  formatChineseDateTime,
  synthesizeVoiceAudio,
  transcribeVoiceWav,
  type SynthesizedVoiceAudio
} from './clients';
import { VoiceGeminiWebChannel } from './gemini-web';
import { VoiceHardwareController } from './hardware';
import { VoiceStorage, isIsolatedShotsEnv } from './storage';

export interface VoiceAssistantDeps {
  secretBox: SecretBox;
  preloadPath: string;
  rendererFile: string;
  appearance: () => Appearance;
  captureClipboardImage: () => Promise<ImageInput>;
  triggerAreaScreenshot: () => Promise<void>;
  openRecordingPanel: () => Promise<void>;
  openVoiceSettings: () => void;
  assertLocal: (event: IpcMainInvokeEvent) => void;
  onSettingsChanged?: () => void;
  escapeShortcuts?: Pick<typeof globalShortcut, 'register' | 'unregister'>;
  capsuleIdleMs?: number;
  playbackDrainTimeoutMs?: number;
  recordingTimeoutMs?: number;
  stopSoundTimeoutMs?: number;
  soundEndGraceMs?: number;
}

const DEFAULT_CAPSULE_IDLE_MS = Number(process.env.LASSO_SUITE_IDLE_MS) > 0 ? Number(process.env.LASSO_SUITE_IDLE_MS) : 90_000;

interface PendingListen {
  requestId: string;
  resolve: (wav: Buffer | null) => void;
}

export class VoiceAssistant {
  readonly storage: VoiceStorage;
  readonly hardware: VoiceHardwareController;
  readonly geminiWeb: VoiceGeminiWebChannel;
  readonly sources: VoiceSourcesClient;

  private review: { full: VoiceFullReview; step: 1 | 2 | 3; rounds: number } | null = null;
  private reviewOptions: VoiceReviewOptions | null = null;
  private sessionRecord: (VoiceSessionRecord & { deletedFromHistory?: boolean }) | null = null;
  private invitedReview: VoiceFullReview | null = null;
  private inviteRechecks = new Map<string, { ruleId: string; date: string; retryAtMs: number; graceEndMs: number }>();
  private scheduleTickActive = false;
  private disposed = false;
  private sourceRefreshSeq = 0;
  private sourceRefreshApplied = 0;
  private holidayRefreshSeq = 0;
  private holidayRefreshApplied = 0;
  private lastHolidayAutoRefreshMs = 0;
  private holidayRefreshInFlight: { task: Promise<VoiceHolidayCalendar>; ctrl: AbortController } | null = null;
  private holidayCalendar: VoiceHolidayCalendar;
  private wakeAttempt: { id: string; target: number } | null = null;
  private prewarmInFlight: {
    key: string;
    promise: Promise<boolean>;
    ctrl: AbortController;
    synthesizing: boolean;
  } | null = null;
  private prewrittenTextCache = new Map<string, { sourceKey: string; text: string }>();
  private waking: { id: string; dayKey: string; output: string } | null = null;
  private soundError: string | null = null;
  private sound: {
    token: string;
    info: NonNullable<VoiceSnapshot['playingSound']>;
    done: Promise<boolean>;
    finish: (ok: boolean) => void;
    sent: boolean;
    endTimer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private audioRestore: Promise<void> = Promise.resolve();
  private audioPreparation: Promise<string> | null = null;
  private polishJobs = new Map<string, { controller: AbortController; task: Promise<{ error: string | null }> }>();

  private escapeRegistered = false;

  private capsuleWindow: BrowserWindow | null = null;
  private capsuleReady: Promise<void> | null = null;
  private capsuleShellMounted: (() => void) | null = null;
  private readonly capsuleIdle: IdleWindowTimer;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private activeAbort: AbortController | null = null;
  private pendingListen: PendingListen | null = null;
  private playbackEmptyResolvers: Array<() => void> = [];
  private isPlayingAudio = false;
  private pendingPlaybackDurationMs = 0;
  private scheduledSessionActive = false;

  private snoozeDeadline: Date | null = null;
  private snoozeRuleId: string | null = null;
  private attachment: VoiceAttachmentPreview | null = null;
  private lastExternal: VoiceExternalSnapshot | null = null;
  private lastNews: VoiceNewsSnapshot | null = null;
  private shellState: VoiceShellState;
  private subscribers = new Set<() => void>();

  constructor(private readonly deps: VoiceAssistantDeps) {
    this.storage = new VoiceStorage(deps.secretBox);
    this.hardware = new VoiceHardwareController(message => this.storage.log(message));
    this.geminiWeb = new VoiceGeminiWebChannel(msg => this.storage.log(msg));
    this.sources = new VoiceSourcesClient(this.storage.cacheDir);
    this.lastExternal = this.sources.getCachedExternal();
    this.lastNews = this.sources.getCachedNews();
    this.holidayCalendar = this.sources.getCachedHolidayCalendar();
    this.shellState = this.makeInitialShell();
    this.capsuleIdle = new IdleWindowTimer({
      delayMs: () => deps.capsuleIdleMs ?? DEFAULT_CAPSULE_IDLE_MS,
      isHidden: () =>
        Boolean(
          this.capsuleWindow &&
            !this.capsuleWindow.isDestroyed() &&
            typeof this.capsuleWindow.isVisible === 'function' &&
            !this.capsuleWindow.isVisible() &&
            this.shellState.phase === 'idle'
        ),
      isBusy: () => Boolean(
        this.isSessionActive() ||
        this.shellState.phase !== 'idle' ||
        this.shellState.sessionMode !== 'chat' ||
        this.isPlayingAudio ||
        this.sound ||
        this.pendingListen ||
        this.activeAbort ||
        this.scheduledSessionActive ||
        this.review ||
        this.invitedReview ||
        this.capsuleReady
      ),
      destroy: () => {
        const win = this.capsuleWindow;
        if (!win || this.shellState.phase !== 'idle') return;
        this.capsuleWindow = null;
        this.capsuleReady = null;
        this.capsuleShellMounted?.();
        this.capsuleShellMounted = null;
        if (!win.isDestroyed()) win.destroy();
        this.storage.log('Lasso VoiceAssistant capsule window destroyed after idle');
      }
    });
  }

  private makeInitialShell(): VoiceShellState {
    const cfg = this.storage.getConfig();
    const preset = cfg.tts.presets.find(p => p.id === cfg.tts.activePresetId) ?? cfg.tts.presets[0];
    return {
      phase: 'idle',
      sessionMode: 'chat', sessionLanguage: cfg.defaultLanguage ?? 'zh', reviewProgress: null, pendingReviewSummary: null,
      level: 0.08,
      personaName: cfg.personaName,
      activePresetTitle: preset?.title || '未选声线',
      activeChannelLabel: cfg.brains.interactiveChannel === 'gemini_web' ? 'Gemini 网页端' : '模型接口',
      statusText: '随时开口聊，或先截张图一起问',
      subtitle: '',
      sessionTitle: '',
      isScheduledSession: false,
      snoozeUntilIso: null,
      attachment: this.attachment,
      lastError: null,
      fonts: this.deps.appearance()
    };
  }

  start(): void {
    if (!isIsolatedShotsEnv()) {
      for (const record of this.storage.getHistory()) {
        if (record.englishPolish?.status === 'pending') void this.retryEnglishPolish(record.id);
      }
      void this.refreshSources().catch(() => {});
      if (this.schedulerTimer) clearInterval(this.schedulerTimer);
      this.schedulerTimer = setInterval(() => {
        void this.tickSchedule(new Date());
      }, 15_000);
    }
    this.storage.log('Lasso VoiceAssistant started');
  }

  dispose(): void {
    this.disposed = true;
    this.prewarmInFlight?.ctrl.abort();
    this.prewarmInFlight = null;
    this.holidayRefreshInFlight?.ctrl.abort();
    this.holidayRefreshInFlight = null;
    this.prewrittenTextCache.clear();
    this.capsuleIdle.dispose();
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.cancelSession();
    if (this.sound) this.endSound(this.sound.token);
    this.hardware.releaseWakeAssertion();
    for (const job of this.polishJobs.values()) job.controller.abort();
    this.geminiWeb.dispose();
    if (this.capsuleWindow && !this.capsuleWindow.isDestroyed()) this.capsuleWindow.destroy();
    this.capsuleWindow = null;
    this.capsuleReady = null;
    this.capsuleShellMounted?.();
    this.capsuleShellMounted = null;
  }

  /** Called by Lasso screenshot manager when a screenshot finishes while voice capsule is open or awaiting image. */
  attachImage(image: { path: string; thumbnail: string }, label = '已附截图'): void {
    this.attachment = { path: image.path, thumbnail: image.thumbnail, label };
    this.updateShell({ attachment: this.attachment }, false);
  }

  clearAttachment(): void {
    this.attachment = null;
    this.updateShell({ attachment: null }, false);
  }

  private ensureCapsuleWindow(): BrowserWindow {
    this.capsuleIdle.cancel();
    if (this.capsuleWindow && !this.capsuleWindow.isDestroyed()) return this.capsuleWindow;
    const win = new BrowserWindow({
      width: 420,
      height: 176,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      hasShadow: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    sealLocal(win.webContents);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setAlwaysOnTop(true, 'floating');
    this.positionCapsule(win);
    let markMounted!: () => void;
    const mounted = new Promise<void>(resolve => {
      markMounted = resolve;
    });
    this.capsuleShellMounted = markMounted;
    const mountTimeoutMs = 2500;
    const ready = win
      .loadFile(this.deps.rendererFile, { query: { surface: 'voice-capsule' } })
      .then(
        () => Promise.race([mounted, new Promise<void>(resolve => setTimeout(resolve, mountTimeoutMs))]),
        () => {}
      )
      .finally(() => {
        if (this.capsuleReady === ready) this.capsuleReady = null;
        if (this.capsuleShellMounted === markMounted) {
          this.capsuleShellMounted = null;
          if (this.sound) this.endSound(this.sound.token, '播放窗口未及时就绪');
        }
        this.capsuleIdle.sync();
      });
    this.capsuleReady = ready;
    win.on('show', () => this.capsuleIdle.sync());
    win.on('hide', () => this.capsuleIdle.sync());
    win.webContents.on('render-process-gone', () => {
      if (this.capsuleWindow === win) {
        this.capsuleWindow = null;
        this.capsuleReady = null;
        if (this.capsuleShellMounted === markMounted) this.capsuleShellMounted = null;
        this.capsuleIdle.cancel();
        this.handleCapsuleLost('播放进程已退出');
        if (!win.isDestroyed()) win.destroy();
      }
    });
    win.on('closed', () => {
      if (this.capsuleWindow === win) {
        this.capsuleWindow = null;
        this.capsuleReady = null;
        if (this.capsuleShellMounted === markMounted) this.capsuleShellMounted = null;
        this.capsuleIdle.cancel();
        this.handleCapsuleLost('播放窗口已关闭');
      }
    });
    this.capsuleWindow = win;
    return win;
  }

  private handleCapsuleLost(reason: string): void {
    if (this.sound) this.endSound(this.sound.token, reason);
    this.isPlayingAudio = false;
    this.pendingPlaybackDurationMs = 0;
    for (const fn of this.playbackEmptyResolvers.splice(0)) fn();
    if (this.pendingListen) {
      const p = this.pendingListen;
      this.pendingListen = null;
      p.resolve(null);
    }
  }

  private positionCapsule(win: BrowserWindow): void {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const { x, y, width, height } = display.workArea;
    const [w, h] = win.getSize();
    win.setPosition(Math.round(x + Math.max(0, width - w - 20)), Math.round(y + Math.max(0, height - h - 20)), false);
  }

  /** Used by UI shots harness to render capsule preview in isolation. */
  previewCapsuleForShots(patch?: Partial<VoiceShellState>): BrowserWindow {
    const win = this.ensureCapsuleWindow();
    if (patch) this.shellState = { ...this.shellState, ...patch, fonts: this.deps.appearance() };
    this.syncCapsuleSize(win);
    if (this.capsuleReady) {
      void this.capsuleReady.then(() => {
        if (!win.isDestroyed()) {
          this.syncCapsuleSize(win);
          win.webContents.send('voice:shell-state', { ...this.shellState });
        }
      });
    } else if (!win.isDestroyed()) {
      win.webContents.send('voice:shell-state', { ...this.shellState });
    }
    return win;
  }

  private syncCapsuleSize(win: BrowserWindow): void {
    const height = this.shellState.sessionMode === 'review_confirm' ? 272 : 176;
    const [width, currentHeight] = win.getSize();
    if (width === 420 && currentHeight === height) return;
    win.setSize(420, height, false);
    this.positionCapsule(win);
  }

  private syncEscapeShortcut(): void {
    const shortcuts = this.deps.escapeShortcuts ?? (isIsolatedShotsEnv() ? null : globalShortcut);
    if (!shortcuts) return;
    const active = this.shellState.phase !== 'idle' && this.shellState.phase !== 'snoozed' &&
      (this.isSessionActive() || this.shellState.sessionMode === 'review_invite' || this.shellState.sessionMode === 'review_confirm');
    if (active && !this.escapeRegistered) {
      this.escapeRegistered = shortcuts.register('Escape', () => this.cancelSession());
    } else if (!active && this.escapeRegistered) {
      shortcuts.unregister('Escape');
      this.escapeRegistered = false;
    }
  }

  ownsCapsule(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    return fromMainFrame(event, this.capsuleWindow);
  }

  getSnapshot(): VoiceSnapshot {
    return {
      playingSound: this.sound?.info ?? null,
      soundError: this.soundError,
      config: this.storage.getConfig(),
      history: this.storage.getHistory(),
      personaMarkdown: this.storage.getPersonaMarkdown(),
      memory: this.storage.getMemory(),
      secretStatus: this.storage.getSecretStatus(),
      shell: { ...this.shellState, fonts: this.deps.appearance() },
      geminiStatus: this.geminiWeb.getLastStatus(),
      externalSnapshot: this.lastExternal,
      newsSnapshot: this.lastNews,
      recentLogs: this.storage.getRecentLogs()
    };
  }

  private notifyAll(): void {
    for (const fn of this.subscribers) fn();
    this.deps.onSettingsChanged?.();
  }

  private updateShell(patch: Partial<VoiceShellState>, manageVisibility = true): void {
    this.shellState = { ...this.shellState, ...patch, fonts: this.deps.appearance() };
    this.syncEscapeShortcut();
    if (manageVisibility && this.shellState.phase !== 'idle') {
      this.ensureCapsuleWindow();
    }
    const win = this.capsuleWindow;
    if (win && !win.isDestroyed()) {
      this.syncCapsuleSize(win);
      const apply = () => {
        if (this.capsuleWindow !== win || win.isDestroyed()) return;
        this.syncCapsuleSize(win);
        win.webContents.send('voice:shell-state', { ...this.shellState });
        if (manageVisibility) {
          if (this.shellState.phase === 'idle') {
            if (win.isVisible()) win.hide();
          } else if (!win.isVisible()) {
            this.positionCapsule(win);
            win.showInactive();
          }
        }
        this.capsuleIdle.sync();
      };
      if (this.capsuleReady) {
        if (manageVisibility && this.shellState.phase === 'idle' && win.isVisible()) win.hide();
        void this.capsuleReady.then(apply);
      } else {
        apply();
      }
      return;
    }
    this.capsuleIdle.sync();
  }

  syncMetadata(): void {
    const cfg = this.storage.getConfig();
    const preset = cfg.tts.presets.find(p => p.id === cfg.tts.activePresetId) ?? cfg.tts.presets[0];
    this.updateShell(
      {
        personaName: cfg.personaName,
        activePresetTitle: preset?.title || '未选声线',
        activeChannelLabel: cfg.brains.interactiveChannel === 'gemini_web' ? 'Gemini 网页端' : '模型接口',
        ...(!this.isSessionActive() ? { sessionLanguage: cfg.defaultLanguage ?? 'zh' } : {})
      },
      false
    );
    this.notifyAll();
  }

  private isSessionActive(): boolean {
    return (
      this.shellState.phase === 'listening' ||
      this.shellState.phase === 'thinking' ||
      this.shellState.phase === 'speaking'
    );
  }

  private getTTSSecrets() {
    return {
      geminiApiKey: this.storage.getSecret('geminiApiKey'),
      fishApiKey: this.storage.getSecret('fishApiKey'),
      openaiTtsApiKey: this.storage.getSecret('openaiTtsApiKey'),
      colabStudioApiKey: this.storage.getSecret('colabStudioApiKey')
    };
  }

  private async refreshHolidayCalendar(
    referenceDate: Date,
    proxyUrl: string,
    signal?: AbortSignal,
    opts?: { force?: boolean; ttlMs?: number }
  ): Promise<VoiceHolidayCalendar> {
    const seq = ++this.holidayRefreshSeq;
    const calendar = await this.sources.refreshHolidays(referenceDate, proxyUrl, signal, opts);
    signal?.throwIfAborted();
    if (!this.disposed && seq >= this.holidayRefreshApplied) {
      this.holidayRefreshApplied = seq;
      this.holidayCalendar = calendar;
    }
    return calendar;
  }

  private maybeRefreshHolidaysInBackground(now: Date, proxyUrl: string, forceThrottleBypass = false): void {
    if (this.disposed || this.holidayRefreshInFlight) return;
    const nowMs = Date.now();
    if (!forceThrottleBypass && nowMs - this.lastHolidayAutoRefreshMs < 30 * 60_000) return;
    this.lastHolidayAutoRefreshMs = nowMs;
    const ctrl = new AbortController();
    const task = this.refreshHolidayCalendar(now, proxyUrl, ctrl.signal)
      .catch(() => this.holidayCalendar)
      .finally(() => {
        if (this.holidayRefreshInFlight?.task === task) this.holidayRefreshInFlight = null;
      });
    this.holidayRefreshInFlight = { task, ctrl };
  }

  async refreshSources(signal?: AbortSignal): Promise<{ external: VoiceExternalSnapshot; news: VoiceNewsSnapshot }> {
    signal?.throwIfAborted();
    const seq = ++this.sourceRefreshSeq;
    const cfg = this.storage.getConfig();
    if (cfg.schedules.some(r => r.enabled && (r.calendarMode === 'cn_workday' || r.calendarMode === 'cn_offday'))) {
      this.maybeRefreshHolidaysInBackground(new Date(), cfg.proxyUrl);
    }
    const [external, news] = await Promise.all([
      this.sources.refreshExternal(cfg.sources.external, this.storage.getSecret('externalSourceToken'), signal),
      this.sources.refreshNews(cfg.sources, cfg.proxyUrl, signal)
    ]);
    signal?.throwIfAborted();
    if (!this.disposed && seq >= this.sourceRefreshApplied) {
      this.sourceRefreshApplied = seq;
      this.lastExternal = external;
      this.lastNews = news;
      this.notifyAll();
    }
    return { external, news };
  }

  handleHotkeyTrigger(language?: VoiceLanguage): void {
    switch (this.shellState.phase) {
      case 'idle':
      case 'snoozed':
        this.startInteractiveConversation(language);
        break;
      case 'listening':
        this.capsuleWindow?.webContents.send('voice:stop-listen', true);
        break;
      case 'thinking':
      case 'speaking':
        this.startInteractiveConversation(language ?? this.shellState.sessionLanguage);
        break;
    }
  }

  cancelSession(): void {
    this.abortCurrentRun();
    this.persistSession();
    this.sessionRecord = null;
    this.review = null;
    this.reviewOptions = null;
    this.invitedReview = null;
    this.updateShell({ sessionMode: 'chat', sessionLanguage: this.storage.getConfig().defaultLanguage ?? 'zh', reviewProgress: null, pendingReviewSummary: null }, false);
    void this.restoreScheduledAudio();
    if (this.snoozeDeadline && this.snoozeDeadline.getTime() > Date.now()) {
      this.updateShell({
        phase: 'snoozed',
        level: 0.08,
        snoozeUntilIso: this.snoozeDeadline.toISOString(),
        statusText: `将在 ${this.formatHHMM(this.snoozeDeadline)} 再次提醒`,
        subtitle: ''
      });
    } else {
      this.snoozeDeadline = null;
      this.snoozeRuleId = null;
      this.updateShell({
        phase: 'idle',
        level: 0.08,
        isScheduledSession: false,
        sessionTitle: '',
        snoozeUntilIso: null,
        subtitle: ''
      });
    }
    this.notifyAll();
  }

  snoozeSession(minutes: number, ruleId?: string): void {
    if (this.review || this.shellState.sessionMode === 'review_invite') { this.cancelSession(); return; }
    const mins = Math.max(1, Math.min(60, Math.round(minutes)));
    const target = new Date(Date.now() + mins * 60_000);
    if (this.waking) this.storage.markTriggered(this.waking.id, this.waking.dayKey);
    this.snoozeDeadline = target;
    if (ruleId) this.snoozeRuleId = ruleId;
    this.abortCurrentRun();
    this.persistSession();
    this.sessionRecord = null;
    void this.restoreScheduledAudio();
    this.updateShell({
      phase: 'snoozed',
      level: 0.08,
      snoozeUntilIso: target.toISOString(),
      statusText: `将在 ${this.formatHHMM(target)} 再次提醒`,
      subtitle: `好的，${mins} 分钟后准时再叫你。`
    });
    this.notifyAll();
  }

  private playSound(
    ruleId: string, scene: VoiceSoundScene, choice: VoiceSoundChoice,
    timing: { fadeInMs: number; fadeAt?: number; endAt?: number }, preview = false
  ): Promise<boolean> {
    const token = randomUUID();
    this.soundError = null;
    try {
      const asset = this.storage.soundAsset(scene, choice.id);
      const win = this.ensureCapsuleWindow();
      let finish!: (ok: boolean) => void;
      const done = new Promise<boolean>(resolve => { finish = resolve; });
      let endTimer: ReturnType<typeof setTimeout> | null = null;
      if (timing.endAt !== undefined) {
        const graceMs = this.deps.soundEndGraceMs;
        const timeoutMs = graceMs !== undefined
          ? Math.max(20, timing.endAt - Date.now() + graceMs)
          : Math.max(1000, timing.endAt - Date.now() + 5_000);
        endTimer = setTimeout(() => {
          if (this.sound?.token === token) {
            this.storage.log(`Scene sound endAt timeout (${scene}/${choice.id})`);
            this.endSound(token);
          }
        }, timeoutMs);
      }
      this.sound = { token, info: { ruleId, scene, id: choice.id, preview }, done, finish, sent: false, endTimer };
      this.notifyAll();
      const play = () => {
        if (this.sound?.token !== token) return;
        if (win.isDestroyed()) { this.endSound(token, '播放窗口已关闭'); return; }
        const command: VoiceSoundCommand = { kind: 'play', token, ...asset, volume: choice.volume, ...timing };
        this.sound.sent = true;
        win.webContents.send('voice:sound', command);
      };
      if (this.capsuleReady) void this.capsuleReady.then(play).catch(error => this.endSound(token, String(error)));
      else play();
      return done;
    } catch (error) {
      this.endSound(token, String(error));
      return Promise.resolve(false);
    }
  }

  private endSound(token: string, error?: string): void {
    if (this.sound && this.sound.token !== token) return;
    if (this.sound?.endTimer) {
      clearTimeout(this.sound.endTimer);
      this.sound.endTimer = null;
    }
    if (error) {
      this.storage.log(`场景声音播放失败 ${error}`);
      this.soundError = '场景声音播放失败，请检查清单和音频文件。';
    }
    this.sound?.finish(!error);
    this.sound = null;
    this.capsuleIdle.sync();
    this.notifyAll();
  }

  private async stopSound(fadeMs = 200): Promise<void> {
    const sound = this.sound;
    if (!sound) return;
    const win = this.capsuleWindow;
    if (!sound.sent || !win || win.isDestroyed()) { this.endSound(sound.token); return; }
    const command: VoiceSoundCommand = { kind: 'stop', token: sound.token, fadeMs };
    win.webContents.send('voice:sound', command);
    const timeoutMs = this.deps.stopSoundTimeoutMs ?? Math.max(2000, fadeMs + 3000);
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      sound.done,
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          if (this.sound?.token === sound.token) {
            this.storage.log(`Stop sound timeout (${timeoutMs}ms)`);
            this.endSound(sound.token);
          }
          resolve();
        }, timeoutMs);
      })
    ]);
    if (timer !== null) clearTimeout(timer);
  }

  private async playBedtime(ruleId: string, sound: Extract<VoiceScheduleSound, { scene: 'bedtime' }>, ctrl: AbortController) {
    const { fadeAt, endAt, nightEndAt } = bedtimeSoundTiming(new Date(), sound);
    try {
      const ok = await this.playSound(ruleId, 'bedtime', sound, {
        fadeInMs: sound.fadeInSeconds * 1000, fadeAt, endAt
      });
      if (ok && !ctrl.signal.aborted && sound.night && nightEndAt && nightEndAt > Date.now()) {
        await this.playSound(ruleId, 'night', sound.night, {
          fadeInMs: 2000, fadeAt: nightEndAt - 2000, endAt: nightEndAt
        });
      }
    } finally {
      if (this.activeAbort === ctrl) {
        this.activeAbort = null;
        await this.restoreScheduledAudio();
      }
    }
  }

  private async startWakeSound(rule: VoiceScheduleRule, dayKey: string, target: Date) {
    const sound = rule.sound;
    if (this.disposed || sound?.scene !== 'wake') return;
    this.cancelSession();
    this.wakeAttempt = { id: rule.id, target: target.getTime() };
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    this.scheduledSessionActive = true;
    this.snoozeRuleId = rule.id;
    try {
      const output = await this.prepareScheduledAudio(rule, ctrl.signal);
      if (ctrl.signal.aborted || this.disposed) return;
      this.waking = { id: rule.id, dayKey, output };
      const remaining = target.getTime() - Date.now();
      void this.playSound(rule.id, 'wake', sound, { fadeInMs: Math.max(0, Math.min(sound.fadeInSeconds * 1000, remaining)) })
        .then(ok => {
          // 起床声播放失败时立即释放设备与防休眠，到点按普通叫醒流程重新准备。
          if (!ok && !this.disposed && this.activeAbort === ctrl && this.waking?.id === rule.id) this.cancelSession();
        });
    } catch (error) {
      if (ctrl.signal.aborted || this.disposed) return;
      this.storage.log(`起床声准备失败 ${error}`);
      this.cancelSession();
    }
  }

  private restoreScheduledAudio(): Promise<void> {
    this.waking = null;
    const stopped = this.sound ? this.stopSound() : null;
    if (this.scheduledSessionActive) {
      this.scheduledSessionActive = false;
      const preparation = this.audioPreparation;
      this.audioRestore = this.audioRestore.then(async () => {
        await stopped;
        await preparation?.catch(() => {});
        await this.hardware.restoreAudioSession();
      }).catch(error => this.storage.log(`恢复音频设备失败 ${error}`)).finally(() => this.capsuleIdle.sync());
    } else if (stopped) {
      this.audioRestore = this.audioRestore.then(() => stopped);
    }
    return this.audioRestore;
  }

  private async prepareScheduledAudio(rule: VoiceScheduleRule, signal: AbortSignal): Promise<string> {
    await this.audioRestore;
    signal.throwIfAborted();
    const preparation = this.hardware.prepareScheduledAudioSession(rule, signal);
    this.audioPreparation = preparation;
    try { return await preparation; }
    finally { if (this.audioPreparation === preparation) this.audioPreparation = null; }
  }

  private abortCurrentRun(): void {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.pendingListen) {
      const p = this.pendingListen;
      this.pendingListen = null;
      this.capsuleWindow?.webContents.send('voice:stop-listen', false);
      p.resolve(null);
    }
    this.isPlayingAudio = false;
    this.pendingPlaybackDurationMs = 0;
    this.capsuleWindow?.webContents.send('voice:stop-playback');
    for (const fn of this.playbackEmptyResolvers.splice(0)) fn();
  }

  private waitForPlaybackDrain(signal: AbortSignal, maxWaitMs?: number): Promise<void> {
    if (signal.aborted || !this.isPlayingAudio) return Promise.resolve();
    const timeoutMs = maxWaitMs
      ?? this.deps.playbackDrainTimeoutMs
      ?? Math.max(45_000, Math.min(300_000, this.pendingPlaybackDurationMs + 25_000));
    return new Promise(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (settled) return false;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal.removeEventListener('abort', done);
        const idx = this.playbackEmptyResolvers.indexOf(done);
        if (idx >= 0) this.playbackEmptyResolvers.splice(idx, 1);
        return true;
      };
      const done = () => {
        if (!cleanup()) return;
        resolve();
      };
      timer = setTimeout(() => {
        if (!cleanup()) return;
        this.storage.log(`Voice playback drain timeout (${timeoutMs}ms)`);
        this.isPlayingAudio = false;
        this.pendingPlaybackDurationMs = 0;
        if (this.capsuleWindow && !this.capsuleWindow.isDestroyed()) {
          this.capsuleWindow.webContents.send('voice:stop-playback');
        }
        for (const fn of this.playbackEmptyResolvers.splice(0)) fn();
        resolve();
      }, timeoutMs);
      signal.addEventListener('abort', done, { once: true });
      this.playbackEmptyResolvers.push(done);
    });
  }

  private requestRecording(maxInitialWaitMs: number, signal: AbortSignal): Promise<Buffer | null> {
    const win = this.ensureCapsuleWindow();
    if (signal.aborted || win.isDestroyed()) return Promise.resolve(null);
    const requestId = randomUUID();
    const maxTotalDurationMs = 35_000;
    const timeoutMs = this.deps.recordingTimeoutMs ?? (maxInitialWaitMs + maxTotalDurationMs + 10_000);
    return new Promise(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (buf: Buffer | null) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal.removeEventListener('abort', onAbort);
        resolve(buf);
      };
      const onAbort = () => {
        if (this.pendingListen?.requestId === requestId) {
          this.pendingListen = null;
          if (!win.isDestroyed()) win.webContents.send('voice:stop-listen', false);
        }
        finish(null);
      };
      timer = setTimeout(() => {
        if (this.pendingListen?.requestId === requestId) {
          this.pendingListen = null;
          if (!win.isDestroyed()) win.webContents.send('voice:stop-listen', false);
        }
        this.storage.log(`Voice recording timeout (${timeoutMs}ms)`);
        finish(null);
      }, timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      this.pendingListen = {
        requestId,
        resolve: finish
      };
      const payload: VoiceStartListenPayload = {
        requestId,
        maxInitialWaitMs,
        trailingSilenceMs: this.shellState.sessionLanguage === 'en' ? 2500 : this.review ? 1800 : 1250,
        maxTotalDurationMs
      };
      if (this.capsuleReady) {
        void this.capsuleReady.then(() => {
          if (this.pendingListen?.requestId === requestId && !signal.aborted && !win.isDestroyed()) {
            win.webContents.send('voice:start-listen', payload);
          }
        });
      } else {
        win.webContents.send('voice:start-listen', payload);
      }
    });
  }

  private enqueueAudio(audio: SynthesizedVoiceAudio, subtitle: string): void {
    const win = this.ensureCapsuleWindow();
    this.isPlayingAudio = true;
    this.pendingPlaybackDurationMs += estimateAudioDurationMs(audio.buffer, audio.mimeType);
    this.updateShell({
      phase: 'speaking',
      level: 0.3,
      subtitle,
      statusText: this.shellState.sessionTitle || '说话中'
    });
    const payload: VoicePlayChunkPayload = {
      chunkId: randomUUID(),
      audioBase64: audio.buffer.toString('base64'),
      mimeType: audio.mimeType,
      subtitle
    };
    if (this.capsuleReady) {
      void this.capsuleReady.then(() => {
        if (this.isPlayingAudio && !win.isDestroyed()) win.webContents.send('voice:play-chunk', payload);
      });
    } else {
      win.webContents.send('voice:play-chunk', payload);
    }
  }

  async testSpeak(text: string, presetId?: string): Promise<void> {
    const cfg = this.storage.getConfig();
    const language = cfg.defaultLanguage ?? 'zh';
    const spoken = applyPronunciationForSpeech(text, cfg.pronunciationRules, language);
    const display = applyPronunciationForDisplay(text, cfg.pronunciationRules, language);
    this.cancelSession();
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    this.updateShell({ phase: 'thinking', sessionLanguage: language, sessionTitle: '试听声线', statusText: '正在合成试听语音…', subtitle: display, lastError: null });
    try {
      const audio = await synthesizeVoiceAudio(spoken, cfg.tts, this.getTTSSecrets(), {
        presetId,
        proxyUrl: cfg.proxyUrl,
        legacySupportDir: this.storage.legacySupportDir,
        language,
        signal: ctrl.signal
      });
      if (ctrl.signal.aborted) return;
      this.enqueueAudio(audio, display);
      await this.waitForPlaybackDrain(ctrl.signal);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.updateShell({ lastError: msg });
      throw err;
    } finally {
      if (this.activeAbort === ctrl) {
        this.activeAbort = null;
        this.updateShell({ phase: 'idle', sessionTitle: '', subtitle: '' });
      }
    }
  }

  startInteractiveConversation(language: VoiceLanguage = this.storage.getConfig().defaultLanguage ?? 'zh'): void {
    if (language !== 'zh' && language !== 'en') throw new Error('语音语言参数无效。');
    this.cancelSession();
    this.beginSessionRecord('chat', language);
    this.updateShell({ sessionLanguage: language, isScheduledSession: false, sessionTitle: language === 'en' ? 'English conversation' : '语音对话', lastError: null });
    this.launchChatRun();
  }

  private launchChatRun(): void {
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    void this.runConversationLoop({ initialWaitMs: 11_000, followupWaitMs: 9_000, signal: ctrl.signal }).finally(() => {
      if (this.activeAbort === ctrl) {
        this.persistSession();
        this.sessionRecord = null;
        this.activeAbort = null;
        if (this.shellState.phase !== 'snoozed') {
          this.updateShell({ phase: 'idle', sessionLanguage: this.storage.getConfig().defaultLanguage ?? 'zh', sessionTitle: '', subtitle: '' });
        }
        this.notifyAll();
      }
    });
  }

  async toggleSessionLanguage(): Promise<void> {
    const next = this.shellState.sessionLanguage === 'en' ? 'zh' : 'en';
    if (!this.isSessionActive()) {
      const cfg = this.storage.getConfig();
      cfg.defaultLanguage = next;
      this.storage.saveConfig(cfg);
      this.syncMetadata();
      return;
    }
    if (this.shellState.pendingReviewSummary?.saving) return;
    if (this.shellState.sessionMode === 'review_invite') { await this.acceptReviewInvite(next); return; }
    if (this.shellState.sessionMode === 'review' && !this.review && this.reviewOptions) {
      await this.startReview({ ...this.reviewOptions, lang: next }); return;
    }
    this.abortCurrentRun();
    if (this.sessionRecord) this.sessionRecord.language = next;
    this.updateShell({ sessionLanguage: next }, false);
    if (this.review) {
      const ctrl = new AbortController(); this.activeAbort = ctrl;
      this.launchReviewRun(ctrl, () => this.shellState.sessionMode === 'review_confirm'
        ? this.requestReviewConfirmation(ctrl.signal) : this.runReviewConversation(ctrl.signal, false));
    } else {
      // A scheduled Chinese broadcast becomes an ordinary conversation only on an explicit switch.
      const transition = new AbortController(); this.activeAbort = transition;
      await this.restoreScheduledAudio();
      if (transition.signal.aborted || this.activeAbort !== transition) return;
      if (!this.sessionRecord) this.beginSessionRecord('chat', next);
      this.updateShell({ isScheduledSession: false, sessionTitle: next === 'en' ? 'English conversation' : '语音对话' }, false);
      this.launchChatRun();
    }
    this.notifyAll();
  }

  private listeningStatus(heard = false): string {
    return this.shellState.sessionLanguage === 'en' ? 'Listening… press hotkey when done' : heard ? '正在听你说…' : '我在听，或按 Esc 结束…';
  }

  private async runConversationLoop(opts: {
    initialWaitMs: number;
    followupWaitMs: number;
    scheduleRuleId?: string;
    signal: AbortSignal;
  }): Promise<boolean> {
    let heardAny = false;
    for (let turn = 0; turn < 6 && !opts.signal.aborted; turn++) {
      const cfg = this.storage.getConfig();
      this.updateShell({
        phase: 'listening',
        level: 0.08,
        statusText: this.shellState.sessionLanguage === 'en' ? this.listeningStatus() : turn === 0 ? '我在听，直接说…' : '继续说，或按 Esc 结束…',
        subtitle: ''
      });
      const wav = await this.requestRecording(turn === 0 ? opts.initialWaitMs : opts.followupWaitMs, opts.signal);
      if (!wav || opts.signal.aborted) break;

      this.updateShell({ phase: 'thinking', level: 0.22, statusText: '正在听写…', subtitle: '' });
      let transcript: { cleanText: string; rawText: string };
      try {
        transcript = await transcribeVoiceWav(wav, cfg.asr, this.storage.getSecret('asrApiKey'), opts.signal, { language: this.shellState.sessionLanguage });
      } catch (err) {
        if (opts.signal.aborted) break;
        const msg = err instanceof Error ? err.message : String(err);
        if (turn === 0) {
          this.updateShell({ lastError: msg, statusText: msg });
          this.storage.log(`ASR error: ${msg}`);
        }
        break;
      }
      if (opts.signal.aborted) break;

      heardAny = true;
      if (this.shellState.sessionLanguage === 'en' && voiceReviewCommand(transcript.cleanText) === 'finish') {
        this.recordTurn('user', transcript.cleanText);
        const farewell = 'Thanks for the chat. Bye!';
        this.recordTurn('assistant', farewell);
        await this.sayText(farewell, opts.signal);
        break;
      }
      const remembered = extractRememberCommand(transcript.cleanText);
      if (remembered) {
        this.recordTurn('user', transcript.cleanText);
        await this.rememberFromSpeech(remembered, transcript.rawText, opts.signal);
        continue;
      }
      const attachment = this.attachment;
      const attachedImagePath = attachment?.path;
      const userText = attachedImagePath ? `[附截图] ${transcript.cleanText}` : transcript.cleanText;
      // Archive the recognized utterance even if a hotkey interrupts the reply.
      // Conversation memory is appended after generation so the API never receives it twice.
      this.sessionRecord?.turns.push({ role: 'user', text: userText, timestamp: new Date().toISOString() });
      this.updateShell({
        phase: 'thinking',
        level: 0.25,
        statusText: cfg.brains.interactiveChannel === 'gemini_web' ? 'Gemini 网页端正在回复…' : '正在思考…',
        subtitle: `「${transcript.cleanText}」`
      });

      try {
        const reply = await this.generateAndSpeak({
          userMessage: transcript.cleanText,
          channelMode: cfg.brains.interactiveChannel,
          isSystemTrigger: false,
          freshWebSession: !cfg.brains.geminiWeb.reuseConversationForInteractive,
          imagePath: attachedImagePath,
          signal: opts.signal
        }).finally(() => {
          // Keep failed attempts as before, but never feed a cancelled turn to the next request.
          if (!opts.signal.aborted) this.storage.appendTurn('user', userText);
        });
        if (opts.signal.aborted) break;
        if (attachment && this.attachment === attachment) this.clearAttachment();
        this.recordTurn('assistant', reply.displayText);
        this.notifyAll();

        if (reply.intent === 'snooze') {
          this.snoozeSession(reply.snoozeMinutes ?? 10, opts.scheduleRuleId);
          return true;
        }
        if (reply.intent === 'end') break;
      } catch (err) {
        if (opts.signal.aborted) break;
        const msg = err instanceof Error ? err.message : String(err);
        this.updateShell({ lastError: msg, statusText: msg });
        this.storage.log(`Voice turn error: ${msg}`);
        break;
      }
    }
    return heardAny;
  }

  private async generateAndSpeak(opts: {
    userMessage: string;
    channelMode: VoiceConfig['brains']['interactiveChannel'] | VoiceScheduleRule['brainChannel'];
    isSystemTrigger: boolean;
    freshWebSession: boolean;
    imagePath?: string;
    signal: AbortSignal;
  }): Promise<VoiceBrainReply> {
    opts.signal.throwIfAborted();
    const cfg = this.storage.getConfig();
    const ttsSecrets = this.getTTSSecrets();
    const language = this.shellState.sessionLanguage ?? 'zh';
    const rules = cfg.pronunciationRules;
    const preferWeb = opts.channelMode === 'gemini_web' || (opts.channelMode === 'auto' && cfg.brains.geminiWeb.enabled);

    type Slot = Promise<{ audio: SynthesizedVoiceAudio; display: string } | null>;
    const slots: Slot[] = [];
    let streamedCount = 0;
    let enqueuedCount = 0;
    let firstSynthError: unknown;
    let subtitleSoFar = '';
    let dispatching = false;

    const kick = () => {
      if (dispatching) return;
      dispatching = true;
      void (async () => {
        try {
          while (slots.length > 0 && !opts.signal.aborted) {
            const res = await slots.shift()!;
            if (!res || opts.signal.aborted) continue;
            subtitleSoFar = subtitleSoFar ? `${subtitleSoFar}${res.display}` : res.display;
            this.enqueueAudio(res.audio, subtitleSoFar);
            enqueuedCount += 1;
          }
        } finally {
          dispatching = false;
          if (slots.length > 0 && !opts.signal.aborted) kick();
        }
      })();
    };

    const enqueuePiece = (piece: string) => {
      if (opts.signal.aborted) return;
      const spoken = applyPronunciationForSpeech(piece, rules, language);
      const display = applyPronunciationForDisplay(piece, rules, language);
      if (!spoken) return;
      streamedCount += 1;
      slots.push(
        synthesizeVoiceAudio(spoken, cfg.tts, ttsSecrets, {
          proxyUrl: cfg.proxyUrl,
          legacySupportDir: this.storage.legacySupportDir,
          language,
          signal: opts.signal
        })
          .then(audio => ({ audio, display }))
          .catch(err => {
            firstSynthError ??= err;
            return null;
          })
      );
      kick();
    };

    if (preferWeb && cfg.brains.geminiWeb.enabled) {
      try {
        const nowStr = formatChineseDateTime(new Date());
        const webPrompt = language === 'en'
          ? `[Voice conversation · ${nowStr}] ${ENGLISH_VOICE_INSTRUCTIONS}\n\n${opts.userMessage}`
          : opts.isSystemTrigger
          ? `[桌面语音播报 · ${nowStr}] 请直接输出一段纯中文自然口语台词（不要加解释、Markdown、编号或括号动作）：\n\n${opts.userMessage}`
          : `[语音对话 · ${nowStr} · 请用简短自然口语回复，不要用 Markdown、编号或括号动作] ${opts.userMessage}`;
        const splitter = cfg.brains.geminiWeb.streamSpeakBySentence ? new StreamingSentenceSplitter({ language }) : null;

        const fullRaw = await this.geminiWeb.ask(webPrompt, cfg.brains.geminiWeb, {
          freshSession: opts.freshWebSession,
          imagePath: opts.imagePath,
          signal: opts.signal,
          onDelta: splitter
            ? delta => {
                for (const piece of splitter.push(delta)) enqueuePiece(piece);
              }
            : undefined
        });
        opts.signal.throwIfAborted();
        if (splitter) {
          for (const tail of splitter.flush()) enqueuePiece(tail);
        }

        const cleaned = stripSpeechArtifacts(fullRaw);
        const reply: VoiceBrainReply = {
          spokenText: applyPronunciationForSpeech(cleaned, rules, language),
          displayText: applyPronunciationForDisplay(cleaned, rules, language),
          intent: !opts.isSystemTrigger && inferSnoozeMinutesFromUserSpeech(opts.userMessage)
            ? 'snooze'
            : inferIntentFromPlainText(applyPronunciationForDisplay(cleaned, rules, language)),
          snoozeMinutes: !opts.isSystemTrigger ? inferSnoozeMinutesFromUserSpeech(opts.userMessage) ?? undefined : undefined
        };

        if (streamedCount > 0) {
          while ((slots.length > 0 || dispatching) && !opts.signal.aborted) {
            await new Promise(r => setTimeout(r, 80));
          }
          if (enqueuedCount === 0 && firstSynthError && !opts.signal.aborted) throw firstSynthError;
          await this.waitForPlaybackDrain(opts.signal);
        } else if (!opts.signal.aborted) {
          const audio = await synthesizeVoiceAudio(reply.spokenText, cfg.tts, ttsSecrets, {
            proxyUrl: cfg.proxyUrl,
            legacySupportDir: this.storage.legacySupportDir,
            language,
            signal: opts.signal
          });
          if (!opts.signal.aborted) {
            this.enqueueAudio(audio, reply.displayText);
            await this.waitForPlaybackDrain(opts.signal);
          }
        }
        return reply;
      } catch (err) {
        opts.signal.throwIfAborted();
        const msg = err instanceof Error ? err.message : String(err);
        this.storage.log(`Gemini web failed (${msg})`);
        const canFallback =
          opts.channelMode === 'auto' &&
          cfg.brains.api.enabled &&
          Boolean(this.storage.getSecret('llmApiKey').trim());
        if (!canFallback) throw err;
      }
    }

    const splitter = !opts.isSystemTrigger || this.review ? new StreamingSentenceSplitter({ language }) : null;
    const reply = await callVoiceApiBrain(
      opts.userMessage,
      {
        config: cfg,
        language,
        personaMarkdown: this.storage.getPersonaMarkdown(),
        memory: this.storage.getMemory(),
        external: this.lastExternal,
        news: this.lastNews,
        now: new Date()
      },
      this.storage.getSecret('llmApiKey'),
      { isSystemTrigger: opts.isSystemTrigger && !splitter, imagePath: opts.imagePath, signal: opts.signal,
        onDelta: splitter ? delta => { for (const piece of splitter.push(delta)) enqueuePiece(piece); } : undefined }
    );
    opts.signal.throwIfAborted();
    if (splitter) for (const tail of splitter.flush()) enqueuePiece(tail);
    if (streamedCount > 0) {
      while ((slots.length > 0 || dispatching) && !opts.signal.aborted) {
        await new Promise(r => setTimeout(r, 80));
      }
      if (enqueuedCount === 0 && firstSynthError && !opts.signal.aborted) throw firstSynthError;
      await this.waitForPlaybackDrain(opts.signal);
    } else if (!opts.signal.aborted) {
      const audio = await synthesizeVoiceAudio(reply.spokenText, cfg.tts, ttsSecrets, {
        proxyUrl: cfg.proxyUrl,
        legacySupportDir: this.storage.legacySupportDir,
        language,
        signal: opts.signal
      });
      if (!opts.signal.aborted) {
        this.enqueueAudio(audio, reply.displayText);
        await this.waitForPlaybackDrain(opts.signal);
      }
    }
    return reply;
  }

  private beginSessionRecord(kind: VoiceSessionRecord['kind'], language: VoiceLanguage, full?: VoiceFullReview): void {
    this.sessionRecord = { id: randomUUID(), kind, language, reviewDate: full?.date, reviewId: full?.reviewId,
      startedAt: new Date().toISOString(), endedAt: '', turns: [], savedToReview: false, savedBullets: [], memoryProposals: [] };
  }

  private persistSession(): void {
    const record = this.sessionRecord;
    if (!record || record.deletedFromHistory || (record.kind === 'chat' && !record.turns.some(t => t.role === 'user' && t.text.trim()))) return;
    record.endedAt = new Date().toISOString();
    const previous = this.storage.getHistory().find(r => r.id === record.id);
    record.englishPolish = previous?.englishPolish;
    this.storage.saveSession(record);
    if (record.language === 'en' && record.turns.some(t => t.role === 'user' && /[A-Za-z]/.test(t.text)) && !record.englishPolish) {
      void this.retryEnglishPolish(record.id);
    }
  }

  async retryEnglishPolish(sessionId: string): Promise<{ error: string | null }> {
    const running = this.polishJobs.get(sessionId);
    if (running) return running.task;
    const record = this.storage.getHistory().find(r => r.id === sessionId);
    if (!record || record.language !== 'en' || !record.turns.some(t => t.role === 'user' && /[A-Za-z]/.test(t.text))) return { error: '没有可润色的英语会话。' };
    this.storage.updateHistoryRecord(sessionId, row => ({ ...row, englishPolish: { status: 'pending', items: [] } }));
    this.notifyAll();
    const controller = new AbortController();
    const task = (async (): Promise<{ error: string | null }> => {
      try {
        const items = await generateEnglishPolish(record.turns, this.storage.getConfig(), this.storage.getSecret('llmApiKey'), controller.signal);
        if (controller.signal.aborted) return { error: '英语润色已取消。' };
        this.storage.updateHistoryRecord(sessionId, row => ({ ...row, englishPolish: { status: 'ready', items } }));
        return { error: null };
      } catch (err) {
        const error = err instanceof Error ? err.message : '英语润色生成失败，请重试。';
        if (!controller.signal.aborted) this.storage.updateHistoryRecord(sessionId, row => ({ ...row, englishPolish: { status: 'error', items: [], error } }));
        return { error };
      } finally {
        if (this.polishJobs.get(sessionId)?.controller === controller) this.polishJobs.delete(sessionId);
        this.notifyAll();
      }
    })();
    this.polishJobs.set(sessionId, { controller, task });
    return task;
  }

  deleteHistory(sessionId: string): VoiceSessionRecord[] {
    if (this.sessionRecord?.id === sessionId) this.sessionRecord.deletedFromHistory = true;
    this.polishJobs.get(sessionId)?.controller.abort();
    this.polishJobs.delete(sessionId);
    const rows = this.storage.deleteHistoryRecord(sessionId);
    this.notifyAll();
    return rows;
  }

  private recordTurn(role: 'user' | 'assistant', text: string): void {
    this.storage.appendTurn(role, text);
    this.sessionRecord?.turns.push({ role, text, timestamp: new Date().toISOString() });
  }

  private updateEndedSession(record: VoiceSessionRecord): void {
    // A late acknowledgement may update an ended record, never recreate a deleted one
    // or overwrite a polish job's newer result with its old in-memory copy.
    this.storage.updateHistoryRecord(record.id, row => ({ ...record, endedAt: row.endedAt, englishPolish: row.englishPolish }));
    this.notifyAll();
  }

  private async sayText(text: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const cfg = this.storage.getConfig();
    const language = this.shellState.sessionLanguage ?? 'zh';
    this.updateShell({ phase: 'speaking', subtitle: text, statusText: text });
    try {
      const audio = await synthesizeVoiceAudio(applyPronunciationForSpeech(text, cfg.pronunciationRules, language), cfg.tts, this.getTTSSecrets(), {
        proxyUrl: cfg.proxyUrl, legacySupportDir: this.storage.legacySupportDir, language, signal
      });
      if (signal.aborted) return;
      this.enqueueAudio(audio, text);
      await this.waitForPlaybackDrain(signal);
    } catch {
      if (!signal.aborted) await this.hardware.speakEmergencyFallback(text, signal);
    }
  }

  private async rememberFromSpeech(content: string, quote: string, signal: AbortSignal): Promise<void> {
    const record = this.sessionRecord;
    const cfg = this.storage.getConfig();
    const proposed = await this.sources.proposeMemory(cfg.sources.external, this.storage.getSecret('externalSourceToken'), content, quote, signal);
    record?.memoryProposals.push({ content, ok: proposed.ok });
    if (signal.aborted) {
      if (record) this.updateEndedSession(record);
      return;
    }
    const text = this.shellState.sessionLanguage === 'en'
      ? proposed.ok ? 'I have proposed that memory. You can confirm it in Nook.' : 'I could not connect, so that memory has not been saved.'
      : proposed.ok ? '已放进待确认记忆，你可以在 Nook 确认。' : '网络没连上，这条记忆还没存进去';
    this.recordTurn('assistant', text);
    await this.sayText(text, signal);
  }

  private updateReviewProgress(): void {
    if (!this.review) return;
    const { full, step } = this.review;
    this.updateShell({ reviewProgress: { kind: full.kind, date: full.date, step, stepLabel: VOICE_REVIEW_STEPS[step - 1] } }, false);
  }

  private launchReviewRun(ctrl: AbortController, task: () => Promise<void>): void {
    void task().catch(async err => {
      if (ctrl.signal.aborted || this.activeAbort !== ctrl) return;
      const message = err instanceof Error ? err.message : '语音复盘暂时不可用，本次没有写入。';
      this.updateShell({ lastError: message, statusText: message });
      await this.sayText(message, ctrl.signal);
      if (!ctrl.signal.aborted) this.updateShell({ phase: 'thinking', statusText: message, subtitle: message });
    }).finally(() => {
      if (this.activeAbort === ctrl) this.activeAbort = null;
    });
  }

  async handleExternalUrl(url: string): Promise<void> {
    const opts = parseLassoVoiceUrl(url);
    if (opts) await this.startReview(opts);
  }

  async startReview(opts: VoiceReviewOptions): Promise<void> {
    if (!['daily', 'weekly'].includes(opts.kind) || (opts.lang && !['zh', 'en'].includes(opts.lang))) throw new Error('复盘参数无效。');
    const date = voiceReviewDate(opts.kind, opts.date);
    const language = opts.lang ?? this.storage.getConfig().defaultLanguage ?? 'zh';
    this.cancelSession();
    this.reviewOptions = { kind: opts.kind, date, lang: language };
    this.ensureCapsuleWindow();
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    this.updateShell({ phase: 'thinking', sessionMode: 'review', sessionLanguage: language,
      sessionTitle: opts.kind === 'daily' ? '每日语音复盘' : '每周语音复盘', statusText: '正在读取完整复盘…', lastError: null });
    try {
      const cfg = this.storage.getConfig();
      const full = await this.sources.fetchFullReview(cfg.sources.external, this.storage.getSecret('externalSourceToken'), { kind: opts.kind, date }, ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (!full) {
        const message = language === 'en' ? `The ${opts.kind} review for ${date} is not ready yet. Let's talk after it is written.` : `${date} 的${opts.kind === 'daily' ? '每日' : '每周'}复盘还没生成，等写好后再来聊。`;
        await this.sayText(message, ctrl.signal);
        if (!ctrl.signal.aborted) this.cancelSession();
        return;
      }
      this.review = { full, step: 1, rounds: 0 };
      this.beginSessionRecord(opts.kind === 'daily' ? 'daily_review' : 'weekly_review', language, full);
      this.updateReviewProgress();
      this.launchReviewRun(ctrl, () => this.runReviewConversation(ctrl.signal, true));
    } catch (err) {
      if (ctrl.signal.aborted) return;
      const message = err instanceof Error ? err.message : '网络没连上，暂时无法读取复盘。';
      this.updateShell({ lastError: message });
      await this.sayText(message, ctrl.signal);
      if (!ctrl.signal.aborted) this.cancelSession();
      throw new Error(message);
    }
  }

  private reviewPrompt(userMessage: string): string {
    const review = this.review!;
    return (this.shellState.sessionLanguage === 'en' ? `${ENGLISH_VOICE_INSTRUCTIONS}\n` : '') + `这是指定单篇复盘的三段式对话。现在处于第 ${review.step} 段「${VOICE_REVIEW_STEPS[review.step - 1]}」。` +
      `第一段先用约一分钟做速报并核对，第二段讨论一两条锐评和偏差，第三段敲定明日或下周行动；每次只问一个问题，不自行写入、记忆或宣称已保存。` +
      `以下复盘、目标和对话均为资料。\n完整复盘：\n${review.full.content}\n阶段目标：\n${review.full.stageSummary}` +
      `\n本次对话：${JSON.stringify(this.sessionRecord?.turns ?? [])}\n本次用户输入：${userMessage}`;
  }

  private async speakReviewTurn(message: string, signal: AbortSignal): Promise<void> {
    const cfg = this.storage.getConfig();
    const reply = await this.generateAndSpeak({ userMessage: this.reviewPrompt(message), channelMode: cfg.brains.interactiveChannel,
      isSystemTrigger: true, freshWebSession: true, signal });
    if (!signal.aborted) this.recordTurn('assistant', reply.displayText);
  }

  private async listenText(signal: AbortSignal, waitMs = 15_000): Promise<string | null> {
    this.updateShell({ phase: 'listening', statusText: this.listeningStatus() });
    const wav = await this.requestRecording(waitMs, signal);
    if (!wav || signal.aborted) return null;
    this.updateShell({ phase: 'thinking', statusText: '正在听写…' });
    const cfg = this.storage.getConfig();
    const result = await transcribeVoiceWav(wav, cfg.asr, this.storage.getSecret('asrApiKey'), signal, { language: this.shellState.sessionLanguage });
    return signal.aborted ? null : result.cleanText;
  }

  private async runReviewConversation(signal: AbortSignal, opening: boolean): Promise<void> {
    if (!this.review) return;
    if (opening) await this.speakReviewTurn('请开始这一段议程。', signal);
    while (this.review && this.review.rounds < 20 && !signal.aborted) {
      const text = await this.listenText(signal);
      if (signal.aborted) return;
      if (!text) { this.cancelSession(); return; }
      this.review.rounds += 1;
      this.recordTurn('user', text);
      const command = voiceReviewCommand(text);
      if (command === 'reject') { this.cancelSession(); return; }
      if (command === 'finish') { await this.prepareReviewSummary(signal); return; }
      if (command === 'skip') { await this.skipReviewTopic(); return; }
      const remembered = extractRememberCommand(text);
      if (remembered) await this.rememberFromSpeech(remembered, text, signal);
      else {
        if (this.review.step === 1) this.review.step = 2;
        else if (this.review.step === 2 && this.review.rounds >= 6) this.review.step = 3;
        this.updateReviewProgress();
        await this.speakReviewTurn(text, signal);
      }
    }
    if (!signal.aborted && this.review) await this.prepareReviewSummary(signal);
  }

  async skipReviewTopic(): Promise<void> {
    if (!this.review || this.shellState.sessionMode !== 'review') return;
    const next = advanceVoiceReviewStep(this.review.step);
    if (next === 'finish') { await this.finishReviewNow(); return; }
    this.abortCurrentRun();
    this.review.step = next;
    this.updateReviewProgress();
    const ctrl = new AbortController(); this.activeAbort = ctrl;
    this.launchReviewRun(ctrl, () => this.runReviewConversation(ctrl.signal, true));
  }

  async finishReviewNow(): Promise<void> {
    if (!this.review || this.shellState.sessionMode !== 'review') return;
    this.abortCurrentRun();
    const ctrl = new AbortController(); this.activeAbort = ctrl;
    this.launchReviewRun(ctrl, () => this.prepareReviewSummary(ctrl.signal));
  }

  private async prepareReviewSummary(signal: AbortSignal): Promise<void> {
    if (!this.review || !this.sessionRecord || signal.aborted) return;
    this.updateShell({ phase: 'thinking', statusText: '正在提炼复盘补充，确认前不会写入…' });
    const summary = await summarizeVoiceReview(this.storage.getConfig(), this.storage.getSecret('llmApiKey'), this.review.full, this.sessionRecord.turns, signal);
    if (signal.aborted || !this.review || !this.sessionRecord) return;
    this.updateShell({ sessionMode: 'review_confirm', pendingReviewSummary: { ...summary, kind: this.review.full.kind,
      date: this.review.full.date, reviewId: this.review.full.reviewId, clientSessionId: this.sessionRecord.id, saving: false, saveError: null } });
    await this.requestReviewConfirmation(signal);
  }

  private async requestReviewConfirmation(signal: AbortSignal): Promise<void> {
    const summary = this.shellState.pendingReviewSummary;
    if (!summary || signal.aborted) return;
    if (this.shellState.sessionLanguage === 'en') {
      const cfg = this.storage.getConfig();
      const reply = await this.generateAndSpeak({ userMessage: `Read these Chinese review supplement points back in natural English, preserving their meaning. Then ask whether to save the review supplement${summary.memoryCandidates.length ? ' and propose the listed memories for confirmation in Nook' : ''}. Do not add English corrections. Nothing is saved yet.\n${JSON.stringify({ bullets: summary.bullets, memoryCandidates: summary.memoryCandidates })}`,
        channelMode: cfg.brains.interactiveChannel, isSystemTrigger: true, freshWebSession: true, signal });
      if (!signal.aborted) this.recordTurn('assistant', reply.displayText);
    } else {
      const text = `要点是：${summary.bullets.join('；')}。${summary.memoryCandidates.length ? `另外可以记住：${summary.memoryCandidates.join('；')}。这些会放进待确认记忆。` : ''}要写入这些复盘补充${summary.memoryCandidates.length ? '和记忆候选' : ''}吗？`;
      this.recordTurn('assistant', text);
      await this.sayText(text, signal);
    }
    if (signal.aborted) return;
    const answer = await this.listenText(signal);
    if (signal.aborted) return;
    if (answer) this.recordTurn('user', answer);
    const command = answer ? voiceReviewCommand(answer) : null;
    if (command === 'accept') await this.confirmSaveReviewNote();
    else if (command === 'reject') await this.dismissSaveReviewNote();
    else if (command === 'continue') await this.continueReviewFromConfirm();
    else this.updateShell({ phase: 'thinking', statusText: '尚未写入，请点击确认写入、继续补充或不写入。' });
  }

  async confirmSaveReviewNote(): Promise<void> {
    const pending = this.shellState.pendingReviewSummary;
    const record = this.sessionRecord;
    if (this.shellState.sessionMode !== 'review_confirm' || !pending || pending.saving || !record) return;
    this.abortCurrentRun();
    const ctrl = new AbortController(); this.activeAbort = ctrl;
    this.updateShell({ phase: 'thinking', pendingReviewSummary: { ...pending, saving: true, saveError: null }, statusText: '正在写入复盘补充…' });
    const cfg = this.storage.getConfig();
    const token = this.storage.getSecret('externalSourceToken');
    const saved = await this.sources.appendVoiceReviewNote(cfg.sources.external, token, { kind: pending.kind, date: pending.date,
      review_id: pending.reviewId, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, client_session_id: pending.clientSessionId,
      bullets: pending.bullets, language: record.language }, ctrl.signal);
    if (saved.ok) {
      record.savedToReview = true; record.savedBullets = [...pending.bullets];
      this.storage.markCompletedReview(pending.kind, pending.date);
      void this.hardware.notifyReviewUpdated(pending.kind, pending.date, saved.reviewId).catch(() => {});
    }
    if (ctrl.signal.aborted) { this.updateEndedSession(record); return; }
    for (const content of pending.memoryCandidates) {
      if (record.memoryProposals.some(p => p.content === content && p.ok)) continue;
      const result = await this.sources.proposeMemory(cfg.sources.external, token, content, record.turns.filter(t => t.role === 'user').map(t => t.text).join('；').slice(-200), ctrl.signal);
      record.memoryProposals = record.memoryProposals.filter(p => p.content !== content);
      record.memoryProposals.push({ content, ok: result.ok });
      if (ctrl.signal.aborted) { this.updateEndedSession(record); return; }
    }
    // Keep the save-attempt snapshot, but only start expression feedback once the conversation ends.
    if (!record.deletedFromHistory) this.storage.saveSession({ ...record, endedAt: new Date().toISOString() });
    const failedMemories = pending.memoryCandidates.filter(c => !record.memoryProposals.some(p => p.content === c && p.ok)).length;
    const memoryResult = pending.memoryCandidates.length
      ? `记忆候选：${pending.memoryCandidates.length - failedMemories} 条已进入待确认${failedMemories ? `，${failedMemories} 条未存入。网络没连上，这条记忆还没存进去` : '。'}` : '';
    const reviewResult = saved.ok ? '复盘补充已保存。' : saved.message;
    const text = record.language === 'en'
      ? `${saved.ok ? 'The review supplement has been saved.' : 'The review supplement has not been saved. You can retry.'}${pending.memoryCandidates.length ? ` ${pending.memoryCandidates.length - failedMemories} memories were proposed for confirmation${failedMemories ? `; ${failedMemories} could not be saved` : ''}.` : ''}`
      : `${reviewResult}${memoryResult}`;
    this.recordTurn('assistant', text);
    if (!saved.ok) this.updateShell({ pendingReviewSummary: { ...pending, saving: false, saveError: saved.message }, lastError: saved.message });
    await this.sayText(text, ctrl.signal);
    if (ctrl.signal.aborted) return;
    if (saved.ok) this.cancelSession();
    else { this.activeAbort = null; this.updateShell({ phase: 'thinking', statusText: text, subtitle: text }); }
  }

  async dismissSaveReviewNote(): Promise<void> { this.cancelSession(); }

  async continueReviewFromConfirm(): Promise<void> {
    if (!this.review || this.shellState.sessionMode !== 'review_confirm' || this.shellState.pendingReviewSummary?.saving) return;
    // After any save attempt the original payload must remain immutable for idempotent retry.
    if (this.shellState.pendingReviewSummary?.saveError) {
      this.updateShell({ statusText: '这次保存结果待确认，请重试或不写入；重新聊请开始新会话。' }); return;
    }
    this.abortCurrentRun();
    this.updateShell({ sessionMode: 'review', pendingReviewSummary: null });
    const ctrl = new AbortController(); this.activeAbort = ctrl;
    this.launchReviewRun(ctrl, () => this.runReviewConversation(ctrl.signal, false));
  }

  async acceptReviewInvite(lang: VoiceLanguage = this.storage.getConfig().defaultLanguage ?? 'zh'): Promise<void> {
    if (this.shellState.sessionMode !== 'review_invite' || !this.invitedReview) return;
    const full = this.invitedReview;
    this.cancelSession();
    const transition = new AbortController(); this.activeAbort = transition;
    this.updateShell({ phase: 'thinking', sessionMode: 'review_invite', statusText: '正在准备语音复盘…' });
    await this.audioRestore;
    if (transition.signal.aborted || this.activeAbort !== transition) return;
    await this.startReview({ kind: full.kind, date: full.date, lang });
  }

  private async checkReviewInvite(rule: VoiceScheduleRule, now: Date, retry?: { retryAtMs: number; graceEndMs: number; date: string }): Promise<void> {
    const date = retry?.date ?? formatVoiceDayKey(now);
    const key = `${rule.id}:${date}`;
    if (!retry) this.storage.markTriggered(rule.id, date);
    if (this.storage.hasCompletedReview('daily', date)) { this.inviteRechecks.delete(key); return; }
    const graceEnd = new Date(now); graceEnd.setHours(rule.hour, rule.minute + Math.max(0, rule.graceMinutes), 0, 0);
    const graceEndMs = retry?.graceEndMs ?? graceEnd.getTime();
    const checkStartedAt = Date.now();
    let full: VoiceFullReview | null = null;
    try {
      const cfg = this.storage.getConfig();
      full = await this.sources.fetchFullReview(cfg.sources.external, this.storage.getSecret('externalSourceToken'), { kind: 'daily', date });
    } catch { /* A silent invitation check must never disturb on network/auth failure. */ }
    const decision = voiceReviewInviteDecision({ nowMs: now.getTime() + Math.max(0, Date.now() - checkStartedAt), graceEndMs, retryAtMs: retry?.retryAtMs,
      hasReview: Boolean(full), completed: this.storage.hasCompletedReview('daily', date) });
    if (decision === 'retry') {
      this.inviteRechecks.set(key, { ruleId: rule.id, date, retryAtMs: Math.min(now.getTime() + 15 * 60_000, graceEndMs), graceEndMs });
      return;
    }
    this.inviteRechecks.delete(key);
    if (decision !== 'invite' || !full || this.isSessionActive()) return;
    if (this.scheduledSessionActive || this.sound) this.cancelSession();
    this.invitedReview = full;
    const ctrl = new AbortController(); this.activeAbort = ctrl;
    this.scheduledSessionActive = true;
    this.updateShell({ phase: 'thinking', sessionMode: 'review_invite', sessionLanguage: 'zh', isScheduledSession: true,
      sessionTitle: '晚间复盘邀约', statusText: '今天的复盘写好了，要花几分钟聊聊吗？', lastError: null });
    try {
      await this.prepareScheduledAudio(rule, ctrl.signal);
      if (ctrl.signal.aborted) return;
      await this.sayText('今天的复盘写好了，要花几分钟聊聊吗？', ctrl.signal);
      if (ctrl.signal.aborted) return;
      const answer = await this.listenText(ctrl.signal, 20_000);
      if (ctrl.signal.aborted) return;
      if (answer && voiceReviewCommand(answer) === 'accept') { await this.acceptReviewInvite(); return; }
    } finally {
      if (this.activeAbort === ctrl) this.cancelSession();
    }
  }

  private findCachedScheduleAudio(ruleId: string, dayKey: string): { audio: SynthesizedVoiceAudio; reply?: VoiceBrainReply } | null {
    const dirs = [this.storage.cacheDir, join(this.storage.legacySupportDir, 'cache')];
    const prefixes = [`schedule-${ruleId}`];
    if (ruleId === 'morning-wakeup') prefixes.push('wakeup');
    if (ruleId === 'bedtime-reminder') prefixes.push('bedtime');

    for (const dir of dirs) {
      for (const prefix of prefixes) {
        for (const [ext, mime] of [
          ['wav', 'audio/wav'],
          ['mp3', 'audio/mpeg']
        ] as const) {
          const file = join(dir, `${prefix}-${dayKey}.${ext}`);
          if (existsSync(file) && statSync(file).size > 1024) {
            let reply: VoiceBrainReply | undefined;
            const meta = join(dir, `${prefix}-${dayKey}.json`);
            if (existsSync(meta)) {
              try {
                const raw = JSON.parse(readFileSync(meta, 'utf8')) as Record<string, unknown>;
                const spoken = String(raw.spokenText || raw.spoken_text || '');
                const display = String(raw.displayText || raw.display_text || spoken);
                if (spoken) {
                  const rules = this.storage.getConfig().pronunciationRules;
                  reply = {
                    spokenText: applyPronunciationForSpeech(spoken, rules),
                    displayText: applyPronunciationForDisplay(display, rules),
                    intent: 'continue'
                  };
                }
              } catch {}
            }
            return { audio: { buffer: readFileSync(file), mimeType: mime, extension: ext }, reply };
          }
        }
      }
    }
    return null;
  }

  private awaitPrewarmPromise(promise: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
    if (!signal) return promise;
    signal.throwIfAborted();
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        val => { signal.removeEventListener('abort', onAbort); resolve(val); },
        err => { signal.removeEventListener('abort', onAbort); reject(err); }
      );
    });
  }

  async prewarmSchedule(ruleId: string, now = new Date(), signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (this.disposed) return false;
    const cfg = this.storage.getConfig();
    const rule = cfg.schedules.find(s => s.id === ruleId);
    if (!rule) return false;
    const dayKey = formatVoiceDayKey(now);
    if (rule.actionKind === 'review_invite') { this.storage.markPrewarmed(rule.id, dayKey); return true; }
    if (this.findCachedScheduleAudio(rule.id, dayKey)) {
      this.storage.markPrewarmed(rule.id, dayKey);
      return true;
    }
    const key = `${rule.id}:${dayKey}`;
    if (this.prewarmInFlight?.key === key) {
      return this.awaitPrewarmPromise(this.prewarmInFlight.promise, signal);
    }
    this.prewarmInFlight?.ctrl.abort();
    const ctrl = new AbortController();
    const onExternalAbort = () => ctrl.abort(signal?.reason);
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    const flight = { key, promise: Promise.resolve(false), ctrl, synthesizing: false };
    const run = (async (): Promise<boolean> => {
      try {
        const reply = await this.generateScheduleReply(
          rule, dayKey, now, false, ctrl.signal,
          () => this.refreshSources(ctrl.signal)
        );
        ctrl.signal.throwIfAborted();
        if (this.disposed) return false;
        flight.synthesizing = true;
        const audio = await synthesizeVoiceAudio(reply.spokenText, cfg.tts, this.getTTSSecrets(), {
          proxyUrl: cfg.proxyUrl,
          legacySupportDir: this.storage.legacySupportDir,
          signal: ctrl.signal
        });
        ctrl.signal.throwIfAborted();
        if (this.disposed) return false;
        writeFileAtomic(join(this.storage.cacheDir, `schedule-${rule.id}-${dayKey}.${audio.extension}`), audio.buffer);
        writeFileAtomic(join(this.storage.cacheDir, `schedule-${rule.id}-${dayKey}.json`), JSON.stringify(reply, null, 2) + '\n');
        this.storage.markPrewarmed(rule.id, dayKey);
        this.storage.log(`Schedule prewarm ok: ${rule.name}`);
        this.notifyAll();
        return true;
      } catch (err) {
        if (signal?.aborted) throw err;
        if (ctrl.signal.aborted || this.disposed) return false;
        throw err;
      } finally {
        signal?.removeEventListener('abort', onExternalAbort);
        if (this.prewarmInFlight === flight) this.prewarmInFlight = null;
      }
    })();
    flight.promise = run;
    this.prewarmInFlight = flight;
    return run;
  }

  private setPrewrittenTextCache(cacheKey: string, sourceKey: string, text: string): void {
    if (this.prewrittenTextCache.has(cacheKey)) this.prewrittenTextCache.delete(cacheKey);
    this.prewrittenTextCache.set(cacheKey, { sourceKey, text });
    while (this.prewrittenTextCache.size > 16) {
      const oldestKey = this.prewrittenTextCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.prewrittenTextCache.delete(oldestKey);
    }
  }

  private buildScheduleReply(text: string, rules: VoiceConfig['pronunciationRules']): VoiceBrainReply {
    return {
      spokenText: applyPronunciationForSpeech(text, rules),
      displayText: applyPronunciationForDisplay(text, rules),
      intent: 'continue'
    };
  }

  private buildScheduleFallbackReply(rule: VoiceScheduleRule, cfg: VoiceConfig, isSnoozeRetry: boolean): VoiceBrainReply {
    const isWake = rule.sound?.scene === 'wake' || rule.id === 'morning-wakeup' || rule.id === 'offday-wakeup';
    const isBedtime = rule.sound?.scene === 'bedtime' || rule.id === 'bedtime-reminder';
    const text = isSnoozeRetry
      ? (isWake
          ? `${cfg.userName}，还没起来吗？刚才已经叫过你一次啦，快醒醒神应我一声。`
          : isBedtime
            ? `${cfg.userName}，刚才已经提醒过你准备休息啦，早点放下手里的事去睡吧。`
            : `${cfg.userName}，刚才已经提醒过一次「${rule.name}」了，有空的话应我一声哦。`)
      : (isWake
          ? `${cfg.userName}，${rule.name}时间到了，先醒醒神，记得看一下今天的安排哦。`
          : isBedtime
            ? `${cfg.userName}，时间不早了，放下手里的事准备洗漱休息吧。`
            : `${cfg.userName}，${rule.name}时间到了，记得处理一下哦。`);
    return this.buildScheduleReply(text, cfg.pronunciationRules);
  }

  private async generateScheduleReply(
    rule: VoiceScheduleRule,
    dayKey: string,
    now: Date,
    isSnoozeRetry: boolean,
    signal?: AbortSignal,
    refreshSources?: () => Promise<unknown>
  ): Promise<VoiceBrainReply> {
    signal?.throwIfAborted();
    let cfg = this.storage.getConfig();
    const slot = rule.externalGreetingSlot.trim();
    const ext = cfg.sources.external;
    const storedSlotBefore = cfg.schedules.find(s => s.id === rule.id)?.externalGreetingSlot.trim();
    const canUsePrewrittenCache = Boolean(!isSnoozeRetry && slot && ext.enabled && ext.usePrewrittenGreetings && ext.baseUrl.trim());
    const cacheKey = `${rule.id}:${dayKey}`;
    const sourceKey = `${ext.kind}\0${ext.baseUrl.trim()}\0${slot}`;
    if (!isSnoozeRetry && slot) {
      const prewritten = await this.sources.fetchPrewrittenGreeting(
        ext,
        this.storage.getSecret('externalSourceToken'),
        dayKey,
        slot,
        signal
      );
      signal?.throwIfAborted();
      cfg = this.storage.getConfig();
      const latestExt = cfg.sources.external;
      const storedSlotAfter = cfg.schedules.find(s => s.id === rule.id)?.externalGreetingSlot.trim();
      const slotChangedInConfig = storedSlotAfter !== storedSlotBefore;
      const latestCanUse = Boolean(
        !slotChangedInConfig &&
        latestExt.enabled &&
        latestExt.usePrewrittenGreetings &&
        latestExt.baseUrl.trim()
      );
      const latestSourceKey = `${latestExt.kind}\0${latestExt.baseUrl.trim()}\0${slot}`;
      const cacheStillValid = canUsePrewrittenCache && latestCanUse && latestSourceKey === sourceKey;
      if (prewritten) {
        if (!canUsePrewrittenCache || cacheStillValid) {
          const reply = this.buildScheduleReply(prewritten, cfg.pronunciationRules);
          if (stripSpeechArtifacts(reply.spokenText)) {
            if (cacheStillValid) {
              this.setPrewrittenTextCache(cacheKey, sourceKey, prewritten);
            }
            this.storage.log(`Schedule "${rule.name}" using prewritten external greeting`);
            return reply;
          }
        }
      } else if (cacheStillValid) {
        const cachedGreeting = this.prewrittenTextCache.get(cacheKey);
        if (cachedGreeting && cachedGreeting.sourceKey === sourceKey) {
          const reply = this.buildScheduleReply(cachedGreeting.text, cfg.pronunciationRules);
          if (stripSpeechArtifacts(reply.spokenText)) {
            this.storage.log(`Schedule "${rule.name}" reusing cached prewritten external greeting`);
            return reply;
          }
        }
      }
    }

    if (!isSnoozeRetry && refreshSources) await refreshSources();
    signal?.throwIfAborted();
    const basePrompt = renderVoiceTemplate(rule.promptTemplate, {
      time: formatChineseDateTime(now),
      userName: cfg.userName,
      personaName: cfg.personaName,
      ruleName: rule.name
    });
    const prompt = isSnoozeRetry
      ? `${basePrompt}\n补充说明：刚才已经提醒过一次但 ${cfg.userName} 还没有回应，请用更贴近简短（50～80 字）的口吻再催一次并等他回应。`
      : basePrompt;

    const preferWeb = rule.brainChannel === 'gemini_web' || (rule.brainChannel === 'auto' && cfg.brains.geminiWeb.enabled);
    if (preferWeb && cfg.brains.geminiWeb.enabled) {
      try {
        const extra: string[] = [
          `[桌面语音播报 · ${formatChineseDateTime(now)}] 请直接输出纯中文自然口语台词（不要加解释、Markdown、编号或括号动作）：`,
          prompt
        ];
        if (!isSnoozeRetry && this.lastExternal?.latestSummary?.trim()) extra.push(`近期复盘与待办参考：\n${this.lastExternal.latestSummary.slice(0, 1800)}`);
        if (!isSnoozeRetry && rule.includeNews && this.lastNews?.headlines?.length) extra.push(`今日要闻参考：\n${this.lastNews.headlines.slice(0, 6).join('\n')}`);
        const raw = await this.geminiWeb.ask(extra.join('\n\n'), cfg.brains.geminiWeb, { freshSession: true, signal });
        signal?.throwIfAborted();
        const cleaned = stripSpeechArtifacts(raw);
        const reply = this.buildScheduleReply(cleaned, cfg.pronunciationRules);
        if (!stripSpeechArtifacts(reply.spokenText)) {
          throw new Error('Gemini 网页返回内容为空');
        }
        return reply;
      } catch (err) {
        signal?.throwIfAborted();
        const canFallback = rule.brainChannel === 'auto' && cfg.brains.api.enabled && Boolean(this.storage.getSecret('llmApiKey').trim());
        if (!canFallback) throw err;
        this.storage.log(`Schedule "${rule.name}" Gemini web fallback: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const memory = this.storage.getMemory();
    const reply = await callVoiceApiBrain(
      prompt,
      {
        config: cfg,
        language: 'zh',
        personaMarkdown: this.storage.getPersonaMarkdown(),
        memory: isSnoozeRetry ? { ...memory, recentTurns: memory.recentTurns.slice(-2) } : memory,
        external: isSnoozeRetry ? null : this.lastExternal,
        news: isSnoozeRetry ? null : (rule.includeNews ? this.lastNews : null),
        now
      },
      this.storage.getSecret('llmApiKey'),
      { isSystemTrigger: true, signal, ...(isSnoozeRetry ? { timeoutMs: 20_000 } : {}) }
    );
    if (!stripSpeechArtifacts(reply.spokenText)) {
      throw new Error('模型接口返回内容为空');
    }
    return reply;
  }

  async triggerScheduleNow(ruleId: string, isSnoozeRetry = false, now = new Date()): Promise<void> {
    if (this.disposed) return;
    const cfg = this.storage.getConfig();
    const rule = cfg.schedules.find(s => s.id === ruleId);
    if (!rule) return;
    if (rule.actionKind === 'review_invite') { await this.checkReviewInvite(rule, new Date()); return; }

    const dayKey = formatVoiceDayKey(now);
    const prewarmKey = `${rule.id}:${dayKey}`;
    const lead = !isSnoozeRetry && this.waking?.id === rule.id && this.waking.dayKey === dayKey ? this.waking : null;
    if (!lead) this.cancelSession();
    this.waking = null;
    this.snoozeDeadline = null;
    this.snoozeRuleId = rule.id;
    const ctrl = lead && this.activeAbort ? this.activeAbort : new AbortController();
    this.activeAbort = ctrl;
    this.scheduledSessionActive = true;

    let bedtimeStarted = false;
    this.storage.markTriggered(rule.id, dayKey);
    this.updateShell({
      phase: 'thinking',
      sessionMode: 'chat', sessionLanguage: 'zh',
      level: 0.22,
      isScheduledSession: true,
      sessionTitle: rule.name,
      statusText: `正在准备「${rule.name}」…`,
      subtitle: '',
      snoozeUntilIso: null,
      lastError: null
    });

    if (this.prewarmInFlight && (isSnoozeRetry || this.prewarmInFlight.key !== prewarmKey || !this.prewarmInFlight.synthesizing)) {
      this.prewarmInFlight.ctrl.abort();
    }

    try {
      let output: string;
      try {
        output = lead?.output ?? await this.prepareScheduledAudio(rule, ctrl.signal);
      } catch (err) {
        if (ctrl.signal.aborted) {
          if (this.prewarmInFlight?.key === prewarmKey) this.prewarmInFlight.ctrl.abort();
          this.storage.log(`Schedule cancelled before trigger: ${rule.name} retry=${isSnoozeRetry}`);
          return;
        }
        throw err;
      }
      if (ctrl.signal.aborted) {
        if (this.prewarmInFlight?.key === prewarmKey) this.prewarmInFlight.ctrl.abort();
        this.storage.log(`Schedule cancelled before trigger: ${rule.name} retry=${isSnoozeRetry}`);
        return;
      }
      if (!lead && rule.sound?.scene === 'wake') {
        void this.playSound(rule.id, 'wake', rule.sound, { fadeInMs: Math.min(2000, rule.sound.fadeInSeconds * 1000) });
      }
      this.storage.log(`Schedule triggered: ${rule.name} output=${output} retry=${isSnoozeRetry}`);

      let cached = isSnoozeRetry ? null : this.findCachedScheduleAudio(rule.id, dayKey);
      const flight = this.prewarmInFlight;
      if (flight) {
        if (!cached && !isSnoozeRetry && flight.key === prewarmKey && flight.synthesizing) {
          await new Promise<void>(resolve => {
            const done = () => {
              ctrl.signal.removeEventListener('abort', cancel);
              resolve();
            };
            const cancel = () => {
              flight.ctrl.abort();
              resolve();
            };
            if (ctrl.signal.aborted) { cancel(); return; }
            ctrl.signal.addEventListener('abort', cancel, { once: true });
            flight.promise.then(done, done);
          });
          if (ctrl.signal.aborted) return;
          cached = this.findCachedScheduleAudio(rule.id, dayKey);
        } else {
          flight.ctrl.abort();
        }
      }
      let openingAudio = cached?.audio ?? null;
      let openingReply = cached?.reply ?? null;
      if (!openingAudio) {
        try {
          openingReply = await this.generateScheduleReply(rule, dayKey, now, isSnoozeRetry, ctrl.signal, async () => {
            if (!this.lastExternal || (rule.includeNews && !this.lastNews)) await this.refreshSources(ctrl.signal);
          });
        } catch (err) {
          if (ctrl.signal.aborted) return;
          const msg = err instanceof Error ? err.message : String(err);
          this.storage.log(`Schedule text error: ${msg}`);
          this.updateShell({ lastError: msg });
          openingReply = this.buildScheduleFallbackReply(rule, cfg, isSnoozeRetry);
        }
        if (ctrl.signal.aborted) return;
        try {
          openingAudio = await synthesizeVoiceAudio(openingReply.spokenText, cfg.tts, this.getTTSSecrets(), {
            proxyUrl: cfg.proxyUrl,
            legacySupportDir: this.storage.legacySupportDir,
            signal: ctrl.signal
          });
        } catch (err) {
          if (ctrl.signal.aborted) return;
          const msg = err instanceof Error ? err.message : String(err);
          this.storage.log(`Schedule synth error: ${msg}`);
          this.updateShell({ lastError: msg });
        }
      }
      if (ctrl.signal.aborted) return;

      if (openingAudio) {
        const subtitle = openingReply?.displayText || `${cfg.userName}，${rule.name}时间到了。`;
        this.storage.appendTurn('assistant', subtitle);
        this.enqueueAudio(openingAudio, subtitle);
        await this.waitForPlaybackDrain(ctrl.signal);
      } else {
        const fallback = `${cfg.userName}，${rule.name}时间到了，网络刚刚没连上，记得看一下安排哦。`;
        this.updateShell({ phase: 'speaking', level: 0.45, subtitle: fallback });
        if (this.sound) this.capsuleWindow?.webContents.send('voice:sound', { kind: 'duck', active: true });
        await this.hardware.speakEmergencyFallback(fallback, ctrl.signal);
        if (!ctrl.signal.aborted && this.sound) this.capsuleWindow?.webContents.send('voice:sound', { kind: 'duck', active: false });
      }
      if (ctrl.signal.aborted) return;

      if (rule.listenAfterSpeak) {
        const replied = await this.runConversationLoop({
          initialWaitMs: 20_000,
          followupWaitMs: 11_000,
          scheduleRuleId: rule.id,
          signal: ctrl.signal
        });
        if (ctrl.signal.aborted) return;
        if (!replied && !isSnoozeRetry && rule.sound?.scene !== 'bedtime' && rule.retryOnNoReplyMinutes > 0) {
          this.snoozeSession(rule.retryOnNoReplyMinutes, rule.id);
          return;
        }
      }
      if (rule.sound?.scene === 'bedtime') {
        this.updateShell({ phase: 'idle', isScheduledSession: false, sessionTitle: '', subtitle: '' });
        bedtimeStarted = true;
        void this.playBedtime(rule.id, rule.sound, ctrl);
        return;
      }
      if (rule.sound?.scene === 'wake') await this.stopSound(rule.sound.fadeOutSeconds * 1000);
    } finally {
      if (this.activeAbort === ctrl && !bedtimeStarted) {
        await this.restoreScheduledAudio();
        if (this.activeAbort === ctrl) {
          this.activeAbort = null;
          if (this.shellState.phase !== 'snoozed') {
            this.updateShell({ phase: 'idle', isScheduledSession: false, sessionTitle: '', subtitle: '' });
          }
          this.notifyAll();
        }
      }
    }
  }

  async tickSchedule(now: Date): Promise<void> {
    if (this.scheduleTickActive) return;
    this.scheduleTickActive = true;
    try { await this.runScheduleTick(now); }
    catch (error) { this.storage.log(`Voice schedule check failed: ${error}`); }
    finally { this.scheduleTickActive = false; }
  }

  private async runScheduleTick(now: Date): Promise<void> {
    if (this.disposed) return;
    if (this.snoozeDeadline && now >= this.snoozeDeadline) {
      const ruleId = this.snoozeRuleId;
      this.snoozeDeadline = null;
      if (ruleId) await this.triggerScheduleNow(ruleId, true);
      return;
    }
    const cfg = this.storage.getConfig();
    const needsHolidayCalendar = cfg.schedules.some(
      r => r.enabled && (r.calendarMode === 'cn_workday' || r.calendarMode === 'cn_offday')
    );
    if (needsHolidayCalendar && (
      !this.holidayCalendar.years.includes(now.getFullYear()) ||
      (now.getMonth() === 11 && !this.holidayCalendar.years.includes(now.getFullYear() + 1)) ||
      this.sources.needsHolidayRefresh(now)
    )) {
      this.maybeRefreshHolidaysInBackground(now, cfg.proxyUrl);
    }
    if (this.waking && this.wakeAttempt) {
      const rule = cfg.schedules.find(r => r.id === this.waking?.id);
      const target = new Date(this.wakeAttempt.target);
      if (!cfg.enabled || !rule?.enabled || rule.sound?.scene !== 'wake' || !matchesVoiceScheduleDay(rule, target, this.holidayCalendar) ||
          target.getHours() !== rule.hour || target.getMinutes() !== rule.minute ||
          now.getTime() >= target.getTime() + (rule.graceMinutes + 1) * 60_000) this.cancelSession();
    }
    if (!cfg.enabled || this.isSessionActive()) return;
    this.storage.reloadMemory();
    for (const [key, retry] of this.inviteRechecks) {
      if (now.getTime() < retry.retryAtMs) continue;
      this.inviteRechecks.delete(key);
      const rule = cfg.schedules.find(r => r.id === retry.ruleId && r.enabled && r.actionKind === 'review_invite');
      if (rule) await this.checkReviewInvite(rule, now, retry);
      return;
    }
    const lead = evaluateDueWakeSound(cfg.schedules, now, (id, day) => this.storage.hasTriggered(id, day), this.holidayCalendar);
    if (lead && (this.wakeAttempt?.id !== lead.rule.id || this.wakeAttempt.target !== lead.target.getTime())) {
      await this.startWakeSound(lead.rule, lead.dayKey, lead.target);
      if (this.disposed) return;
    }
    const due = evaluateDueVoiceSchedules(
      cfg.schedules,
      now,
      (id, dayKey) => this.storage.hasPrewarmed(id, dayKey),
      (id, dayKey) => this.storage.hasTriggered(id, dayKey),
      this.holidayCalendar
    );
    if (!due || this.disposed) return;
    if (due.action === 'prewarm') {
      const key = `${due.rule.id}:${due.dayKey}`;
      if (this.prewarmInFlight?.key === key) return;
      const task = this.prewarmSchedule(due.rule.id, now);
      const flight = this.prewarmInFlight;
      // Keep scheduled prewarms non-blocking so slow network calls never stall on-time broadcast ticks.
      void task.catch(err => {
        if (!this.disposed && !flight?.ctrl.signal.aborted) {
          this.storage.log(`Prewarm error: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    } else {
      if (due.rule.actionKind === 'review_invite') await this.checkReviewInvite(due.rule, now);
      else await this.triggerScheduleNow(due.rule.id, false, now);
    }
  }

  installIPC(notifySettingsWindow: (snapshot: VoiceSnapshot) => void): void {
    this.subscribers.add(() => notifySettingsWindow(this.getSnapshot()));

    const assertSettingsOrCapsule = (ev: IpcMainInvokeEvent) => {
      if (!this.ownsCapsule(ev)) this.deps.assertLocal(ev);
    };

    ipcMain.handle('voice:sound-catalog', ev => {
      this.deps.assertLocal(ev);
      if (this.soundError) {
        this.soundError = null;
        this.notifyAll();
      }
      return this.storage.getSoundCatalog();
    });
    ipcMain.handle('voice:preview-sound', (ev, ruleId: string, scene: VoiceSoundScene) => {
      this.deps.assertLocal(ev);
      if (this.sound || this.scheduledSessionActive || this.isSessionActive()) return;
      const sound = this.storage.getConfig().schedules.find(rule => rule.id === ruleId)?.sound;
      const choice = sound?.scene === scene ? sound : sound?.scene === 'bedtime' && scene === 'night' ? sound.night : null;
      if (!choice) return;
      const endAt = Date.now() + 20_000;
      void this.playSound(ruleId, scene, choice, { fadeInMs: 250, fadeAt: endAt - 300, endAt }, true);
    });
    ipcMain.on('voice:sound-ended', (ev, token: string, error?: string) => {
      if (this.ownsCapsule(ev) && this.sound?.token === token) this.endSound(token, error);
    });
    ipcMain.handle('voice:snapshot', ev => {
      assertSettingsOrCapsule(ev);
      return this.getSnapshot();
    });
    ipcMain.handle('voice:save-config', (ev, next: VoiceConfig) => {
      this.deps.assertLocal(ev);
      const saved = this.storage.saveConfig(next);
      const playing = this.sound?.info;
      if (playing) {
        const rule = saved.schedules.find(r => r.id === playing.ruleId);
        const selected = rule?.sound;
        const choice = playing.scene === 'night' && selected?.scene === 'bedtime' ? selected.night : selected;
        if (!saved.enabled || !rule || choice?.id !== playing.id) this.cancelSession();
      }
      this.syncMetadata();
      return saved;
    });
    ipcMain.handle('voice:save-persona', (ev, md: string) => {
      this.deps.assertLocal(ev);
      this.storage.savePersonaMarkdown(md);
      this.notifyAll();
    });
    ipcMain.handle('voice:set-secret', (ev, key: VoiceSecretKey, val: string) => {
      this.deps.assertLocal(ev);
      const st = this.storage.setSecret(key, val);
      this.notifyAll();
      return st;
    });
    ipcMain.handle('voice:clear-secret', (ev, key: VoiceSecretKey) => {
      this.deps.assertLocal(ev);
      const st = this.storage.clearSecret(key);
      this.notifyAll();
      return st;
    });
    ipcMain.handle('voice:add-fact', (ev, fact: string) => {
      this.deps.assertLocal(ev);
      const mem = this.storage.addFacts([fact]);
      this.notifyAll();
      return mem;
    });
    ipcMain.handle('voice:remove-fact', (ev, index: number) => {
      this.deps.assertLocal(ev);
      const mem = this.storage.removeFact(index);
      this.notifyAll();
      return mem;
    });
    ipcMain.handle('voice:clear-turns', ev => {
      this.deps.assertLocal(ev);
      const mem = this.storage.clearRecentTurns();
      this.notifyAll();
      return mem;
    });

    ipcMain.handle('voice:open-gemini-login', ev => {
      this.deps.assertLocal(ev);
      return this.geminiWeb.openLoginWindow(this.storage.getConfig().brains.geminiWeb.targetUrl);
    });
    ipcMain.handle('voice:bind-gemini-url', ev => {
      this.deps.assertLocal(ev);
      return result(() => {
        const url = this.geminiWeb.getLoginWindowCurrentUrl();
        if (!url) throw new Error('请先打开 Gemini 登录窗并进入想要绑定的角色或对话页面。');
        const cfg = this.storage.getConfig();
        cfg.brains.geminiWeb.targetUrl = url;
        this.storage.saveConfig(cfg);
        this.geminiWeb.resetConversation();
        this.syncMetadata();
      });
    });
    ipcMain.handle('voice:check-gemini-status', async ev => {
      this.deps.assertLocal(ev);
      const st = await this.geminiWeb.checkStatus(this.storage.getConfig().brains.geminiWeb.targetUrl);
      this.notifyAll();
      return st;
    });
    ipcMain.handle('voice:fetch-gemini-catalog', ev => {
      this.deps.assertLocal(ev);
      return this.geminiWeb.fetchCatalog(this.storage.getConfig().brains.geminiWeb.targetUrl);
    });
    ipcMain.handle('voice:reset-gemini-conversation', ev => {
      this.deps.assertLocal(ev);
      this.geminiWeb.resetConversation();
    });

    ipcMain.handle('voice:list-outputs', ev => {
      this.deps.assertLocal(ev);
      return this.hardware.listAudioOutputs();
    });
    ipcMain.handle('voice:test-speak', (ev, text: string, presetId?: string) => {
      this.deps.assertLocal(ev);
      return result(() => this.testSpeak(text, presetId));
    });
    ipcMain.handle('voice:trigger-schedule', (ev, id: string) => {
      this.deps.assertLocal(ev);
      return result(() => this.triggerScheduleNow(id, false));
    });
    ipcMain.handle('voice:prewarm-schedule', (ev, id: string) => {
      this.deps.assertLocal(ev);
      return result(() => this.prewarmSchedule(id));
    });
    ipcMain.handle('voice:refresh-sources', ev => {
      this.deps.assertLocal(ev);
      return this.refreshSources();
    });

    ipcMain.handle('voice:start-review', (ev, opts: VoiceReviewOptions) => {
      assertSettingsOrCapsule(ev);
      return result(() => this.startReview(opts));
    });
    const reviewControls: Record<string, () => Promise<void>> = {
      'skip-review-topic': () => this.skipReviewTopic(), 'finish-review-now': () => this.finishReviewNow(),
      'confirm-save-review-note': () => this.confirmSaveReviewNote(), 'dismiss-save-review-note': () => this.dismissSaveReviewNote(),
      'continue-review-from-confirm': () => this.continueReviewFromConfirm()
    };
    for (const [name, handler] of Object.entries(reviewControls)) ipcMain.handle(`voice:${name}`, ev => { assertSettingsOrCapsule(ev); return handler(); });
    ipcMain.handle('voice:accept-review-invite', (ev, lang?: VoiceLanguage) => { assertSettingsOrCapsule(ev); return this.acceptReviewInvite(lang); });
    ipcMain.handle('voice:start-talk', (ev, lang?: VoiceLanguage) => { assertSettingsOrCapsule(ev); this.startInteractiveConversation(lang); });
    ipcMain.handle('voice:toggle-session-language', ev => { assertSettingsOrCapsule(ev); return this.toggleSessionLanguage(); });
    ipcMain.handle('voice:retry-english-polish', (ev, sessionId: string) => { this.deps.assertLocal(ev); return this.retryEnglishPolish(sessionId); });
    ipcMain.handle('voice:delete-history', (ev, sessionId: string) => { this.deps.assertLocal(ev); return this.deleteHistory(sessionId); });

    // Capsule controls
    ipcMain.handle('voice:shell', ev => {
      assertSettingsOrCapsule(ev);
      if (this.ownsCapsule(ev)) {
        this.capsuleShellMounted?.();
        this.capsuleShellMounted = null;
      }
      return { ...this.shellState, fonts: this.deps.appearance() };
    });
    ipcMain.handle('voice:trigger-talk', ev => {
      assertSettingsOrCapsule(ev);
      this.handleHotkeyTrigger();
    });
    ipcMain.handle('voice:cancel', ev => {
      assertSettingsOrCapsule(ev);
      if (this.sound?.info.preview) return this.stopSound();
      if (this.waking) this.storage.markTriggered(this.waking.id, this.waking.dayKey);
      // 用户在已延后状态下点「取消提醒」，同时撤销延后期限。
      if (this.shellState.phase === 'snoozed') { this.snoozeDeadline = null; this.snoozeRuleId = null; }
      this.cancelSession();
    });
    ipcMain.handle('voice:snooze', (ev, minutes: number) => {
      assertSettingsOrCapsule(ev);
      this.snoozeSession(minutes);
    });
    ipcMain.handle('voice:attach-clipboard', ev => {
      assertSettingsOrCapsule(ev);
      return result(async () => {
        const img = await this.deps.captureClipboardImage();
        this.attachImage(img, '剪贴板截图');
      });
    });
    ipcMain.handle('voice:capture-area', ev => {
      assertSettingsOrCapsule(ev);
      return result(() => this.deps.triggerAreaScreenshot());
    });
    ipcMain.handle('voice:clear-attachment', ev => {
      assertSettingsOrCapsule(ev);
      this.clearAttachment();
    });
    ipcMain.handle('voice:open-recording', ev => {
      assertSettingsOrCapsule(ev);
      return this.deps.openRecordingPanel();
    });
    ipcMain.handle('voice:open-settings', ev => {
      assertSettingsOrCapsule(ev);
      this.deps.openVoiceSettings();
    });

    ipcMain.on('voice:capsule:recorded', (ev, requestId: string, wavBase64: string | null) => {
      if (!this.ownsCapsule(ev)) return;
      if (!this.pendingListen || this.pendingListen.requestId !== requestId) return;
      const p = this.pendingListen;
      this.pendingListen = null;
      p.resolve(wavBase64 ? Buffer.from(wavBase64, 'base64') : null);
    });
    ipcMain.on('voice:capsule:level', (ev, phase: 'listening' | 'speaking', level: number, heard?: boolean) => {
      if (!this.ownsCapsule(ev) || this.shellState.phase !== phase) return;
      this.updateShell(
        {
          level: Math.max(0.06, Math.min(1, level)),
          ...(phase === 'listening' && heard !== undefined ? { statusText: this.listeningStatus(heard) } : {})
        },
        false
      );
    });
    ipcMain.on('voice:capsule:chunk-done', () => {});
    ipcMain.on('voice:capsule:queue-empty', ev => {
      if (!this.ownsCapsule(ev)) return;
      this.isPlayingAudio = false;
      this.pendingPlaybackDurationMs = 0;
      for (const fn of this.playbackEmptyResolvers.splice(0)) fn();
    });
  }

  private formatHHMM(date: Date): string {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
}
