import { BrowserWindow, session, type WebContents } from 'electron';
import { setTimeout as delay } from 'node:timers/promises';
import type { VoiceConfig, VoiceGeminiCatalog, VoiceGeminiStatus } from '../../shared/voice';
import { GeminiAdapter } from '../adapters/gemini';
import { WebProfile } from '../adapters/web-profile';
import { IdleWindowTimer } from '../idle-sleep';

/** Shares Lasso's existing Gemini login partition so users only sign in once. */
const GEMINI_PARTITION = 'persist:gemini';
const DEFAULT_GEMINI_URL = 'https://gemini.google.com/app';
const DEFAULT_WORKER_IDLE_MS = Number(process.env.LASSO_GEMINI_IDLE_MS) > 0 ? Number(process.env.LASSO_GEMINI_IDLE_MS) : 5 * 60_000;

const ALLOWED_LOGIN_HOSTS = [
  'gemini.google.com',
  'accounts.google.com',
  'myaccount.google.com',
  'gds.google.com',
  'consent.google.com',
  'accounts.youtube.com'
];

function isAllowedGoogleUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_LOGIN_HOSTS.some(h => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

interface VoiceGeminiPageSnap {
  url: string;
  title: string;
  ready: boolean;
  login: boolean;
  draft: string;
  running: boolean;
  busy: boolean;
  completed: boolean;
  canSend: boolean;
  temporary: boolean;
  userMessages: number;
  responsesCount: number;
  lastResponseText: string;
  needsToolApproval: boolean;
  refusal?: string;
}

type VoicePageCmd = 'read' | 'focus' | 'clear' | 'submit' | 'temporary';

function geminiStreamBridge(command: VoicePageCmd, expected = ''): VoiceGeminiPageSnap {
  const visible = (node: Element) => node.getClientRects().length > 0;
  const normalize = (text: string) => text.replace(/\r\n?/g, '\n');
  const label = (el: HTMLElement) => (el.getAttribute('aria-label') || el.textContent || '').trim();

  const editors = [
    ...document.querySelectorAll<HTMLElement>(
      'rich-textarea .ql-editor[contenteditable="true"], rich-textarea [role="textbox"][contenteditable="true"]'
    )
  ].filter(visible);
  const editor = editors.length === 1 ? editors[0] : null;
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')].filter(visible);
  const send =
    buttons.find(b => b.matches('button.send-button, [data-test-id="send-button"]') && !/stop|停止/i.test(label(b))) ||
    buttons.find(b => /^(发送|提交|Send message|Send|Submit)$/i.test(label(b)));
  const running = buttons.some(
    b => b.matches('[data-test-id="stop-button"]') || /停止回答|停止生成|Stop response|Stop generating/i.test(label(b))
  );
  const login =
    location.hostname === 'accounts.google.com' ||
    buttons.some(b => /^(登录|Sign in)$/i.test(label(b))) ||
    Boolean(document.querySelector('a[href*="accounts.google.com/ServiceLogin"]'));

  const textOf = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
    const el = node as HTMLElement;
    if (el.tagName === 'BR') return '\n';
    if (el.childNodes.length === 1 && el.firstChild instanceof HTMLBRElement) return '';
    const children = [...node.childNodes];
    const blocks = children.some(child => child instanceof HTMLElement && ['P', 'DIV'].includes(child.tagName));
    return children.map(textOf).join(blocks ? '\n' : '');
  };

  const draft = editor ? normalize(textOf(editor)) : '';
  const responses = [...document.querySelectorAll<HTMLElement>('model-response')];
  const last = responses.at(-1);
  let lastResponseText = '';
  if (last) {
    const body = last.querySelector<HTMLElement>('message-content, .model-response-text, .markdown') ?? last;
    const clone = body.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll(
        'button, [role="button"], message-actions, model-thoughts, .thoughts-container, .thought-panel, mat-progress-spinner, [role="progressbar"]'
      )
      .forEach(node => node.remove());
    lastResponseText = (clone.innerText || clone.textContent || '').replace(/\r\n?/g, '\n').trim();
  }

  const busy =
    running ||
    Boolean(
      last &&
        (last.getAttribute('aria-busy') === 'true' ||
          [...last.querySelectorAll('mat-progress-spinner, [role="progressbar"], [aria-busy="true"]')].some(visible))
    );
  const completed = Boolean(
    last &&
      [...last.querySelectorAll<HTMLElement>('button, [role="button"]')].some(b =>
        /复制|Copy|重新生成|Regenerate|Good response|Bad response|答得好|答得不好/i.test(label(b))
      )
  );
  const needsToolApproval = Boolean(
    last &&
      [...last.querySelectorAll<HTMLButtonElement>('button')].some(
        b => visible(b) && !b.disabled && /^(允许|Allow)$/i.test(label(b))
      )
  );
  const ready = Boolean(editor && !login);
  const temporary = Boolean(document.querySelector('chat-window.is-temporary-chat'));
  const userMessages = document.querySelectorAll('user-query').length;

  const snap: VoiceGeminiPageSnap = {
    url: location.href,
    title: document.title,
    ready,
    login,
    draft,
    running,
    busy,
    completed,
    canSend: Boolean(send && !send.disabled && send.getAttribute('aria-disabled') !== 'true'),
    temporary,
    userMessages,
    responsesCount: responses.length,
    lastResponseText,
    needsToolApproval
  };
  if (command === 'read') return snap;
  if (!ready || !editor) return { ...snap, refusal: 'Gemini 网页尚未就绪，请先在登录窗口或 Lasso 主窗登录 Gemini。' };
  if (command === 'temporary') {
    if (!temporary) {
      const toggle = buttons.find(b => /^(临时对话|临时聊天|Temporary chat)$/i.test(b.getAttribute('aria-label') || ''));
      toggle?.click();
    }
    return snap;
  }
  if (command === 'focus' || command === 'clear') {
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    if (command === 'focus') range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    if (command === 'clear' && draft) document.execCommand('delete');
    return snap;
  }
  if (command === 'submit') {
    if (expected && draft.trim() !== normalize(expected).trim()) {
      return { ...snap, refusal: '网页输入框内容与预期不一致，已停止自动发送。' };
    }
    if (!snap.canSend || !send) return { ...snap, refusal: 'Gemini 发送按钮暂不可用。' };
    send.click();
    return snap;
  }
  return snap;
}

