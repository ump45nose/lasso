import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const noop = () => {};

const tempRoot = mkdtempSync(join(process.cwd(), '.window-lifecycle-tests-'));
after(() => {
  execFileSync('python3', ['-c', 'import shutil,sys; shutil.rmtree(sys.argv[1])', tempRoot]);
});

function bundleModule(entryPoint, electronMock, extraExternals = []) {
  const built = esbuild.buildSync({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['electron', ...extraExternals]
  });
  const mod = { exports: {} };
  const customRequire = name => {
    if (name === 'electron') return electronMock;
    if (extraExternals.includes(name)) return {};
    return require(name);
  };
  new Function('exports', 'require', 'module', '__dirname', built.outputFiles[0].text)(
    mod.exports,
    customRequire,
    mod,
    join(process.cwd(), 'dist')
  );
  return mod.exports;
}

class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.sent = [];
    this.throttlingHistory = [];
    this.url = 'file:///app/dist/renderer/index.html';
    this.mainFrame = { url: this.url };
    this.session = {};
  }
  send(channel, payload) {
    this.sent.push({ channel, payload });
  }
  setBackgroundThrottling(flag) {
    this.throttlingHistory.push(flag);
  }
  setAudioMuted() {}
  setWindowOpenHandler() {}
  isDestroyed() {
    return this.destroyed;
  }
  isLoadingMainFrame() {
    return false;
  }
  getURL() {
    return this.url;
  }
  async loadURL(url) {
    this.url = url;
    this.mainFrame.url = url;
  }
  async executeJavaScript() {
    return { ready: true, sendClicked: true, text: '你好，早上好！', streaming: false };
  }
  async executeJavaScriptInIsolatedWorld() {
    return {
      url: this.url,
      title: 'Gemini',
      ready: true,
      login: false,
      draft: '',
      running: false,
      busy: false,
      completed: true,
      canSend: true,
      temporary: false,
      userMessages: 1,
      responsesCount: 1,
      lastResponseText: '你好，早上好！',
      needsToolApproval: false
    };
  }
  focus() {}
  disableDeviceEmulation() {}
  enableDeviceEmulation() {}
  close() {
    this.destroyed = true;
  }
}

class FakeBrowserWindow extends EventEmitter {
  static instances = [];
  constructor(options = {}) {
    super();
    this.options = options;
    this.webContents = new FakeWebContents();
    this.visible = Boolean(options.show);
    this.destroyed = false;
    this.bounds = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? 480,
      height: options.height ?? 360
    };
    const children = new Set();
    this.contentView = {
      children,
      addChildView: view => children.add(view),
      removeChildView: view => children.delete(view)
    };
    FakeBrowserWindow.instances.push(this);
  }
  async loadFile(_file, opts) {
    const q = opts?.query ? '?' + new URLSearchParams(opts.query).toString() : '';
    this.webContents.url = 'file:///app/dist/renderer/index.html' + q;
    this.webContents.mainFrame.url = this.webContents.url;
  }
  async loadURL(url) {
    await this.webContents.loadURL(url);
  }
  show() {
    this.visible = true;
    this.emit('show');
  }
  showInactive() {
    this.visible = true;
    this.emit('show');
  }
  hide() {
    this.visible = false;
    this.emit('hide');
  }
  focus() {
    this.emit('focus');
  }
  blur() {
    this.emit('blur');
  }
  isVisible() {
    return !this.destroyed && this.visible;
  }
  isDestroyed() {
    return this.destroyed;
  }
  isFocused() {
    return false;
  }
  isMinimized() {
    return false;
  }
  setMovable() {}
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setIgnoreMouseEvents() {}
  setOpacity() {}
  setWindowButtonVisibility() {}
  getBounds() {
    return { ...this.bounds };
  }
  setBounds(bounds) {
    this.bounds = { ...this.bounds, ...bounds };
  }
  getSize() {
    return [this.bounds.width, this.bounds.height];
  }
  setSize(width, height) {
    this.bounds.width = width;
    this.bounds.height = height;
  }
  setPosition(x, y) {
    this.bounds.x = x;
    this.bounds.y = y;
  }
  getNativeWindowHandle() {
    return Buffer.alloc(8);
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.webContents.destroyed = true;
    this.emit('closed');
  }
}

test('IdleWindowTimer prevents re-entrant destroy, postpones while busy, and cancels on re-show', async () => {
  const { IdleWindowTimer } = bundleModule('src/main/idle-sleep.ts', {});
  let now = 1_000;
  let hidden = true;
  let busy = true;
  let destroyCount = 0;
  let timer;

  timer = new IdleWindowTimer({
    delayMs: () => 30,
    now: () => now,
    isHidden: () => hidden,
    isBusy: () => busy,
    destroy: () => {
      destroyCount++;
      // Simulate Electron's synchronous 'hide' / 'closed' listeners calling sync() re-entrantly.
      timer.sync();
      timer.sync();
      hidden = false;
    }
  });

  timer.sync();
  // Spurious sync while still hidden must not push back the original `since`.
  now += 15;
  timer.sync();
  now += 25;
  await delay(45);
  assert.equal(destroyCount, 0, 'must postpone destruction while busy');

  // Once busy clears, the scheduled retry destroys cleanly exactly once without re-entrancy.
  busy = false;
  now += 40;
  await delay(50);
  assert.equal(destroyCount, 1, 'must destroy once after busy clears without re-entering');

  // Re-hiding then showing before timeout must cancel pending destruction.
  hidden = true;
  timer.sync();
  await delay(10);
  hidden = false;
  timer.sync();
  now += 100;
  await delay(40);
  assert.equal(destroyCount, 1, 're-showing window before idle deadline must cancel destroy');
  timer.dispose();
});

