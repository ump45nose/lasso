import { globalShortcut, ipcMain } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import {
  canonicalShortcut,
  globalActionIds,
  globalActionLabels,
  isNativeGestureAction,
  isValidShortcut,
  parseMacHotKey,
  type GlobalActionId,
  type NativeGestureActionId
} from '../shared/shortcuts';
import { captureModes, type CaptureMode } from '../shared/capture';
import type { Settings, ShellState } from '../shared/contracts';
import { ignoresApplication } from './selection';
import { nativeAx } from './native-ax';

export interface ActionShortcutDeps {
  state: () => Pick<ShellState, 'settings' | 'shortcutError'>;
  persistSettings: (next: Settings) => void;
  run: (action: GlobalActionId) => Promise<void>;
  notice: (message: string) => void;
  changed: () => void;
  assertLocal: (event: IpcMainInvokeEvent) => void;
}

interface NativeRegistration {
  action: NativeGestureActionId;
  shortcut: string;
  keyCode: number;
  carbonModifiers: number;
  primaryId: number;
  aliasId?: number;
  cgFlags: number;
}

interface ElectronRegistration {
  shortcut: string;
  accelerator: string;
}

function toElectronAccelerator(shortcut: string): string {
  return shortcut
    .split('+')
    .map(part => {
      const lower = part.toLowerCase();
      if (lower === 'equal') return '=';
      if (lower === 'minus') return '-';
      return part;
    })
    .join('+');
}

export class ActionShortcuts {
  private registeredElectron = new Map<GlobalActionId, ElectronRegistration>();
  private registeredNative = new Map<NativeGestureActionId, NativeRegistration>();
  private nativeById = new Map<number, NativeRegistration>();
  private nextNativeId = 1;
  private nativeWatchStarted = false;

  constructor(private deps: ActionShortcutDeps) {
    ipcMain.handle('shell:action-shortcut', (event, action: GlobalActionId, shortcut: string) => {
      deps.assertLocal(event);
      return this.save(action, shortcut);
    });
  }

  private ensureNativeWatch() {
    if (this.nativeWatchStarted) return;
    nativeAx().startNativeHotKeyWatch(event => {
      this.handleNativeHotKey(event);
    });
    this.nativeWatchStarted = true;
  }

  private handleNativeHotKey(event: { id: number; kind: 'pressed' | 'released' }) {
    const entry = this.nativeById.get(event.id);
    if (!entry) return;
    const ax = nativeAx();
    if (event.kind === 'released') {
      if (entry.action === 'pinch-zoom-in' || entry.action === 'pinch-zoom-out') {
        ax.pinchZoomReleased(event.id);
      }
      return;
    }
    if (ignoresApplication(this.deps.state().settings.ignoredApps, ax.frontmostApp().bundleId, 'shortcuts')) return;
    let ok = true;
    if (entry.action === 'pinch-zoom-in') {
      ok = ax.pinchZoomPressed(1, event.id, entry.cgFlags);
    } else if (entry.action === 'pinch-zoom-out') {
      ok = ax.pinchZoomPressed(-1, event.id, entry.cgFlags);
    } else {
      ok = ax.smartZoom();
    }
    if (!ok) {
      this.deps.notice('需要「辅助功能」权限才能模拟触控板缩放。');
    }
  }

  private currentShortcut(action: GlobalActionId): string | undefined {
    if (isNativeGestureAction(action)) return this.registeredNative.get(action)?.shortcut;
    return this.registeredElectron.get(action)?.shortcut;
  }

