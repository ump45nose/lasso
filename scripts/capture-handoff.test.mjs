import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { build, transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
const { code } = transformSync(readFileSync('src/main/capture/index.ts', 'utf8'), { loader: 'ts', format: 'cjs' });
const bounds = { x: 0, y: 0, width: 1000, height: 800 };
const frame = { ...bounds, id: 'frame' };
const display = { id: 1, bounds, workArea: bounds };
const noop = () => {};

// Run the real manager and IPC handlers, recording window operations without taking over the screen.
function fixture(covered = true, fsOverrides = {}) {
  const calls = [], handlers = {};
  let visible = false, rect = {}, loaded, published = 0;
  const loading = new Promise(resolve => { loaded = resolve; });
  const webContents = {
    send: (ch, payload) => { if (ch === 'screenshot:changed' && payload) published++; },
    isLoadingMainFrame: () => false,
    setBackgroundThrottling: value => calls.push('throttle ' + value),
    capturePage: async () => { calls.push('capture'); return { isEmpty: () => false }; }
  };
  const win = new Proxy({
    webContents, loadFile: () => loading, isDestroyed: () => false, isVisible: () => visible,
    getBounds: () => rect, setBounds: value => { rect = value; },
    setOpacity: value => calls.push('opacity ' + value),
    showInactive() { visible = true; calls.push('inactive'); },
    hide() { visible = false; calls.push('hide'); },
    show() { visible = true; calls.push('show'); }
  }, { get: (target, key) => key === 'then' ? undefined : target[key] ?? noop });
  const native = {
    snapshot: () => ({ visible: covered }), setInlinePresentation: noop, release: noop,
    createFrame: () => frame,
    show: () => calls.push('picker.show'), hide: () => calls.push('picker.hide'), update: () => calls.push('error')
  };
  const deps = {
    BrowserWindow: function () { return win; },
    app: { getPath: () => '.', on: noop, focus: noop, isHidden: () => false },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 1000, height: 800 }), toBitmap: () => Buffer.alloc(1000 * 800 * 4) }) },
    ipcMain: { handle: noop, on: (key, handler) => { handlers[key] = handler; } },
    screen: { on: noop, getAllDisplays: () => [display] }, powerMonitor: { on: noop },
    systemPreferences: { getMediaAccessStatus: noop, subscribeLocalNotification: noop },
    fromMainFrame: () => true, loadNativeCapture: () => native, nativeAx: noop,
    closeOnCommandW: noop, sealLocal: noop, setWindowPresence: noop, handleEditorServices: noop, editorSettings: noop,
    bindDisplay: d => d, sameCaptureDisplay: () => true, clip: r => r, regionPixels: r => r,
    IdleSleep: class { active() {} dispose() {} }, IdleWindowTimer: class { sync() {} cancel() {} dispose() {} }, OCRService: class { reset() {} },
    RecordingCapture: class { nativeEvent() {} }, CandidateDetection: class { stop() {} release() {} begin() { return {}; } },
    ScrollSession: class { metadata = { segments: 1, width: 100, height: 100 }; start() {} pause() {} resume() {} },
    RegionStore: class {}, CaptureHistoryStore: class {}, PinManager: class {}, CaptureEfficiencyControl: class {}
  };
  const mod = {};
  const load = name => name === 'node:fs' ? { rmSync: noop } : name === 'node:fs/promises' ? { ...require('node:fs/promises'), ...fsOverrides } : name.startsWith('node:') ? require(name) : deps;
  new Function('module', 'require', '__dirname', code)(mod, load, '.');
  const settings = { actions: { rect: { show: true } } };
  const manager = new mod.exports.CaptureManager(noop, noop, noop, noop, noop, () => settings, noop, () => ({}));
  Object.assign(manager, { bounds, preferences: settings, screenFrame: frame, captureDisplay: display, displayId: 1 });
  const state = { id: 's', editId: 'e', mode: 'rect', phase: 'selecting', presentation: 'inline', ...bounds };
  const prepare = async () => {
    manager.state = state;
    loaded();
    await manager.prepareWindow();
    calls.length = 0;
  };
  const result = () => {
    manager.win = win;
    Object.assign(state, { phase: 'result', editableRegion: {} });
    manager.configureResult();
  };
  return { manager, win, calls, loaded, prepare, result, state,
    published: () => published,
    ready: () => handlers['screenshot:ready']({}, 's', 'e'),
    fail: () => handlers['screenshot:load-error']({}, 'e') };
}

test('warmup stays unthrottled through load and an active capture wakes it synchronously', async () => {
  const { manager, calls, loaded, state } = fixture();
  const pending = manager.prepareWindow();
  assert.deepEqual(calls, []);
  loaded();
  await pending;
  assert.deepEqual(calls, ['throttle true']);
  manager.state = state;
  manager.prepareWindow();
  assert.equal(calls.at(-1), 'throttle false');
});