test('Clipboard thumbnails migrate losslessly from Base64 to lasso-clip:// and reject path traversal & symlinks', async () => {
  const clipRoot = mkdtempSync(join(tempRoot, 'clip-migrate-'));
  const electronMock = {
    app: { getPath: () => clipRoot, on: noop },
    clipboard: {},
    ClipboardItem: class {},
    ipcMain: { handle: noop, on: noop, removeHandler: noop, removeAllListeners: noop },
    nativeImage: {
      createFromPath: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 80, height: 60 }),
        resize: () => ({ toPNG: () => Buffer.from('regenerated-png-thumb') })
      })
    },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    screen: {}
  };
  const clipMod = bundleModule('src/main/island-clipboard.ts', electronMock);

  const idPng = '11111111-2222-4333-8444-555555555555';
  const idJpg = '22222222-3333-4444-8555-666666666666';
  const idMissing = '33333333-4444-4555-8666-777777777777';
  const idSymlink = '44444444-5555-4666-8777-888888888888';

  const rawPngThumb = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const rawJpgThumb = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6]);
  for (const id of [idPng, idJpg, idMissing]) {
    writeFileSync(join(clipRoot, `${id}.png`), Buffer.from('full-image-' + id));
  }

  const legacyEntries = [
    {
      id: idPng,
      kind: 'image',
      text: '',
      preview: '图片 100 × 80',
      charCount: 0,
      lineCount: 0,
      imagePath: join(clipRoot, `${idPng}.png`),
      imageThumbnail: `data:image/png;base64,${rawPngThumb.toString('base64')}`,
      sourceBundleId: 'com.apple.Safari',
      sourceAppName: 'Safari',
      createdAt: 1000,
      favorite: false
    },
    {
      id: idJpg,
      kind: 'image',
      text: '',
      preview: '图片 200 × 120',
      charCount: 0,
      lineCount: 0,
      imagePath: join(clipRoot, `${idJpg}.png`),
      imageThumbnail: `data:image/jpeg;base64,${rawJpgThumb.toString('base64')}`,
      sourceBundleId: 'com.apple.Preview',
      sourceAppName: 'Preview',
      createdAt: 900,
      favorite: true
    },
    {
      id: idMissing,
      kind: 'image',
      text: '',
      preview: '图片 80 × 60',
      charCount: 0,
      lineCount: 0,
      imagePath: join(clipRoot, `${idMissing}.png`),
      sourceBundleId: 'local.mac-ai-prompt',
      sourceAppName: 'Lasso',
      createdAt: 800,
      favorite: false
    },
    {
      id: '55555555-6666-4777-8888-999999999999',
      kind: 'text',
      text: 'plain clipboard entry',
      preview: 'plain clipboard entry',
      charCount: 21,
      lineCount: 1,
      sourceBundleId: 'com.apple.Notes',
      sourceAppName: 'Notes',
      createdAt: 700,
      favorite: false
    }
  ];
  writeFileSync(join(clipRoot, 'entries.json'), JSON.stringify(legacyEntries));

  const migrated = clipMod.loadAndMigrateClipboardEntries(clipRoot, () => Buffer.from('regenerated-png-thumb'));
  assert.equal(migrated.migratedCount, 3);
  assert.equal(migrated.entries.length, 4);
  assert.equal(migrated.entries[0].imageThumbnail, `lasso-clip://thumbs/${idPng}.png`);
  assert.equal(migrated.entries[1].imageThumbnail, `lasso-clip://thumbs/${idJpg}.jpg`);
  assert.equal(migrated.entries[2].imageThumbnail, `lasso-clip://thumbs/${idMissing}.png`);

  const thumbsDir = join(clipRoot, 'thumbs');
  assert.deepEqual(readFileSync(join(thumbsDir, `${idPng}.png`)), rawPngThumb);
  assert.deepEqual(readFileSync(join(thumbsDir, `${idJpg}.jpg`)), rawJpgThumb);
  assert.deepEqual(readFileSync(join(thumbsDir, `${idMissing}.png`)), Buffer.from('regenerated-png-thumb'));

  const persistedJson = readFileSync(join(clipRoot, 'entries.json'), 'utf8');
  assert.equal(persistedJson.includes('data:image/'), false, 'entries.json must no longer contain Base64 thumbnails');

  // Re-running migration on already migrated entries is idempotent (0 writes).
  const secondPass = clipMod.loadAndMigrateClipboardEntries(clipRoot, () => Buffer.from('should-not-run'));
  assert.equal(secondPass.migratedCount, 0);

  // Valid reads work from disk and pending memory.
  const validHit = await clipMod.readClipboardThumbFile(thumbsDir, `lasso-clip://thumbs/${idPng}.png`);
  assert.ok(validHit);
  assert.equal(validHit.mimeType, 'image/png');
  assert.deepEqual(validHit.bytes, rawPngThumb);

  const memId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  const memHit = await clipMod.readClipboardThumbFile(
    thumbsDir,
    `lasso-clip://thumbs/${memId}.png`,
    name => (name === `${memId}.png` ? Buffer.from('in-flight-thumb') : undefined)
  );
  assert.deepEqual(memHit?.bytes, Buffer.from('in-flight-thumb'));

  // Reject every path traversal, query/hash smuggling, wrong host, non-UUID, and symlink vector.
  const badUrls = [
    `lasso-clip://thumbs/../entries.json`,
    `lasso-clip://thumbs/../../secret.png`,
    `lasso-clip://thumbs/..%2f${idPng}.png`,
    `lasso-clip://thumbs/%2e%2e/${idPng}.png`,
    `lasso-clip://thumbs/${idPng}.png/extra`,
    `lasso-clip://thumbs/${idPng}.png%00.png`,
    `lasso-clip://thumbs/..\\${idPng}.png`,
    `lasso-clip://thumbs/${idPng}.png? leak=1`,
    `lasso-clip://thumbs/${idPng}.png#frag`,
    `lasso-clip://other/${idPng}.png`,
    `lasso-clip://thumbs/not-a-uuid.png`,
    `lasso-clip://thumbs/${idPng}.svg`,
    `file://${join(thumbsDir, `${idPng}.png`)}`
  ];
  for (const bad of badUrls) {
    assert.equal(clipMod.resolveClipboardThumbPath(thumbsDir, bad), null, `must reject URL: ${bad}`);
  }

  const secretOutside = join(tempRoot, 'outside-secret.png');
  writeFileSync(secretOutside, Buffer.from('outside-secret'));
  symlinkSync(secretOutside, join(thumbsDir, `${idSymlink}.png`));
  const symlinkHit = await clipMod.readClipboardThumbFile(thumbsDir, `lasso-clip://thumbs/${idSymlink}.png`);
  assert.equal(symlinkHit, null, 'must reject symlinked file inside thumbs directory');

  // Thumbnail write failures (e.g. read-only thumbs/ or disk full) must NEVER drop entries or favorites.
  const roRoot = mkdtempSync(join(tempRoot, 'clip-ro-'));
  const roThumbs = join(roRoot, 'thumbs');
  const roImgId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  const roTextId = '88888888-9999-4aaa-8bbb-cccccccccccc';
  writeFileSync(join(roRoot, `${roImgId}.png`), Buffer.from('ro-full-image'));
  const roThumbDataUrl = `data:image/png;base64,${rawPngThumb.toString('base64')}`;
  const roLegacy = [
    {
      id: roImgId,
      kind: 'image',
      text: '',
      preview: '图片 100 × 80',
      charCount: 0,
      lineCount: 0,
      imagePath: join(roRoot, `${roImgId}.png`),
      imageThumbnail: roThumbDataUrl,
      sourceBundleId: 'com.apple.Safari',
      sourceAppName: 'Safari',
      createdAt: 2000,
      favorite: true
    },
    {
      id: roTextId,
      kind: 'text',
      text: 'must survive read-only thumbs',
      preview: 'must survive read-only thumbs',
      charCount: 29,
      lineCount: 1,
      sourceBundleId: 'com.apple.Notes',
      sourceAppName: 'Notes',
      createdAt: 1500,
      favorite: true
    }
  ];
  const roRawJson = JSON.stringify(roLegacy);
  writeFileSync(join(roRoot, 'entries.json'), roRawJson);
  const { chmodSync, mkdirSync: fsMkdirSync } = await import('node:fs');
  fsMkdirSync(roThumbs, { recursive: true, mode: 0o500 });
  chmodSync(roThumbs, 0o500);
  try {
    const survived = clipMod.loadAndMigrateClipboardEntries(roRoot, () => {
      throw new Error('simulated regen failure');
    });
    assert.equal(survived.migratedCount, 0);
    assert.equal(survived.entries.length, 2, 'must preserve all entries when thumbs/ is unwritable');
    assert.equal(survived.entries[0].favorite, true);
    assert.equal(survived.entries[0].imageThumbnail, roThumbDataUrl, 'failed image migration must retain original data: thumbnail');
    assert.equal(survived.entries[1].id, roTextId);
    assert.equal(readFileSync(join(roRoot, 'entries.json'), 'utf8'), roRawJson, 'entries.json must remain intact on disk');
  } finally {
    chmodSync(roThumbs, 0o700);
  }
});