  private registerNative(action: NativeGestureActionId, shortcut: string): { reg?: NativeRegistration; error: string | null } {
    const parsed = parseMacHotKey(shortcut);
    if (!parsed) return { error: '该快捷键暂不受 macOS 原生热键支持，请换一组快捷键。' };
    this.ensureNativeWatch();
    const ax = nativeAx();
    const primaryId = this.nextNativeId++;
    if (!ax.registerNativeHotKey(primaryId, parsed.keyCode, parsed.carbonModifiers)) {
      return { error: `${shortcut} 已被占用，请换一组快捷键。` };
    }
    const reg: NativeRegistration = {
      action,
      shortcut,
      keyCode: parsed.keyCode,
      carbonModifiers: parsed.carbonModifiers,
      primaryId,
      cgFlags: parsed.cgFlags
    };
    if (parsed.keypadAliasKeyCode !== undefined) {
      const aliasId = this.nextNativeId++;
      if (ax.registerNativeHotKey(aliasId, parsed.keypadAliasKeyCode, parsed.carbonModifiers)) {
        reg.aliasId = aliasId;
      }
    }
    return { reg, error: null };
  }

  private attachNative(reg: NativeRegistration) {
    this.registeredNative.set(reg.action, reg);
    this.nativeById.set(reg.primaryId, reg);
    if (reg.aliasId !== undefined) this.nativeById.set(reg.aliasId, reg);
  }

  private detachNative(reg: NativeRegistration) {
    const ax = nativeAx();
    ax.unregisterNativeHotKey(reg.primaryId);
    this.nativeById.delete(reg.primaryId);
    if (reg.aliasId !== undefined) {
      ax.unregisterNativeHotKey(reg.aliasId);
      this.nativeById.delete(reg.aliasId);
    }
    if (this.registeredNative.get(reg.action) === reg) {
      this.registeredNative.delete(reg.action);
    }
  }

  private registerElectron(action: GlobalActionId, shortcut: string): { reg?: ElectronRegistration; error: string | null } {
    const accelerator = toElectronAccelerator(shortcut);
    try {
      const ok = globalShortcut.register(accelerator, () => {
        void (async () => {
          if (ignoresApplication(this.deps.state().settings.ignoredApps, nativeAx().frontmostApp().bundleId, 'shortcuts')) return;
          await this.deps.run(action);
        })().catch(error => {
          this.deps.notice((error as Error).message);
        });
      });
      return ok ? { reg: { shortcut, accelerator }, error: null } : { error: `${shortcut} 已被占用，请换一组快捷键。` };
    } catch {
      return { error: '快捷键格式无效。' };
    }
  }

  private unregisterAll() {
    for (const reg of this.registeredElectron.values()) globalShortcut.unregister(reg.accelerator);
    this.registeredElectron.clear();
    for (const reg of [...this.registeredNative.values()]) this.detachNative(reg);
    this.registeredNative.clear();
    this.nativeById.clear();
  }

  configure(settings: Settings): string[] {
    const state = this.deps.state();
    this.unregisterAll();
    state.shortcutError = null;
    const conflicts: string[] = [], keys = new Set<string>();
    for (const action of globalActionIds) {
      const shortcut = settings.actionShortcuts[action] || '', key = canonicalShortcut(shortcut);
      let error: string | null = null;
      if (!isValidShortcut(shortcut)) {
        error = '快捷键格式无效';
      } else if (key === 'alt+space') {
        error = 'Option+Space 已留给 Raycast';
      } else if (key && keys.has(key)) {
        error = '快捷键与其他动作重复';
      } else if (shortcut) {
        if (isNativeGestureAction(action)) {
          const res = this.registerNative(action, shortcut);
          error = res.error;
          if (!error && res.reg) this.attachNative(res.reg);
        } else {
          const res = this.registerElectron(action, shortcut);
          error = res.error;
          if (!error && res.reg) this.registeredElectron.set(action, res.reg);
        }
      }
      if (key) keys.add(key);
      if (error) {
        conflicts.push(`${globalActionLabels[action]}：${error}`);
        if (action === 'open-launcher') state.shortcutError = error;
      }
    }
    return conflicts;
  }