test('preload maps under the picker and result reuses the same visible window', async () => {
  const { manager, state, calls, prepare, result, ready, win } = fixture();
  await prepare();
  manager.preloadBackdrop(state, frame);
  await setImmediate();
  assert.deepEqual(win.getBounds(), bounds);
  assert.equal(win.isVisible(), true);
  result();
  await ready();
  assert.deepEqual(calls.filter(c => !c.startsWith('throttle') && !c.startsWith('opacity')),
    ['inactive', 'capture', 'show', 'picker.hide']);
});

for (const change of ['display', 'mode']) {
  test('late backdrop preload cannot remap after changing ' + change, async () => {
    const { manager, state, prepare, win } = fixture();
    await prepare();
    manager.preloadBackdrop(state, frame);
    if (change === 'display') manager.applyDisplaySwitch(state, {
      display: { ...display, id: 2, bounds: { ...bounds, x: 1000 } }, frame: { ...frame, id: 'other' }
    });
    else manager.nativeEvent({ session: 's', type: 'mode', mode: 'window' });
    await setImmediate();
    assert.equal(win.isVisible(), false);
    if (change === 'display') {
      manager.preloadBackdrop(state, manager.screenFrame);
      await setImmediate();
      assert.equal(win.isVisible(), true);
      assert.equal(win.getBounds().x, 1000);
    }
  });
}

test('a late first frame cannot replace a reopened picker', async () => {
  const { manager, prepare, result, ready, calls } = fixture();
  await prepare();
  result();
  const pending = ready();
  manager.clearRegion();
  await pending;
  assert.equal(calls.at(-1), 'picker.show');
});

for (const action of ['release', 'display', 'scroll', 'window mode', 'standalone', 'clear', 'load error', 'retry', 'native retry']) {
  test('hide and restore opacity before ' + action, async () => {
    const { manager, state, calls, prepare, win, result, fail } = fixture();
    await prepare();
    if (['clear', 'standalone', 'retry', 'load error'].includes(action)) result();
    win.showInactive();
    win.setOpacity(0);
    calls.length = 0;
    switch (action) {
      case 'release': manager.cancel(); break;
      case 'display': manager.applyDisplaySwitch(state, { display, frame }); break;
      case 'scroll': await manager.startScroll({ x: 0, y: 0, width: 100, height: 100 }); break;
      case 'window mode': manager.nativeEvent({ session: 's', type: 'mode', mode: 'window' }); break;
      case 'standalone': state.presentation = 'window'; manager.configureResult(); break;
      case 'clear': manager.clearRegion(); break;
      case 'load error': fail(); break;
      case 'native retry':
        manager.handoff = async () => calls.push('retry');
        manager.nativeEvent({ session: 's', type: 'retry' });
        break;
      case 'retry': manager.handoff = async () => calls.push('retry'); await manager.action('retry'); break;
    }
    const next = { release: 'picker.hide', display: 'picker.show', scroll: 'picker.hide', clear: 'picker.show', 'load error': 'error', retry: 'retry', 'native retry': 'retry' }[action];
    const ordered = calls.filter(c => !c.startsWith('throttle'));
    assert.deepEqual(ordered.slice(0, next ? 3 : 2), ['hide', 'opacity 1', ...(next ? [next] : [])]);
    if (action !== 'scroll') assert.equal(win.isVisible(), false);
  });
}

test('retry after resuming an inline edit remaps invisibly before waiting for paints', async () => {
  const { prepare, result, manager, calls } = fixture(false);
  await prepare();
  result();
  calls.length = 0;
  await manager.action('retry');
  assert.deepEqual(calls.filter(c => !c.startsWith('throttle')), ['hide', 'opacity 1', 'opacity 0', 'inactive']);
});

for (const outcome of ['success', 'empty', 'throw', 'load error', 'cancel']) {
  test('uncovered inline editor restores opacity on ' + outcome, async () => {
    const { prepare, result, manager, ready, fail, calls, win } = fixture(false);
    await prepare();
    result();
    assert.deepEqual(calls.slice(-2), ['opacity 0', 'inactive']);
    calls.length = 0;
    if (outcome === 'load error') fail();
    else if (outcome === 'cancel') manager.cancel();
    else {
      if (outcome === 'throw') win.webContents.capturePage = () => { calls.push('capture'); throw Error('no surface'); };
      if (outcome === 'empty') win.webContents.capturePage = async () => { calls.push('capture'); return { isEmpty: () => true }; };
      await ready();
      assert.equal(calls[0], 'capture');
    }
    assert.deepEqual(calls.slice(calls.indexOf('opacity 1'), calls.indexOf('opacity 1') + 2),
      ['opacity 1', outcome === 'cancel' ? 'picker.hide' : 'show']);
  });
}

