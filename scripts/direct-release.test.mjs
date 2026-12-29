import assert from 'node:assert/strict';
import test from 'node:test';
import { requireDelivery, missingAssets } from './direct-release.mjs';

const source = { sourceCommit: 'a'.repeat(40), sourceDirty: false, arch: 'arm64' };
const healthy = { status: 'healthy', version: '0.8.7', sourceCommit: source.sourceCommit };
const job = { project: 'lasso', status: 'installed', sourceCommit: source.sourceCommit,
  results: { MacPro: healthy, MacAir: healthy } };

test('only the clean source installed on both Macs can be staged', () => {
  requireDelivery(job, source, '0.8.7');
  for (const changed of [
    { project: 'other' }, { sourceCommit: 'b'.repeat(40) }, { results: { MacPro: healthy } },
    { results: { MacPro: healthy, MacAir: { ...healthy, status: 'failed' } } },
  ]) assert.throws(() => requireDelivery({ ...job, ...changed }, source, '0.8.7'));
  assert.throws(() => requireDelivery(job, source, '0.8.8'));
  assert.throws(() => requireDelivery(job, { ...source, sourceDirty: true }, '0.8.7'));
});

test('a retry can only fill missing assets in a matching draft', () => {
  const files = [{ name: 'Lasso.dmg', digest: 'sha256:abc' }, { name: 'Lasso.dmg.sha256', digest: 'sha256:def' }];
  const draft = { draft: true, prerelease: false, target_commitish: source.sourceCommit, assets: [files[0]] };
  assert.deepEqual(missingAssets(draft, source.sourceCommit, files), [files[1]]);
  assert.deepEqual(missingAssets({ ...draft, assets: files }, source.sourceCommit, files), []);
  for (const changed of [{ draft: false }, { prerelease: true }, { target_commitish: 'main' },
    { assets: [{ ...files[0], digest: 'sha256:different' }] }]) {
    assert.throws(() => missingAssets({ ...draft, ...changed }, source.sourceCommit, files));
  }
});