  save(action: GlobalActionId, shortcut: string) {
    const state = this.deps.state();
    if (!globalActionIds.includes(action)) return { error: '未知的全局动作' };
    if (!isValidShortcut(shortcut)) return { error: '支持 F1–F24 单键，其他按键请搭配修饰键；留空则取消绑定。' };
    const key = canonicalShortcut(shortcut);
    if (key === 'alt+space') return { error: 'Option+Space 已留给 Raycast，请选择其他快捷键。' };
    const conflict = globalActionIds.find(id => id !== action && key && canonicalShortcut(state.settings.actionShortcuts[id] || '') === key);
    if (conflict) return { error: `已用于「${globalActionLabels[conflict]}」。` };

    const current = this.currentShortcut(action);
    const prevNative = isNativeGestureAction(action) ? this.registeredNative.get(action) : undefined;
    const prevElectron = !isNativeGestureAction(action) ? this.registeredElectron.get(action) : undefined;

    const parsedNextNative = isNativeGestureAction(action) && shortcut ? parseMacHotKey(shortcut) : null;
    if (isNativeGestureAction(action) && shortcut && !parsedNextNative) {
      return { error: '该快捷键暂不受 macOS 原生热键支持，请换一组快捷键。' };
    }
    const sameNativeBinding = Boolean(
      prevNative &&
      parsedNextNative &&
      prevNative.keyCode === parsedNextNative.keyCode &&
      prevNative.carbonModifiers === parsedNextNative.carbonModifiers
    );
    const changed = isNativeGestureAction(action)
      ? Boolean(shortcut ? !sameNativeBinding : prevNative)
      : !current || canonicalShortcut(current) !== key;

    if (isNativeGestureAction(action) && parsedNextNative) {
      const nativeKeyConflict = [...this.registeredNative.values()].find(
        reg => reg.action !== action && reg.keyCode === parsedNextNative.keyCode && reg.carbonModifiers === parsedNextNative.carbonModifiers
      );
      if (nativeKeyConflict) {
        return { error: `已用于「${globalActionLabels[nativeKeyConflict.action]}」。` };
      }
    }

    let nextNative: NativeRegistration | undefined;
    let nextElectron: ElectronRegistration | undefined;

    if (changed && shortcut) {
      if (isNativeGestureAction(action)) {
        const res = this.registerNative(action, shortcut);
        if (res.error || !res.reg) return { error: res.error || '注册失败' };
        nextNative = res.reg;
      } else {
        const res = this.registerElectron(action, shortcut);
        if (res.error || !res.reg) return { error: res.error || '注册失败' };
        nextElectron = res.reg;
      }
    }

    const next: Settings = {
      ...state.settings,
      actionShortcuts: { ...state.settings.actionShortcuts, [action]: shortcut },
      shortcut: action === 'open-launcher' ? shortcut : state.settings.shortcut,
      captureShortcuts: captureModes.includes(action as CaptureMode)
        ? { ...state.settings.captureShortcuts, [action]: shortcut }
        : state.settings.captureShortcuts
    };

    try {
      this.deps.persistSettings(next);
    } catch (error) {
      if (nextNative) this.detachNative(nextNative);
      if (nextElectron) globalShortcut.unregister(nextElectron.accelerator);
      return { error: (error as Error).message };
    }

    if (changed) {
      if (prevNative) this.detachNative(prevNative);
      if (prevElectron) {
        globalShortcut.unregister(prevElectron.accelerator);
        this.registeredElectron.delete(action);
      }
      if (nextNative) this.attachNative(nextNative);
      if (nextElectron) this.registeredElectron.set(action, nextElectron);
    } else if (sameNativeBinding && prevNative) {
      prevNative.shortcut = shortcut;
    }

    if (action === 'open-launcher') state.shortcutError = null;
    this.deps.changed();
    return { error: null };
  }

  dispose() {
    this.unregisterAll();
    if (this.nativeWatchStarted) {
      nativeAx().stopNativeHotKeyWatch();
      this.nativeWatchStarted = false;
    }
  }
}
