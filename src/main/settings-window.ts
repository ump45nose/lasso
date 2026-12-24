import { app, BrowserWindow, screen } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import type { SettingsSection, ShellState } from '../shared/contracts';
import { IdleWindowTimer } from './idle-sleep';
import { closeOnCommandW, fromMainFrame, sealLocal } from './ipc';
import { fitToWorkArea } from './position';
import { setWindowPresence } from './window-presence';

const SETTINGS_W = 760, SETTINGS_H = 560;
const DEFAULT_SETTINGS_IDLE_MS = Number(process.env.LASSO_SUITE_IDLE_MS) > 0 ? Number(process.env.LASSO_SUITE_IDLE_MS) : 90_000;

/** Standalone 760×560 settings window that never auto-hides on blur, and destroys itself after hidden idle. */
export class SettingsWindow {
  private win: BrowserWindow | null = null;
  private ready: Promise<void> | null = null;
  private opening = false;
  private quitting = false;
  private section: SettingsSection = 'general';
  private readonly idle: IdleWindowTimer;

  constructor(
    private snapshot: () => ShellState,
    private readonly opts: { idleMs?: number; isBusy?: () => boolean } = {}
  ) {
    app.on('before-quit', () => { this.quitting = true; });
    this.idle = new IdleWindowTimer({
      delayMs: () => this.opts.idleMs ?? DEFAULT_SETTINGS_IDLE_MS,
      isHidden: () => Boolean(this.win && !this.win.isDestroyed() && !this.win.isVisible() && !this.win.isMinimized()),
      isBusy: () => Boolean(this.opening || this.opts.isBusy?.()),
      destroy: () => {
        const win = this.win;
        if (!win || win.isVisible() || win.isMinimized() || this.opening) return;
        this.win = null;
        this.ready = null;
        if (!win.isDestroyed()) win.destroy();
      }
    });
  }

  get window(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  get activeSection(): SettingsSection {
    return this.section;
  }

  owns(event: IpcMainInvokeEvent): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && fromMainFrame(event, this.win));
  }

  publish(force = false) {
    if (this.win && !this.win.isDestroyed() && (force || this.win.isVisible())) {
      this.win.webContents.send('shell:changed', { ...this.snapshot(), settingsSection: this.section });
    }
  }

  async open(section?: SettingsSection) {
    if (section) this.section = section;
    this.opening = true;
    this.idle.cancel();
    try {
      if (!this.win || this.win.isDestroyed()) {
        const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
        const width = Math.min(SETTINGS_W, area.width);
        const height = Math.min(SETTINGS_H, area.height);
        const win = new BrowserWindow({
          x: Math.round(area.x + (area.width - width) / 2),
          y: Math.round(area.y + (area.height - height) / 2),
          width,
          height,
          minWidth: 680,
          minHeight: 480,
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 14, y: 15 },
          show: false,
          backgroundColor: '#FAF9F5',
          title: 'Lasso 设置',
          fullscreenable: false,
          icon: join(app.getAppPath(), 'assets/lasso-icon.png'),
          webPreferences: {
            preload: join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
          }
        });
        this.win = win;
        sealLocal(win.webContents);
        closeOnCommandW(win);
        win.on('show', () => this.idle.sync());
        win.on('hide', () => this.idle.sync());
        win.on('close', event => {
          if (!this.quitting) {
            event.preventDefault();
            win.hide();
            setWindowPresence(win, false);
            this.idle.sync();
          }
        });
        win.on('closed', () => {
          if (this.win === win) {
            this.win = null;
            this.ready = null;
            this.idle.cancel();
          }
        });
        this.ready = win.loadFile(join(__dirname, 'renderer/index.html'), { query: { surface: 'settings' } }).catch(error => {
          if (!win.isDestroyed()) win.destroy();
          throw error;
        });
      }
      await this.ready;
      const win = this.win;
      if (!win || win.isDestroyed()) return;
      setWindowPresence(win, true, true);
      win.setBounds(fitToWorkArea(win.getBounds(), screen.getDisplayMatching(win.getBounds()).workArea));
      this.publish(true);
      if (win.isMinimized()) win.restore();
      win.show();
      app.focus({ steal: true });
      win.focus();
    } finally {
      this.opening = false;
      this.idle.sync();
    }
  }

  dispose() {
    this.quitting = true;
    this.idle.dispose();
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
    this.ready = null;
  }
}
