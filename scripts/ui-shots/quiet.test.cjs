const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const installQuiet = require('./quiet.cjs');

function fixture() {
  const forbidden = () => assert.fail('called the desktop');
  const app = Object.assign(new EventEmitter(), { focus: forbidden, setActivationPolicy: forbidden, dock: { show: forbidden } });
  const windows = [];
  class NativeWindow extends EventEmitter {
    static getAllWindows() { return windows.filter(w => !w.destroyed); }
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        isOffscreen: () => options.webPreferences.offscreen,
        setWindowOpenHandler: handler => { this.open = handler; },
        setAudioMuted: value => { this.muted = value; },
        debugger: {
          isAttached: () => false,
          attach() {},
          sendCommand: async (name, params) => { this.command = [name, params]; }
        },
        focus: forbidden,
        capturePage: () => 'real pixels',
        sendInputEvent: event => { this.input = event; }
      });
      app.emit('web-contents-created', {}, this.webContents);
      for (const key of ['show', 'showInactive', 'moveTop', 'restore', 'focus', 'setVisibleOnAllWorkspaces']) this[key] = forbidden;
      windows.push(this);
      app.emit('browser-window-created', {}, this);
    }
    isVisible() { return !!this.nativeVisible; }
    isFocused() { return !!this.nativeFocused; }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const memory = Object.create({ app, BrowserWindow: NativeWindow, Tray: forbidden, globalShortcut: { register: forbidden } });
  memory.clipboard = { marker: 'memory' };
  const loader = { _load: forbidden };
  const audit = installQuiet(memory, loader);
  return { app, memory, load: loader._load, audit, NativeWindow };
}

test('app and inspector use hidden offscreen windows with independent logical visibility and real renderer input', () => {
  const { memory, load, audit } = fixture();
  assert.equal(load('electron'), memory);
  assert.equal(load('electron/main').clipboard.marker, 'memory');
  const { BrowserWindow } = load('electron');
  const win = new BrowserWindow({ show: true, focusable: true, webPreferences: { offscreen: false, preload: 'fixture' } });
  assert.equal(win.options.show, false);
  assert.equal(win.options.focusable, false);
  assert.equal(win.options.webPreferences.offscreen, true);
  assert.equal(win.options.webPreferences.preload, 'fixture');
  assert.equal(win.isVisible(), true);
  win.webContents.emit('dom-ready');
  win.webContents.focus();
  assert.deepEqual(win.command, ['Emulation.setFocusEmulationEnabled', { enabled: true }]);
  const hidden = new BrowserWindow({ show: false });
  assert.equal(hidden.isVisible(), false);
  hidden.showInactive();
  assert.equal(hidden.isVisible(), true);
  assert.equal(BrowserWindow.getFocusedWindow(), win);
  hidden.show();
  hidden.moveTop();
  hidden.restore();
  hidden.focus();
  hidden.setVisibleOnAllWorkspaces(true);
  assert.equal(win.isFocused(), false);
  assert.equal(hidden.isFocused(), true);
  hidden.hide();
  assert.equal(hidden.isVisible(), false);
  assert.equal(hidden.isFocused(), false);
  win.webContents.sendInputEvent({ type: 'keyDown' });
  assert.equal(win.input.type, 'keyDown');
  assert.equal(win.webContents.capturePage(), 'real pixels');
  assert.deepEqual(audit.verify(), { created: 2, visible: 0, focused: 0 });
});

test('audit detects native visibility and transient focus independently of logical state', () => {
  const { memory, audit } = fixture();
  const win = new memory.BrowserWindow({ show: false });
  win.nativeVisible = true;
  assert.throws(() => audit.verify(), /visible/);
  const second = fixture();
  const transient = new second.memory.BrowserWindow({ show: false });
  transient.nativeFocused = true;
  transient.emit('focus');
  transient.destroy();
  assert.throws(() => second.audit.verify(), /focus/);
});

test('desktop integration is isolated even when the application requests it', async () => {
  const { app, memory, load } = fixture();
  app.focus({ steal: true });
  app.setActivationPolicy('regular');
  app.dock.show();
  new memory.Tray().setToolTip('fixture');
  assert.equal(memory.globalShortcut.register('Command+Space', () => {}), true);
  assert.equal(load('/dist/native/capture-ax.node').registerNativeHotKey(1, 2, 3), true);
  assert.equal(await load('/dist/native/capture-ax.node').requestScreen(), false);
  load('/dist/native/file-services.node').start();
  assert.equal(memory.systemPreferences.isTrustedAccessibilityClient(true), false);
  assert.deepEqual(await memory.desktopCapturer.getSources(), []);
  await assert.rejects(memory.shell.openExternal('https://example.invalid/'), /cannot launch/);
  assert.equal((await memory.dialog.showOpenDialog()).canceled, true);
  const win = new memory.BrowserWindow();
  win.webContents.setWindowOpenHandler(() => ({ action: 'allow' }));
  assert.equal(win.open({}).action, 'deny');
  assert.equal(win.muted, true);
  const session = {
    setPermissionCheckHandler(fn) { this.check = fn; },
    setPermissionRequestHandler(fn) { this.request = fn; }
  };
  app.emit('session-created', session);
  session.setPermissionCheckHandler(() => true);
  session.setPermissionRequestHandler((_wc, _permission, done) => done(true));
  assert.equal(session.check(null, 'clipboard-sanitized-write'), false);
  assert.equal(await new Promise(resolve => session.request(null, 'media', resolve)), false);
});

test('focus emulation errors fail verification', async () => {
  const { memory, audit } = fixture();
  const win = new memory.BrowserWindow();
  win.webContents.debugger.sendCommand = async () => { throw Error('focus emulation failed'); };
  win.webContents.emit('dom-ready');
  await Promise.resolve();
  assert.throws(() => audit.verify(), /focus emulation failed/);
});
