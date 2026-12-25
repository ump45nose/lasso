import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const code = esbuild.buildSync({
  stdin: {
    contents: ['lan-sync', 'island-clipboard', 'sync-webdav', 'settings', 'presets']
      .map((name) => `export * from './src/main/${name}'`)
      .join(';'),
    resolveDir: process.cwd()
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron', 'selection-hook'],
  write: false
}).outputFiles[0].text;
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

async function until(check, label = '同步超时') {
  const end = Date.now() + 6000;
  while (!check()) {
    if (Date.now() > end) assert.fail(label);
    await delay(15);
  }
}

// Only replace Electron OS surfaces. Both peers use real history, disk, WebDAV whitelist, TCP and TLS.
async function device(t, name, enabled = true) {
  const root = mkdtempSync(join(process.cwd(), '.lan-test-')),
    notes = join(root, 'notes'),
    downloads = join(root, 'downloads');
  mkdirSync(notes);
  mkdirSync(downloads);
  const writes = [],
    pins = [],
    meta = { changeCount: 0 },
    source = { pid: 1, bundleId: 'com.apple.Passwords' };
  const write = (value) => {
    writes.push(value);
    meta.changeCount++;
  };
  const image = (bytes) => ({
    isEmpty: () => false,
    getSize: () => ({ width: 1, height: 1 }),
    resize: () => image(png),
    toPNG: () => bytes
  });
  const electron = {
    app: { on() {}, getPath: () => root },
    ipcMain: { on() {}, handle() {}, removeHandler() {}, removeAllListeners() {} },
    ClipboardItem: class {
      constructor(data) {
        this.data = data;
      }
    },
    clipboard: {
      writeText: write,
      write,
      read: () => {
        throw Error('不应读取敏感内容');
      }
    },
    nativeImage: { createFromBuffer: image, createFromPath: (path) => image(readFileSync(path)) }
  };
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', '__dirname', code)(
    mod.exports,
    (id) => (id === 'electron' ? electron : id.endsWith('.node') ? { icon: () => null } : require(id)),
    mod,
    root
  );
  const { LanSyncService, ClipboardHistoryPanel, WebDavSyncService, defaultSettings, defaultPresets } = mod.exports;
  const data = { settings: defaultSettings(), presets: structuredClone(defaultPresets) };
  data.settings.apiKey = 'SECRET-' + name;
  data.settings.screenshot.directory = root;
  const history = new ClipboardHistoryPanel(
    {},
    {
      directory: join(root, 'history'),
      settings: () => data.settings,
      ax: { pasteboardMeta: () => meta, frontmostApp: () => source }
    }
  );
  const config = new WebDavSyncService(root, {
    readSettings: () => data.settings,
    readPresets: () => data.presets,
    writeSettings: (value) => {
      data.settings = value;
      service.configChanged();
    },
    writePresets: (value) => {
      data.presets = value;
      service.configChanged();
    }
  });
  const options = {
    root,
    downloads,
    notes,
    history,
    config,
    host: '127.0.0.1',
    discovery: false,
    pin: async (bytes) => pins.push(bytes)
  };
  let service = new LanSyncService(options);
  t.after(async () => {
    await service.dispose();
    history.destroy();
    await history.flush();
    config.dispose();
    execFileSync('python3', ['-c', 'import shutil,sys; shutil.rmtree(sys.argv[1])', root]);
  });
  assert.equal(service.snapshot().prefs.enabled, false);
  assert.equal(service.snapshot().listeningPort, null);
  await service.savePrefs({ deviceName: name, enabled });
  return {
    root,
    notes,
    downloads,
    writes,
    pins,
    history,
    meta,
    source,
    data,
    config,
    get service() {
      return service;
    },
    entries: () => history.snapshot().entries,
    snap: () => service.snapshot(),
    address: () => '127.0.0.1:' + service.snapshot().listeningPort,
    async restart() {
      await service.dispose();
      service = new LanSyncService(options);
      await service.start();
    }
  };
}
async function request(a, b) {
  await a.service.connectAddress(b.address());
  await until(() => a.snap().activePairing && b.snap().activePairing);
  const incoming = b.snap().activePairing,
    outgoing = a.snap().activePairing;
  assert.equal(incoming.direction, 'incoming');
  assert.equal(outgoing.direction, 'outgoing');
  assert.match(incoming.code, /^\d{6}$/);
  assert.equal(incoming.code, outgoing.code);
  return incoming.sessionId;
}
async function connected(a, b) {
  await until(() => a.snap().trustedPeers[0]?.connected && b.snap().trustedPeers[0]?.connected, '未建立连接');
}
async function pair(t) {
  const a = await device(t, 'Alpha'),
    b = await device(t, 'Beta');
  await b.service.respondPairing(await request(a, b), true);
  await connected(a, b);
  return [a, b];
}
test('拒绝、确认、证书绑定、持久化重连与撤销', async (t) => {
  const a = await device(t, 'Alpha'),
    b = await device(t, 'Beta');
  await b.service.respondPairing(await request(a, b), false);
  await until(() => !a.snap().activePairing);
  assert.deepEqual(a.snap().trustedPeers, []);
  await b.service.respondPairing(await request(a, b), true);
  await connected(a, b);
  const peer = b.snap().trustedPeers[0];
  await a.restart();
  await connected(a, b);
  assert.equal(b.snap().trustedPeers[0].fingerprint, peer.fingerprint);
  assert.equal(a.snap().prefs.deviceName, 'Alpha');
  const c = await device(t, 'Other');
  const credentials = JSON.parse(readFileSync(join(c.root, 'lan-sync', 'identity.json')));
  for (const header of [
    { type: 'clipboard', text: 'forged' },
    { type: 'hello', deviceId: peer.deviceId, deviceName: 'Alpha', port: 1234, sessionId: randomUUID(), pair: true }
  ]) {
    const socket = connect({ host: '127.0.0.1', port: b.snap().listeningPort, ...credentials, rejectUnauthorized: false });
    await once(socket, 'secureConnect');
    const bytes = Buffer.from(JSON.stringify({ ...header, size: 0 })),
      length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(2000) });
    socket.write(Buffer.concat([length, bytes]));
    await closed;
  }
  assert.deepEqual(b.entries(), []);
  assert.equal(b.snap().activePairing, null);
  await b.service.removePeer(peer.deviceId);
  await until(() => !a.snap().trustedPeers[0]?.connected);
  assert.deepEqual(b.snap().trustedPeers, []);
});
test('实际剪贴板历史收发、忽略自身写入、敏感来源与文件、手动大图和贴图', async (t) => {
  const [a, b] = await pair(t);
  for (const [bundleId, concealed, transient] of [
    ['com.apple.Passwords'],
    ['com.bitwarden.desktop'],
    ['com.1password.1password'],
    ['normal', true],
    ['normal', false, true]
  ]) {
    a.source.bundleId = bundleId;
    Object.assign(a.meta, { concealed, transient });
    a.meta.changeCount++;
    assert.equal(await a.history.poll(), null);
  }
  a.history.pushEntry({ id: 'file', kind: 'files', text: '/private', createdAt: Date.now() });
  a.history.recordText('hello');
  await until(() => b.writes.length === 1);
  assert.equal(b.entries()[0].originDeviceName, 'Alpha');
  assert.match(b.entries()[0].syncKey, /^text:[a-f0-9]{64}$/);
  assert.equal(await b.history.poll(), null);
  await a.history.recordScreenshot(png);
  await until(() => b.writes.length === 2);
  assert.equal(b.entries()[0].kind, 'image');
  assert.equal(b.entries().length, 2);
  await b.service.savePrefs({ autoWriteClipboard: false });
  a.history.recordText('list only');
  await until(() => b.entries()[0].text === 'list only');
  assert.equal(b.writes.length, 2);
  const big = Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]);
  await a.history.recordScreenshot(big);
  await delay(150);
  assert.equal(b.entries().length, 3);
  assert.equal(
    (await a.history.act({ action: 'send-peer', id: a.entries()[0].id, peerId: b.snap().selfDeviceId })).error,
    null
  );
  await until(() => b.writes.length === 3);
  assert.equal(b.entries()[0].imageBytes, big.length);
  await a.service.sendImage(png, true);
  await until(() => b.pins.length === 1);
  assert.deepEqual(b.pins[0], png);
  assert.deepEqual(a.writes, []);
});
test('断线时最近 30 条、收藏与删除合并，补齐不覆盖系统剪贴板', async (t) => {
  const [a, b] = await pair(t);
  const first = a.history.recordText('fav'),
    second = a.history.recordText('delete');
  await a.history.act({ action: 'toggle-fav', id: first.id });
  await until(() => b.entries().some((e) => e.favorite) && b.entries().length === 2);
  await a.service.dispose();
  const before = b.writes.length;
  await a.history.act({ action: 'toggle-fav', id: first.id });
  await a.history.act({ action: 'delete', id: second.id });
  const old = a.history.recordText('old');
  await a.history.act({ action: 'toggle-fav', id: old.id });
  for (let i = 0; i < 34; i++) a.history.recordText('line ' + i);
  await a.restart();
  await connected(a, b);
  await until(
    () =>
      b.entries().some((e) => e.text === 'old' && e.favorite) &&
      b.entries().filter((e) => e.text.startsWith('line')).length === 30
  );
  assert.equal(
    b.entries().some((e) => e.text === 'delete' || (e.text === 'fav' && e.favorite)),
    false
  );
  assert.equal(b.entries()[0].text, 'line 33');
  assert.equal(b.writes.length, before);
});
test('重复内容条目下收藏保留：配对前重复复制、清空未收藏与无同伴单删均不误删收藏', async (t) => {
  const a = await device(t, 'Alpha', false);
  const favA = a.history.recordText('dup-keep');
  await a.history.act({ action: 'toggle-fav', id: favA.id });
  await delay(1100);
  a.history.recordText('middle-item');
  const plainA = a.history.recordText('dup-keep');
  assert.notEqual(plainA.id, favA.id);
  assert.deepEqual(
    a.entries().map((e) => [e.text, e.favorite]),
    [
      ['dup-keep', false],
      ['middle-item', false],
      ['dup-keep', true]
    ]
  );

  // 未开启互联时若有两条同文收藏 [A★, B, A★]，取消其中一条收藏不应连带取消另一条
  const c = await device(t, 'Gamma', false);
  const c1 = c.history.recordText('same-fav');
  await c.history.act({ action: 'toggle-fav', id: c1.id });
  await delay(1100);
  c.history.recordText('other');
  const c2 = c.history.recordText('same-fav');
  await c.history.act({ action: 'toggle-fav', id: c2.id });
  await c.history.act({ action: 'toggle-fav', id: c2.id }); // 取消较新一条收藏，旧收藏仍须保留
  await c.history.act({ action: 'clear-all' });
  assert.deepEqual(c.entries().map((e) => [e.id, e.favorite]), [[c1.id, true]]);

  // 开启互联但尚无在线同伴时：单删一条未收藏重复记录，不得连坐删除同内容的收藏记录
  await a.service.savePrefs({ enabled: true });
  await a.history.act({ action: 'delete', id: plainA.id });
  assert.equal(a.entries().some((e) => e.id === favA.id && e.favorite), true);

  // 再复制一次形成 [dup-keep(否), middle-item(否), dup-keep(是)] 后与 Beta 配对
  await delay(1100);
  a.history.recordText('dup-keep');
  const b = await device(t, 'Beta');
  await b.service.respondPairing(await request(a, b), true);
  await connected(a, b);
  await until(() => b.entries().some((e) => e.text === 'dup-keep' && e.favorite));

  // 执行清空未收藏历史：两端都必须保留收藏的 dup-keep，清理未收藏的 middle-item
  await a.history.act({ action: 'clear-all' });
  await until(() => !b.entries().some((e) => e.text === 'middle-item'));
  assert.deepEqual(a.entries().map((e) => [e.text, e.favorite]), [['dup-keep', true]]);
  assert.deepEqual(b.entries().map((e) => [e.text, e.favorite]), [['dup-keep', true]]);
});
test('插图先于正文、删除、并发冲突副本双向收敛', async (t) => {
  const [a, b] = await pair(t),
    note = (d) => join(d.notes, 'Scratchpad.md');
  mkdirSync(join(a.notes, 'assets'));
  writeFileSync(join(a.notes, 'assets', 'img.png'), png);
  writeFileSync(note(a), '![](assets/img.png)');
  writeFileSync(join(a.notes, 'gone.md'), 'bye');
  a.service.notesChanged();
  await until(() => existsSync(note(b)) && existsSync(join(b.notes, 'gone.md')));
  assert.deepEqual(readFileSync(join(b.notes, 'assets', 'img.png')), png);
  unlinkSync(join(a.notes, 'gone.md'));
  a.service.notesChanged();
  await until(() => !existsSync(join(b.notes, 'gone.md')));
  await a.service.dispose();
  writeFileSync(note(a), 'A 离线');
  await delay(30);
  writeFileSync(note(b), 'B 离线');
  b.service.notesChanged();
  await a.restart();
  await connected(a, b);
  for (const d of [a, b]) {
    const copy = join(d.notes, 'Scratchpad (冲突副本 - Alpha).md');
    await until(() => existsSync(copy) && readFileSync(note(d), 'utf8') === 'B 离线');
    assert.equal(readFileSync(copy, 'utf8'), 'A 离线');
    assert.equal(readdirSync(d.notes).length, 3);
  }
});
test('双方启用才传预设，保留本机密钥、目录和字体', async (t) => {
  const [a, b] = await pair(t);
  await a.service.savePrefs({ syncPresets: true });
  a.data.presets[0].template = 'changed';
  a.service.configChanged();
  await delay(250);
  assert.notEqual(b.data.presets[0].template, 'changed');
  const original = b.data.settings.fonts;
  a.data.settings.fonts = { ...a.data.settings.fonts, ui: 'Alpha Local Only' };
  const transmitted = [];
  const link = a.service.links.get(b.snap().selfDeviceId),
    send = link.send.bind(link);
  link.send = (header, bytes) => {
    if (header.type === 'config') transmitted.push(header.bundle);
    return send(header, bytes);
  };
  await b.service.savePrefs({ syncPresets: true });
  await until(() => b.data.presets[0].template === 'changed');
  assert.equal(b.data.settings.apiKey, 'SECRET-Beta');
  assert.equal(b.data.settings.screenshot.directory, b.root);
  assert.deepEqual(b.data.settings.fonts, original);
  assert.ok(transmitted.length > 0);
  assert.doesNotMatch(JSON.stringify(transmitted), /SECRET-Alpha|\.lan-test-|Alpha Local Only/);
  b.data.presets[0].template = 'reply';
  b.service.configChanged();
  await until(() => a.data.presets[0].template === 'reply');
});
test('多文件分块校验、重名、穿越与断流清理', async (t) => {
  const [a, b] = await pair(t),
    content = Buffer.alloc(900000, 17);
  const files = ['one.bin', 'two.txt'].map((name) => join(a.root, name));
  writeFileSync(files[0], content);
  writeFileSync(files[1], 'two');
  writeFileSync(join(b.downloads, 'one.bin'), 'old');
  await a.service.sendFiles(files);
  await until(() => existsSync(join(b.downloads, 'two.txt')));
  assert.deepEqual(readFileSync(join(b.downloads, 'one-1.bin')), content);
  assert.equal(readFileSync(join(b.downloads, 'one.bin'), 'utf8'), 'old');
  const link = () => a.service.links.get(b.snap().selfDeviceId);
  await link().send({ type: 'file-start', name: 'incomplete', length: 100 });
  await until(() => readdirSync(b.downloads).some((f) => f.endsWith('.lasso-part')));
  link().socket.destroy();
  await until(() => !readdirSync(b.downloads).some((f) => f.endsWith('.lasso-part')));
  await connected(a, b);
  await link().send({ type: 'file-start', name: '../escaped', length: 0 });
  await until(() => !b.snap().trustedPeers[0].connected);
  assert(!existsSync(join(b.root, 'escaped')));
});
test('手机网页仅正确口令可读写文字和图片，刷新立即撤销旧链接', async (t) => {
  const a = await device(t, 'Alpha');
  await a.service.savePrefs({ mobileWebEnabled: true });
  const { url, qrSvg } = a.snap().mobileWeb;
  assert.match(qrSvg, /<svg/);
  assert.match(url, /\/mobile\/[a-f0-9]{32}$/);
  for (const path of ['/', '/mobile/invalid', new URL(url).pathname + 'x'])
    assert.equal((await fetch(new URL(path, url))).status, 403);
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(url + 'wrong/text', { method: 'POST', body: 'blocked' })).status, 403);
  assert.deepEqual(a.writes, []);
  assert.equal((await fetch(url + '/text', { method: 'POST', body: 'from phone' })).status, 200);
  assert.equal(a.writes[0], 'from phone');
  assert.equal((await fetch(url + '/image', { method: 'POST', body: png })).status, 200);
  const items = await (await fetch(url + '/recent')).json();
  assert.equal(items[1].text, 'from phone');
  assert.equal(items[0].kind, 'image');
  assert.deepEqual(Buffer.from(await (await fetch(url + '/image/' + items[0].id)).arrayBuffer()), png);
  await a.service.refreshMobileToken();
  assert.equal((await fetch(url)).status, 403);
});
test('重新开启时双向交换清单，只有两端同意才自动同步', async (t) => {
  const [a, b] = await pair(t);
  await a.service.savePrefs({ syncNotes: false, syncClipboard: false });
  await b.service.savePrefs({ syncPresets: true });
  await delay(100);
  a.history.recordText('local while paused');
  b.history.recordText('remote while paused');
  writeFileSync(join(a.notes, 'only-a.md'), 'A');
  a.service.notesChanged();
  writeFileSync(join(b.notes, 'only-b.md'), 'B');
  b.service.notesChanged();
  a.data.presets[0].template = 'edited before enabling';
  a.service.configChanged();
  await delay(300);
  assert.equal(b.entries().length, 1);
  assert.equal(a.entries().length, 1);
  assert.equal(readdirSync(a.notes).length, 1);
  assert.equal(readdirSync(b.notes).length, 1);
  assert.notEqual(b.data.presets[0].template, 'edited before enabling');
  await a.service.savePrefs({ syncNotes: true, syncClipboard: true, syncPresets: true });
  await until(() => a.entries().length === 2 && b.entries().length === 2, '恢复后未双向补齐');
  await until(() => readdirSync(a.notes).length === 2 && readdirSync(b.notes).length === 2);
  await until(() => b.data.presets[0].template === 'edited before enabling');
  assert.deepEqual(a.writes, []);
  assert.deepEqual(b.writes, []);
});
test('校验失败不落盘，仍能同时直连并保持单条连接', async (t) => {
  const [a, b] = await pair(t);
  const link = a.service.links.get(b.snap().selfDeviceId);
  await link.send({ type: 'file-start', name: 'bad.txt', length: 3 });
  await link.send({ type: 'file-chunk' }, Buffer.from('abc'));
  await link.send({ type: 'file-end', hash: '0'.repeat(64) });
  await until(() => !b.snap().trustedPeers[0].connected && readdirSync(b.downloads).length === 0);
  await Promise.allSettled([a.service.connectAddress(b.address()), b.service.connectAddress(a.address())]);
  await connected(a, b);
  await delay(100);
  assert.equal(a.service.links.size, 1);
  assert.equal(b.service.links.size, 1);
  a.history.recordText('once');
  await until(() => b.writes.length === 1);
  assert.deepEqual(b.writes, ['once']);
});
test('没有 Bonjour 时双端同时重启沿用手动地址，离线预设按最后修改时间合并', async (t) => {
  const [a, b] = await pair(t);
  await Promise.all([a.service.savePrefs({ syncPresets: true }), b.service.savePrefs({ syncPresets: true })]);
  await Promise.all([a.service.dispose(), b.service.dispose()]);
  a.data.presets[0].template = 'earlier';
  a.service.configChanged();
  await delay(15);
  b.data.presets[0].template = 'latest';
  b.service.configChanged();
  await Promise.all([a.restart(), b.restart()]);
  await connected(a, b);
  await until(() => a.data.presets[0].template === 'latest');
  assert.equal(b.data.presets[0].template, 'latest');
});
test('安全默认值、设置范围、禁用即断开，手机端旧链接不能重用', async (t) => {
  const [a, b] = await pair(t);
  const { prefs } = a.snap();
  assert.equal(prefs.syncPresets, false);
  assert.equal(prefs.mobileWebEnabled, false);
  assert.equal(prefs.recentLimit, 30);
  assert.equal(prefs.autoWriteClipboard, true);
  for (const recentLimit of [0, 9, 10.5, 101]) await assert.rejects(a.service.savePrefs({ recentLimit }));
  await a.service.savePrefs({ mobileWebEnabled: true, recentLimit: 10 });
  const { url } = a.snap().mobileWeb;
  await a.service.savePrefs({ enabled: false });
  assert.equal(a.snap().listeningPort, null);
  assert.equal(a.snap().mobileWeb.url, null);
  await until(() => !b.snap().trustedPeers[0].connected);
  await assert.rejects(fetch(url));
  await a.service.savePrefs({ enabled: true });
  await connected(a, b);
  assert.notEqual(a.snap().mobileWeb.url, url);
});
test('单方连续编辑不产生冲突副本，便签和插图路径均受限', async (t) => {
  const [a, b] = await pair(t),
    note = (d) => join(d.notes, 'ordinary.md');
  writeFileSync(note(a), 'version 1');
  a.service.notesChanged();
  await until(() => existsSync(note(b)));
  writeFileSync(note(b), 'version 2');
  b.service.notesChanged();
  await until(() => readFileSync(note(a), 'utf8') === 'version 2');
  assert.deepEqual(readdirSync(a.notes), ['ordinary.md']);
  for (const name of ['../escape.md', 'assets/../../escape.png']) {
    const link = a.service.links.get(b.snap().selfDeviceId);
    await link.send({ type: 'notes', items: [{ name, hash: null, updatedAt: Date.now(), author: 'Alpha' }] });
    await until(() => !b.snap().trustedPeers[0].connected);
    await a.service.connectAddress(b.address());
    await connected(a, b);
  }
  assert.equal(existsSync(join(b.root, 'escape.md')), false);
  assert.equal(existsSync(join(b.root, 'escape.png')), false);
});
