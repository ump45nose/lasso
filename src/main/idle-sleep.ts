import { idleMilliseconds, type MemorySettings } from '../shared/memory';

/** Hidden time survives configuration changes; visibility cancels a pending sleep. */
export class IdleSleep {
  private since: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  constructor(private settings: () => MemorySettings, private sleep: () => Promise<void>) {}
  get due(){return this.since !== null && Date.now()-this.since >= idleMilliseconds(this.settings());}
  active(active: boolean) { this.since = active ? null : this.since ?? Date.now(); this.refresh(); }
  refresh() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.disposed || this.since === null) return;
    const delay = idleMilliseconds(this.settings());
    if (!Number.isFinite(delay)) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sleep().catch(error => console.warn('[memory] sleep', error.message)).finally(() => {
        if (!this.disposed && this.since !== null && !this.timer) this.timer = setTimeout(() => this.refresh(), 30_000);
      });
    }, Math.max(0, this.since + delay - Date.now()));
  }
  dispose() { this.disposed = true; if (this.timer) clearTimeout(this.timer); this.timer = null; }
}

export interface IdleWindowTimerOptions {
  delayMs: number | (() => number);
  isHidden: () => boolean;
  isBusy?: () => boolean;
  destroy: () => void | Promise<void>;
  retryMs?: number;
  now?: () => number;
}

/** Destroys a hidden BrowserWindow after continuous idle time, with busy postponement and re-entrancy protection. */
export class IdleWindowTimer {
  private since: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private epoch = 0;
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly opts: IdleWindowTimerOptions) {
    this.now = opts.now ?? Date.now;
  }

  get armed(): boolean {
    return this.timer !== null;
  }

  cancel(): void {
    this.epoch++;
    this.since = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  sync(): void {
    if (this.disposed || this.running) return;
    if (!this.opts.isHidden()) {
      this.cancel();
      return;
    }
    const now = this.now();
    if (this.since === null) this.since = now;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const delay = typeof this.opts.delayMs === 'function' ? this.opts.delayMs() : this.opts.delayMs;
    if (!Number.isFinite(delay) || delay < 0) return;
    const wait = Math.max(0, this.since + delay - now);
    const token = ++this.epoch;
    this.timer = setTimeout(() => {
      void this.fire(token, delay);
    }, wait);
    this.timer.unref?.();
  }

  private async fire(token: number, delay: number): Promise<void> {
    if (this.disposed || this.running || token !== this.epoch) return;
    this.timer = null;
    if (!this.opts.isHidden()) {
      this.cancel();
      return;
    }
    const now = this.now();
    if (this.since === null || now - this.since < delay) {
      this.sync();
      return;
    }
    if (this.opts.isBusy?.()) {
      const retry = this.opts.retryMs ?? Math.max(50, Math.min(15_000, delay));
      const retryToken = ++this.epoch;
      this.timer = setTimeout(() => {
        void this.fire(retryToken, delay);
      }, retry);
      this.timer.unref?.();
      return;
    }
    this.running = true;
    this.since = null;
    this.epoch++;
    try {
      await this.opts.destroy();
    } catch (error) {
      console.warn('[memory] idle window destroy', (error as Error).message);
    } finally {
      this.running = false;
      if (!this.disposed && this.opts.isHidden()) this.sync();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}