export class VoiceGeminiWebChannel {
  private loginWindow: BrowserWindow | null = null;
  private workerWindow: BrowserWindow | null = null;
  private activeConversationLoaded = false;
  private activeTasks = 0;
  private readonly workerIdle: IdleWindowTimer;
  private queue: Promise<unknown> = Promise.resolve();
  private lastStatus: VoiceGeminiStatus = {
    loggedIn: false,
    ready: false,
    currentUrl: DEFAULT_GEMINI_URL,
    pageTitle: '',
    lastCheckedAt: null,
    error: null
  };

  constructor(private readonly onLog: (msg: string) => void, private readonly workerIdleMs = DEFAULT_WORKER_IDLE_MS) {
    this.workerIdle = new IdleWindowTimer({
      delayMs: () => this.workerIdleMs,
      isHidden: () => Boolean(this.workerWindow && !this.workerWindow.isDestroyed()),
      isBusy: () => this.activeTasks > 0,
      destroy: () => {
        const win = this.workerWindow;
        if (!win || this.activeTasks > 0) return;
        this.workerWindow = null;
        this.activeConversationLoaded = false;
        if (!win.isDestroyed()) win.destroy();
        this.onLog('Gemini web worker destroyed after idle');
      }
    });
  }

  private exec(contents: WebContents, cmd: VoicePageCmd = 'read', expected = ''): Promise<VoiceGeminiPageSnap> {
    return contents.executeJavaScriptInIsolatedWorld(
      1003,
      [{ code: `(${geminiStreamBridge.toString()})(${JSON.stringify(cmd)}, ${JSON.stringify(expected)})` }],
      cmd !== 'read'
    );
  }

