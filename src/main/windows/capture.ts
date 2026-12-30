import { app, BrowserWindow, desktopCapturer, dialog, screen, type Display, type NativeImage } from 'electron';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptureFrame, CaptureRect, ScreenshotState } from '../../shared/capture';
import { regionPoints, validPixelRegion } from '../../shared/region-geometry';
import { assertPng, copyPng } from '../capture/output';

// Bounds are desktop DIPs, possibly negative. Pointer coordinates and crops are
// local to one monitor. Never scale a virtual-desktop origin by the monitor DPI.
function screenPixels(image: NativeImage) {
  const size = image.getSize();
  const data = image.toBitmap();
  if (data.length !== size.width * size.height * 4) throw Error('屏幕像素不完整');
  // NativeImage on Windows stores BGRA. The opaque desktop has no alpha channel.
  for (let i = 0; i < data.length; i += 4) {
    const blue = data[i];
    data[i] = data[i + 2];
    data[i + 2] = blue;
    data[i + 3] = 255;
  }
  return { ...size, data };
}

export function createWindowsCapture({ report }: { report: (message: string) => void }) {
  let disposed = false;
  let cancel: (() => void) | undefined;

  async function start() {
    if (disposed || cancel) return;
    const id = randomUUID();
    const windows = new Map<number, BrowserWindow>();
    const ready = new Set<number>();
    let active: BrowserWindow | undefined;
    let exporting = false;

    function finish(message?: string) {
      if (cancel !== finish) return;
      cancel = undefined;
      clearTimeout(timeout);
      screen.off('display-added', displayChanged);
      screen.off('display-removed', displayChanged);
      screen.off('display-metrics-changed', metricsChanged);
      for (const win of windows.values()) if (!win.isDestroyed()) win.destroy();
      windows.clear();
      if (message) report(message);
    }
    const displayChanged = () => finish('显示器已变化，请重新截图');
    const metricsChanged = (_event: Electron.Event, _display: Display, metrics: string[]) => {
      if (metrics.some(m => ['bounds', 'rotation', 'scaleFactor'].includes(m))) displayChanged();
    };
    cancel = finish;
    const timeout = setTimeout(() => finish('屏幕截图加载超时，请重试'), 15000);
    screen.on('display-added', displayChanged);
    screen.on('display-removed', displayChanged);
    screen.on('display-metrics-changed', metricsChanged);

    try {
      const displays = screen.getAllDisplays();
      if (!displays.length) throw Error('未找到显示器');
      // One snapshot before showing any overlay. The returned thumbnail size,
      // not the requested size, determines the mapping on each monitor.
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: Math.max(...displays.map(d => Math.round(d.bounds.width * d.scaleFactor))),
          height: Math.max(...displays.map(d => Math.round(d.bounds.height * d.scaleFactor)))
        }
      });
      if (cancel !== finish) return;
      await Promise.all(displays.map(async display => {
        const source = sources.find(s => s.display_id === String(display.id))
          ?? (displays.length === 1 && sources.length === 1 && !sources[0].display_id ? sources[0] : undefined);
        if (!source || source.thumbnail.isEmpty()) throw Error('无法读取显示器画面');
        const image = source.thumbnail;
        const size = image.getSize();
        const { bounds } = display;
        const initial: ScreenshotState = {
          id, editId: randomUUID(), windowsRect: true, mode: 'rect', origin: 'screen', presentation: 'inline',
          phase: 'selecting', candidates: [], selection: null, backdropFrame: source.id,
          width: bounds.width, height: bounds.height, pixelWidth: size.width, pixelHeight: size.height,
          mouseActions: { doubleClick: 'copy', rightClick: 'cancel', middleClick: 'none' },
          editorShortcuts: { save: 'Control+S', 'quick-save': '', pin: '', 'text-select': '', picker: '' }
        };
        let state = initial;
        const win = new BrowserWindow({
          ...bounds, show: false, frame: false, hasShadow: false, roundedCorners: false,
          skipTaskbar: true, resizable: false, movable: false, minimizable: false, maximizable: false,
          enableLargerThanScreen: true,
          webPreferences: {
            preload: join(__dirname, 'capture-preload.cjs'), contextIsolation: true,
            nodeIntegration: false, sandbox: true, backgroundThrottling: false
          }
        });
        windows.set(display.id, win);
        win.setAlwaysOnTop(true, 'screen-saver');
        win.setBounds(bounds);
        win.once('closed', () => finish());
        win.webContents.once('render-process-gone', () => finish('截图窗口异常退出'));
        win.webContents.on('will-navigate', event => event.preventDefault());
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

        // Window-scoped handlers keep monitor pixels and exports private to the
        // matching overlay and disappear when that window is destroyed.
        const ipc = win.webContents.ipc;
        ipc.handle('screenshot:state', () => state);
        ipc.handle('screenshot:pixels', (_event, request) => {
          if (request?.sessionId !== id || request.frameId !== source.id) throw Error('截图已失效');
          return screenPixels(image);
        });
        ipc.on('screenshot:load-error', (_event, editId) => {
          if (editId === state.editId) finish('截图编辑器加载失败');
        });
        ipc.on('screenshot:ready', (_event, session, editId) => {
          if (session !== id || editId !== state.editId || ready.has(display.id)) return;
          ready.add(display.id);
          if (ready.size !== displays.length) return;
          clearTimeout(timeout);
          const target = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
          for (const overlay of windows.values()) overlay.showInactive();
          windows.get(target.id)?.show();
        });
        ipc.on('screenshot:select-region', (_event, editId, crop: CaptureRect) => {
          if (active || state.editId !== editId || !validPixelRegion(crop, size)) return;
          active = win;
          for (const other of windows.values()) if (other !== win) other.hide();
          const selection = regionPoints(crop, bounds, size);
          state = {
            ...initial, editId: randomUUID(), phase: 'result', selection, placement: selection,
            imageFrame: source.id, imageCrop: crop
          };
          win.webContents.send('screenshot:changed', state);
          win.focus();
        });
        ipc.handle('screenshot:action', (_event, action) => {
          if (exporting || (active && active !== win)) return { error: '截图正在处理' };
          if (action === 'cancel') finish();
          else if (action === 'reselect' && active === win) {
            active = undefined;
            state = { ...initial, editId: randomUUID() };
            win.webContents.send('screenshot:changed', state);
            for (const other of windows.values()) if (other !== win) other.showInactive();
          } else return { error: '不支持的截图操作' };
          return { error: null };
        });
        ipc.handle('screenshot:export', async (_event, frame: CaptureFrame, action, format) => {
          if (active !== win || exporting || frame?.id !== state.editId || !state.imageCrop ||
              !validPixelRegion(frame.crop, state.imageCrop)) return { error: '截图已失效' };
          if (format !== 'png' || (action !== 'copy' && action !== 'save')) return { error: '不支持的导出操作' };
          exporting = true;
          try {
            const { width, height } = frame.outputSize ?? frame.crop;
            const { width: w, height: h } = frame.crop;
            if (!(width === w && height === h || width === h && height === w)) throw Error('截图尺寸无效');
            const bytes = assertPng(frame.png, width, height);
            if (action === 'copy') await copyPng(bytes);
            else {
              const result = await dialog.showSaveDialog(win, {
                title: '保存图片', defaultPath: join(app.getPath('pictures'), `Lasso-${Date.now()}.png`),
                filters: [{ name: 'PNG 图片', extensions: ['png'] }]
              });
              if (result.canceled || !result.filePath || cancel !== finish) return { error: null };
              await writeFile(result.filePath, bytes);
            }
            finish();
            return { error: null };
          } catch (error) {
            return { error: (error as Error).message };
          } finally {
            exporting = false;
          }
        });
        await win.loadFile(join(__dirname, 'renderer/index.html'), { query: { surface: 'screenshot' } });
      }));
    } catch (error) {
      finish('截图失败：' + (error as Error).message);
    }
  }

  return { start, dispose() { disposed = true; cancel?.(); } };
}