test('empty frame behind picker leaves only the picker with a retry prompt', async () => {
  const { prepare, result, ready, calls, win } = fixture();
  await prepare();
  result();
  win.webContents.capturePage = async () => ({ isEmpty: () => true });
  await ready();
  assert.deepEqual(calls.slice(-3), ['hide', 'opacity 1', 'error']);
});

test('resumeEditor still publishes and presents when sleep directory cleanup fails', async () => {
  const { manager, state, calls, prepare, ready, win, published } = fixture(false, {
    readFile: async file => file.endsWith('editor.json') ? JSON.stringify({ revision: 1 }) : Buffer.from('png'),
    rm: async () => { throw Object.assign(Error('EACCES'), { code: 'EACCES' }); }
  });
  await prepare();
  Object.assign(state, { phase: 'result', imageFrame: 'img', editableRegion: { display } });
  manager.suspended = { directory: '/tmp/sleep-dir', bounds, sources: [{ key: 'img', file: 'img.png' }] };
  const beforePublish = published();
  calls.length = 0;
  await manager.resumeEditor();
  assert.equal(manager.suspended, null);
  assert.equal(published(), beforePublish + 1);
  await ready();
  assert.equal(win.isVisible(), true);
  assert.deepEqual(calls.slice(calls.indexOf('opacity 1'), calls.indexOf('opacity 1') + 2), ['opacity 1', 'show']);
});

test('resumeEditor hides mapped window and resets opacity if configureResult fails', async () => {
  const { manager, state, calls, prepare, win } = fixture(false, {
    readFile: async file => file.endsWith('editor.json') ? JSON.stringify({ revision: 1 }) : Buffer.from('png')
  });
  await prepare();
  Object.assign(state, { phase: 'result', imageFrame: 'img', editableRegion: { display } });
  manager.suspended = { directory: '/tmp/sleep-dir', bounds, sources: [{ key: 'img', file: 'img.png' }] };
  const origConfigure = manager.configureResult.bind(manager);
  manager.configureResult = () => { origConfigure(); throw Error('bounds failure'); };
  calls.length = 0;
  await assert.rejects(() => manager.resumeEditor(), /bounds failure/);
  assert.equal(win.isVisible(), false);
  assert.equal(manager.win, null);
  assert.deepEqual(calls.filter(c => !c.startsWith('throttle')).slice(-2), ['hide', 'opacity 1']);
});

test('early copy during scroll-requested capture is ignored and cleared on startScroll', async () => {
  const { manager, state, prepare } = fixture();
  await prepare();
  manager.scrollRequested = true;
  manager.nativeEvent({ session: 's', type: 'copy' });
  assert.equal(manager.pendingCopy, false);
  manager.pendingCopy = true;
  await manager.startScroll({ x: 0, y: 0, width: 100, height: 100 });
  assert.equal(manager.pendingCopy, false);
  assert.equal(state.phase, 'scrolling');
});

test('Electron handoff and first OCR with and without a region', {
  skip: process.env.LASSO_TEST_DESKTOP !== '1' && 'Displays real overlays. Run npm run test:desktop on an idle Mac.'
}, async t => {
  const dir = mkdtempSync(resolve('.capture-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await build({
    stdin: { resolveDir: process.cwd(), loader: 'jsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { Editor } from './src/renderer/capture/Editor';
      import { AnnotationEditor } from './src/renderer/capture/annotations';
      const root = createRoot(document.body);
      window.probe = region => new Promise((resolve, reject) => {
        const events = [];
        window.screenshot = {
          ready: () => events.push('ready'), loadError: () => reject(Error('load failed')),
          invalidateOCR() {}, updateRegion: async () => {}, onSuspend() {}, lastRegion: async () => null,
          recognize: async request => { resolve(events); return { ...request, lines: [] }; }
        };
        AnnotationEditor.prototype.pixels = async () => { events.push('pixels'); return new Uint8Array(); };
        const source = document.createElement('canvas');
        const rect = { x: 0, y: 0, width: source.width, height: source.height };
        const state = { ...rect, id: 's', editId: String(region), selection: rect, presets: [], regionPresets: [],
          placement: region ? rect : undefined,
          editableRegion: region ? { display: { bounds: rect }, sourceSize: rect, initialCrop: rect } : undefined };
        root.render(<Editor key={state.editId} state={state} source={source} />);
      });` },
    jsx: 'automatic', bundle: true, loader: { '.css': 'empty', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' }, outfile: resolve(dir, 'editor.js')
  });
  const env = { ...process.env, TMPDIR: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const output = execFileSync(require('electron'), ['--user-data-dir=' + dir, 'scripts/capture-handoff.electron.cjs', dir],
    { env, encoding: 'utf8', timeout: 30000 });
  t.diagnostic(output.trim());
});
