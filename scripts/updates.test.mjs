import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { diskImageName } from './direct-dmg.mjs';
import { checkForUpdate, isDirectDistribution } from '../src/main/updates.ts';

const name = diskImageName('0.10.0');
const downloadUrl = 'https://github.com/ump45nose/lasso/releases/download/v0.10.0/' + name;
const asset = { name, state: 'uploaded', size: 1024, browser_download_url: downloadUrl };
const release = { tag_name: 'v0.10.0', draft: false, prerelease: false, assets: [asset] };
const direct = { current: '0.9.9', arch: 'arm64', direct: true, manual: false };

function mockRelease(t, body) {
  return t.mock.method(globalThis, 'fetch', async () => Response.json(body));
}

test('only the main bundle boolean opts into direct distribution', async t => {
  await mkdir('outputs', { recursive: true });
  const directory = await mkdtemp('outputs/update-check-bundle-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const resources = join(directory, 'Resources');
  assert.equal(await isDirectDistribution(resources), false);
  for (const value of ['<false/>', '<string>true</string>', '<integer>1</integer>', '<true/>']) {
    await writeFile(join(directory, 'Info.plist'), `<plist version="1.0"><dict><key>LassoDirectDistribution</key>${value}</dict></plist>`);
    assert.equal(await isDirectDistribution(resources), value === '<true/>');
  }
});

test('numeric comparison selects only the matching official DMG', async t => {
  const request = mockRelease(t, { ...release, assets: [{ name: 'Lasso-0.10.0-delivery-arm64.zip' }, asset] });
  const notice = await checkForUpdate(direct);
  assert.equal(request.mock.calls[0].arguments[0], 'https://api.github.com/repos/ump45nose/lasso/releases/latest');
  assert.equal(notice.downloadUrl, downloadUrl);
  assert.match(notice.message, /0\.10\.0/);
});

test('development and dual-Mac users keep their own update channel, even with a public DMG', async t => {
  mockRelease(t, release);
  for (const manual of [true, false]) {
    const notice = await checkForUpdate({ ...direct, direct: false, manual });
    assert.match(notice.message, /原安装渠道/);
    assert.equal(notice.downloadUrl, undefined);
  }
});

test('no automatic prompt for current, older, malformed, draft or prerelease versions', async t => {
  const request = mockRelease(t, release);
  for (const current of ['0.10.0', '0.10.1', '1.0.0', '0.10.0-beta', 'broken']) {
    assert.equal(await checkForUpdate({ ...direct, current }), null);
  }
  for (const invalid of [{ draft: true }, { prerelease: true }, { tag_name: 'v0.10.0-beta.1' }, { tag_name: 'v0.10.0/../other' }, { tag_name: 123 }]) {
    request.mock.mockImplementation(async () => Response.json({ ...release, ...invalid }));
    assert.equal(await checkForUpdate(direct), null);
  }
});

test('missing, incomplete, foreign or mismatched downloads never get a link', async t => {
  const request = mockRelease(t, release);
  assert.equal(await checkForUpdate({ ...direct, arch: 'x64' }), null);
  for (const assets of [
    [], null, [{ ...asset, state: 'starter' }], [{ ...asset, size: 0 }],
    [{ ...asset, name: name.replace('arm64', 'x64') }],
    [{ ...asset, name: name.replace('0.10.0', '0.9.0') }],
    [{ ...asset, browser_download_url: downloadUrl.replace('ump45nose', 'another') }],
    [{ ...asset, browser_download_url: downloadUrl.replace('v0.10.0', 'v0.9.0') }],
    [{ ...asset, browser_download_url: 'file:///tmp/other' }]
  ]) {
    request.mock.mockImplementation(async () => Response.json({ ...release, assets }));
    assert.equal(await checkForUpdate(direct), null);
    assert.equal((await checkForUpdate({ ...direct, manual: true })).downloadUrl, undefined);
  }
});

test('manual checks report no change and connection errors, automatic checks fail quietly', async t => {
  const request = mockRelease(t, release);
  assert.match((await checkForUpdate({ ...direct, current: '0.10.0', manual: true })).message, /最新/);
  for (const failure of [async () => Response.error(), async () => { throw Error('offline'); }]) {
    request.mock.mockImplementation(failure);
    assert.equal(await checkForUpdate(direct), null);
    assert.match(await checkForUpdate({ ...direct, manual: true }), /无法检查更新/);
  }
});
