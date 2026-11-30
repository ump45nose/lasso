import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const built = esbuild.buildSync({
  entryPoints: ['src/shared/voice.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false
});
const mod = { exports: {} };
new Function('exports', 'require', 'module', built.outputFiles[0].text)(mod.exports, require, mod);
const voice = mod.exports;

test('bidirectional pronunciation dictionary works cleanly', () => {
  const rules = [
    { id: '1', display: '示例人名', spoken: '实历人明', enabled: true },
    { id: '2', display: '示例公司', spoken: '实历公思', enabled: true }
  ];
  assert.equal(
    voice.applyPronunciationForSpeech('早上好，示例人名，去示例公司看看。', rules),
    '早上好，实历人明，去实历公思看看。'
  );
  assert.equal(
    voice.applyPronunciationForDisplay('早上好，实历人明，去实历公思看看。', rules),
    '早上好，示例人名，去示例公司看看。'
  );
});

test('streaming sentence splitter cuts early for low first-audio latency', () => {
  const splitter = new voice.StreamingSentenceSplitter();
  assert.deepEqual(splitter.push('早安'), []);
  assert.deepEqual(splitter.push('，外面天晴了，赶紧起来洗把脸吧。'), ['早安，外面天晴了，赶紧起来洗把脸吧。']);
  assert.deepEqual(splitter.push('剩下的半句'), []);
  assert.deepEqual(splitter.flush(), ['剩下的半句']);
});

test('legacy v1 voice config migrates cleanly to v2 schema', () => {
  const migrated = voice.normalizeVoiceConfig({
    personaName: '测试助手',
    userName: '测试者',
    llm: { baseURL: 'http://127.0.0.1:8317/v1', model: 'm1' },
    review: { enabled: true, baseURL: 'http://127.0.0.1:18191' },
    wakeup: { enabled: true, weekdaysOnly: true, wakeHour: 8, wakeMinute: 20, prewarmHour: 8, prewarmMinute: 15, bluetoothName: 'Speaker' }
  });
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.schedules.length, 2);
  assert.equal(migrated.schedules[0].audioOutputName, 'Speaker');
  assert.equal(migrated.sources.external.enabled, true);
});

test('generic schedule evaluator respects weekdays, prewarm window and dedup', () => {
  const cfg = voice.defaultVoiceConfig();
  cfg.schedules[0].enabled = true;
  const monPre = new Date(2026, 10, 30, 8, 16, 0);
  const monDue = new Date(2026, 10, 30, 8, 22, 0);
  const sunDue = new Date(2026, 10, 29, 8, 22, 0);

  assert.equal(voice.evaluateDueVoiceSchedules(cfg.schedules, monPre, () => false, () => false)?.action, 'prewarm');
  assert.equal(voice.evaluateDueVoiceSchedules(cfg.schedules, monDue, () => true, () => false)?.action, 'trigger');
  assert.equal(voice.evaluateDueVoiceSchedules(cfg.schedules, monDue, () => true, () => true), null);
  assert.equal(voice.evaluateDueVoiceSchedules(cfg.schedules, sunDue, () => false, () => false), null);
});
