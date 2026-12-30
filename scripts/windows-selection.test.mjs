import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  entryPoints: ['src/main/windows/selection.ts'], bundle: true, platform: 'node', format: 'cjs',
  external: ['electron', 'selection-hook'], write: false
});

function fixture(t) {
  const writes = [], checks = [], reports = [], hooks = [], windows = [], children = [];
  const ipcMain = new EventEmitter();
  ipcMain.handle = (name, handler) => { ipcMain[name] = handler; };
  ipcMain.removeHandler = name => { delete ipcMain[name]; };
  class BrowserWindow extends EventEmitter {
    static getFocusedWindow() { return null; }
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: {}, setWindowOpenHandler() {}, send() {}
    });
    constructor(options) { super(); this.options = options; windows.push(this); }
    isDestroyed() { return false; }
    setBounds(bounds) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    async loadFile(file, { query }) {
      assert.equal(query.surface, 'action-bar');
      assert.equal(query.copyOnly, '1');
    }
    setShape(rects) { this.shape = rects; }
    isVisible() { return this.visible; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.emit('closed'); }
  }
  class Hook extends EventEmitter {
    static SelectionMethod = { UIA: 1, ACCESSIBLE: 3 };
    static FilterMode = { EXCLUDE_LIST: 2 };
    start(options) { this.options = options; hooks.push(this); return true; }
    cleanup() { this.removeAllListeners(); }
  }
  function spawn(file, args, { windowsHide }) {
    assert.match(file, /app\.asar\.unpacked[\\/]dist[\\/]SelectionGuard\.exe$/);
    assert.equal(windowsHide, true);
    assert.ok(args.includes('keepass.exe'));
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(),
      kill() { this.killed = true; this.stdout.end(); }
    });
    child.stdin.on('data', data => checks.push(data.toString()));
    children.push(child);
    return child;
  }
  const screen = {
    screenToDipPoint: ({ x, y }) => ({ x: x / 2, y: y / 2 }),
    getDisplayNearestPoint: ({ x }) => ({
      workArea: { x: x < 0 ? -1280 : 0, y: 0, width: 1280, height: 720 }
    })
  };
  const modules = {
    electron: { BrowserWindow, ipcMain, screen, clipboard: { writeText: async text => writes.push(text) } },
    'selection-hook': Hook, 'node:child_process': { spawn }
  };
  const module = { exports: {} };
  runInNewContext(outputFiles[0].text, {
    module, Buffer, __dirname: '/app.asar/dist', require: id => modules[id] ?? require(id), setTimeout, clearTimeout
  });
  const selection = module.exports.createWindowsSelection({ report: message => reports.push(message) });
  t.after(selection.dispose);
  selection.setEnabled(true);
  const select = (data = {}) => {
    const point = data.mousePosEnd ?? { x: -2, y: 40 };
    const hook = hooks.at(-1);
    hook.emit('mouse-down', { x: point.x - 160, y: point.y, button: 0 });
    hook.emit('mouse-up', { ...point, button: 0 });
    hook.emit('text-selection', { text: ' 中文\nABC ', programName: 'notepad.exe', method: 1, mousePosEnd: point, ...data });
  };
  function frame() {
    const sender = windows.at(-1).webContents;
    return { sender, senderFrame: sender.mainFrame };
  }
  return { selection, hooks, children, windows, ipcMain, writes, checks, reports, select, frame };
}

