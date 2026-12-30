import { debuglog } from 'node:util';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { BrowserWindow, clipboard, ipcMain, screen, type IpcMainEvent, type Point } from 'electron';
import SelectionHook, { type TextSelectionData } from 'selection-hook';
import { fromMainFrame, sealLocal } from '../ipc';
import { fitToWorkArea } from '../position';

const trace = debuglog('lasso-selection');

// Match the shared .ab-stage padding and .ab-bar height in app.css.
const SIDE = 16, TIP = 36, BAR = 40, HEIGHT = TIP * 2 + BAR;
const EXCLUDED = [
  '1password.exe', 'bitwarden.exe', 'keepass.exe', 'keepassxc.exe', 'lastpass.exe',
  'credentialuibroker.exe', 'logonui.exe', 'consent.exe', 'lasso.exe'
];

type Selection = { text: string; anchor: Point };

function canOfferCopy(data: TextSelectionData) {
  return (data.method === SelectionHook.SelectionMethod.UIA || data.method === SelectionHook.SelectionMethod.ACCESSIBLE)
    && data.programName && !EXCLUDED.includes(data.programName.toLowerCase())
    && data.text.trim() && !/^[\s*●•·⬤]+$/u.test(data.text) && !data.text.includes('\0');
}

export function createWindowsSelection({ report }: { report: (message: string) => void }) {
  let bar: BrowserWindow | null = null;
  let width = 0;
  let hook: SelectionHook | null = null;
  let guard: ChildProcessWithoutNullStreams | null = null;
  let disposed = false;
  let release: Point | null = null;
  let request = 0;
  let pending: Selection | null = null;
  let active: Selection | null = null;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  function dismiss() {
    clearTimeout(timeout);
    pending = active = release = null;
    if (bar?.isVisible()) bar.hide();
  }

  function place() {
    if (!bar || !width || !active) return;
    const { anchor } = active;
    const area = screen.getDisplayNearestPoint(anchor).workArea;
    const above = anchor.y - 20 - BAR >= area.y;
    const bounds = fitToWorkArea({
      x: anchor.x - Math.round(width / 2) - SIDE,
      y: (above ? anchor.y - 20 - BAR : anchor.y + 20) - TIP,
      width: width + SIDE * 2,
      height: HEIGHT
    }, { ...area, y: area.y - TIP, height: area.height + 2 * TIP });
    bar.setBounds(bounds);
    if (bar.isVisible()) return;
    bar.setIgnoreMouseEvents(true, { forward: true });
    trace('show bar');
    bar.showInactive();
    const side = above ? 'above' : 'below';
    bar.webContents.send('bar:enter', { tip: side, menu: side });
  }

  function ensureBar() {
    if (bar) return;
    const win = bar = new BrowserWindow({
      width: 180, height: HEIGHT, show: false, frame: false, transparent: true,
      focusable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
      resizable: false, movable: false,
      webPreferences: {
        preload: join(__dirname, 'action-bar-preload.cjs'),
        sandbox: true, contextIsolation: true, nodeIntegration: false
      }
    });
    sealLocal(win.webContents);
    win.on('closed', () => {
      bar = null;
      width = 0;
      dismiss();
    });
    void win.loadFile(join(__dirname, 'renderer/index.html'), {
      query: { surface: 'action-bar', copyOnly: '1' }
    }).catch(() => {
      if (win.isDestroyed()) return;
      win.destroy();
      report('划词动作条加载失败');
    });
  }

  function resize(event: IpcMainEvent, size: number) {
    if (!fromMainFrame(event, bar) || !Number.isFinite(size) || size <= 0) return;
    width = Math.ceil(size);
    place();
  }

  function hit(event: IpcMainEvent, inside: boolean) {
    if (fromMainFrame(event, bar) && bar?.isVisible()) bar.setIgnoreMouseEvents(!inside, { forward: true });
  }

  ipcMain.on('bar:resize', resize);
  ipcMain.on('bar:hit', hit);
  ipcMain.handle('bar:run', async (event, id: string) => {
    if (!fromMainFrame(event, bar) || !bar?.isVisible() || !active || id !== 'copy') return;
    const { text } = active;
    dismiss();
    try {
      await clipboard.writeText(text);
    } catch {
      report('复制失败，请重新划词后再试');
    }
  });

  function stop() {
    dismiss();
    hook?.cleanup();
    hook = null;
    const process = guard;
    guard = null;
    process?.kill();
  }

  function startGuard() {
    const executable = join(__dirname.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked'), 'SelectionGuard.exe');
    const child = guard = spawn(executable, [], { windowsHide: true });
    const fail = () => {
      if (child !== guard) return;
      stop();
      report('无法检查密码框，划词已暂停');
    };
    child.on('error', fail);
    child.on('exit', fail);
    child.stdin.on('error', fail);
    createInterface({ input: child.stdout }).on('line', line => {
      trace('guard %s', line);
      if (child !== guard || !pending || !line.startsWith(request + ' ')) return;
      clearTimeout(timeout);
      if (line !== request + ' allow' || BrowserWindow.getFocusedWindow()) return dismiss();
      active = pending;
      pending = null;
      ensureBar();
      place();
    });
  }

  function receive(data: TextSelectionData) {
    // The native UIA worker can finish after the next click or key press.
    const point = release;
    trace('selection method %d, matching release %s', data.method, !!point && point.x === data.mousePosEnd.x && point.y === data.mousePosEnd.y);
    if (!guard || !point || point.x !== data.mousePosEnd.x || point.y !== data.mousePosEnd.y) return;
    dismiss();
    if (BrowserWindow.getFocusedWindow() || !canOfferCopy(data)) return;
    pending = { text: data.text, anchor: screen.screenToDipPoint(point) };
    guard.stdin.write(++request + '\n');
    timeout = setTimeout(() => {
      stop();
      report('密码框检查超时，划词已暂停');
    }, 3000);
  }

  function setEnabled(enabled: boolean) {
    if (disposed || enabled === !!hook) return;
    if (!enabled) return stop();
    try {
      startGuard();
      hook = new SelectionHook();
      hook.on('error', () => { dismiss(); report('划词监听出错'); });
      hook.on('mouse-down', point => {
        if (active && bar?.isVisible() && point.button === 0) {
          const { x, y } = screen.screenToDipPoint(point);
          const b = bar.getBounds();
          if (x >= b.x + SIDE && x < b.x + SIDE + width && y >= b.y + TIP && y < b.y + TIP + BAR) return;
        }
        dismiss();
      });
      hook.on('mouse-up', point => {
        trace('mouse up %d', point.button);
        if (point.button === 0 && !active) release = { x: point.x, y: point.y };
      });
      hook.on('mouse-wheel', dismiss);
      hook.on('key-down', dismiss);
      hook.on('text-selection', receive);
      if (!hook.start({
        enableClipboard: false, enableMouseMoveEvent: false, selectionPassiveMode: false, debug: false,
        globalFilterMode: SelectionHook.FilterMode.EXCLUDE_LIST, globalFilterList: EXCLUDED
      })) throw Error('selection-hook');
    } catch {
      stop();
      report('划词监听未能启动');
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    bar?.destroy();
    ipcMain.removeListener('bar:resize', resize);
    ipcMain.removeListener('bar:hit', hit);
    ipcMain.removeHandler('bar:run');
  }

  return { setEnabled, dismiss, isEnabled: () => !!hook, dispose };
}
