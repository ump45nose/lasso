// Loaded only by the isolated ui:shots bootstrap, before the packaged main process.
const { EventEmitter } = require('node:events');
const noop = () => {};
function replace(target, overrides) {
  for (const [name, value] of Object.entries(overrides)) Object.defineProperty(target, name, { value, configurable: true });
}

module.exports = function installQuiet(memoryElectron, Module) {
  const { app, BrowserWindow: NativeWindow } = memoryElectron;
  const checks = new WeakMap();
  const audit = { created: 0, visible: 0, focused: 0 };
  const simulated = {};
  let focused = null, focusError;

  // Keep native getters even after replacing isVisible/isFocused for application code.
  // Observe transient exposure too, including windows destroyed before the final check.
  app.on('browser-window-created', (_event, win) => {
    const contents = win.webContents;
    if (!contents.isOffscreen()) throw Error('UI shots created an onscreen BrowserWindow');
    audit.created++;
    const nativeVisible = win.isVisible.bind(win);
    const nativeFocused = win.isFocused.bind(win);
    const inspect = () => {
      if (nativeVisible()) audit.visible++;
      if (nativeFocused()) audit.focused++;
    };
    checks.set(win, inspect);
    inspect();
    win.on('show', event => { if (event !== simulated) audit.visible++; });
    win.on('focus', event => { if (event !== simulated) audit.focused++; });
    win.once('closed', () => { if (focused === win) focused = null; });

    // Emulate document focus only. Input and capturePage still go to the real renderer.
    let ready = false, visible = false;
    const emulateFocus = enabled => {
      if (!ready) return;
      if (!contents.debugger.isAttached()) contents.debugger.attach();
      void contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled }).catch(error => { focusError ??= error; });
    };
    contents.on('dom-ready', () => { ready = true; if (focused === win) emulateFocus(true); });
    const focus = () => {
      if (!visible || focused === win) return;
      focused?.blur();
      focused = win;
      emulateFocus(true);
      win.emit('focus', simulated);
    };
    const blur = () => {
      if (focused !== win) return;
      focused = null;
      emulateFocus(false);
      win.emit('blur', simulated);
    };
    const showInactive = () => {
      if (visible) return;
      visible = true;
      win.emit('show', simulated);
    };
    replace(contents, { focus });
    replace(win, {
      isVisible: () => visible, isFocused: () => focused === win,
      show() { showInactive(); focus(); },
      hide() { if (visible) { visible = false; blur(); win.emit('hide', simulated); } },
      showInactive, focus, blur, restore: noop, moveTop: noop,
      setFocusable: noop, setAlwaysOnTop: noop, setVisibleOnAllWorkspaces: noop
    });
  });

  class BrowserWindow extends NativeWindow {
    constructor(options = {}) {
      super({
        ...options, show: false, focusable: false, alwaysOnTop: false, fullscreen: false, skipTaskbar: true,
        paintWhenInitiallyHidden: true, enableLargerThanScreen: true,
        webPreferences: { ...options.webPreferences, offscreen: true, backgroundThrottling: false, disableDialogs: true }
      });
      if (!checks.has(this)) throw Error('UI shots missed BrowserWindow creation');
      if (options.show !== false) this.show();
    }
    static getFocusedWindow() { return focused; }
  }

  replace(app, { focus: noop, show: noop, hide: noop, setActivationPolicy: noop });
  if (app.dock) replace(app.dock, { setIcon: noop, show: noop, hide: noop, bounce: noop });
  app.on('web-contents-created', (_event, contents) => {
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    replace(contents, { setWindowOpenHandler: noop, focus: noop });
  });
  app.on('session-created', session => {
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    replace(session, { setPermissionCheckHandler: noop, setPermissionRequestHandler: noop });
  });

  const shortcuts = new Set();
  replace(memoryElectron, {
    BrowserWindow,
    Tray: class extends EventEmitter { setContextMenu() {} setToolTip() {} destroy() {} },
    Menu: { buildFromTemplate: template => template, setApplicationMenu: noop },
    globalShortcut: {
      register(key) { if (shortcuts.has(key)) return false; shortcuts.add(key); return true; },
      unregister: key => shortcuts.delete(key), unregisterAll: () => shortcuts.clear()
    },
    dialog: {
      showErrorBox: (title, message) => console.error(title, message),
      showMessageBox: async (...args) => ({ response: args.at(-1).cancelId ?? -1 }),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true })
    },
    shell: { openExternal: async () => { throw Error('UI shots cannot launch external URLs'); }, openPath: async () => 'Disabled during UI shots', showItemInFolder: noop },
    desktopCapturer: { getSources: async () => [] },
    systemPreferences: {
      isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => 'denied',
      getAnimationSettings: () => ({ prefersReducedMotion: false }),
      subscribeLocalNotification: () => 0, unsubscribeLocalNotification: noop
    }
  });

  // These modules bypass Electron, even in an isolated profile. Never load their native hooks.
  const native = {
    'capture-ax.node': {
      startNativeHotKeyWatch: noop, stopNativeHotKeyWatch: noop,
      registerNativeHotKey: () => true, unregisterNativeHotKey: noop,
      requestScreen: async () => false
    },
    'file-services.node': { start: noop, stop: noop },
    'capture-native.node': { warmup: noop, hide: noop, invalidate: noop, snapshot: () => ({ visible: 0, focused: 0 }) }
  };
  const originalLoad = Module._load;
  Module._load = function(request, ...args) {
    if (request === 'electron' || request === 'electron/main') return memoryElectron;
    if (request === 'selection-hook') return class { constructor() { throw Error('UI shots cannot monitor input'); } };
    if (request.endsWith('.node')) {
      const fixture = native[request.split('/').at(-1)];
      if (fixture) return fixture;
    }
    return originalLoad.call(this, request, ...args);
  };

  return {
    verify() {
      if (focusError) throw focusError;
      for (const win of NativeWindow.getAllWindows()) {
        if (!checks.has(win)) throw Error('UI shots found an untracked BrowserWindow');
        checks.get(win)();
      }
      if (!audit.created || audit.visible || audit.focused) throw Error('UI shots desktop audit failed: ' + JSON.stringify(audit));
      return { ...audit };
    }
  };
};