test('ClipboardHistoryPanel stays lazy, suppresses IPC while uncreated or hidden, polls in background, and recreates after idle destroy', async () => {
  FakeBrowserWindow.instances.length = 0;
  const panelDir = mkdtempSync(join(tempRoot, 'clip-panel-'));
  let clipText = 'first background copy';
  let changeCount = 1;

  const electronMock = {
    BrowserWindow: FakeBrowserWindow,
    ClipboardItem: class {
      constructor(map) {
        this.map = map;
      }
    },
    app: { getPath: () => panelDir, on: noop },
    clipboard: {
      read: async () => [
        {
          types: ['text/plain'],
          getType: async type => ({
            arrayBuffer: async () => (type === 'text/plain' ? Buffer.from(clipText, 'utf8') : Buffer.alloc(0))
          })
        }
      ],
      writeText: text => {
        clipText = text;
      },
      write: noop
    },
    ipcMain: { handle: noop, on: noop, removeHandler: noop, removeAllListeners: noop },
    nativeImage: {
      createFromBuffer: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 320, height: 200 }),
        resize: () => ({ toPNG: () => Buffer.from('thumb-bytes') }),
        toPNG: () => Buffer.from('full-png-bytes')
      }),
      createFromPath: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 320, height: 200 }),
        resize: () => ({ toPNG: () => Buffer.from('thumb-bytes') }),
        toPNG: () => Buffer.from('full-png-bytes')
      })
    },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    screen: {
      getCursorScreenPoint: () => ({ x: 400, y: 300 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })
    }
  };

  const { ClipboardHistoryPanel } = bundleModule('src/main/island-clipboard.ts', electronMock);
  const copiedEvents = [];
  const panel = new ClipboardHistoryPanel(
    { fonts: { display: '', text: '', ui: '', mono: '' }, importedFonts: [], iconStyle: 'sketch' },
    {
      check: noop,
      pinImage: async () => {},
      pinText: async () => {},
      noteText: noop,
      translateText: noop,
      askAi: noop,
      settings: () => ({ clipboardMaxItems: 50, fonts: { display: '', text: '', ui: '', mono: '' }, importedFonts: [], iconStyle: 'sketch' }),
      onCopy: ev => copiedEvents.push(ev),
      directory: panelDir,
      idleMs: 35,
      ax: {
        pasteboardMeta: () => ({ changeCount, concealed: false, transient: false }),
        frontmostApp: () => ({ pid: 99999, bundleId: 'com.apple.Safari', name: 'Safari' })
      }
    }
  );

  // 1. Not created at startup; background poll + recordScreenshot work without any window or IPC.
  assert.equal(panel.window, null);
  assert.equal(FakeBrowserWindow.instances.length, 0);

  changeCount = 2;
  const polled = await panel.poll();
  assert.equal(polled?.text, 'first background copy');
  assert.equal(copiedEvents.length, 1, 'background copy hook for double-Cmd+C must fire even with no clipboard window');

  await panel.recordScreenshot(Buffer.from('synthetic-png'));
  await panel.flush();
  assert.equal(FakeBrowserWindow.instances.length, 0);
  assert.ok(panel.snapshot().entries[0].imageThumbnail?.startsWith('lasso-clip://thumbs/'));

  // 1b. Production constructor must survive a completely read-only legacy directory (no thumbs/ subdir)
  // and recover cleanly to persist new thumbnails once the directory becomes writable again.
  const fullRoDir = mkdtempSync(join(tempRoot, 'clip-full-ro-'));
  const roEntryId = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
  const roThumbDataUrl = `data:image/png;base64,${Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 7, 8]).toString('base64')}`;
  writeFileSync(join(fullRoDir, `${roEntryId}.png`), Buffer.from('legacy-full-img'));
  writeFileSync(
    join(fullRoDir, 'entries.json'),
    JSON.stringify([
      {
        id: roEntryId,
        kind: 'image',
        text: '',
        preview: '图片 100 × 80',
        charCount: 0,
        lineCount: 0,
        imagePath: join(fullRoDir, `${roEntryId}.png`),
        imageThumbnail: roThumbDataUrl,
        sourceBundleId: 'com.apple.Safari',
        sourceAppName: 'Safari',
        createdAt: 3000,
        favorite: true
      }
    ])
  );
  const { chmodSync: fsChmodSync, existsSync: fsExistsSync } = await import('node:fs');
  fsChmodSync(fullRoDir, 0o500);
  try {
    const roPanel = new ClipboardHistoryPanel(
      { fonts: { display: '', text: '', ui: '', mono: '' }, importedFonts: [], iconStyle: 'sketch' },
      {
        check: noop,
        pinImage: async () => {},
        pinText: async () => {},
        noteText: noop,
        translateText: noop,
        askAi: noop,
        settings: () => ({ clipboardMaxItems: 50, fonts: { display: '', text: '', ui: '', mono: '' }, importedFonts: [], iconStyle: 'sketch' }),
        directory: fullRoDir,
        idleMs: 35,
        ax: {
          pasteboardMeta: () => ({ changeCount: 1, concealed: false, transient: false }),
          frontmostApp: () => ({ pid: 99999, bundleId: 'com.apple.Safari', name: 'Safari' })
        }
      }
    );
    assert.equal(roPanel.snapshot().entries.length, 1, 'constructor must preserve legacy entry under 0500 dir with no thumbs/');
    assert.equal(roPanel.snapshot().entries[0].favorite, true);
    assert.equal(roPanel.snapshot().entries[0].imageThumbnail, roThumbDataUrl);

    // Restore writability and ensure persist() recreates thumbs/ on demand without ENOENT.
    fsChmodSync(fullRoDir, 0o700);
    await roPanel.recordScreenshot(Buffer.from('recovered-png'));
    await roPanel.flush();
    assert.equal(fsExistsSync(join(fullRoDir, 'thumbs')), true, 'persist() must create thumbs/ once directory is writable');
    assert.equal(roPanel.snapshot().entries.length, 2);
    assert.ok(roPanel.snapshot().entries[0].imageThumbnail?.startsWith('lasso-clip://thumbs/'));
  } finally {
    fsChmodSync(fullRoDir, 0o700);
  }

  // 2. Opening lazily creates window and sends initial state once.
  panel.open(99999);
  await delay(20);
  assert.equal(FakeBrowserWindow.instances.length, 1);
  const firstWin = panel.window;
  assert.ok(firstWin && firstWin.isVisible());
  assert.equal(firstWin.webContents.sent.length, 1);
  assert.equal(firstWin.webContents.sent[0].channel, 'clipboard-history:changed');

  // 3. Closing hides window; recording new items while hidden sends ZERO IPC pushes.
  panel.close();
  assert.equal(firstWin.isVisible(), false);
  const sentBeforeHiddenRecord = firstWin.webContents.sent.length;
  panel.recordText('recorded while hidden 1');
  panel.recordText('recorded while hidden 2');
  await panel.flush();
  assert.equal(firstWin.webContents.sent.length, sentBeforeHiddenRecord, 'must not push IPC while window is hidden');

  // 4. After idle timeout, hidden window is destroyed; opening again seamlessly recreates it with all entries intact.
  await delay(60);
  assert.equal(firstWin.isDestroyed(), true);
  assert.equal(panel.window, null);

  panel.open(99999);
  await delay(20);
  assert.equal(FakeBrowserWindow.instances.length, 2);
  const secondWin = panel.window;
  assert.ok(secondWin && secondWin !== firstWin && secondWin.isVisible());
  assert.equal(secondWin.webContents.sent.length, 1);
  assert.equal(secondWin.webContents.sent[0].payload.entries.length, 4);

  panel.destroy();
});