  private attachNavGuard(win: BrowserWindow): void {
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url === 'about:blank' || isAllowedGoogleUrl(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            parent: win.isVisible() ? win : undefined,
            width: 520,
            height: 700,
            autoHideMenuBar: true,
            webPreferences: { partition: GEMINI_PARTITION, contextIsolation: true, sandbox: true }
          }
        };
      }
      return { action: 'deny' };
    });
  }

  private ensureWorker(): BrowserWindow {
    this.workerIdle.cancel();
    if (this.workerWindow && !this.workerWindow.isDestroyed()) {
      this.workerWindow.webContents.setBackgroundThrottling(this.activeTasks === 0);
      return this.workerWindow;
    }
    const webSession = session.fromPartition(GEMINI_PARTITION);
    const cleanUA = webSession.getUserAgent().replace(/\s*Electron\/[^\s]+/gi, '');
    webSession.setUserAgent(cleanUA);

    const win = new BrowserWindow({
      width: 1180,
      height: 820,
      show: false,
      webPreferences: {
        partition: GEMINI_PARTITION,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: this.activeTasks === 0
      }
    });
    win.webContents.setAudioMuted(true);
    this.attachNavGuard(win);
    win.on('closed', () => {
      if (this.workerWindow === win) {
        this.workerWindow = null;
        this.activeConversationLoaded = false;
        this.workerIdle.cancel();
      }
    });
    this.workerWindow = win;
    return win;
  }

  async openLoginWindow(targetUrl: string): Promise<void> {
    const url = targetUrl.trim() || DEFAULT_GEMINI_URL;
    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      this.loginWindow.show();
      this.loginWindow.focus();
      return;
    }
    const win = new BrowserWindow({
      width: 1120,
      height: 780,
      title: 'Gemini 网页登录与角色选择 — Lasso 语音助手',
      autoHideMenuBar: true,
      webPreferences: { partition: GEMINI_PARTITION, contextIsolation: true, sandbox: true }
    });
    this.attachNavGuard(win);
    win.on('closed', () => {
      this.loginWindow = null;
      void this.checkStatus(url).catch(() => {});
    });
    this.loginWindow = win;
    await win.loadURL(url);
  }

  getLoginWindowCurrentUrl(): string | null {
    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      const url = this.loginWindow.webContents.getURL();
      if (url.startsWith('https://gemini.google.com/')) return url;
    }
    return null;
  }

  getLastStatus(): VoiceGeminiStatus {
    return { ...this.lastStatus };
  }

  resetConversation(): void {
    this.activeConversationLoaded = false;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    this.activeTasks += 1;
    this.workerIdle.cancel();
    const run = async (): Promise<T> => {
      if (this.workerWindow && !this.workerWindow.isDestroyed()) {
        this.workerWindow.webContents.setBackgroundThrottling(false);
      }
      try {
        return await task();
      } finally {
        this.activeTasks = Math.max(0, this.activeTasks - 1);
        if (this.activeTasks === 0 && this.workerWindow && !this.workerWindow.isDestroyed()) {
          this.workerWindow.webContents.setBackgroundThrottling(true);
          this.workerIdle.sync();
        }
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async checkStatus(targetUrl: string): Promise<VoiceGeminiStatus> {
    return this.enqueue(async () => {
      const url = targetUrl.trim() || DEFAULT_GEMINI_URL;
      const win = this.ensureWorker();
      try {
        if (!win.webContents.getURL().startsWith('https://gemini.google.com/')) {
          await win.loadURL(url);
        }
        const snap = await this.exec(win.webContents, 'read');
        this.lastStatus = {
          loggedIn: !snap.login && snap.ready,
          ready: snap.ready,
          currentUrl: snap.url || url,
          pageTitle: snap.title || '',
          lastCheckedAt: new Date().toISOString(),
          error: snap.login ? '请先在登录窗口或 Lasso 主窗完成 Gemini 登录' : null
        };
      } catch (err) {
        this.lastStatus = {
          loggedIn: false,
          ready: false,
          currentUrl: url,
          pageTitle: '',
          lastCheckedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err)
        };
      }
      return this.getLastStatus();
    });
  }

  async fetchCatalog(targetUrl: string): Promise<VoiceGeminiCatalog> {
    return this.enqueue(async () => {
      const url = targetUrl.trim() || DEFAULT_GEMINI_URL;
      const win = this.ensureWorker();
      if (!win.webContents.getURL().startsWith('https://gemini.google.com/')) {
        await win.loadURL(url);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25_000);
      try {
        await this.waitReady(win.webContents, controller.signal, 15_000);
        const cat = await new WebProfile(win.webContents, 'gemini').catalog('', controller.signal, true);
        return {
          models: cat.models.map(m => ({ id: m.id, label: m.label })),
          efforts: (cat.effortOptions || cat.efforts.map(e => ({ id: e, label: e }))).map(e => ({
            id: e.id,
            label: e.label
          }))
        };
      } finally {
        clearTimeout(timer);
      }
    });
  }

  private async waitReady(contents: WebContents, signal: AbortSignal, timeoutMs = 25_000): Promise<VoiceGeminiPageSnap> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      try {
        const snap = await this.exec(contents, 'read');
        signal.throwIfAborted();
        if (snap.ready) return snap;
        if (snap.login) throw new Error('Gemini 网页尚未登录，请先点击「打开 Gemini 登录窗」或切到 Lasso 主窗完成登录。');
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof Error && err.message.includes('尚未登录')) throw err;
      }
      await delay(350, undefined, { signal });
    }
    throw new Error('等待 Gemini 网页输入框就绪超时。');
  }

  async ask(
    prompt: string,
    webConfig: VoiceConfig['brains']['geminiWeb'],
    opts: {
      freshSession: boolean;
      imagePath?: string;
      onDelta?: (delta: string, fullText: string) => void;
      signal?: AbortSignal;
    }
  ): Promise<string> {
    return this.enqueue(async () => {
      const signal = opts.signal ?? new AbortController().signal;
      signal.throwIfAborted();
      try {
        const targetUrl = webConfig.targetUrl.trim() || DEFAULT_GEMINI_URL;
        const win = this.ensureWorker();
        const needNav =
          opts.freshSession ||
          !this.activeConversationLoaded ||
          !win.webContents.getURL().startsWith('https://gemini.google.com/');
        if (needNav) {
          this.activeConversationLoaded = false;
          this.onLog(`Gemini web navigating to ${targetUrl} (fresh=${opts.freshSession})`);
          await win.loadURL(targetUrl);
          signal.throwIfAborted();
        }

        const cleanPrompt = prompt.replace(/\r\n?/g, '\n').trim();
        const before = await this.waitReady(win.webContents, signal, 25_000);
        signal.throwIfAborted();

        if (opts.freshSession && webConfig.temporaryChat && before.userMessages === 0 && !before.temporary) {
          await this.exec(win.webContents, 'temporary');
          await delay(300, undefined, { signal });
        }

        if (webConfig.model || webConfig.effort) {
          await new WebProfile(win.webContents, 'gemini')
            .apply({ model: webConfig.model || undefined, effort: webConfig.effort || undefined }, signal)
            .catch(() => {});
        }
        signal.throwIfAborted();

        // Reuse Lasso's proven GeminiAdapter.upload when an image screenshot is attached!
        if (opts.imagePath) {
          this.onLog(`Uploading screenshot attachment to Gemini web: ${opts.imagePath}`);
          await new GeminiAdapter(win.webContents).upload(opts.imagePath, signal);
          signal.throwIfAborted();
        }

        const cleared = await this.exec(win.webContents, 'clear');
        if (cleared.refusal) throw new Error(cleared.refusal);
        await delay(80, undefined, { signal });

        const focused = await this.exec(win.webContents, 'focus');
        signal.throwIfAborted();
        if (focused.refusal) throw new Error(focused.refusal);

        await win.webContents.insertText(cleanPrompt);
        await delay(140, undefined, { signal });

        const preSubmit = await this.exec(win.webContents, 'read');
        const prevCount = preSubmit.responsesCount;
        const prevUsers = preSubmit.userMessages;
        const prevLast = preSubmit.lastResponseText;

        const waitSendUntil = Date.now() + 6000;
        let canSend = preSubmit.canSend;
        while (!canSend && Date.now() < waitSendUntil) {
          await delay(150, undefined, { signal });
          canSend = (await this.exec(win.webContents, 'read')).canSend;
        }

        signal.throwIfAborted();
        const submitted = await this.exec(win.webContents, 'submit', cleanPrompt);
        if (submitted.refusal) throw new Error(submitted.refusal);

        const deadline = Date.now() + 90_000;
        let emitted = '';
        let hasNew = false;
        let stableTicks = 0;
        let lastObserved = '';

        while (Date.now() < deadline) {
          signal.throwIfAborted();
          await delay(180, undefined, { signal });
          const snap = await this.exec(win.webContents, 'read');
          signal.throwIfAborted();

          if (
            snap.responsesCount > prevCount ||
            snap.userMessages > prevUsers ||
            (snap.lastResponseText && snap.lastResponseText !== prevLast)
          ) {
            hasNew = true;
          }
          if (!hasNew) continue;
          if (snap.needsToolApproval && !snap.lastResponseText) {
            throw new Error('Gemini 网页正在等待工具写入授权，已回退备用通道。');
          }

          const current = snap.lastResponseText;
          if (current.length > emitted.length && current.startsWith(emitted)) {
            const delta = current.slice(emitted.length);
            emitted = current;
            opts.onDelta?.(delta, emitted);
          } else if (current && current !== emitted && !emitted) {
            emitted = current;
            opts.onDelta?.(current, emitted);
          }
          signal.throwIfAborted();

          if (current === lastObserved && current.length > 0) stableTicks += 1;
          else {
            stableTicks = 0;
            lastObserved = current;
          }

          if (!snap.busy && current.length > 0 && (snap.completed || stableTicks >= 6)) {
            if (current.length > emitted.length && current.startsWith(emitted)) {
              opts.onDelta?.(current.slice(emitted.length), current);
            }
            this.activeConversationLoaded = !opts.freshSession && webConfig.reuseConversationForInteractive;
            this.lastStatus = {
              loggedIn: true,
              ready: true,
              currentUrl: win.webContents.getURL(),
              pageTitle: win.webContents.getTitle(),
              lastCheckedAt: new Date().toISOString(),
              error: null
            };
            return current;
          }
        }
        signal.throwIfAborted();
        if (emitted.trim()) return emitted.trim();
        throw new Error('等待 Gemini 网页回复超时。');
      } finally {
        // A cancelled upload or submission can leave a draft or a late reply on the page.
        if (signal.aborted) this.activeConversationLoaded = false;
      }
    });
  }

  dispose(): void {
    this.workerIdle.dispose();
    if (this.loginWindow && !this.loginWindow.isDestroyed()) this.loginWindow.destroy();
    if (this.workerWindow && !this.workerWindow.isDestroyed()) this.workerWindow.destroy();
    this.loginWindow = null;
    this.workerWindow = null;
  }
}