test('copy only on an explicit click in the inactive bar, with physical coordinates on a scaled left monitor', async t => {
  const { hooks, children, windows, ipcMain, writes, checks, select, frame } = fixture(t);
  const hook = hooks[0];
  assert.equal(hook.options.enableClipboard, false);
  assert.ok(hook.options.globalFilterList.includes('keepass.exe'));
  select();
  assert.deepEqual(checks, ['1\n']);
  assert.equal(windows.length, 0);
  children[0].stdout.write('1 allow\n');
  const bar = windows[0];
  assert.equal(bar.options.focusable, false);
  ipcMain.emit('bar:resize', frame(), 108);
  assert.ok(bar.visible);
  assert.equal(bar.bounds.x + bar.bounds.width, 0);
  assert.equal(bar.bounds.y + 36, 40);
  assert.deepEqual({ ...bar.shape[0] }, { x: 16, y: 36, width: 108, height: 40 });
  hook.emit('mouse-down', { x: -120, y: 122, button: 0 });
  await ipcMain['bar:run']({ ...frame(), senderFrame: {} }, 'copy');
  await ipcMain['bar:run'](frame(), 'translate');
  assert.deepEqual(writes, []);
  await ipcMain['bar:run'](frame(), 'copy');
  await ipcMain['bar:run'](frame(), 'copy');
  assert.deepEqual(writes, [' 中文\nABC ']);
  assert.equal(bar.visible, false);
});

test('filtered selections, denied checks and stale replies never reach the bar', t => {
  const { select, checks, windows, children, hooks, writes } = fixture(t);
  select({ text: '  ' });
  select({ method: 99 });
  select({ text: '••••••' });
  select({ programName: 'KeePassXC.EXE' });
  assert.deepEqual(checks, []);
  select();
  children[0].stdout.write('1 deny\n');
  select();
  hooks[0].emit('key-down', { uniKey: 'Escape' });
  children[0].stdout.write('2 allow\n');
  select();
  select();
  children[0].stdout.write('3 allow\n4 deny\n');
  assert.equal(windows.length, 0);
  assert.deepEqual(writes, []);
});

test('outside click, scroll, pause, resume and disposal invalidate the selection', async t => {
  const { selection, select, hooks, windows, children, ipcMain, frame, writes } = fixture(t);
  selection.setEnabled(true);
  assert.equal(hooks.length, 1);
  for (const [index, event] of ['mouse-down', 'mouse-wheel', 'pause'].entries()) {
    select({ method: 3 });
    children[0].stdout.write((index + 1) + ' allow\n');
    ipcMain.emit('bar:resize', frame(), 108);
    assert.ok(windows[0].visible);
    if (event === 'pause') selection.setEnabled(false);
    else hooks[0].emit(event, { x: 40, y: 120, button: 0 });
    assert.equal(windows[0].visible, false);
    await ipcMain['bar:run'](frame(), 'copy');
  }
  assert.equal(children[0].killed, true);
  assert.equal(hooks[0].listenerCount('text-selection'), 0);
  assert.deepEqual(writes, []);
  selection.setEnabled(true);
  assert.equal(hooks.length, 2);
  selection.dispose();
  selection.setEnabled(true);
  assert.equal(hooks.length, 2);
  assert.equal(ipcMain['bar:run'], undefined);
  assert.equal(ipcMain.listenerCount('bar:resize'), 0);
});

test('guard exit fails closed without logging selected text', t => {
  const { select, reports, hooks, windows, children } = fixture(t);
  select({ text: 'sensitive' });
  children[0].emit('exit', 1);
  assert.equal(windows.length, 0);
  assert.equal(hooks[0].listenerCount('text-selection'), 0);
  assert.equal(reports.length, 1);
  assert.doesNotMatch(reports[0], /sensitive/);
});

test('a drag with no native range retries UI Automation once and discards a late reply', async t => {
  const { hooks, checks, children, windows, writes } = fixture(t);
  const hook = hooks[0];
  hook.emit('mouse-down', { x: 20, y: 100, button: 0 });
  hook.emit('mouse-up', { x: 150, y: 100, button: 0 });
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.deepEqual(checks, ['1 selection\n']);
  hook.emit('key-down', { uniKey: 'Escape' });
  children[0].stdout.write('1 selected bm90ZXBhZC5leGU= TGFzc28=\n');
  assert.equal(windows.length, 0);
  assert.deepEqual(writes, []);
});