test('computeIslandWindowSize tightens collapsed NotchIsland bounds and expands for dropdowns & board', () => {
  const { computeIslandWindowSize } = bundleModule('src/main/island.ts', {
    app: { getPath: () => tempRoot, on: noop },
    ipcMain: { handle: noop, on: noop, removeHandler: noop },
    screen: { on: noop, off: noop, getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1512, height: 982 } }) }
  });

  const nonNotchCollapsed = computeIslandWindowSize({
    mode: 'idle',
    fullscreenClock: false,
    hasAlerts: false,
    pomodoroActive: false,
    displayWidth: 1440,
    displayHeight: 900,
    geo: { hasNotch: false, width: 156, height: 28, menuBarHeight: 28, leftSafeWidth: 132, rightSafeWidth: 56 }
  });
  assert.equal(nonNotchCollapsed.width, 236);
  assert.equal(nonNotchCollapsed.height, 60);

  const air = { hasNotch: true, width: 154, height: 32, menuBarHeight: 32, leftSafeWidth: 180, rightSafeWidth: 0 };
  const large = { ...air, width: 200, height: 38, menuBarHeight: 38, leftSafeWidth: 216 };
  for (const [geo, displayWidth, displayHeight, expectedWidth] of [
    [air, 1280, 832, 554],
    [large, 1728, 1117, 672],
    [air, 500, 832, 500],
    [{ ...air, leftSafeWidth: 300 }, 1280, 832, 634],
    [{ ...air, width: 155, leftSafeWidth: 120 }, 1280, 832, 476]
  ]) {
    for (const mode of ['idle', 'focus', 'toast', 'focus-hover', 'nook-alert', 'slacking', 'board']) {
      const { width } = computeIslandWindowSize({
        mode, fullscreenClock: false, hasAlerts: mode === 'nook-alert', pomodoroActive: mode === 'focus-hover',
        displayWidth, displayHeight, geo
      });
      assert.equal(width, mode === 'board' && displayWidth >= 540 ? Math.max(540, expectedWidth) : expectedWidth,
        mode + ' on ' + displayWidth + 'pt display, leftSafeWidth=' + geo.leftSafeWidth);
    }
  }

  const flat = { fullscreenClock: false, hasAlerts: true, pomodoroActive: false,
    displayWidth: 1440, displayHeight: 900, geo: { hasNotch: false, menuBarHeight: 32 } };
  assert.deepEqual(computeIslandWindowSize({ ...flat, mode: 'board' }), { width: 540, height: 760 });
  assert.deepEqual(computeIslandWindowSize({ ...flat, mode: 'nook-alert' }), { width: 444, height: 380 });
  assert.deepEqual(computeIslandWindowSize({ ...flat, mode: 'slacking' }), { width: 444, height: 260 });
  assert.deepEqual(computeIslandWindowSize({ ...flat, mode: 'focus', fullscreenClock: true }), { width: 112, height: 52 });

  const notchedCollapsed = computeIslandWindowSize({
    mode: 'focus',
    fullscreenClock: false,
    hasAlerts: false,
    pomodoroActive: true,
    displayWidth: 1512,
    displayHeight: 982,
    geo: { hasNotch: true, width: 168, height: 34, menuBarHeight: 34, leftSafeWidth: 180, rightSafeWidth: 0 }
  });
  assert.equal(notchedCollapsed.height, 66);
  assert.equal(notchedCollapsed.width, 568);

  const clockSize = computeIslandWindowSize({
    mode: 'focus',
    fullscreenClock: true,
    hasAlerts: false,
    pomodoroActive: false,
    displayWidth: 1512,
    displayHeight: 982,
    geo: { hasNotch: true, width: 168, height: 32, menuBarHeight: 32 }
  });
  assert.deepEqual(clockSize, { width: 112, height: 52 });

  const hoverSize = computeIslandWindowSize({
    mode: 'focus-hover',
    fullscreenClock: false,
    hasAlerts: false,
    pomodoroActive: true,
    displayWidth: 1440,
    displayHeight: 900,
    geo: { hasNotch: false, menuBarHeight: 28 }
  });
  assert.deepEqual(hoverSize, { width: 444, height: 260 });

  const boardSize = computeIslandWindowSize({
    mode: 'board',
    fullscreenClock: false,
    hasAlerts: false,
    pomodoroActive: false,
    displayWidth: 1512,
    displayHeight: 982,
    geo: { hasNotch: true, width: 168, height: 34, menuBarHeight: 34 }
  });
  assert.deepEqual(boardSize, { width: 568, height: 760 });
});

