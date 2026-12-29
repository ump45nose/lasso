import assert from 'node:assert/strict';
import test from 'node:test';
import { selectDirectIdentity } from './sign-app.mjs';
import { checkDirectBuild } from './direct-dmg.mjs';

const hash = 'A'.repeat(40);
const cert = 'SHA-1 hash: ' + hash;
const identity = '  1) ' + hash + ' "Lasso Direct Distribution" (CSSMERR_TP_NOT_TRUSTED)';

test('自签身份无需加入系统信任，只按登录钥匙串里的固定证书指纹签名', () => {
  assert.equal(selectDirectIdentity(cert, identity), hash);
});

test('缺少证书、私钥、名称或指纹不符、同名冲突时拒绝签名', () => {
  assert.throws(() => selectDirectIdentity('', ''), /setup-signing/);
  assert.throws(() => selectDirectIdentity(cert, ''), /私钥/);
  assert.throws(() => selectDirectIdentity(cert, identity.replace('Direct Distribution', 'Local Development')), /私钥/);
  assert.throws(() => selectDirectIdentity(cert, identity.replace(hash, 'B'.repeat(40))), /私钥/);
  assert.throws(() => selectDirectIdentity(cert + '\n' + cert, identity), /多个/);
});

const version = '1.2.3';
const source = { sourceCommit: 'a'.repeat(40), inputDigest: 'b'.repeat(64), arch: 'arm64', sourceDirty: true };
const app = {
  plist: { CFBundleIdentifier: 'local.mac-ai-prompt', CFBundleExecutable: 'MacAIPrompt', CFBundleShortVersionString: version, LassoDirectDistribution: true },
  arch: 'arm64', version, build: source, dist: source,
};

test('允许本地工作树有修改，挂载核验要求直装标志为布尔真', () => {
  checkDirectBuild(app, version, source, true);
  for (const flag of [undefined, 'true', false]) {
    const original = { ...app, plist: { ...app.plist, LassoDirectDistribution: flag } };
    assert.throws(() => checkDirectBuild(original, version, source, true), /直装/);
  }
});

test('拒绝其他应用、架构、版本和不匹配的源码', () => {
  const check = (override) => checkDirectBuild({ ...app, ...override }, version, source, true);
  assert.throws(() => check({ plist: { ...app.plist, CFBundleIdentifier: 'other' } }), /标识/);
  assert.throws(() => check({ arch: 'x86_64 arm64' }), /arm64/);
  assert.throws(() => check({ version: '0.0.1' }), /版本/);
  assert.throws(() => check({ plist: { ...app.plist, CFBundleShortVersionString: '0.0.1' } }), /版本/);
  for (const key of ['build', 'dist']) {
    for (const field of ['sourceCommit', 'inputDigest', 'arch']) {
      assert.throws(() => check({ [key]: { ...source, [field]: 'other' } }), /源码/);
    }
  }
});
