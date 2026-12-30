import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
function load(file, deps = {}) {
  const { code } = transformSync(readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs' });
  const mod = {};
  new Function('module', 'require', '__dirname', code)(mod, key => deps[key] ?? require(key), 'dist');
  return mod.exports;
}
const geometry = load('src/shared/region-geometry.ts');
const displays = [
  { id: 8, bounds: { x: -1280, y: -100, width: 1280, height: 720 }, scaleFactor: 1.5 },
  { id: 3, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 1 }
];
const source = (id, width, height) => ({
  display_id: String(id), id: 'screen:' + id,
  thumbnail: {
    isEmpty: () => false, getSize: () => ({ width, height }),
    toBitmap: () => Buffer.alloc(width * height * 4, Buffer.from([2, 5, 200, 0]))
  }
});

function fixture(t, sources = [source(3, 1440, 900), source(8, 1920, 1080)]) {
  const wins = [], reports = [], requests = [], copied = [], saved = [];
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => displays, getDisplayNearestPoint: () => displays[0], getCursorScreenPoint: () => ({ x: -100, y: 0 })
  });
  const dialog = { showSaveDialog: async () => ({ canceled: true }) };
  class BrowserWindow extends EventEmitter {
    visible = false;
    destroyed = false;
    constructor(options) {
      super();
      this.options = options;
      this.ipc = new EventEmitter();
      this.ipc.handle = this.ipc.on;
      this.webContents = Object.assign(new EventEmitter(), {
        ipc: this.ipc, setWindowOpenHandler() {}, send: (_key, value) => { this.state = value; }
      });
      wins.push(this);
    }
    invoke(key, ...args) { return this.ipc.listeners('screenshot:' + key)[0]({}, ...args); }
    loadFile() { this.state = this.invoke('state'); }
    ready() { this.invoke('ready', this.state.id, this.state.editId); }
    select() { this.invoke('select-region', this.state.editId, { x: 120, y: 30, width: 300, height: 150 }); }
    setBounds(bounds) { this.bounds = bounds; }
    setAlwaysOnTop() {}
    focus() {}
    showInactive() { this.visible = true; }
    show() { this.visible = true; this.focused = true; }
    hide() { this.visible = false; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const electron = {
    BrowserWindow, screen, dialog, app: { getPath: () => 'pictures' },
    desktopCapturer: { getSources: async request => { requests.push(request); return sources; } },
    ClipboardItem: class { constructor(items) { this.items = items; } },
    clipboard: { write: async items => copied.push(items[0].items['image/png']) }
  };
  const output = load('src/main/capture/output.ts', {
    electron, '../../shared/screenshot-settings': {}, './local-images': {},
    '../clipboard-access': load('src/main/clipboard-access.ts')
  });
  const { createWindowsCapture } = load('src/main/windows/capture.ts', {
    electron, '../../shared/region-geometry': geometry, '../capture/output': output,
    'node:fs/promises': { writeFile: async (name, bytes) => saved.push({ name, bytes }) }
  });
  const capture = createWindowsCapture({ report: message => reports.push(message) });
  t.after(capture.dispose);
  return { capture, screen, wins, reports, requests, copied, saved, dialog };
}

test('mixed DPI, reordered sources and negative display origins stay local to each monitor', async t => {
  const { capture, wins, requests } = fixture(t);
  await Promise.all([capture.start(), capture.start()]);
  assert.deepEqual(requests, [{ types: ['screen'], thumbnailSize: { width: 1920, height: 1080 } }]);
  const [left, right] = wins;
  assert.deepEqual(left.bounds, displays[0].bounds);
  assert.equal(left.state.pixelWidth, 1920);
  assert.equal(right.state.pixelWidth, 1440);
  assert.throws(() => left.invoke('pixels', { sessionId: left.state.id, frameId: right.state.backdropFrame }));
  const frame = left.invoke('pixels', { sessionId: left.state.id, frameId: left.state.backdropFrame });
  assert.deepEqual([...frame.data.subarray(0, 4)], [200, 5, 2, 255]);
  right.ready();
  assert.equal(right.visible, false);
  left.ready();
  assert.ok(left.visible && left.focused && right.visible);
  left.select();
  assert.equal(right.visible, false);
  assert.deepEqual(left.state.placement, { x: 80, y: 20, width: 200, height: 100 });
  assert.deepEqual(geometry.regionPixels(left.state.placement, left.bounds, frame), left.state.imageCrop);
  left.invoke('action', 'reselect');
  assert.equal(left.state.phase, 'selecting');
  assert.ok(right.visible);
  right.select();
  right.invoke('action', 'cancel');
  assert.ok(wins.every(w => w.destroyed));
});

for (const action of ['copy', 'save']) {
  test(action + ' exports only the current flattened crop and closes all displays on success', async t => {
    const { capture, wins, dialog, saved, copied } = fixture(t);
    await capture.start();
    const [win] = wins;
    win.select();
    const png = Buffer.alloc(24);
    png.set([137, 80, 78, 71, 13, 10, 26, 10]);
    png.writeUInt32BE(300, 16);
    png.writeUInt32BE(150, 20);
    const frame = { id: win.state.editId, crop: { x: 0, y: 0, width: 300, height: 150 }, png };
    const send = data => win.invoke('export', data, action, 'png');
    assert.ok((await send({ ...frame, id: 'stale' })).error);
    assert.ok((await send({ ...frame, png: new Uint8Array() })).error);
    if (action === 'save') {
      assert.equal((await send(frame)).error, null);
      assert.equal(saved.length, 0);
      assert.ok(!win.destroyed);
      dialog.showSaveDialog = async () => ({ filePath: 'chosen.png' });
    }
    assert.equal((await send(frame)).error, null);
    assert.ok(wins.every(w => w.destroyed));
    if (action === 'copy') assert.deepEqual(Buffer.from(await copied[0].arrayBuffer()), png);
    else assert.deepEqual(saved, [{ name: 'chosen.png', bytes: png }]);
  });
}

test('unmatched sources and monitor changes end the session without showing the wrong screen', async t => {
  const { capture, wins, screen, reports } = fixture(t, [source(8, 1920, 1080)]);
  await capture.start();
  assert.equal(reports.length, 1);
  assert.ok(wins.every(w => w.destroyed && !w.visible));
  const next = fixture(t);
  await next.capture.start();
  next.screen.emit('display-removed');
  assert.ok(next.wins.every(w => w.destroyed));
  assert.equal(screen.listenerCount('display-removed'), 0);
});
