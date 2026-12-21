const { app, BrowserWindow, screen } = require('electron');
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

app.setActivationPolicy('accessory');
app.whenReady().then(async () => {
  assert.match(process.versions.electron, /^45\./);
  const opts = { width: 320, height: 240, frame: false, show: false, hasShadow: false };
  const picker = new BrowserWindow(opts);
  const win = new BrowserWindow({ ...opts, webPreferences: { backgroundThrottling: false } });
  picker.setAlwaysOnTop(true, 'screen-saver');
  win.setAlwaysOnTop(true, 'screen-saver', -1);
  const wc = win.webContents;
  const page = join(process.argv.at(-1), 'editor.html');
  writeFileSync(page, '<body style="background:gray"><script src="editor.js"></script></body>');
  wc.on('console-message', event => { if (event.level === 'error') console.error(event.message); });
  await wc.loadFile(page);
  for (const { id, workArea } of screen.getAllDisplays()) {
    const rect = { x: workArea.x + 40, y: workArea.y + 40, width: 320, height: 240 };
    for (const covered of [true, false]) {
      win.hide();
      wc.setBackgroundThrottling(true);
      await wait(1100);
      if (covered) { picker.setBounds(rect); picker.showInactive(); }
      const start = performance.now();
      wc.setBackgroundThrottling(false);
      win.setBounds(rect);
      win.setOpacity(covered ? 1 : 0);
      win.showInactive();
      await wc.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
      const frame = await wc.capturePage({ x: 0, y: 0, width: 1, height: 1 });
      const elapsed = performance.now() - start;
      console.log(id, covered ? 'covered' : 'transparent', elapsed.toFixed(1), 'ms');
      assert.ok(!frame.isEmpty());
      assert.ok(elapsed < 500, 'slow handoff: ' + elapsed);
      win.hide();
      win.setOpacity(1);
      picker.hide();
    }
  }
  for (const region of [false, true]) {
    const events = await wc.executeJavaScript('window.probe(' + region + ')');
    assert.deepEqual(events, ['ready', 'pixels'], 'region=' + region + ': ' + events);
  }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