test('island blocker calibrates beside the physical notch and preserves the continuous menu bar', () => {
  const program = join(tempRoot, 'island-blocker');
  writeFileSync(program + '.cpp', `
#include "island-blocker-math.h"
#include <cassert>

int main() {
  // MacAir 1280 x 832. The left wing covers [383, 563] and macOS keeps a 12pt inset.
  const BlockerTarget air{true, 383, 563, 180, 300};
  const double probe = blockerCalibProbeWidth(air, 16);
  assert(probe == 164 && blockerCalibProbeWidth(air, 12) == 168);
  assert(blockerCalibSearchHi(1280) == 2400 && blockerCalibSearchHi(2560) == 3840);
  auto simulate = [&](auto place) {
    BlockerCalibSearch search(1280);
    for (;;) {
      double edge = place(search.midpoint());
      if (!search.advance(air, edge, edge > 0)) break;
    }
    assert(search.bestPos > 0);
    return decideBlockerFinalize(air, place(search.bestPos), search.sawLeftOfRightEdge);
  };
  // >> and Nook retained near-identical preferred positions from a wider screen.
  // A narrow probe would fit the 100pt gap on the right. A full probe must cross the notch.
  for (double start : {1711.25, 1700.0, 420.0, 999.25}) {
    auto overflow = simulate([&](double pos) {
      if (pos <= start) return 887.0;
      if (pos >= start + 0.5) return 551.0 - 250.0;
      return probe + 16 <= 100 ? 817.0 : 551.0;
    });
    assert(!overflow.enterSentinel && overflow.desiredSlotW == 168);
    assert(551 - overflow.desiredSlotW == air.slotLeft);
  }
  for (int i = 0; i < 400; ++i) {
    double start = 1500.0 + i * 0.5;
    auto hit = simulate([&](double pos) {
      if (pos <= start) return 887.0;
      if (pos >= start + 0.5) return 301.0;
      return 551.0;
    });
    assert(!hit.enterSentinel && hit.desiredSlotW == 168);
  }
  assert(simulate([](double) { return 717 + 180; }).enterSentinel);
  // A collapsed separator pushes high preferred positions offscreen (invalid frame).
  assert(simulate([](double pos) { return pos > 880 ? 0 : 887; }).enterSentinel);
  assert(blockerSettledOutsideNotchZone(air, 817));
  assert(blockerSettledOutsideNotchZone(air, 451));
  assert(blockerSettledOutsideNotchZone(air, 526));
  assert(!blockerSettledOutsideNotchZone(air, 527));
  assert(!blockerSettledOutsideNotchZone(air, 569));
  assert(blockerSettledOutsideNotchZone(air, 570));
  assert(!decideBlockerFinalize(air, 527, true).enterSentinel);
  assert(decideBlockerFinalize(air, 526, true).enterSentinel);
  assert(decideBlockerFinalize(air, 570, true).enterSentinel);
  assert(decideBlockerFinalize(air, 569, true).desiredSlotW == 180);
  assert(!activeBlockerNeedsRecalib(air, 551, 400, 600));
  assert(!activeBlockerNeedsRecalib(air, 527, 400, 400));
  assert(activeBlockerNeedsRecalib(air, 526, 400, 400));
  assert(!activeBlockerNeedsRecalib(air, 571, 400, 400));
  assert(activeBlockerNeedsRecalib(air, 572, 400, 400));
  auto near = evaluateBlockerCalibCandidate(air, 553);
  assert(near.earlyStop && near.leftOfRightEdge && !near.pushLeft && near.score == 10);
  auto right = evaluateBlockerCalibCandidate(air, 570);
  assert(!right.earlyStop && !right.leftOfRightEdge && right.pushLeft && right.score == 2007);

  const BlockerTarget flat{false, 546, 734, 188, 400};
  assert(blockerCalibProbeWidth(flat, 0) == 16);
  for (double x = 400; x <= 1000; x += 0.5) {
    auto c = evaluateBlockerCalibCandidate(flat, x);
    double distance = std::abs(x - 94 - 640);
    double penalty = x - 188 < 408 ? 500 + (408 - (x - 188)) * 4 : 0;
    assert(c.score == distance + penalty);
    assert(c.pushLeft == (x > 734 && penalty == 0));
    assert(c.earlyStop == (distance <= 6 && penalty == 0));
    assert(c.leftOfRightEdge == (x < 732));
    assert(decideBlockerFinalize(flat, x, false).enterSentinel == (x >= 738));
    auto active = decideBlockerFinalize(flat, x, true);
    assert(!active.enterSentinel && active.desiredSlotW == 188);
    assert(!blockerSettledOutsideNotchZone(flat, x));
    assert(activeBlockerNeedsRecalib(flat, x, x - 94, 640) == (distance > 96));
  }
  const BlockerTarget crowded{false, 546, 734, 188, 560};
  auto blocked = evaluateBlockerCalibCandidate(crowded, 735);
  assert(!blocked.pushLeft && !blocked.earlyStop && blocked.score == 585);
}
`);
  execFileSync('clang++', ['-std=c++17', '-Inative', program + '.cpp', '-o', program]);
  execFileSync(program);
});

test('physical notch keeps a fixed anchor and only disables the blocker on request', () => {
  const source = readFileSync('native/capture-ax.mm', 'utf8');
  const resolve = source.match(/static PrimaryDisplayGeometry resolvePrimaryDisplayGeometry\([\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(resolve, /leftSafeWidth = std::clamp\(leftFree, 140\.0, 180\.0\);/);
  assert.match(resolve, /anchorX = \(\(notchLeftX \+ notchRightX\) \/ 2\.0\) - frame\.origin\.x;/);
  const geometry = source.match(/static napi_value notchGeometry\([\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(geometry, /if \(!wantBlocker\b[^{}]*\{[^}]*resetBlockerSlotOnMain\(\)/);
  assert.match(geometry, /!geo\.physicalNotch && wantBlocker && g_has_blocker_slot_anchor/);
  const verify = source.match(/static void scheduleBlockerVerifyOrRecalibOnMain\([^;{]+\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  for (const body of [geometry, verify]) assert.match(body, /resolvePrimaryDisplayGeometry\(screen,/);
  assert.doesNotMatch(verify, /resetBlockerSlotOnMain/);
  const reset = source.match(/static void resetBlockerSlotOnMain\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  const updateGeo = source.match(/static bool updateBlockerGeometryOnMain\([^;{]+\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.doesNotMatch(reset, /g_last_good_pref_pos/);
  assert.doesNotMatch(updateGeo, /g_last_good_pref_pos/);
});

const internalNotch = { hasNotch: true, width: 168, height: 34, menuBarHeight: 34, leftSafeWidth: 160, rightSafeWidth: 0, anchorX: 756 };
const externalNotch = { hasNotch: false, width: 156, height: 28, menuBarHeight: 28, leftSafeWidth: 132, rightSafeWidth: 56, anchorX: 960 };

function createTestIsland(t) {
  const screen = new EventEmitter();
  const bounds = { x: 0, y: 0, width: 1512, height: 982 };
  screen.getPrimaryDisplay = () => ({ bounds });
  let geometry = internalNotch;
  let anchorChanged;
  let reads = 0;
  const ax = {
    notchGeometry: () => { reads++; return { ...geometry }; },
    startIslandAnchorWatch: cb => { anchorChanged = cb; }
  };
  class Panel {
    destroy() {}
    fitOnScreen() {}
    latestFailure() { return null; }
  }
  const deps = {
    app: { getPath: () => tempRoot },
    ipcMain: { handle: noop, on: noop, removeHandler: noop },
    screen,
    defaultPomodoroSettings: () => ({}),
    nativeAx: () => ax,
    createIslandWindow: (width, height) => new FakeBrowserWindow({ width, height }),
    EdgeNotes: Panel, FinderPanel: Panel, TranslatorPanel: Panel, ClipboardHistoryPanel: Panel
  };
  const { code } = esbuild.transformSync(readFileSync('src/main/island.ts', 'utf8'), { loader: 'ts', format: 'cjs' });
  const mod = { exports: {} };
  const load = name => name.startsWith('node:') ? require(name) : deps;
  new Function('module', 'require', '__dirname', 'process', code)(mod, load, process.cwd(), {
    env: { LASSO_NOOK_CACHE_DIR: join(tempRoot, 'missing', 'nook') }
  });
  const island = new mod.exports.NotchIsland({ settings: () => ({}) });
  t.after(() => island.destroy());
  const win = island.window;
  win.emit('ready-to-show');
  const sent = win.webContents.sent;
  assert.deepEqual(sent.at(-1).payload.notch, internalNotch);
  function update(event, next, changed = true) {
    geometry = next;
    sent.length = 0;
    reads = 0;
    if (event === 'anchor') anchorChanged();
    else screen.emit(event);
    assert.equal(reads, 1, event + ' must measure geometry once');
    assert.deepEqual(sent.map(message => message.channel), changed ? ['island:changed'] : [], event);
    if (changed) assert.deepEqual(sent[0].payload.notch, next);
    const rect = win.getBounds();
    assert.equal(rect.x + rect.width / 2, bounds.x + next.anchorX);
    assert.equal(rect.y, bounds.y);
  }
  return { bounds, island, win, update };
}

test('NotchIsland publishes matching geometry and bounds when the primary display switches in either direction', t => {
  const { bounds, win, update } = createTestIsland(t);
  const initial = win.getBounds();
  bounds.width = 1920;
  update('display-added', externalNotch);
  assert.deepEqual(win.getBounds(), { x: 842, y: 0, width: 236, height: 60 });
  bounds.width = 1512;
  update('display-metrics-changed', internalNotch);
  assert.deepEqual(win.getBounds(), initial);
  bounds.width = 1920;
  update('display-metrics-changed', externalNotch);
  bounds.width = 1512;
  update('display-removed', internalNotch);
  assert.deepEqual(win.getBounds(), initial);
});

test('NotchIsland repositions on native anchor callbacks and only publishes changed notch fields', async t => {
  const { island, win, update } = createTestIsland(t);
  update('anchor', internalNotch, false);
  let geo = { ...internalNotch, anchorX: 710 };
  update('anchor', geo);
  win.setPosition(0, 10);
  update('anchor', geo, false);
  for (const field of ['hasNotch', 'width', 'height', 'menuBarHeight', 'leftSafeWidth', 'rightSafeWidth']) {
    geo = { ...geo, [field]: externalNotch[field] };
    update('anchor', geo);
    update('anchor', geo, false);
  }
  update('anchor', internalNotch);

  // Anchor callbacks during board collapse must not cancel the 220ms exit-animation resize delay.
  island.openBoard();
  assert.equal(win.getBounds().height, 760);
  island.closeBoard();
  assert.equal(win.getBounds().height, 760);
  update('anchor', internalNotch, false);
  assert.equal(win.getBounds().height, 760);
  await delay(260);
  assert.equal(win.getBounds().height, 66);
});

test('Main TaskManager, CaptureManager, VoiceGeminiWebChannel and VoiceAssistant recreate windows on demand after idle destruction', async () => {
  FakeBrowserWindow.instances.length = 0;

  // 1) TaskManager lazy host window + canDestroyHostWindow lifecycle
  class FakeWebContentsView {
    constructor() {
      this.webContents = new FakeWebContents();
      this.bounds = { x: 0, y: 0, width: 400, height: 400 };
      this.visible = false;
    }
    setBackgroundColor() {}
    setVisible(v) {
      this.visible = v;
    }
    setBounds(b) {
      this.bounds = b;
    }
  }
  const taskElectron = {
    BrowserWindow: FakeBrowserWindow,
    WebContentsView: FakeWebContentsView,
    app: { getPath: () => tempRoot, on: noop },
    clipboard: { writeText: noop }
  };
  const { TaskManager } = bundleModule('src/main/tasks.ts', taskElectron);

  let hostWin = null;
  const ensureHost = () => {
    if (!hostWin || hostWin.isDestroyed()) {
      hostWin = new FakeBrowserWindow({ show: false });
      tm.bindWindow(hostWin);
    }
    return hostWin;
  };
  const tm = new TaskManager(
    () => (hostWin && !hostWin.isDestroyed() ? hostWin : null),
    ensureHost,
    noop,
    noop,
    () => ({
      lastTarget: 'api',
      defaultApiChat: { connectionId: 'c1', model: 'm1' },
      memory: { enabled: true, idleMinutes: 5 }
    }),
    () => ({
      connections: () => [{ id: 'c1', name: 'Local', baseURL: 'http://127.0.0.1:1/v1', models: ['m1'], hasCredential: true }]
    }),
    { remove: noop, preview: () => null, get: () => undefined },
    noop
  );

  try {
    // warmPreferred does not create hostWin or standby views when hostWin is absent.
    tm.warmPreferred();
    assert.equal(hostWin, null);
    assert.equal(tm.canDestroyHostWindow(), true);

    // API chat works without creating hostWin; completed/draft API chat allows hostWin destroy, streaming blocks it.
    const apiId = tm.ensureActiveApiTask();
    tm.apiChatDraft(apiId, 'hello main process');
    assert.equal(hostWin, null);
    assert.equal(tm.canDestroyHostWindow(), true);

    // Opening a web task lazily creates hostWin and blocks hostWin destroy while WebContentsView is resident.
    tm.newChat({ target: 'chatgpt' });
    assert.ok(hostWin && !hostWin.isDestroyed());
    const firstHost = hostWin;
    assert.equal(tm.canDestroyHostWindow(), false, 'resident WebContentsView must block host window destruction');

    const webTaskId = tm.snapshot().activeTaskId;
    await tm.close(webTaskId);
    tm.releaseHostWindowViews();
    assert.equal(tm.canDestroyHostWindow(), true, 'closing web task allows host window destruction while preserving API chat');
    firstHost.destroy();
    hostWin = null;

    // Next web task seamlessly recreates a brand new host window, and API chat draft is still preserved.
    tm.newChat({ target: 'gemini' });
    assert.ok(hostWin && hostWin !== firstHost && !hostWin.isDestroyed());
    assert.equal(tm.getApiChat(apiId)?.draft, 'hello main process');
  } finally {
    tm.dispose();
  }

  // 2) VoiceGeminiWebChannel 5m workerWindow idle destruction & recreation preserving persist:gemini partition
  FakeBrowserWindow.instances.length = 0;
  let clearedStorage = 0;
  const geminiElectron = {
    BrowserWindow: FakeBrowserWindow,
    session: {
      fromPartition: name => ({
        name,
        getUserAgent: () => 'Mozilla/5.0 Electron/45.0.0 Chrome/142.0',
        setUserAgent: noop,
        setProxy: async () => {},
        clearStorageData: async () => {
          clearedStorage++;
        }
      })
    }
  };
  const { VoiceGeminiWebChannel } = bundleModule('src/main/voice/gemini-web.ts', geminiElectron);
  const geminiLogs = [];
  const gemini = new VoiceGeminiWebChannel(msg => geminiLogs.push(msg), 35);
  try {
    assert.equal(FakeBrowserWindow.instances.length, 0);

    const status1 = await gemini.checkStatus('https://gemini.google.com/app');
    assert.equal(status1.loggedIn, true);
    assert.equal(status1.ready, true);
    assert.equal(FakeBrowserWindow.instances.length, 1);
    const worker1 = FakeBrowserWindow.instances[0];
    assert.equal(worker1.options.webPreferences.partition, 'persist:gemini');
    assert.equal(worker1.options.webPreferences.backgroundThrottling, false, 'unthrottled during active task');
    // Second request while worker1 is still alive toggles setBackgroundThrottling(false) -> (true)
    await gemini.checkStatus('https://gemini.google.com/app');
    assert.deepEqual(worker1.webContents.throttlingHistory.slice(-2), [false, true], 'must re-enable backgroundThrottling when idle');

    await delay(65);
    assert.equal(worker1.isDestroyed(), true, 'workerWindow must be destroyed after idle timeout');
    assert.equal(clearedStorage, 0, 'must never clear persist:gemini cookies/storage on idle destroy');

    const status2 = await gemini.checkStatus('https://gemini.google.com/app');
    assert.equal(status2.ready, true);
    assert.equal(FakeBrowserWindow.instances.length, 2, 'must seamlessly recreate workerWindow on next voice request');
  } finally {
    gemini.dispose?.();
  }

  // 3) VoiceAssistant capsuleWindow lazy creation, idle destruction, and recreation
  FakeBrowserWindow.instances.length = 0;
  const voiceDir = mkdtempSync(join(tempRoot, 'voice-cap-'));
  const voiceElectron = {
    BrowserWindow: FakeBrowserWindow,
    app: { getPath: () => voiceDir, on: noop },
    globalShortcut: { register: () => true, unregister: noop },
    ipcMain: { handle: noop, on: noop },
    screen: {
      getCursorScreenPoint: () => ({ x: 500, y: 500 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })
    },
    session: { fromPartition: () => ({ getUserAgent: () => 'Mozilla/5.0', setUserAgent: noop, setProxy: async () => {} }) },
    shell: { openExternal: async () => {} }
  };
  globalThis.uiShotsNode = true;
  const { VoiceAssistant } = bundleModule('src/main/voice/coordinator.ts', voiceElectron);
  const assistant = new VoiceAssistant({
    dataRoot: voiceDir,
    capsuleIdleMs: 35,
    secretBox: { get: () => '', set: noop, delete: noop },
    preloadPath: '/tmp/voice-preload.cjs',
    rendererFile: '/tmp/index.html',
    appearance: () => ({ fonts: { display: '', text: '', ui: '', mono: '' }, importedFonts: [], iconStyle: 'sketch' }),
    captureClipboardImage: async () => ({ id: '1', path: '/tmp/a.png', width: 10, height: 10, thumbnail: '' }),
    triggerAreaScreenshot: async () => {},
    openRecordingPanel: async () => {},
    openVoiceSettings: noop,
    assertLocal: noop
  });
  try {
    assistant.start();
    assert.equal(FakeBrowserWindow.instances.length, 0, 'VoiceAssistant.start() must not precreate capsuleWindow');

    const cap1 = assistant.previewCapsuleForShots({ phase: 'speaking', subtitle: '早安' });
    cap1.showInactive();
    await delay(180);
    assert.equal(FakeBrowserWindow.instances.length, 1);

    // Return to idle and hide -> idle timer destroys capsuleWindow (freeing AudioContext & AudioService).
    assistant.cancelSession();
    await delay(65);
    assert.equal(cap1.isDestroyed(), true, 'capsuleWindow must be destroyed after hidden idle');

    const cap2 = assistant.previewCapsuleForShots({ phase: 'speaking', subtitle: '晚安' });
    assert.equal(FakeBrowserWindow.instances.length, 2, 'capsuleWindow must recreate on next voice session');
    assert.notEqual(cap2, cap1);
  } finally {
    assistant.dispose();
    delete globalThis.uiShotsNode;
  }

  // 4) CaptureManager cachedWindow 2-minute idle destruction & recreation
  FakeBrowserWindow.instances.length = 0;
  const { code } = esbuild.transformSync(readFileSync('src/main/capture/index.ts', 'utf8'), { loader: 'ts', format: 'cjs' });
  const { IdleWindowTimer } = bundleModule('src/main/idle-sleep.ts', {});
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 0, width: 1000, height: 800 } };
  const capDeps = {
    BrowserWindow: FakeBrowserWindow,
    app: { getPath: () => tempRoot, on: noop, focus: noop, isHidden: () => false },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 100, height: 100 }), toBitmap: () => Buffer.alloc(40000) }) },
    ipcMain: { handle: noop, on: noop, removeHandler: noop, removeAllListeners: noop },
    screen: { on: noop, off: noop, getAllDisplays: () => [display] },
    powerMonitor: { on: noop, off: noop },
    systemPreferences: { getMediaAccessStatus: () => 'granted', subscribeLocalNotification: noop, unsubscribeLocalNotification: noop },
    fromMainFrame: () => true,
    loadNativeCapture: () => ({ snapshot: () => ({ visible: true }), setInlinePresentation: noop, release: noop, invalidate: noop }),
    nativeAx: () => ({}),
    closeOnCommandW: noop,
    sealLocal: noop,
    setWindowPresence: noop,
    handleEditorServices: () => noop,
    editorSettings: () => ({}),
    bindDisplay: d => d,
    sameCaptureDisplay: () => true,
    clip: r => r,
    regionPixels: r => r,
    IdleSleep: class { active() {} idle() {} dispose() {} },
    IdleWindowTimer,
    OCRService: class { busy = false; reset() {} },
    RecordingCapture: class { busy = false; nativeEvent() {} dispose() {} },
    CandidateDetection: class { stop() {} release() {} begin() { return {}; } },
    ScrollSession: class {},
    RegionStore: class {},
    CaptureHistoryStore: class { close() {} },
    PinManager: class { dispose() {} },
    CaptureEfficiencyControl: class { state = { phase: 'idle' }; restoreArea() {} cancel() {} }
  };
  const prevEnv = process.env.LASSO_CAPTURE_IDLE_MS;
  process.env.LASSO_CAPTURE_IDLE_MS = '35';
  try {
    const capMod = { exports: {} };
    const capLoad = name => (name === 'node:fs' ? { rmSync: noop } : name.startsWith('node:') ? require(name) : capDeps);
    new Function('module', 'require', '__dirname', code)(capMod, capLoad, process.cwd());
    const cm = new capMod.exports.CaptureManager(
      noop,
      noop,
      noop,
      noop,
      noop,
      () => ({ actions: { rect: { show: true } } }),
      noop,
      () => ({}),
      () => ({ enabled: true, idleMinutes: 5 }),
      noop,
      () => ({})
    );
    assert.equal(FakeBrowserWindow.instances.length, 0, 'CaptureManager must not prewarm window on construction');
    cm.systemResume();
    assert.equal(FakeBrowserWindow.instances.length, 0, 'CaptureManager.systemResume must not prewarm window');

    const shotWin1 = await cm.prepareWindow();
    assert.equal(FakeBrowserWindow.instances.length, 1);
    cm.destroyIdle.sync();
    await delay(65);
    assert.equal(shotWin1.isDestroyed(), true, 'cached screenshot editor window must destroy after hidden idle');

    const shotWin2 = await cm.prepareWindow();
    assert.equal(FakeBrowserWindow.instances.length, 2, 'CaptureManager must seamlessly recreate cachedWindow on next capture');
    assert.notEqual(shotWin2, shotWin1);
    cm.destroyIdle.dispose();
  } finally {
    if (prevEnv === undefined) delete process.env.LASSO_CAPTURE_IDLE_MS;
    else process.env.LASSO_CAPTURE_IDLE_MS = prevEnv;
  }
});
