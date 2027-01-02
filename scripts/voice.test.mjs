import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import esbuild from 'esbuild';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const realFetch = globalThis.fetch;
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
  assert.equal(migrated.schedules.length, 3);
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


// Every fixture is synthetic and isolated inside this checkout. Never read live voice configuration.
const testRoot = mkdtempSync(join(process.cwd(), '.voice-tests-'));
let currentDataRoot = testRoot;
globalThis.uiShotsNode = true;
after(() => {
  delete globalThis.uiShotsNode;
  execFileSync('python3', ['-c', 'import shutil,sys; shutil.rmtree(sys.argv[1])', testRoot]);
});
const electronMock = { app: { getPath: () => currentDataRoot }, session: {}, BrowserWindow: class {}, ipcMain: {}, screen: {} };
function loadVoiceModuleWith(path, overrides = {}) {
  const result = esbuild.buildSync({ entryPoints: [path], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['electron'] });
  const module = { exports: {} };
  new Function('exports', 'require', 'module', result.outputFiles[0].text)(
    module.exports,
    name => (name in overrides ? overrides[name] : name === 'electron' ? electronMock : require(name)),
    module
  );
  return module.exports;
}
function loadVoiceModule(path) {
  return loadVoiceModuleWith(path);
}
const { VoiceSourcesClient, callVoiceApiBrain, summarizeVoiceReview, transcribeVoiceWav, synthesizeVoiceAudio, generateEnglishPolish, buildApiSystemPrompt } = loadVoiceModule('src/main/voice/clients.ts');
const { VoiceStorage } = loadVoiceModule('src/main/voice/storage.ts');
const { VoiceAssistant } = loadVoiceModule('src/main/voice/coordinator.ts');
const secretBox = { encrypt: text => Buffer.from(text), decrypt: data => data.toString() };
const fullReview = { reviewId: 'daily:2026-12-14', kind: 'daily', date: '2026-12-14', content: '合成复盘正文：完成示例计划，明天继续。', stageSummary: '合成阶段目标' };

function assertClose(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);
}

test('speech normalization aligns active samples across channels without weighting silence', () => {
  const gain = voice.computeSpeechNormalizationGain;
  const target = 10 ** (-17 / 20);
  for (const level of [0.07, 0.35]) {
    assertClose(level * gain([[level, -level, ...new Array(500).fill(0), 0.001]]), target);
  }
  assertClose(gain([[0.1], [-0.2, 0.2]]), target / Math.sqrt(0.03));
  assertClose(gain([[0.001, 0]], { maxGain: 500 }), target / Math.sqrt(0.0000005));
  assertClose(gain([[0.1, 0.2]], { activeThresholdDbfs: -15, targetRmsDbfs: -20 }), 0.5);
});

test('speech gain limits peaks and handles empty, silent and extreme chunks', () => {
  const gain = voice.computeSpeechNormalizationGain;
  assertClose(gain([new Float32Array(200).fill(0.05), [-1]]), 10 ** (-1 / 20));
  assert.equal(gain([[0.01]]), 2.5);
  assert.equal(gain([[1]]), 0.25);
  for (const channels of [[], [[]], [[0, 0]], [[NaN, Infinity]]]) assert.equal(gain(channels), 1);
  assert.equal(gain([[0.1]], { peakCeilingDbfs: NaN }), 1);
});

test('scene tracks align at the reference level with bounded compensation and legacy defaults', () => {
  const amplitude = loudnessLufs => voice.computeSceneSoundAmplitude({ volume: 30, loudnessLufs });
  const base = 0.3 ** 1.8;
  for (const level of [-32, -23, -16]) {
    assertClose(amplitude(level) * 10 ** (level / 20), base * 10 ** (-23 / 20));
  }
  for (const level of [undefined, null, NaN, Infinity, -61, 10, '-30']) assertClose(amplitude(level), base);
  assertClose(amplitude(-60), base * 4);
  assertClose(amplitude(0), base * 0.25);
});

test('scene volume applies quadratic rise and duck before saturation, then fades out', () => {
  const amplitude = voice.computeSceneSoundAmplitude;
  assertClose(amplitude({ volume: 50, rise: 0.5, duck: 0.15, fall: 0.4 }), 0.5 ** 1.8 * 0.25 * 0.15 * 0.4);
  assert.equal(amplitude({ volume: 100, loudnessLufs: -60, fall: 0.5 }), 0.5);
  assert.equal(amplitude({ volume: 110, rise: 2, duck: 2, fall: 2 }), 1);
  assert.equal(amplitude({ volume: NaN }), 0);
  assertClose(amplitude({ volume: 50, rise: NaN, fall: NaN, duck: NaN }), 0.5 ** 1.8);
  for (const key of ['volume', 'rise', 'fall', 'duck']) assert.equal(amplitude({ volume: 100, [key]: -1 }), 0);
});

test('catalog accepts legacy and measured assets and rejects invalid loudnessLufs', () => {
  const storage = new VoiceStorage(secretBox, mkdtempSync(join(testRoot, 'sounds-')));
  const entry = { id: 'rain', title: 'Rain', file: 'rain.wav', scene: 'night', source: 'https://example.org', license: 'CC0' };
  writeFileSync(join(storage.soundsDir, entry.file), '');
  const writeCatalog = loudnessLufs => writeFileSync(join(storage.soundsDir, 'catalog.json'),
    JSON.stringify({ version: 1, sounds: [{ ...entry, loudnessLufs }] }));
  for (const level of [undefined, -60, -21.5, 0]) {
    writeCatalog(level);
    const asset = storage.soundAsset('night', 'rain');
    assert.equal(asset.loudnessLufs, level);
    assert.equal(asset.url, storage.soundUrl('night', 'rain'));
  }
  for (const level of [10, -60.1, null, '-23', false]) {
    writeCatalog(level);
    const catalog = storage.getSoundCatalog();
    assert.ok(catalog.error);
    assert.deepEqual(catalog.sounds, []);
    assert.throws(() => storage.soundAsset('night', 'rain'));
  }
});

test('scheduled volume is saved per output and never written across disconnected devices', async () => {
  const { VoiceHardwareController } = loadVoiceModule('src/main/voice/hardware.ts');
  const prevShots = globalThis.uiShotsNode;
  globalThis.uiShotsNode = false;
  try {
    const createAudioSim = () => {
      const devices = {
        Mac: { volume: 19, muted: false, connected: true },
        Speaker: { volume: 68, muted: true, connected: true }
      };
      let current = 'Mac';
      const hardware = new VoiceHardwareController(() => {});
      hardware.holdWakeAssertion = () => {};
      hardware.releaseWakeAssertion = () => {};
      hardware.getCurrentOutputName = async () => current;
      hardware.connectBluetooth = async () => devices.Speaker.connected;
      hardware.switchOutputDevice = async name => {
        if (!devices[name]?.connected) return null;
        current = name;
        return name;
      };
      hardware.readCurrentVolume = async () => ({ volume: devices[current].volume, muted: devices[current].muted });
      hardware.setSystemVolume = async (volume, unmute) => {
        devices[current].volume = volume;
        if (unmute) devices[current].muted = false;
      };
      hardware.applyVolumeState = async state => {
        if (state.volume !== null) devices[current].volume = state.volume;
        if (state.muted !== null) devices[current].muted = state.muted;
      };
      return { hardware, devices, getCurrent: () => current, setCurrent: name => { current = name; } };
    };
    const rule = { audioOutputName: 'Speaker', bluetoothTarget: 'Speaker', fallbackOutputName: 'Mac', targetVolume: 55 };

    // 1. Normal switch to Speaker and restore back to Mac.
    {
      const sim = createAudioSim();
      await sim.hardware.prepareScheduledAudioSession(rule);
      assert.equal(sim.getCurrent(), 'Speaker');
      assert.deepEqual(sim.devices.Speaker, { volume: 55, muted: false, connected: true });
      assert.deepEqual(sim.devices.Mac, { volume: 19, muted: false, connected: true });
      await sim.hardware.restoreAudioSession();
      assert.equal(sim.getCurrent(), 'Mac');
      assert.deepEqual(sim.devices.Speaker, { volume: 68, muted: true, connected: true });
      assert.deepEqual(sim.devices.Mac, { volume: 19, muted: false, connected: true });
    }

    // 2. Speaker disconnects mid-playback and macOS auto-switches to Mac: restore must NOT overwrite Mac with Speaker's 68%/muted.
    {
      const sim = createAudioSim();
      await sim.hardware.prepareScheduledAudioSession(rule);
      sim.devices.Speaker.connected = false;
      sim.setCurrent('Mac');
      await sim.hardware.restoreAudioSession();
      assert.equal(sim.getCurrent(), 'Mac');
      assert.deepEqual(sim.devices.Mac, { volume: 19, muted: false, connected: true });
    }

    // 3. Repeated prepare in same session where Speaker disconnects and falls back to Mac: Mac restores its own 19%/unmuted.
    {
      const sim = createAudioSim();
      await sim.hardware.prepareScheduledAudioSession(rule);
      sim.devices.Speaker.connected = false;
      sim.setCurrent('Mac');
      await sim.hardware.prepareScheduledAudioSession(rule);
      assert.equal(sim.getCurrent(), 'Mac');
      assert.deepEqual(sim.devices.Mac, { volume: 55, muted: false, connected: true });
      await sim.hardware.restoreAudioSession();
      assert.equal(sim.getCurrent(), 'Mac');
      assert.deepEqual(sim.devices.Mac, { volume: 19, muted: false, connected: true });
    }
  } finally {
    globalThis.uiShotsNode = prevShots;
  }
});

function harness(deps = {}) {
  currentDataRoot = mkdtempSync(join(testRoot, 'engine-'));
  const assistant = new VoiceAssistant({ secretBox, appearance: () => ({}), assertLocal() {}, ...deps });
  const spoken = [];
  const notifications = [];
  assistant.ensureCapsuleWindow = () => ({ isDestroyed: () => false, webContents: { send() {} } });
  assistant.sayText = async (text, signal) => { if (!signal.aborted) spoken.push(text); };
  assistant.hardware.restoreAudioSession = async () => {};
  assistant.hardware.prepareScheduledAudioSession = async () => 'Synthetic output';
  assistant.hardware.notifyReviewUpdated = async (...args) => { notifications.push(args); };
  assistant.storage.getSecret = () => 'synthetic-test-value';
  const seed = () => {
    assistant.review = { full: structuredClone(fullReview), step: 1, rounds: 0 };
    assistant.beginSessionRecord('daily_review', 'zh', fullReview);
    assistant.updateShell({ phase: 'thinking', sessionMode: 'review', sessionLanguage: 'zh' });
    assistant.updateReviewProgress();
  };
  return { assistant, seed, spoken, notifications };
}
async function fakeHttp(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const entry = { url: new URL(req.url, 'http://localhost'), method: req.method, body: raw && req.headers['content-type']?.includes('application/json') ? JSON.parse(raw) : null, headers: req.headers };
    requests.push(entry);
    try {
      const result = await handler(entry, requests);
      if (result?.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        await result.stream(res);
        res.end();
        return;
      }
      if (result?.raw !== undefined) {
        res.writeHead(result?.status ?? 200, { 'Content-Type': 'application/json' });
        res.end(result.raw);
        return;
      }
      res.writeHead(result?.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result?.body ?? {}));
    } catch {
      res.writeHead(500); res.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { baseUrl, requests, cfg: { enabled: true, kind: 'personal_review', baseUrl, usePrewrittenGreetings: false } };
}
function configureApi(assistant, server) {
  const cfg = assistant.storage.getConfig();
  cfg.brains.api = { enabled: true, baseUrl: server.baseUrl, model: 'synthetic-model', fallbackModel: '' };
  cfg.sources.external = server.cfg;
  assistant.storage.saveConfig(cfg);
}
const summaryResponse = { choices: [{ message: { content: JSON.stringify({ bullets: ['核对示例偏差', '明天先完成示例行动'], memoryCandidates: ['偏好先完成最重要的任务'] }) } }] };

for (const [raw, expected] of [
  ['lasso://voice-review', { kind: 'daily', date: '2026-12-16', lang: 'zh' }],
  ['lasso://voice-review?kind=weekly&lang=en', { kind: 'weekly', date: '2026-12-14', lang: 'en' }],
  ['lasso://voice-review?kind=daily&date=2026-12-01', { kind: 'daily', date: '2026-12-01', lang: 'zh' }],
  ['lasso://voice-review?kind=weekly&date=2026-12-20', { kind: 'weekly', date: '2026-12-14', lang: 'zh' }],
  ['lasso://voice-review?date=2026-02-30', null], ['lasso://voice-review?date=2026-13-01', null],
  ['lasso://voice-review?date=', null], ['lasso://voice-review?kind=monthly', null],
  ['lasso://voice-review?lang=fr', null], ['https://voice-review?kind=daily', null],
  ['lasso://other', null], ['lasso://voice-review/other', null]
]) test(`voice review URL ${raw}`, () => assert.deepEqual(voice.parseLassoVoiceUrl(raw, new Date(2026, 11, 16)), expected));

test('remember commands are explicit, anchored and strip punctuation', () => {
  assert.equal(voice.extractRememberCommand('记住，我偏好简短回答。'), '我偏好简短回答');
  assert.equal(voice.extractRememberCommand('请记住明天先做示例行动'), '明天先做示例行动');
  assert.equal(voice.extractRememberCommand('帮我记一下：周末需要休息！'), '周末需要休息');
  for (const text of ['不要记住这句话', '你记住了吗', '记住了吗', '记住，', '记住了吗？', '我没记住', '记住', '今天讨论过记住这个词']) assert.equal(voice.extractRememberCommand(text), null);
});

test('disabled invitation template is appended once to old configs without changing existing schedules', () => {
  const cfg = voice.defaultVoiceConfig(); cfg.schedules = cfg.schedules.slice(0, 2);
  const old = structuredClone(cfg.schedules);
  const normalized = voice.normalizeVoiceConfig(cfg);
  assert.deepEqual(normalized.schedules.slice(0, 2), old);
  assert.equal(normalized.schedules[2].id, 'evening-review-invite');
  assert.equal(normalized.schedules[2].actionKind, 'review_invite');
  assert.equal(normalized.schedules[2].enabled, false);
  assert.equal(normalized.schedules[2].hour, 22); assert.equal(normalized.schedules[2].minute, 30);
  assert.equal(voice.normalizeVoiceConfig(normalized).schedules.length, 3);
});

test('full review fetch uses full mode and the target daily/weekly window without truncation', async t => {
  const body = '合成正文。'.repeat(2000);
  const server = await fakeHttp(t, req => {
    if (req.url.pathname === '/v2/reviews') {
      assert.equal(req.url.searchParams.get('limit'), '14');
      return { body: { status: 'available', items: [{ review_id: req.url.searchParams.get('kind') === 'weekly' ? 'weekly:2026-W51' : fullReview.reviewId, kind: req.url.searchParams.get('kind'), window: { start: '2026-12-14T00:00:00+08:00' } }] } };
    }
    if (req.url.pathname === '/v2/review') { assert.equal(req.url.searchParams.get('mode'), 'full'); assert.ok(req.url.searchParams.has('review_id')); return { body: { content: body } }; }
    return { body: { goals: [{ goal: '合成目标' }] } };
  });
  const client = new VoiceSourcesClient(testRoot);
  for (const kind of ['daily', 'weekly']) {
    const result = await client.fetchFullReview(server.cfg, 'synthetic-token', { kind, date: '2026-12-14' });
    assert.equal(result.content, body); assert.match(result.stageSummary, /合成目标/); assert.equal(result.kind, kind);
  }
  assert.equal(server.requests[0].headers.authorization, 'Bearer synthetic-token');
});

test('full review distinguishes missing, HTTP/auth failures and unavailable or empty body', async t => {
  let mode = 'missing';
  const server = await fakeHttp(t, req => {
    if (mode === 'auth') return { status: 401 };
    if (mode === 'network') return { status: 503 };
    if (mode === 'unavailable') return { body: { status: 'unavailable', items: [] } };
    if (req.url.pathname === '/v2/reviews') return { body: { status: 'available', items: mode === 'missing' ? [] : [{ kind: 'daily', review_id: fullReview.reviewId, window: { start: fullReview.date } }] } };
    if (req.url.pathname === '/v2/review') return { body: { content: '' } };
    return { body: {} };
  });
  const client = new VoiceSourcesClient(testRoot);
  assert.equal(await client.fetchFullReview(server.cfg, '', { kind: 'daily', date: fullReview.date }), null);
  for (const next of ['auth', 'network', 'unavailable', 'empty']) {
    mode = next;
    await assert.rejects(client.fetchFullReview(server.cfg, '', { kind: 'daily', date: fullReview.date }));
  }
});

test('append note and memory proposals map success, idempotent responses, limits and failures', async t => {
  let fail = false;
  const server = await fakeHttp(t, req => {
    if (fail) return { status: 503 };
    return { body: req.url.pathname.includes('memory') ? { id: 'synthetic-memory', status: 'pending' } : { status: 'already_recorded', review_id: fullReview.reviewId, recorded_at: '2026-12-14T22:35:00+08:00' } };
  });
  const client = new VoiceSourcesClient(testRoot);
  const payload = { kind: 'daily', date: fullReview.date, timezone: 'UTC', client_session_id: 'synthetic-session', bullets: ['合成要点'], language: 'zh' };
  const saved = await client.appendVoiceReviewNote(server.cfg, '', payload);
  assert.equal(saved.ok, true); assert.equal(saved.status, 'already_recorded'); assert.equal(saved.reviewId, fullReview.reviewId);
  assert.equal((await client.proposeMemory(server.cfg, '', '字'.repeat(150), '句'.repeat(240))).ok, true);
  assert.equal(server.requests[1].body.content.length, 120); assert.equal(server.requests[1].body.evidence_quote.length, 200); assert.equal(server.requests[1].body.source, 'voice_cmd');
  fail = true;
  assert.equal((await client.appendVoiceReviewNote(server.cfg, '', payload)).httpStatus, 503);
  assert.equal((await client.proposeMemory(server.cfg, '', '合成记忆', '合成原话')).ok, false);
  const offline = { ...server.cfg, baseUrl: 'http://127.0.0.1:1' };
  assert.equal((await client.proposeMemory(offline, '', '合成记忆', '合成原话')).ok, false);
  assert.equal((await client.appendVoiceReviewNote(offline, '', payload)).ok, false);
  await assert.rejects(client.fetchFullReview(offline, '', { kind: 'daily', date: fullReview.date }));
});

test('stable API extraction validates 2–4 bullets and fails explicitly without configured API', async t => {
  const server = await fakeHttp(t, req => {
    assert.equal(req.url.pathname, '/chat/completions');
    assert.equal(req.body.response_format.type, 'json_object');
    assert.equal(req.body.model, 'synthetic-model');
    return { body: summaryResponse };
  });
  const cfg = voice.defaultVoiceConfig();
  await assert.rejects(summarizeVoiceReview(cfg, 'synthetic', fullReview, []), /稳定模型接口/);
  cfg.brains.api = { enabled: true, baseUrl: server.baseUrl, model: 'synthetic-model', fallbackModel: '' };
  const summary = await summarizeVoiceReview(cfg, 'synthetic', fullReview, []);
  assert.equal(summary.bullets.length, 2); assert.equal(summary.memoryCandidates.length, 1);
});

test('three agenda steps advance, skip the final step to finish, and stop at 20 rounds', async () => {
  const { assistant, seed } = harness(); seed();
  assert.equal(voice.advanceVoiceReviewStep(1), 2); assert.equal(voice.advanceVoiceReviewStep(2), 3); assert.equal(voice.advanceVoiceReviewStep(3), 'finish');
  const steps = [];
  assistant.speakReviewTurn = async () => { steps.push(assistant.review.step); };
  assistant.listenText = async () => '合成补充';
  let summarized = 0;
  assistant.prepareReviewSummary = async () => { summarized++; };
  await assistant.runReviewConversation(new AbortController().signal, true);
  assert.equal(assistant.review.rounds, 20); assert.ok(steps.includes(1)); assert.ok(steps.includes(2)); assert.ok(steps.includes(3)); assert.equal(summarized, 1);
  assistant.launchReviewRun = (_ctrl, task) => { assistant.launched = task; };
  assistant.review.step = 1; await assistant.skipReviewTopic(); assert.equal(assistant.review.step, 2);
  await assistant.skipReviewTopic(); assert.equal(assistant.review.step, 3);
  await assistant.skipReviewTopic(); await assistant.launched(); assert.equal(summarized, 2);
  assistant.cancelSession();
});

test('spoken skip and finish commands reach the same agenda controls', async () => {
  const { assistant, seed } = harness(); seed();
  assistant.listenText = async () => '跳过此项';
  let skipped = 0; assistant.skipReviewTopic = async () => { skipped++; };
  await assistant.runReviewConversation(new AbortController().signal, false);
  assert.equal(skipped, 1);
  assistant.listenText = async () => '立刻收尾';
  let summaries = 0; assistant.prepareReviewSummary = async () => { summaries++; };
  await assistant.runReviewConversation(new AbortController().signal, false);
  assert.equal(summaries, 1); assistant.cancelSession();
});

test('Chinese review recording waits 1800ms while normal chat retains its pause', async () => {
  const { assistant, seed } = harness();
  const payloads = [];
  assistant.ensureCapsuleWindow = () => ({ isDestroyed: () => false, webContents: { send: (_channel, payload) => payloads.push(payload) } });
  seed();
  let recording = assistant.requestRecording(15000, new AbortController().signal);
  assert.equal(payloads.at(-1).trailingSilenceMs, 1800); assistant.pendingListen.resolve(null); await recording;
  assistant.review = null;
  recording = assistant.requestRecording(15000, new AbortController().signal);
  assert.equal(payloads.at(-1).trailingSilenceMs, 1250); assistant.pendingListen.resolve(null); await recording;
  assistant.cancelSession();
});

for (const answer of ['不用记', null, '再想一下']) test(`summary never writes without explicit consent (${answer})`, async t => {
  const { assistant, seed } = harness(); seed();
  const server = await fakeHttp(t, () => ({ body: summaryResponse })); configureApi(assistant, server);
  let writes = 0; let memories = 0;
  assistant.sources.appendVoiceReviewNote = async () => { writes++; return { ok: true }; };
  assistant.sources.proposeMemory = async () => { memories++; return { ok: true }; };
  assistant.listenText = async () => answer;
  await assistant.prepareReviewSummary(new AbortController().signal);
  assert.equal(writes, 0); assert.equal(memories, 0);
  if (answer !== '不用记') { assert.equal(assistant.shellState.sessionMode, 'review_confirm'); assert.equal(assistant.shellState.pendingReviewSummary.bullets.length, 2); }
  assistant.cancelSession(); assert.equal(writes, 0);
});

test('Esc/cancel during API extraction cannot reach note or memory writes', async t => {
  const { assistant, seed } = harness(); seed();
  const server = await fakeHttp(t, () => ({ body: summaryResponse })); configureApi(assistant, server);
  let writes = 0; assistant.sources.appendVoiceReviewNote = async () => { writes++; };
  const ctrl = new AbortController(); assistant.activeAbort = ctrl;
  const task = assistant.prepareReviewSummary(ctrl.signal);
  assistant.cancelSession();
  await task.catch(() => {});
  assert.equal(writes, 0); assert.equal(assistant.shellState.pendingReviewSummary, null);
});

test('failed confirmed writes retain immutable session ID; retry saves, notifies and persists history', async t => {
  const { assistant, seed, spoken, notifications } = harness(); seed();
  let noteCalls = 0; let memoryCalls = 0;
  const server = await fakeHttp(t, req => {
    if (req.url.pathname === '/chat/completions') return { body: summaryResponse };
    if (req.url.pathname.includes('memory')) { memoryCalls++; return { body: { id: 'synthetic-memory', status: 'pending' } }; }
    noteCalls++;
    return noteCalls === 1 ? { status: 503 } : { body: { status: 'already_recorded', review_id: fullReview.reviewId, recorded_at: '2026-12-14T22:35:00+08:00' } };
  }); configureApi(assistant, server);
  assistant.listenText = async () => '可以';
  await assistant.prepareReviewSummary(new AbortController().signal);
  const pending = structuredClone(assistant.shellState.pendingReviewSummary);
  assert.equal(pending.saving, false); assert.ok(pending.saveError); assert.equal(noteCalls, 1); assert.equal(memoryCalls, 1);
  await assistant.continueReviewFromConfirm(); assert.deepEqual(assistant.shellState.pendingReviewSummary, pending);
  await assistant.confirmSaveReviewNote();
  const notes = server.requests.filter(r => r.url.pathname.includes('voice-notes'));
  assert.equal(notes.length, 2); assert.equal(notes[0].body.client_session_id, notes[1].body.client_session_id); assert.deepEqual(notes[0].body.bullets, notes[1].body.bullets);
  assert.equal(memoryCalls, 1); assert.equal(assistant.storage.hasCompletedReview('daily', fullReview.date), true);
  assert.deepEqual(notifications, [['daily', fullReview.date, fullReview.reviewId]]);
  const history = assistant.storage.getHistory(); assert.equal(history.length, 1); assert.equal(history[0].savedToReview, true); assert.equal(history[0].id, pending.clientSessionId);
  assert.ok(history[0].turns.some(turn => turn.text.includes('复盘补充已保存')));
  assert.ok(spoken.some(text => text.includes('复盘补充未保存') && text.includes('记忆候选：1 条已进入待确认')));
});

test('review save success and memory failure are reported separately', async t => {
  const { assistant, seed, spoken } = harness(); seed();
  const server = await fakeHttp(t, req => {
    if (req.url.pathname === '/chat/completions') return { body: summaryResponse };
    if (req.url.pathname.includes('memory')) return { status: 503 };
    return { body: { status: 'appended', review_id: fullReview.reviewId, recorded_at: '2026-12-14T22:35:00+08:00' } };
  }); configureApi(assistant, server); assistant.listenText = async () => null;
  await assistant.prepareReviewSummary(new AbortController().signal);
  await assistant.confirmSaveReviewNote();
  assert.ok(spoken.some(text => text.includes('复盘补充已保存') && text.includes('网络没连上，这条记忆还没存进去')));
  assert.equal(assistant.storage.getHistory()[0].memoryProposals[0].ok, false);
});

test('remember is proposed in ordinary chat and review with explicit offline speech', async () => {
  const { assistant, seed, spoken } = harness();
  assistant.beginSessionRecord('chat', 'zh');
  let proposed = [];
  assistant.sources.proposeMemory = async (_cfg, _token, text) => { proposed.push(text); return { ok: false }; };
  await assistant.rememberFromSpeech(voice.extractRememberCommand('记住：先休息再工作'), '记住：先休息再工作', new AbortController().signal);
  assert.equal(assistant.sessionRecord.kind, 'chat');
  assistant.cancelSession(); seed();
  const replies = ['记住：偏好短句', null]; assistant.listenText = async () => replies.shift();
  await assistant.runReviewConversation(new AbortController().signal, false);
  assert.deepEqual(proposed, ['先休息再工作', '偏好短句']); assert.ok(spoken.every(text => text.includes('这条记忆还没存进去')));
});

test('no review and fetch failure give explicit speech and end without an empty session', async () => {
  const { assistant, spoken } = harness();
  assistant.sources.fetchFullReview = async () => null;
  await assistant.startReview({ kind: 'daily', date: fullReview.date });
  assert.equal(assistant.review, null); assert.equal(assistant.shellState.phase, 'idle'); assert.match(spoken.at(-1), /还没生成/);
  assistant.sources.fetchFullReview = async () => { throw new Error('HTTP 401：鉴权失败'); };
  await assert.rejects(assistant.startReview({ kind: 'daily', date: fullReview.date }), /鉴权失败/);
  assert.match(spoken.at(-1), /鉴权失败/); assert.equal(assistant.review, null);
});

test('invitation decision allows one silent recheck, then abandons missing or completed reviews', () => {
  const opts = { nowMs: 1000, graceEndMs: 2000, hasReview: false, completed: false };
  assert.equal(voice.voiceReviewInviteDecision(opts), 'retry');
  assert.equal(voice.voiceReviewInviteDecision({ ...opts, retryAtMs: 1500 }), 'wait');
  assert.equal(voice.voiceReviewInviteDecision({ ...opts, nowMs: 1500, retryAtMs: 1500 }), 'abandon');
  assert.equal(voice.voiceReviewInviteDecision({ ...opts, hasReview: true }), 'invite');
  assert.equal(voice.voiceReviewInviteDecision({ ...opts, hasReview: true, completed: true }), 'abandon');
  assert.equal(voice.voiceReviewInviteDecision({ ...opts, nowMs: 2001, hasReview: true }), 'abandon');
});

test('evening scheduler checks twice silently and never recalls after a refusal or no response', async () => {
  const { assistant, spoken } = harness();
  const cfg = assistant.storage.getConfig(); const rule = cfg.schedules.find(s => s.id === 'evening-review-invite'); rule.enabled = true; assistant.storage.saveConfig(cfg);
  let reads = 0; assistant.sources.fetchFullReview = async () => { reads++; return null; };
  const now = new Date(2026, 11, 14, 22, 30);
  await assistant.tickSchedule(now); assert.equal(reads, 1); assert.equal(spoken.length, 0); assert.equal(assistant.inviteRechecks.size, 1);
  await assistant.tickSchedule(new Date(2026, 11, 14, 22, 35)); assert.equal(reads, 1);
  await assistant.tickSchedule(new Date(2026, 11, 14, 22, 45)); assert.equal(reads, 2); assert.equal(assistant.inviteRechecks.size, 0);
  await assistant.tickSchedule(new Date(2026, 11, 14, 22, 49)); assert.equal(reads, 2);
  for (const answer of ['不用', null]) {
    assistant.sources.fetchFullReview = async () => fullReview;
    assistant.listenText = async () => answer;
    await assistant.checkReviewInvite(rule, now);
    assert.equal(assistant.shellState.phase, 'idle'); assert.equal(assistant.snoozeDeadline, null); assert.equal(assistant.inviteRechecks.size, 0);
  }
  assert.equal(spoken.length, 2);
});

test('invitation accepts the offered date and language; completed review is never invited', async () => {
  const { assistant, spoken } = harness();
  const rule = assistant.storage.getConfig().schedules[2];
  assistant.sources.fetchFullReview = async () => fullReview;
  assistant.listenText = async () => '好';
  let started;
  assistant.startReview = async opts => { started = opts; assistant.cancelSession(); };
  await assistant.checkReviewInvite(rule, new Date(2026, 11, 14, 22, 30));
  assert.deepEqual(started, { kind: 'daily', date: fullReview.date, lang: 'zh' });
  assistant.storage.markCompletedReview('daily', fullReview.date);
  await assistant.checkReviewInvite(rule, new Date(2026, 11, 14, 22, 30)); assert.equal(spoken.length, 1);
});

test('VoiceStorage persists completed keys and the latest 30 full session records across restart', () => {
  const root = mkdtempSync(join(testRoot, 'storage-'));
  const storage = new VoiceStorage(secretBox, root);
  assert.deepEqual(storage.getMemory().completedReviewKeys, {});
  for (let i = 0; i < 32; i++) storage.saveSession({ id: `synthetic-${i}`, kind: 'daily_review', language: 'zh', startedAt: '2026-12-14T20:00:00Z', endedAt: '2026-12-14T20:05:00Z', turns: [{ role: 'user', text: '合成对话', timestamp: '2026-12-14T20:00:00Z' }], savedToReview: true, savedBullets: ['合成要点'], memoryProposals: [] });
  storage.markCompletedReview('daily', fullReview.date);
  const restarted = new VoiceStorage(secretBox, root);
  assert.equal(restarted.hasCompletedReview('daily', fullReview.date), true);
  assert.equal(restarted.getHistory().length, 30); assert.equal(restarted.getHistory()[0].id, 'synthetic-31'); assert.equal(restarted.getHistory().at(-1).id, 'synthetic-2');
  const latest = restarted.getHistory()[0]; latest.savedBullets = ['更新的合成要点']; restarted.saveSession(latest);
  assert.equal(restarted.getHistory().length, 30); assert.equal(JSON.parse(readFileSync(restarted.historyPath, 'utf8'))[0].savedBullets[0], '更新的合成要点');
});


test('ordinary conversation intercepts spoken remember before the chat model', async t => {
  const { assistant, spoken } = harness(); assistant.beginSessionRecord('chat', 'zh');
  const server = await fakeHttp(t, req => req.url.pathname.includes('transcriptions')
    ? { body: { text: '记住：偏好简单方案' } }
    : { body: { id: 'synthetic-memory', status: 'pending' } });
  const cfg = assistant.storage.getConfig(); cfg.asr.baseUrl = server.baseUrl; cfg.sources.external = server.cfg; assistant.storage.saveConfig(cfg);
  let recordings = 0; assistant.requestRecording = async () => recordings++ === 0 ? Buffer.alloc(2048) : null;
  assistant.generateAndSpeak = async () => { throw new Error('Remember must bypass the chat model'); };
  await assistant.runConversationLoop({ initialWaitMs: 1, followupWaitMs: 1, signal: new AbortController().signal });
  assert.equal(server.requests.filter(r => r.url.pathname === '/v2/memory/propose').length, 1);
  assert.equal(server.requests.at(-1).body.content, '偏好简单方案');
  assert.match(spoken.at(-1), /待确认记忆/); assistant.cancelSession();
});

test('unconfigured or invalid extraction never creates a pending summary or writes', async t => {
  const { assistant, seed } = harness(); seed();
  let writes = 0; assistant.sources.appendVoiceReviewNote = async () => { writes++; };
  await assert.rejects(assistant.prepareReviewSummary(new AbortController().signal), /稳定模型接口/);
  assert.equal(assistant.shellState.pendingReviewSummary, null);
  const server = await fakeHttp(t, () => ({ body: { choices: [{ message: { content: '{"bullets":["只有一条"]}' } }] } })); configureApi(assistant, server);
  await assert.rejects(assistant.prepareReviewSummary(new AbortController().signal), /2～4/);
  assert.equal(writes, 0); assert.equal(assistant.shellState.pendingReviewSummary, null); assistant.cancelSession();
});

test('continue from confirmation resumes the original review without any write', async t => {
  const { assistant, seed } = harness(); seed();
  const server = await fakeHttp(t, () => ({ body: summaryResponse })); configureApi(assistant, server);
  assistant.listenText = async () => '继续补充';
  let resumed = 0; assistant.runReviewConversation = async (_signal, opening) => { assert.equal(opening, false); resumed++; };
  const sessionId = assistant.sessionRecord.id;
  await assistant.prepareReviewSummary(new AbortController().signal);
  assert.equal(assistant.shellState.sessionMode, 'review'); assert.equal(assistant.shellState.pendingReviewSummary, null);
  assert.equal(assistant.sessionRecord.id, sessionId); assert.equal(resumed, 1);
  assert.ok(server.requests.every(req => req.url.pathname === '/chat/completions')); assistant.cancelSession();
});

test('review that becomes available on the single delayed check is invited once', async () => {
  const { assistant, spoken } = harness();
  const cfg = assistant.storage.getConfig(); cfg.schedules[2].enabled = true; assistant.storage.saveConfig(cfg);
  let reads = 0; assistant.sources.fetchFullReview = async () => ++reads === 1 ? null : fullReview;
  assistant.listenText = async () => '明天吧';
  await assistant.tickSchedule(new Date(2026, 11, 14, 22, 30));
  await assistant.tickSchedule(new Date(2026, 11, 14, 22, 45));
  await assistant.tickSchedule(new Date(2026, 11, 14, 22, 49));
  assert.equal(reads, 2); assert.equal(spoken.length, 1); assert.equal(assistant.shellState.sessionMode, 'chat');
});

test('cancel during output preparation restores hardware after preparation settles', async () => {
  const { assistant } = harness();
  let prepared; let restored = 0;
  assistant.hardware.prepareScheduledAudioSession = () => new Promise(resolve => { prepared = resolve; });
  assistant.hardware.restoreAudioSession = async () => { restored++; };
  const ctrl = new AbortController(); assistant.activeAbort = ctrl; assistant.scheduledSessionActive = true;
  const task = assistant.prepareScheduledAudio(assistant.storage.getConfig().schedules[2], ctrl.signal);
  await Promise.resolve();
  assistant.cancelSession(); await Promise.resolve(); assert.equal(restored, 0);
  prepared('Synthetic output'); await task; await assistant.audioRestore;
  assert.equal(restored, 1); assert.equal(assistant.scheduledSessionActive, false);
});


test('Escape is owned only during voice activity and review interaction, and never writes on cancellation', () => {
  let callback;
  const registered = [];
  const unregistered = [];
  const { assistant, seed } = harness({ escapeShortcuts: {
    register(key, handler) { registered.push(key); callback = handler; return true; },
    unregister(key) { unregistered.push(key); callback = undefined; }
  } });
  let writes = 0;
  assistant.sources.appendVoiceReviewNote = async () => { writes++; };
  assistant.sources.proposeMemory = async () => { writes++; };
  assistant.updateShell({ phase: 'idle' });
  assert.equal(registered.length, 0);
  for (const phase of ['listening', 'thinking', 'speaking']) {
    assistant.updateShell({ phase });
    assert.equal(typeof callback, 'function');
  }
  assert.deepEqual(registered, ['Escape']);
  callback();
  assert.equal(assistant.shellState.phase, 'idle');
  assert.equal(callback, undefined);
  for (const sessionMode of ['review_invite', 'review_confirm']) {
    seed();
    assistant.updateShell({ sessionMode, pendingReviewSummary: { bullets: ['合成要点'], memoryCandidates: ['合成候选'] } });
    assert.equal(typeof callback, 'function');
    callback();
    assert.equal(assistant.shellState.sessionMode, 'chat');
    assert.equal(assistant.shellState.pendingReviewSummary, null);
    assert.equal(callback, undefined);
  }
  assistant.updateShell({ phase: 'listening', sessionMode: 'review_confirm' });
  assistant.updateShell({ phase: 'idle' });
  assert.equal(callback, undefined);
  assistant.updateShell({ phase: 'listening', sessionMode: 'review_confirm' });
  assistant.snoozeSession(10);
  assert.equal(callback, undefined);
  assistant.updateShell({ phase: 'speaking' });
  assistant.dispose();
  assert.equal(callback, undefined);
  assert.equal(writes, 0);
  assert.equal(registered.length, unregistered.length);
  assert.ok(unregistered.every(key => key === 'Escape'));
});

test('isolated shots skip global Escape and confirmation size is restored on exit and preview', () => {
  const { assistant } = harness();
  let size = [420, 176];
  let position;
  const win = {
    getSize: () => size,
    setSize: (width, height) => { size = [width, height]; },
    setPosition: (x, y) => { position = [x, y]; },
    isDestroyed: () => false,
    webContents: { send() {} }
  };
  electronMock.screen.getCursorScreenPoint = () => ({ x: 800, y: 500 });
  electronMock.screen.getDisplayNearestPoint = () => ({ workArea: { x: 100, y: 50, width: 1000, height: 700 } });
  assistant.capsuleWindow = win;
  assistant.ensureCapsuleWindow = () => win;
  assistant.updateShell({ phase: 'thinking', sessionMode: 'review_confirm' }, false);
  assert.deepEqual(size, [420, 272]);
  assert.deepEqual(position, [660, 458]);
  assistant.updateShell({ sessionMode: 'review' }, false);
  assert.deepEqual(size, [420, 176]);
  assert.deepEqual(position, [660, 554]);
  assistant.previewCapsuleForShots({ sessionMode: 'review_confirm' });
  assert.deepEqual(size, [420, 272]);
  assistant.previewCapsuleForShots({ sessionMode: 'chat' });
  assert.deepEqual(size, [420, 176]);
  assistant.capsuleWindow = null;
  assistant.cancelSession();
});

test('language preferences migrate without changing broadcasts and English hotkey starts unbound', () => {
  const cfg = voice.normalizeVoiceConfig({ schemaVersion: 2, asr: { model: 'old-asr' }, tts: { styleInstruction: 'old-style' } });
  assert.equal(cfg.defaultLanguage, 'zh'); assert.equal(cfg.asr.englishModel, ''); assert.equal(cfg.asr.englishLanguageHint, 'en');
  assert.match(cfg.tts.englishStyleInstruction, /natural conversational English/);
  assert.equal(voice.normalizeVoiceConfig({}).asr.englishLanguageHint, 'en');
  cfg.defaultLanguage = 'en'; cfg.asr.englishLanguageHint = ''; cfg.tts.englishStyleInstruction = 'custom English';
  const normalized = voice.normalizeVoiceConfig(cfg);
  assert.equal(normalized.defaultLanguage, 'en'); assert.equal(normalized.asr.englishLanguageHint, ''); assert.equal(normalized.tts.englishStyleInstruction, 'custom English');
  assert.deepEqual(normalized.schedules, voice.defaultVoiceConfig().schedules);
  const shortcuts = loadVoiceModule('src/shared/shortcuts.ts');
  assert.ok(shortcuts.globalActionIds.includes('voice-talk-en')); assert.equal(shortcuts.globalActionLabels['voice-talk-en'], '英语语音对话');
  assert.equal(loadVoiceModule('src/main/settings.ts').defaultSettings().actionShortcuts['voice-talk-en'], '');
});

test('English streaming dots wait for lookahead across decimal, version and abbreviation chunks', () => {
  const splitter = new voice.StreamingSentenceSplitter({ language: 'en' });
  const text = 'We use v2.1 at 3.5 with Dr. Example at 9 a.m. e.g. a simple case. '; // Synthetic title and name.
  const pieces = [];
  for (const ch of text) pieces.push(...splitter.push(ch));
  assert.deepEqual(pieces, [text.trim()]);
  assert.deepEqual(splitter.push('Really? Yes! Done.'), ['Really?', 'Yes!', 'Done.']);
  assert.deepEqual(splitter.flush(), []);
  const generic = new voice.StreamingSentenceSplitter();
  assert.deepEqual(generic.push('A plain sentence. Another one.\n'), ['A plain sentence.', 'Another one.']);
  const wrapped = new voice.StreamingSentenceSplitter({ language: 'en' });
  assert.deepEqual(wrapped.push('Please ask our Dr.\nExample about it. '), ['Please ask our Dr. Example about it.']);
});

test('every common abbreviation stays intact and Chinese splitting keeps its latency', () => {
  for (const abbreviation of ['Mr.', 'Mrs.', 'Ms.', 'Dr.', 'Prof.', 'Sr.', 'Jr.', 'St.', 'vs.', 'etc.', 'e.g.', 'i.e.', 'a.m.', 'p.m.', 'U.S.', 'No.']) {
    const splitter = new voice.StreamingSentenceSplitter({ language: 'en' });
    assert.deepEqual(splitter.push(`Please consider ${abbreviation} `), []);
    assert.deepEqual(splitter.push('this example. '), [`Please consider ${abbreviation} this example.`]);
  }
  const zh = new voice.StreamingSentenceSplitter();
  assert.deepEqual(zh.push('这是原来的一整句中文。'), ['这是原来的一整句中文。']);
  assert.deepEqual(zh.push('这是一句有足够长度用于第二次分句测试的中文！'), ['这是一句有足够长度用于第二次分句测试的中文！']);
});

test('English ASR selects its trimmed model and optional language hint without affecting Chinese', async t => {
  const originalFetch = globalThis.fetch; t.after(() => { globalThis.fetch = originalFetch; });
  const forms = [];
  globalThis.fetch = async (_url, init) => {
    forms.push(init.body);
    return Response.json({ text: 'A synthetic English sentence.' });
  };
  const cfg = { baseUrl: 'https://asr.example/v1', model: 'base-asr', englishModel: ' english-asr ', englishLanguageHint: ' en ' };
  assert.equal((await transcribeVoiceWav(Buffer.alloc(2048), cfg, 'synthetic', undefined, { language: 'en' })).cleanText, 'A synthetic English sentence.');
  assert.equal(forms[0].get('model'), 'english-asr'); assert.equal(forms[0].get('language'), 'en'); assert.equal(forms[0].get('file').name, 'speech.wav');
  await transcribeVoiceWav(Buffer.alloc(2048), { ...cfg, englishModel: ' ', englishLanguageHint: '' }, 'synthetic', undefined, { language: 'en' });
  assert.equal(forms[1].get('model'), 'base-asr'); assert.equal(forms[1].has('language'), false);
  await transcribeVoiceWav(Buffer.alloc(2048), cfg, 'synthetic');
  assert.equal(forms[2].get('model'), 'base-asr'); assert.equal(forms[2].has('language'), false);
});

const englishTurns = [
  { role: 'user', text: 'Yesterday I go to the library. I very like reading.', timestamp: '2026-12-14T20:00:00Z' },
  { role: 'assistant', text: 'What did you read there?', timestamp: '2026-12-14T20:01:00Z' }
];
const polishItems = [
  { original: 'Yesterday I go to the library.', better: 'Yesterday I went to the library.', reason: '说昨天发生的事，用过去式更自然。' },
  { original: 'I very like reading.', better: 'I really enjoy reading.', reason: '用 really enjoy 表达很喜欢更顺口。' }
];
const polishResponse = { choices: [{ message: { content: JSON.stringify({ items: polishItems }) } }] };
const fakeAudioResponse = () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: Buffer.alloc(1024).toString('base64') } }] } }] });
async function finishPolish(assistant) {
  await Promise.all([...assistant.polishJobs.values()].map(job => job.task));
}

test('English speech and subtitles bypass Chinese dictionaries and use the English native style', async t => {
  const rules = [{ id: 'synthetic', display: 'reading', spoken: '里丁', enabled: true }];
  assert.equal(voice.applyPronunciationForSpeech('I like reading.', rules, 'en'), 'I like reading.');
  assert.equal(voice.applyPronunciationForDisplay('I like 里丁.', rules, 'en'), 'I like 里丁.');
  assert.equal(voice.applyPronunciationForSpeech('I like reading.', rules), 'I like 里丁.');
  const originalFetch = globalThis.fetch; t.after(() => { globalThis.fetch = originalFetch; });
  const prompts = [];
  globalThis.fetch = async (_url, init) => { prompts.push(JSON.parse(init.body).contents[0].parts[0].text); return fakeAudioResponse(); };
  const cfg = voice.defaultVoiceConfig(); cfg.tts.englishStyleInstruction = 'Synthetic English style'; cfg.tts.styleInstruction = 'Synthetic Chinese style';
  const secrets = { geminiApiKey: 'synthetic', fishApiKey: '', openaiTtsApiKey: '', colabStudioApiKey: '' };
  await synthesizeVoiceAudio('I like reading.', cfg.tts, secrets, { legacySupportDir: testRoot, language: 'en' });
  await synthesizeVoiceAudio('合成中文。', cfg.tts, secrets, { legacySupportDir: testRoot });
  assert.equal(prompts[0], '[Synthetic English style] I like reading.'); assert.match(prompts[1], /^\[Synthetic Chinese style\]/);
});

test('English hotkeys only finish the active sentence and English recordings tolerate 2500ms', async () => {
  const { assistant } = harness();
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } };
  assistant.capsuleWindow = win; assistant.ensureCapsuleWindow = () => win;
  assistant.syncCapsuleSize = () => {};
  for (const mode of ['chat', 'review']) {
    assistant.updateShell({ phase: 'listening', sessionLanguage: 'en', sessionMode: mode }, false);
    assistant.review = mode === 'review' ? { full: fullReview } : null;
    const ctrl = new AbortController(); assistant.activeAbort = ctrl;
    const recording = assistant.requestRecording(15000, ctrl.signal);
    assert.equal(sent.at(-1)[1].trailingSilenceMs, 2500);
    sent.length = 0; assistant.handleHotkeyTrigger();
    assert.deepEqual(sent, [['voice:stop-listen', true]]); assert.equal(assistant.shellState.sessionLanguage, 'en'); assert.equal(ctrl.signal.aborted, false);
    sent.length = 0; assistant.handleHotkeyTrigger('en');
    assert.deepEqual(sent, [['voice:stop-listen', true]]); assert.equal(ctrl.signal.aborted, false);
    assistant.pendingListen.resolve(null); assistant.pendingListen = null; await recording;
  }
  assistant.capsuleWindow = null; assistant.review = null; assistant.cancelSession();
  const started = [];
  assistant.startInteractiveConversation = language => started.push(language);
  for (const phase of ['idle', 'snoozed', 'thinking', 'speaking']) {
    assistant.updateShell({ phase }, false); assistant.handleHotkeyTrigger('en');
  }
  assert.deepEqual(started, ['en', 'en', 'en', 'en']);
});

test('language toggle persists the idle default and preserves review progress during active switching', async () => {
  const { assistant, seed } = harness();
  await assistant.toggleSessionLanguage(); assert.equal(assistant.storage.getConfig().defaultLanguage, 'en');
  assert.equal(assistant.shellState.sessionLanguage, 'en');
  let running;
  assistant.runConversationLoop = opts => new Promise(resolve => { running = opts; opts.signal.addEventListener('abort', () => resolve(false), { once: true }); });
  assistant.startInteractiveConversation();
  assert.equal(assistant.sessionRecord.language, 'en'); assert.equal(assistant.shellState.sessionLanguage, 'en');
  assistant.cancelSession(); assert.equal(running.signal.aborted, true);
  seed(); assistant.review.step = 2; const id = assistant.sessionRecord.id;
  let resumed = false;
  assistant.launchReviewRun = (_ctrl, task) => { resumed = true; };
  await assistant.toggleSessionLanguage();
  assert.equal(assistant.shellState.sessionLanguage, 'en'); assert.equal(assistant.sessionRecord.id, id); assert.equal(assistant.review.step, 2); assert.equal(resumed, true);
  assistant.cancelSession(); await finishPolish(assistant);
});

test('language toggle while fetching a review restarts the same target in English', async () => {
  const { assistant } = harness();
  let release; assistant.sources.fetchFullReview = () => new Promise(resolve => { release = resolve; });
  const loading = assistant.startReview({ kind: 'weekly', date: fullReview.date });
  const target = { ...assistant.reviewOptions }; const ctrl = assistant.activeAbort;
  let restarted; assistant.startReview = async opts => { restarted = opts; assistant.cancelSession(); };
  await assistant.toggleSessionLanguage();
  assert.deepEqual(restarted, { ...target, lang: 'en' }); assert.equal(ctrl.signal.aborted, true);
  release(null); await loading;
});

for (const channel of ['api', 'gemini_web']) test(`English ${channel} chat and review prompts keep speaking and spelling in English`, async t => {
  const { assistant, seed } = harness();
  const originalFetch = globalThis.fetch; t.after(() => { globalThis.fetch = originalFetch; });
  const prompts = []; const speech = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.contents) { speech.push(body.contents[0].parts[0].text); return fakeAudioResponse(); }
    prompts.push(body.messages[0].content);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ spoken_text: 'Reading is fun. What do you enjoy?', intent: 'continue' }) } }] });
  };
  const cfg = assistant.storage.getConfig(); cfg.brains.api = { enabled: true, baseUrl: 'https://llm.example/v1', model: 'synthetic', fallbackModel: '' };
  cfg.pronunciationRules = [{ id: 'synthetic', display: 'Reading', spoken: '里丁', enabled: true }]; assistant.storage.saveConfig(cfg);
  assistant.enqueueAudio = () => {}; assistant.waitForPlaybackDrain = async () => {};
  assistant.geminiWeb.ask = async (prompt, _cfg, opts) => { prompts.push(prompt); opts.onDelta?.('Reading is fun. What do you enjoy?'); return 'Reading is fun. What do you enjoy?'; };
  for (const review of [false, true]) {
    if (review) seed();
    assistant.updateShell({ sessionLanguage: 'en' }, false);
    const message = review ? assistant.reviewPrompt('I had a busy day.') : 'I had a busy day.';
    const reply = await assistant.generateAndSpeak({ userMessage: message, channelMode: channel, isSystemTrigger: review, freshWebSession: true, signal: new AbortController().signal });
    assert.match(reply.spokenText, /^Reading/); assert.match(reply.displayText, /^Reading/);
  }
  assert.ok(prompts.every(prompt => /natural modern conversational English/.test(prompt) && /mixes Chinese/.test(prompt) && /Never interrupt to correct/.test(prompt)));
  assert.ok(speech.length >= 2); assert.ok(speech.every(prompt => /natural conversational English/.test(prompt) && !/里丁/.test(prompt)));
  assistant.cancelSession();
});

test('English commands recognize closing, agenda and yes/no speech', () => {
  for (const text of ['bye', 'good night', "that's all", 'wrap up', "let’s end here"]) assert.equal(voice.voiceReviewCommand(text), 'finish');
  for (const text of ['skip', 'next topic']) assert.equal(voice.voiceReviewCommand(text), 'skip');
  assert.equal(voice.voiceReviewCommand('Yes!'), 'accept'); assert.equal(voice.voiceReviewCommand('No.'), 'reject');
  assert.equal(voice.inferIntentFromPlainText('Shall we wrap up?'), 'continue');
});

test('English ordinary chat completes into pending history then ready polish via stable API', async t => {
  const { assistant } = harness();
  let release; const barrier = new Promise(resolve => { release = resolve; });
  const server = await fakeHttp(t, async req => {
    if (req.url.pathname.includes('transcriptions')) return { body: { text: englishTurns[0].text } };
    await barrier; return { body: polishResponse };
  }); configureApi(assistant, server);
  const cfg = assistant.storage.getConfig(); cfg.asr.baseUrl = server.baseUrl; cfg.defaultLanguage = 'en'; assistant.storage.saveConfig(cfg);
  let recordings = 0; assistant.requestRecording = async () => recordings++ === 0 ? Buffer.alloc(2048) : null;
  assistant.generateAndSpeak = async () => ({ spokenText: englishTurns[1].text, displayText: englishTurns[1].text, intent: 'end' });
  let pendingSeen; const pending = new Promise(resolve => { pendingSeen = resolve; });
  const statuses = []; assistant.subscribers.add(() => {
    const status = assistant.getSnapshot().history[0]?.englishPolish?.status;
    if (status) statuses.push(status);
    if (status === 'pending') pendingSeen();
  });
  assistant.startInteractiveConversation(); await pending;
  let history = JSON.parse(readFileSync(assistant.storage.historyPath, 'utf8'));
  assert.equal(history[0].kind, 'chat'); assert.equal(history[0].language, 'en'); assert.equal(history[0].turns.length, 2); assert.equal(history[0].englishPolish.status, 'pending');
  release(); await finishPolish(assistant);
  history = assistant.getSnapshot().history;
  assert.equal(history[0].englishPolish.status, 'ready'); assert.deepEqual(history[0].englishPolish.items, polishItems);
  assert.ok(statuses.includes('pending')); assert.equal(statuses.at(-1), 'ready');
  const requests = server.requests.filter(req => req.url.pathname === '/chat/completions'); assert.equal(requests.length, 1); assert.equal(requests[0].body.model, 'synthetic-model');
  assert.ok(server.requests.every(req => !req.url.pathname.includes('voice-notes')));
});

test('interrupting the first English reply retains the recognized user utterance for polish', async t => {
  const { assistant } = harness();
  const server = await fakeHttp(t, req => ({ body: req.url.pathname.includes('transcriptions') ? { text: englishTurns[0].text } : polishResponse }));
  configureApi(assistant, server);
  const cfg = assistant.storage.getConfig(); cfg.asr.baseUrl = server.baseUrl; assistant.storage.saveConfig(cfg);
  assistant.beginSessionRecord('chat', 'en'); assistant.updateShell({ sessionLanguage: 'en' }, false);
  assistant.requestRecording = async () => Buffer.alloc(2048);
  let entered; const thinking = new Promise(resolve => { entered = resolve; }); let release;
  assistant.generateAndSpeak = () => new Promise(resolve => { release = resolve; entered(); });
  const ctrl = new AbortController(); assistant.activeAbort = ctrl;
  const running = assistant.runConversationLoop({ initialWaitMs: 1, followupWaitMs: 1, signal: ctrl.signal });
  await thinking; assistant.cancelSession();
  release({ displayText: 'A stale response', intent: 'continue' }); await running; await finishPolish(assistant);
  const record = assistant.storage.getHistory()[0];
  assert.equal(record.turns.length, 1); assert.equal(record.turns[0].text, englishTurns[0].text); assert.equal(record.englishPolish.status, 'ready');
});

test('English review summary stays Chinese and polish never enters the note payload', async t => {
  const { assistant, seed } = harness(); seed(); assistant.sessionRecord.language = 'en'; assistant.sessionRecord.turns = structuredClone(englishTurns);
  assistant.updateShell({ sessionLanguage: 'en' }, false);
  const server = await fakeHttp(t, req => {
    if (req.url.pathname === '/chat/completions') return { body: req.body.messages[0].content.includes('"items"') ? polishResponse : summaryResponse };
    if (req.url.pathname.includes('memory')) return { body: { id: 'synthetic-memory', status: 'pending' } };
    return { body: { status: 'appended', review_id: fullReview.reviewId, recorded_at: '2026-12-14T22:35:00Z' } };
  }); configureApi(assistant, server);
  assistant.generateAndSpeak = async opts => { assert.match(opts.userMessage, /natural English/); return { displayText: 'May I save these review points?', spokenText: 'May I save these review points?', intent: 'continue' }; };
  assistant.listenText = async () => 'yes';
  await assistant.prepareReviewSummary(new AbortController().signal); await finishPolish(assistant);
  const record = assistant.storage.getHistory()[0]; assert.equal(record.kind, 'daily_review'); assert.equal(record.englishPolish.status, 'ready'); assert.equal(record.savedToReview, true);
  const notes = server.requests.filter(req => req.url.pathname === '/v2/reviews/voice-notes'); assert.equal(notes.length, 1);
  assert.deepEqual(notes[0].body.bullets, ['核对示例偏差', '明天先完成示例行动']); assert.equal(notes[0].body.language, 'en');
  assert.deepEqual(Object.keys(notes[0].body).sort(), ['kind', 'date', 'review_id', 'timezone', 'client_session_id', 'bullets', 'language'].sort());
  for (const item of polishItems) assert.equal(JSON.stringify(notes[0].body).includes(item.better), false);
  assert.match(server.requests.find(req => req.url.pathname === '/chat/completions').body.messages[0].content, /简短中文要点/);
});

test('polish error is persisted and retry replaces it with ready items', async t => {
  const { assistant } = harness(); let fail = true;
  const server = await fakeHttp(t, () => fail ? { status: 503 } : { body: polishResponse }); configureApi(assistant, server);
  assistant.beginSessionRecord('chat', 'en'); assistant.sessionRecord.turns = structuredClone(englishTurns); const id = assistant.sessionRecord.id;
  assistant.cancelSession(); assert.equal(assistant.storage.getHistory()[0].englishPolish.status, 'pending');
  await finishPolish(assistant);
  assert.equal(assistant.storage.getHistory()[0].englishPolish.status, 'error'); assert.match(assistant.storage.getHistory()[0].englishPolish.error, /503/);
  fail = false; const retried = assistant.retryEnglishPolish(id);
  assert.equal(assistant.storage.getHistory()[0].englishPolish.status, 'pending'); assert.deepEqual(await retried, { error: null });
  assert.equal(assistant.storage.getHistory()[0].englishPolish.status, 'ready'); assert.equal(assistant.storage.getHistory()[0].englishPolish.error, undefined);
  assert.equal(server.requests.length, 2);
});

test('deleting history aborts its polish job and late replies cannot recreate it', async t => {
  const { assistant } = harness(); let release; const barrier = new Promise(resolve => { release = resolve; });
  const server = await fakeHttp(t, async () => { await barrier; return { body: polishResponse }; }); configureApi(assistant, server);
  assistant.beginSessionRecord('chat', 'en'); assistant.sessionRecord.turns = structuredClone(englishTurns); const id = assistant.sessionRecord.id;
  assistant.cancelSession(); const job = assistant.polishJobs.get(id);
  assert.deepEqual(assistant.deleteHistory(id), []); assert.equal(job.controller.signal.aborted, true);
  release(); await job.task;
  assert.deepEqual(assistant.storage.getHistory(), []); assert.deepEqual(await assistant.retryEnglishPolish(id), { error: '没有可润色的英语会话。' });
});

test('empty or Chinese sessions never launch English polish; retry validates model JSON', async t => {
  const { assistant } = harness();
  assistant.beginSessionRecord('chat', 'en'); assistant.cancelSession(); assert.equal(assistant.storage.getHistory().length, 0);
  assistant.beginSessionRecord('chat', 'zh'); assistant.sessionRecord.turns = structuredClone(englishTurns); assistant.cancelSession();
  assert.equal(assistant.storage.getHistory()[0].englishPolish, undefined); assert.equal(assistant.polishJobs.size, 0);
  let content = '{"items":[]}';
  const server = await fakeHttp(t, () => ({ body: { choices: [{ message: { content } }] } }));
  const cfg = voice.defaultVoiceConfig(); cfg.brains.api = { enabled: true, baseUrl: server.baseUrl, model: 'synthetic', fallbackModel: '' };
  await assert.rejects(generateEnglishPolish(englishTurns, cfg, 'synthetic'), /格式无效/);
  content = JSON.stringify({ items: [polishItems[0], { ...polishItems[1], original: 'Fabricated user sentence' }] });
  await assert.rejects(generateEnglishPolish(englishTurns, cfg, 'synthetic'), /格式无效/);
});

const prewarmTime = new Date(2026, 10, 30, 8, 16);
const triggerTime = new Date(2026, 10, 30, 8, 20);

function scheduleHarness(t) {
  const { assistant } = harness();
  const cfg = assistant.storage.getConfig();
  cfg.enabled = true;
  cfg.brains.geminiWeb.enabled = true;
  cfg.brains.api = { enabled: true, baseUrl: 'https://llm.example/v1', model: 'synthetic', fallbackModel: '' };
  const rule = cfg.schedules[0];
  Object.assign(rule, { enabled: true, listenAfterSpeak: false, sound: { scene: 'wake', id: 'birds', leadMinutes: 1 } });
  assistant.storage.saveConfig(cfg);
  const events = [], logs = [], played = [];
  assistant.storage.log = line => logs.push(line);
  assistant.playSound = assistant.stopSound = async () => {};
  assistant.enqueueAudio = (audio, subtitle) => played.push(subtitle);
  assistant.refreshSources = async () => { events.push('refresh'); };
  assistant.sources.fetchPrewrittenGreeting = async () => { events.push('greeting'); return '早安。'; };
  assistant.geminiWeb.ask = async () => { events.push('web'); return '网页问候。'; };
  const speech = t.mock.fn(async () => fakeAudioResponse());
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (JSON.parse(init.body).messages) {
      events.push('api');
      return Response.json({ choices: [{ message: { content: '{"spoken_text":"备用问候。"}' } }] });
    }
    events.push('tts');
    return speech(init.signal);
  });
  return { assistant, rule, events, logs, played, speech };
}

test('prewritten greeting forwards cancellation to both external endpoints', async t => {
  const client = new VoiceSourcesClient(testRoot);
  const previous = globalThis.uiShotsNode;
  t.after(() => { globalThis.uiShotsNode = previous; });
  globalThis.uiShotsNode = false;
  t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  for (const kind of ['generic_json', 'personal_review']) {
    const ctrl = new AbortController();
    const cfg = { kind, enabled: true, usePrewrittenGreetings: true, baseUrl: 'https://source.example' };
    const greeting = client.fetchPrewrittenGreeting(cfg, '', '2026-11-30', 'morning', ctrl.signal);
    ctrl.abort();
    await assert.rejects(greeting, { name: 'AbortError' });
  }
});

test('schedule prewarm caches a prewritten greeting without refreshing sources', async t => {
  const { assistant, rule, events } = scheduleHarness(t);
  assert.equal(await assistant.prewarmSchedule(rule.id, prewarmTime), true);
  assert.deepEqual(events, ['greeting', 'tts']);
  assert.equal(assistant.findCachedScheduleAudio(rule.id, '2026-11-30').reply.displayText, '早安。');
  assert.ok(assistant.storage.hasPrewarmed(rule.id, '2026-11-30'));
});

test('schedule prewarm refreshes after a miss and logs web fallback to API', async t => {
  const { assistant, rule, events, logs } = scheduleHarness(t);
  assistant.sources.fetchPrewrittenGreeting = async () => { events.push('miss'); return null; };
  assistant.geminiWeb.ask = async () => { events.push('web'); throw new Error('offline'); };
  await assistant.prewarmSchedule(rule.id, prewarmTime);
  assert.deepEqual(events, ['miss', 'refresh', 'web', 'api', 'tts']);
  assert.ok(logs.includes(`Schedule "${rule.name}" Gemini web fallback: offline`));
});

for (const outcome of ['reuse', 'failure', 'cancel']) {
  test(`schedule trigger during synthesis: ${outcome}`, async t => {
    const { assistant, rule, speech, played, logs, events } = scheduleHarness(t);
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve(fakeAudioResponse()));
    speech.mock.mockImplementationOnce(() => gate.promise);
    await assistant.tickSchedule(prewarmTime);
    await assistant.tickSchedule(prewarmTime);
    const flight = assistant.prewarmInFlight;
    assert.ok(flight?.synthesizing);
    const trigger = assistant.triggerScheduleNow(rule.id, false, triggerTime);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(speech.mock.callCount(), 1);
    assert.deepEqual(played, []);
    if (outcome === 'cancel') {
      assistant.cancelSession();
      assert.ok(speech.mock.calls[0].arguments[0].aborted);
      await trigger;
      gate.resolve(fakeAudioResponse());
      assert.equal(await flight.promise, false);
      assert.deepEqual(readdirSync(assistant.storage.cacheDir).filter(file => file.startsWith('schedule-')), []);
      assert.equal(assistant.storage.hasPrewarmed(rule.id, '2026-11-30'), false);
      assert.ok(!logs.some(line => line.startsWith('Prewarm error')));
      assert.deepEqual(played, []);
    } else {
      if (outcome === 'failure') gate.reject(new Error('tts failed'));
      else gate.resolve(fakeAudioResponse());
      await trigger;
      assert.deepEqual(played, ['早安。']);
      assert.equal(speech.mock.callCount(), outcome === 'failure' ? 2 : 1);
      assert.ok(!events.includes('refresh'));
    }
    assert.equal(assistant.prewarmInFlight, null);
  });
}

test('schedule trigger aborts a blocked web prewarm without API fallback', async t => {
  const { assistant, rule, logs, events, played } = scheduleHarness(t);
  assistant.sources.fetchPrewrittenGreeting = async () => null;
  const started = Promise.withResolvers();
  assistant.geminiWeb.ask = async (_, __, { signal }) => {
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  await assistant.tickSchedule(prewarmTime);
  const signal = await started.promise;
  assert.ok(signal);
  assistant.sources.fetchPrewrittenGreeting = async () => '到点了。';
  await assistant.triggerScheduleNow(rule.id, false, triggerTime);
  assert.ok(signal.aborted);
  assert.deepEqual(events, ['refresh', 'tts']);
  assert.deepEqual(played, ['到点了。']);
  assert.ok(!logs.some(line => /Prewarm error|Gemini web fallback/.test(line)));
});

test('schedule cancellation during audio preparation logs before trigger', async t => {
  const { assistant, rule, logs } = scheduleHarness(t);
  assistant.hardware.prepareScheduledAudioSession = async () => { assistant.cancelSession(); return 'cancelled'; };
  await assistant.triggerScheduleNow(rule.id, false, triggerTime);
  assert.ok(logs.includes(`Schedule cancelled before trigger: ${rule.name} retry=false`));
  assert.ok(!logs.some(line => line.startsWith('Schedule triggered:')));
});

test('schedule cancellation while awaiting audioRestore logs before trigger once', async t => {
  const { assistant, rule, logs } = scheduleHarness(t);
  const restoreGate = Promise.withResolvers();
  assistant.audioRestore = restoreGate.promise;
  const trigger = assistant.triggerScheduleNow(rule.id, false, triggerTime);
  await new Promise(resolve => setImmediate(resolve));
  assistant.cancelSession();
  restoreGate.resolve();
  await trigger;
  assert.deepEqual(
    logs.filter(line => line === `Schedule cancelled before trigger: ${rule.name} retry=false`),
    [`Schedule cancelled before trigger: ${rule.name} retry=false`]
  );
  assert.ok(!logs.some(line => line.startsWith('Schedule triggered:')));
});

test('manual prewarm participates in singleflight reuse', async t => {
  const { assistant, rule, speech, played } = scheduleHarness(t);
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve(fakeAudioResponse()));
  speech.mock.mockImplementationOnce(() => gate.promise);
  const manual = assistant.prewarmSchedule(rule.id, prewarmTime);
  await new Promise(resolve => setImmediate(resolve));
  await assistant.tickSchedule(prewarmTime);
  const trigger = assistant.triggerScheduleNow(rule.id, false, triggerTime);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(speech.mock.callCount(), 1);
  gate.resolve(fakeAudioResponse());
  assert.equal(await manual, true);
  await trigger;
  assert.equal(speech.mock.callCount(), 1);
  assert.deepEqual(played, ['早安。']);
});

test('dispose aborts in-flight manual prewarm without writing cache', async t => {
  const { assistant, rule, speech } = scheduleHarness(t);
  const disposeGate = Promise.withResolvers();
  t.after(() => disposeGate.resolve(fakeAudioResponse()));
  speech.mock.mockImplementationOnce(() => disposeGate.promise);
  const pendingManual = assistant.prewarmSchedule(rule.id, prewarmTime);
  await new Promise(resolve => setImmediate(resolve));
  assistant.dispose();
  assert.ok(speech.mock.calls[0].arguments[0].aborted);
  disposeGate.resolve(fakeAudioResponse());
  assert.equal(await pendingManual, false);
  assert.deepEqual(readdirSync(assistant.storage.cacheDir).filter(file => file.startsWith('schedule-')), []);
});

test('bedtime prewarm does not block on-time trigger tick', async t => {
  const { assistant, played } = scheduleHarness(t);
  const cfg = assistant.storage.getConfig();
  cfg.schedules[0].enabled = false;
  const bedtime = cfg.schedules[1];
  Object.assign(bedtime, { enabled: true, listenAfterSpeak: false, sound: undefined });
  assistant.storage.saveConfig(cfg);
  let greetingCalls = 0;
  let abortedSignal = null;
  assistant.sources.fetchPrewrittenGreeting = async (_cfg, _tok, _day, _slot, signal) => {
    greetingCalls += 1;
    if (greetingCalls === 1) {
      abortedSignal = signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
    return '晚安。';
  };
  await assistant.tickSchedule(new Date(2026, 10, 30, 23, 26));
  assert.equal(assistant.scheduleTickActive, false);
  await assistant.tickSchedule(new Date(2026, 10, 30, 23, 30));
  assert.ok(abortedSignal?.aborted);
  assert.deepEqual(played, ['晚安。']);
});

test('aborted source refresh never overwrites newer external snapshot', async () => {
  const { assistant } = harness();
  const oldGate = Promise.withResolvers();
  let call = 0;
  assistant.sources.refreshExternal = async (_cfg, _tok, signal) => {
    call += 1;
    if (call === 1) {
      await oldGate.promise;
      return { fetchedAt: '2026-11-30T00:00:00Z', stageSummary: 'old', latestSummary: 'old' };
    }
    assert.ok(!signal?.aborted);
    return { fetchedAt: '2026-11-30T00:05:00Z', stageSummary: 'new', latestSummary: 'new' };
  };
  assistant.sources.refreshNews = async () => ({ fetchedAt: '2026-11-30T00:05:00Z', headlines: [] });
  const ctrl = new AbortController();
  const stale = assistant.refreshSources(ctrl.signal).catch(() => {});
  ctrl.abort();
  await assistant.refreshSources();
  oldGate.resolve();
  await stale;
  assert.equal(assistant.lastExternal.latestSummary, 'new');
});

test('out-of-order source refreshes never overwrite newer disk caches', async t => {
  const cacheDir = mkdtempSync(join(testRoot, 'sources-order-'));
  const client = new VoiceSourcesClient(cacheDir);
  const previous = globalThis.uiShotsNode;
  t.after(() => { globalThis.uiShotsNode = previous; });
  globalThis.uiShotsNode = false;

  const oldNewsGate = Promise.withResolvers();
  const oldGenericGate = Promise.withResolvers();
  const oldReviewGate = Promise.withResolvers();
  let newsCalls = 0, genericCalls = 0, stageCalls = 0, reviewListCalls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('/news')) {
      newsCalls += 1;
      if (newsCalls === 1) {
        await oldNewsGate.promise;
        return new Response('<rss><channel><item><title>旧要闻第一条测试标题</title></item><item><title>旧要闻第二条测试标题</title></item><item><title>旧要闻第三条测试标题</title></item></channel></rss>');
      }
      return new Response('<rss><channel><item><title>新要闻第一条测试标题</title></item><item><title>新要闻第二条测试标题</title></item><item><title>新要闻第三条测试标题</title></item></channel></rss>');
    }
    if (href.includes('/generic')) {
      genericCalls += 1;
      if (genericCalls === 1) {
        await oldGenericGate.promise;
        return Response.json({ stage_summary: 'old-stage', latest_summary: 'old-generic' });
      }
      return Response.json({ stage_summary: 'new-stage', latest_summary: 'new-generic' });
    }
    if (href.includes('/v2/stage')) {
      stageCalls += 1;
      if (stageCalls === 1) {
        await oldReviewGate.promise;
        return Response.json({ mainlines: [{ direction: 'old-dir' }], goals: [] });
      }
      return Response.json({ mainlines: [{ direction: 'new-dir' }], goals: [] });
    }
    if (href.includes('/v2/reviews')) {
      reviewListCalls += 1;
      return Response.json({ items: [{ final_content: reviewListCalls === 1 ? 'old-review' : 'new-review' }] });
    }
    return new Response('', { status: 404 });
  });

  const newsCfg = { newsEnabled: true, newsFeeds: ['http://127.0.0.1/news'], external: { enabled: false, kind: 'personal_review', baseUrl: '', usePrewrittenGreetings: false } };
  const oldNews = client.refreshNews(newsCfg, '');
  await client.refreshNews(newsCfg, '');
  oldNewsGate.resolve();
  await oldNews;
  assert.deepEqual(client.getCachedNews().headlines, ['新要闻第一条测试标题', '新要闻第二条测试标题', '新要闻第三条测试标题']);

  const genericCfg = { enabled: true, kind: 'generic_json', baseUrl: 'http://127.0.0.1/generic', usePrewrittenGreetings: false };
  const oldGeneric = client.refreshExternal(genericCfg, '');
  await client.refreshExternal(genericCfg, '');
  oldGenericGate.resolve();
  await oldGeneric;
  assert.equal(client.getCachedExternal().latestSummary, 'new-generic');

  const reviewCfg = { enabled: true, kind: 'personal_review', baseUrl: 'http://127.0.0.1/review', usePrewrittenGreetings: false };
  const oldReview = client.refreshExternal(reviewCfg, '');
  await client.refreshExternal(reviewCfg, '');
  oldReviewGate.resolve();
  await oldReview;
  assert.match(client.getCachedExternal().stageSummary, /new-dir/);
  assert.equal(client.getCachedExternal().latestSummary, 'new-review');
});

test('trigger aborts generating prewarm before audio preparation', async t => {
  const { assistant, rule, played } = scheduleHarness(t);
  const genGate = Promise.withResolvers();
  let genSignal = null;
  assistant.sources.fetchPrewrittenGreeting = async (_cfg, _tok, _day, _slot, signal) => {
    if (!genSignal) {
      genSignal = signal;
      await genGate.promise;
      return '旧问候。';
    }
    return '新问候。';
  };
  const prepGate = Promise.withResolvers();
  assistant.hardware.prepareScheduledAudioSession = async () => {
    assert.ok(genSignal?.aborted, 'generating prewarm must abort before audio preparation');
    genGate.resolve();
    await prepGate.promise;
    return 'Speaker';
  };
  await assistant.tickSchedule(prewarmTime);
  const trigger = assistant.triggerScheduleNow(rule.id, false, triggerTime);
  await new Promise(resolve => setImmediate(resolve));
  prepGate.resolve();
  await trigger;
  assert.deepEqual(played, ['新问候。']);
});

test('cached trigger still aborts another rule in-flight prewarm', async t => {
  const { assistant, rule: morning, speech } = scheduleHarness(t);
  const cfg = assistant.storage.getConfig();
  const bedtime = cfg.schedules[1];
  Object.assign(bedtime, { enabled: true, listenAfterSpeak: false });
  assistant.storage.saveConfig(cfg);
  writeFileSync(join(assistant.storage.cacheDir, `schedule-${morning.id}-2026-11-30.wav`), Buffer.alloc(2048));
  writeFileSync(join(assistant.storage.cacheDir, `schedule-${morning.id}-2026-11-30.json`), JSON.stringify({ spokenText: '已缓存。', displayText: '已缓存。', intent: 'continue' }));
  const otherGate = Promise.withResolvers();
  t.after(() => otherGate.resolve(fakeAudioResponse()));
  speech.mock.mockImplementationOnce(() => otherGate.promise);
  const otherPrewarm = assistant.prewarmSchedule(bedtime.id, new Date(2026, 10, 30, 23, 26));
  await new Promise(resolve => setImmediate(resolve));
  await assistant.triggerScheduleNow(morning.id, false, triggerTime);
  assert.ok(speech.mock.calls[0].arguments[0].aborted);
  otherGate.resolve(fakeAudioResponse());
  assert.equal(await otherPrewarm, false);
});

test('dispose during wake sound preparation prevents subsequent prewarm synthesis', async t => {
  const { assistant, speech } = scheduleHarness(t);
  const prepGate = Promise.withResolvers();
  assistant.hardware.prepareScheduledAudioSession = async () => {
    await prepGate.promise;
    return 'Speaker';
  };
  const tick = assistant.tickSchedule(new Date(2026, 10, 30, 8, 19));
  await new Promise(resolve => setImmediate(resolve));
  assistant.dispose();
  prepGate.resolve();
  await tick;
  assert.equal(speech.mock.callCount(), 0);
  assert.deepEqual(readdirSync(assistant.storage.cacheDir).filter(file => file.startsWith('schedule-')), []);
});

test('ordinary scheduled broadcast and its followup remain Chinese under an English default', async t => {
  const { assistant } = harness();
  const originalFetch = globalThis.fetch; t.after(() => { globalThis.fetch = originalFetch; });
  const prompts = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body); prompts.push(body.messages[0].content);
    return Response.json({ choices: [{ message: { content: '{"spoken_text":"合成中文播报。","intent":"continue"}' } }] });
  };
  const cfg = assistant.storage.getConfig(); cfg.defaultLanguage = 'en'; cfg.brains.geminiWeb.enabled = false;
  cfg.brains.api = { enabled: true, baseUrl: 'https://llm.example/v1', model: 'synthetic', fallbackModel: '' }; assistant.storage.saveConfig(cfg);
  const reply = await assistant.generateScheduleReply({ ...cfg.schedules[0], brainChannel: 'api', externalGreetingSlot: '' }, '2026-12-14', new Date(2026, 11, 14), false);
  assert.equal(reply.spokenText, '合成中文播报。'); assert.match(prompts[0], /自然中文口语/); assert.doesNotMatch(prompts[0], /Speak only natural modern conversational English/);
  assistant.findCachedScheduleAudio = () => ({ audio: { buffer: Buffer.alloc(2048), mimeType: 'audio/wav', extension: 'wav' }, reply });
  assistant.enqueueAudio = () => {}; assistant.waitForPlaybackDrain = async () => {};
  assistant.runConversationLoop = async () => { assert.equal(assistant.shellState.sessionLanguage, 'zh'); return true; };
  await assistant.triggerScheduleNow(cfg.schedules[0].id);
  assert.equal(assistant.shellState.phase, 'idle');
});

test('preload IPC controls expose language start, toggle, retry and history deletion', async () => {
  const handlers = new Map(); const events = new Map();
  electronMock.ipcMain.handle = (name, callback) => handlers.set(name, callback); electronMock.ipcMain.on = (name, callback) => events.set(name, callback);
  const { assistant } = harness(); assistant.installIPC(() => {});
  let started; assistant.startInteractiveConversation = lang => { started = lang; };
  await handlers.get('voice:start-talk')({}, 'en'); assert.equal(started, 'en');
  await handlers.get('voice:toggle-session-language')({}); assert.equal(assistant.storage.getConfig().defaultLanguage, 'en');
  assert.deepEqual(await handlers.get('voice:retry-english-polish')({}, 'missing'), { error: '没有可润色的英语会话。' });
  assert.deepEqual(await handlers.get('voice:delete-history')({}, 'missing'), []);
  assistant.ownsCapsule = () => true; assistant.updateShell({ phase: 'listening', sessionLanguage: 'en' }, false);
  events.get('voice:capsule:level')({}, 'listening', 0.5, true); assert.match(assistant.shellState.statusText, /press hotkey when done/);
  const bridge = {}; const invoked = [];
  electronMock.contextBridge = { exposeInMainWorld: (name, api) => { bridge[name] = api; } };
  electronMock.ipcRenderer = { invoke: (...args) => { invoked.push(args); return Promise.resolve(); } };
  loadVoiceModule('src/preload/voice.ts'); await bridge.voiceCapsule.toggleSessionLanguage();
  loadVoiceModule('src/preload/index.ts'); await bridge.desktop.voiceStartTalk('en'); await bridge.desktop.voiceRetryEnglishPolish('synthetic'); await bridge.desktop.voiceDeleteHistory('synthetic');
  assert.deepEqual(invoked, [['voice:toggle-session-language'], ['voice:start-talk', 'en'], ['voice:retry-english-polish', 'synthetic'], ['voice:delete-history', 'synthetic']]);
  assistant.cancelSession();
});


for (const language of ['en', 'zh']) for (const review of [false, true]) {
  test(`API ${language} ${review ? 'review' : 'chat'} synthesizes sentences before SSE completion`, { timeout: 5000 }, async t => {
    const { assistant, seed } = harness();
    if (review) seed();
    assistant.updateShell({ sessionLanguage: language }, false);
    const first = language === 'en' ? 'Reading is fun.' : '今天已经完成了最重要的工作。';
    const second = language === 'en' ? 'What do you enjoy?' : '明天准备先做哪一件事情呢？';
    let firstSynthesized;
    const firstAudio = new Promise(resolve => { firstSynthesized = resolve; });
    let completed = false;
    const speech = []; const queued = [];
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (!body.contents) return originalFetch(url, init);
      speech.push(body.contents[0].parts[0].text);
      if (speech.length === 1) { assert.equal(completed, false); firstSynthesized(); }
      return fakeAudioResponse();
    };
    const server = await fakeHttp(t, req => ({ stream: async res => {
      assert.equal(req.body.stream, true);
      assert.equal(req.body.response_format, undefined);
      assert.doesNotMatch(req.body.messages[0].content, /spoken_text|合法 JSON/);
      // Split the event JSON itself as well as the utterance across network writes.
      const event = `data: ${JSON.stringify({ choices: [{ delta: { content: first } }] })}\r\n\r\n`;
      res.write(': keepalive\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n');
      res.write(event.slice(0, 20)); res.write(event.slice(20));
      await firstAudio;
      completed = true;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ' ' + second } }] })}\n\ndata: [DONE]\n\n`);
    } }));
    configureApi(assistant, server);
    assistant.enqueueAudio = (_audio, display) => queued.push(display);
    assistant.waitForPlaybackDrain = async () => {};
    const reply = await assistant.generateAndSpeak({ userMessage: 'Synthetic turn', channelMode: 'api',
      isSystemTrigger: review, freshWebSession: true, signal: new AbortController().signal });
    assert.equal(reply.displayText, `${first} ${second}`);
    assert.equal(speech.length, 2);
    assert.ok(speech[0].includes(first)); assert.ok(speech[1].includes(second));
    assert.equal(queued.length, 2); assert.equal(queued[0], first);
    assistant.cancelSession();
  });
}

for (const retry of [false, true]) test(`deleted failed-review history stays deleted after ${retry ? 'retry and exit' : 'exit'}`, async t => {
  const { assistant, seed } = harness(); seed();
  assistant.sessionRecord.language = 'en'; assistant.sessionRecord.turns = structuredClone(englishTurns);
  assistant.updateShell({ sessionLanguage: 'en' }, false);
  const server = await fakeHttp(t, req => req.url.pathname === '/chat/completions'
    ? { body: summaryResponse } : { status: 503 });
  configureApi(assistant, server);
  assistant.generateAndSpeak = async () => ({ displayText: 'May I save?', spokenText: 'May I save?', intent: 'continue' });
  assistant.listenText = async () => 'yes';
  await assistant.prepareReviewSummary(new AbortController().signal);
  assert.equal(assistant.shellState.sessionMode, 'review_confirm');
  assert.ok(assistant.shellState.pendingReviewSummary.saveError);
  const id = assistant.sessionRecord.id;
  assert.equal(assistant.storage.getHistory()[0].id, id);
  assert.deepEqual(assistant.deleteHistory(id), []);
  if (retry) { await assistant.confirmSaveReviewNote(); assert.deepEqual(assistant.storage.getHistory(), []); }
  await assistant.dismissSaveReviewNote(); await finishPolish(assistant);
  assert.deepEqual(assistant.storage.getHistory(), []);
  assert.equal(assistant.polishJobs.size, 0);
  assert.equal(server.requests.filter(req => req.body?.messages?.[0]?.content.includes('"items"')).length, 0);
});

test('English mode with only Chinese user speech never marks pending or requests polish', async t => {
  const { assistant } = harness();
  const server = await fakeHttp(t, () => ({ body: polishResponse })); configureApi(assistant, server);
  assistant.beginSessionRecord('chat', 'en');
  const id = assistant.sessionRecord.id;
  assistant.sessionRecord.turns = [
    { role: 'user', text: '今天完成了计划，明天继续。', timestamp: new Date().toISOString() },
    { role: 'assistant', text: 'That sounds good. What comes next?', timestamp: new Date().toISOString() }
  ];
  const statuses = [];
  assistant.subscribers.add(() => { statuses.push(assistant.getSnapshot().history[0]?.englishPolish?.status); });
  assistant.cancelSession(); await finishPolish(assistant);
  assert.equal(assistant.storage.getHistory()[0].englishPolish, undefined);
  assert.equal(statuses.includes('pending'), false);
  assert.deepEqual(await assistant.retryEnglishPolish(id), { error: '没有可润色的英语会话。' });
  assert.equal(server.requests.length, 0);
  assert.equal(assistant.polishJobs.size, 0);
});

for (const channel of ['api', 'gemini_web']) test(`${channel} streaming rejects when every TTS sentence fails with HTTP 503`, async t => {
  const { assistant } = harness();
  assistant.updateShell({ sessionLanguage: 'en' }, false);
  const text = 'Reading is fun. What do you enjoy?';
  const server = await fakeHttp(t, () => ({ stream: async res => {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`);
  } }));
  configureApi(assistant, server);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let synthesized = 0; let queued = 0;
  globalThis.fetch = async (url, init) => {
    if (!JSON.parse(init.body).contents) return originalFetch(url, init);
    synthesized += 1;
    return new Response('Synthetic unavailable', { status: 503 });
  };
  assistant.geminiWeb.ask = async (_prompt, _cfg, opts) => { opts.onDelta(text); return text; };
  assistant.enqueueAudio = () => { queued += 1; };
  assistant.waitForPlaybackDrain = async () => {};
  await assert.rejects(assistant.generateAndSpeak({ userMessage: 'Synthetic turn', channelMode: channel,
    isSystemTrigger: false, freshWebSession: true, signal: new AbortController().signal }), /HTTP 503/);
  assert.equal(synthesized, 2);
  assert.equal(queued, 0);
  assistant.cancelSession();
});

test('English polish accepts a single-letter English word and still skips Chinese-only speech', async t => {
  const { assistant } = harness();
  const server = await fakeHttp(t, () => ({ body: { choices: [{ message: { content: JSON.stringify({ items: [
    { original: '我想说', better: 'I want to say', reason: '用完整英文表达想说的意思。' },
    { original: 'I', better: 'I have something to say.', reason: '给单独的主语补上完整表达。' }
  ] }) } }] } }));
  configureApi(assistant, server);
  assistant.beginSessionRecord('chat', 'en');
  const englishId = assistant.sessionRecord.id;
  assistant.sessionRecord.turns = [{ role: 'user', text: '我想说 I。', timestamp: new Date().toISOString() }];
  assistant.cancelSession(); await finishPolish(assistant);
  assert.equal(assistant.storage.getHistory().find(row => row.id === englishId).englishPolish?.status, 'ready');
  assert.equal(server.requests.length, 1);
  assert.deepEqual(await assistant.retryEnglishPolish(englishId), { error: null });
  assert.equal(server.requests.length, 2);
  assistant.beginSessionRecord('chat', 'en');
  const chineseId = assistant.sessionRecord.id;
  assistant.sessionRecord.turns = [{ role: 'user', text: '今天挺顺利的。', timestamp: new Date().toISOString() }];
  assistant.cancelSession(); await finishPolish(assistant);
  assert.equal(assistant.storage.getHistory().find(row => row.id === chineseId).englishPolish, undefined);
  assert.deepEqual(await assistant.retryEnglishPolish(chineseId), { error: '没有可润色的英语会话。' });
  assert.equal(server.requests.length, 2);
});

test('wake sound uses the target weekday and date across midnight, independently of prewarm', () => {
  const rule = { ...voice.defaultVoiceConfig().schedules[0], enabled: true, hour: 0, minute: 5,
    daysOfWeek: [1], sound: { scene: 'wake', id: 'birds', leadMinutes: 10 } };
  const due = (now, seen = () => false) => voice.evaluateDueWakeSound([rule], now, seen);
  assert.equal(due(new Date(2026, 10, 29, 23, 54)), null);
  const start = due(new Date(2026, 10, 29, 23, 55));
  assert.equal(start.dayKey, '2026-11-30');
  assert.equal(start.target.getTime(), new Date(2026, 10, 30, 0, 5).getTime());
  assert.equal(due(new Date(2026, 10, 29, 23, 56), (id, day) => id === rule.id && day === '2026-11-30'), null);
  assert.equal(due(new Date(2026, 10, 30, 23, 56)), null);
  const pre = new Date(2026, 10, 30, 0, 1);
  assert.equal(due(pre).rule.id, rule.id);
  assert.equal(voice.evaluateDueVoiceSchedules([rule], pre, () => false, () => false).action, 'prewarm');
  assert.equal(due(new Date(2026, 10, 30, 0, 5)), null);
  rule.enabled = false;
  assert.equal(due(pre), null);
});

test('bedtime fade belongs to total duration and night ends at the next local cutoff after bedtime starts', () => {
  const start = new Date(2026, 10, 29, 23, 40);
  const timing = voice.bedtimeSoundTiming(start, { durationMinutes: 45, fadeOutSeconds: 600, night: { until: '07:30' } });
  assert.equal(timing.fadeAt, new Date(2026, 10, 30, 0, 15).getTime());
  assert.equal(timing.endAt, new Date(2026, 10, 30, 0, 25).getTime());
  assert.equal(timing.nightEndAt, new Date(2026, 10, 30, 7, 30).getTime());
  const short = voice.bedtimeSoundTiming(start, { durationMinutes: 2, fadeOutSeconds: 600, night: { until: '23:41' } });
  assert.equal(short.fadeAt, start.getTime());
  assert.equal(short.nightEndAt, null);
  assert.equal(voice.bedtimeSoundTiming(new Date(2026, 10, 30, 0, 20),
    { durationMinutes: 45, fadeOutSeconds: 0, night: { until: '06:00' } }).nightEndAt, new Date(2026, 10, 30, 6).getTime());
});

test('schedules without sound retain legacy due results and have no lead-in', () => {
  const rules = voice.defaultVoiceConfig().schedules.map(r => ({ ...r, enabled: true }));
  for (const [minute, action] of [[9, null], [10, null], [15, 'prewarm'], [20, 'trigger'], [35, 'trigger'], [36, null]]) {
    const now = new Date(2026, 10, 30, 8, minute);
    assert.equal(voice.evaluateDueWakeSound(rules, now, () => false), null);
    assert.deepEqual(voice.evaluateDueVoiceSchedules(rules, now, () => false, () => false),
      action && { action, rule: rules[0], dayKey: '2026-11-30' });
  }
});

test('voice proxy bypass distinguishes local hosts from public addresses', () => {
  for (const host of [
    'localhost', 'app.localhost', 'nas', 'nas.local', '[::1]', '[fe80::1]', '[fc00::1]', '[fdab::2]',
    '127.1.2.3', '10.255.1.1', '172.16.0.1', '172.31.255.255', '192.168.31.201', '169.254.1.2', '0.0.0.0'
  ]) assert.equal(voice.shouldBypassVoiceProxy(`http://${host}:2048/v1`), true, host);
  for (const host of [
    '172.15.0.1', '172.32.0.1', '192.169.1.1', 'generativelanguage.googleapis.com',
    '[2001:db8::1]', 'fd.example.com', '10.0.example.org'
  ]) assert.equal(voice.shouldBypassVoiceProxy(`https://${host}/`), false, host);
  assert.equal(voice.shouldBypassVoiceProxy('bad url'), false);
});

test('voice proxy errors include nested connection codes and tunnel failures', () => {
  assert.ok(voice.isProxyConnectionError({ cause: { code: 'ECONNREFUSED' } }));
  assert.ok(voice.isProxyConnectionError({ cause: new Error('net::ERR_TUNNEL_CONNECTION_FAILED') }));
  assert.ok(voice.isProxyConnectionError({ code: 'ERR_PROXY_CONNECTION_FAILED' }));
  assert.equal(voice.isProxyConnectionError(new DOMException('ECONNREFUSED', 'AbortError')), false);
});

function proxyScenario(overrides = {}) {
  const calls = [];
  const result = voice.runWithProxyFallback({
    url: 'https://generativelanguage.googleapis.com/',
    proxyUrl: 'http://localhost:7890',
    retryDelaysMs: [10, 10],
    runProxy: async () => {
      calls.push('proxy');
      if (calls.length === overrides.recoverAt) return 'recovered';
      throw overrides.error ?? new Error('net::ERR_PROXY_CONNECTION_FAILED');
    },
    runDirect: async () => {
      calls.push('direct');
      return 'direct';
    },
    ...overrides
  });
  return { calls, result };
}

test('voice requests skip proxy for LAN or blank configuration', async () => {
  for (const opts of [{ url: 'http://192.168.31.201:2048/v1' }, { proxyUrl: '  ' }]) {
    const { calls, result } = proxyScenario(opts);
    assert.equal(await result, 'direct');
    assert.deepEqual(calls, ['direct']);
  }
});

test('voice retries a starting proxy and uses it once available', async () => {
  const { calls, result } = proxyScenario({ recoverAt: 2 });
  assert.equal(await result, 'recovered');
  assert.deepEqual(calls, ['proxy', 'proxy']);
});

test('voice falls back to direct once after exhausting proxy retries', async () => {
  const { calls, result } = proxyScenario();
  assert.equal(await result, 'direct');
  assert.deepEqual(calls, ['proxy', 'proxy', 'proxy', 'direct']);
});

test('voice cancellation interrupts proxy backoff', { timeout: 1000 }, async () => {
  const controller = new AbortController();
  const { calls, result } = proxyScenario({ signal: controller.signal, retryDelaysMs: [3000] });
  setImmediate(() => controller.abort());
  await assert.rejects(result, error => error === controller.signal.reason);
  assert.deepEqual(calls, ['proxy']);
});

test('voice surfaces HTTP and cancellation errors without retrying', async () => {
  for (const error of [new Error('HTTP 403'), new DOMException('Cancelled', 'AbortError')]) {
    const { calls, result } = proxyScenario({ error });
    await assert.rejects(result, caught => caught === error);
    assert.deepEqual(calls, ['proxy']);
  }
});

test('voice session abort interrupts combined timeout signal without direct fallback', { timeout: 1000 }, async () => {
  const sessionCtrl = new AbortController();
  const timeoutCtrl = new AbortController();
  const combined = AbortSignal.any([sessionCtrl.signal, timeoutCtrl.signal]);
  const { calls, result } = proxyScenario({ signal: combined, retryDelaysMs: [3000, 5000] });
  setImmediate(() => sessionCtrl.abort(new DOMException('Session cancelled', 'AbortError')));
  await assert.rejects(result, error => error === sessionCtrl.signal.reason);
  assert.deepEqual(calls, ['proxy']);
});

test('schedule text generation failure falls back to natural TTS broadcast for initial and snooze triggers', async t => {
  for (const scenario of [
    { isSnoozeRetry: false, kind: 'wake', expected: '测试者，工作日早安叫醒时间到了，先醒醒神，记得看一下今天的安排哦。', expectedSpoken: '测试者，工作日早安教醒时间到了，先醒醒神，记得看一下今天的安排哦。' },
    { isSnoozeRetry: false, kind: 'bedtime', expected: '测试者，时间不早了，放下手里的事准备洗漱休息吧。', expectedSpoken: '测试者，时间不早了，放下手里的事准备洗漱休息吧。' },
    { isSnoozeRetry: false, kind: 'other', expected: '测试者，喝水提醒时间到了，记得处理一下哦。', expectedSpoken: '测试者，喝水提醒时间到了，记得处理一下哦。' },
    { isSnoozeRetry: true, kind: 'wake', expected: '测试者，还没起来吗？刚才已经叫过你一次啦，快醒醒神应我一声。', expectedSpoken: '测试者，还没起来吗？刚才已经叫过你一次啦，快醒醒神应我一声。' },
    { isSnoozeRetry: true, kind: 'bedtime', expected: '测试者，刚才已经提醒过你准备休息啦，早点放下手里的事去睡吧。', expectedSpoken: '测试者，刚才已经提醒过你准备休息啦，早点放下手里的事去睡吧。' },
    { isSnoozeRetry: true, kind: 'other', expected: '测试者，刚才已经提醒过一次「喝水提醒」了，有空的话应我一声哦。', expectedSpoken: '测试者，刚才已经提醒过一次「喝水提醒」了，有空的话应我一声哦。' }
  ]) {
    const { assistant, logs, played } = scheduleHarness(t);
    const cfg = assistant.storage.getConfig();
    cfg.userName = '测试者';
    cfg.pronunciationRules = [{ id: 'p1', display: '叫醒', spoken: '教醒', enabled: true }];
    let rule;
    if (scenario.kind === 'wake') {
      rule = cfg.schedules[0];
    } else if (scenario.kind === 'bedtime') {
      rule = cfg.schedules[1];
      rule.sound = { scene: 'bedtime', id: 'rain', durationMinutes: 30, fadeOutSeconds: 60 };
    } else {
      rule = { ...cfg.schedules[0], id: 'water-reminder', name: '喝水提醒', sound: undefined, externalGreetingSlot: '' };
      cfg.schedules.push(rule);
    }
    rule.enabled = true;
    rule.listenAfterSpeak = true;
    assistant.storage.saveConfig(cfg);
    assistant.sources.fetchPrewrittenGreeting = async () => null;
    assistant.geminiWeb.ask = async () => { throw new Error('web timed out'); };
    assistant.storage.saveConfig({ ...assistant.storage.getConfig(), brains: { ...cfg.brains, api: { ...cfg.brains.api, enabled: false } } });
    const ttsTexts = [];
    const emergencyCalls = [];
    const loops = [];
    let bedtimeStarted = false;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      ttsTexts.push(body.contents[0].parts[0].text);
      return fakeAudioResponse();
    });
    assistant.hardware.speakEmergencyFallback = async text => { emergencyCalls.push(text); };
    assistant.runConversationLoop = async opts => { loops.push(opts.scheduleRuleId); return true; };
    assistant.playBedtime = async () => { bedtimeStarted = true; };

    await assistant.triggerScheduleNow(rule.id, scenario.isSnoozeRetry, triggerTime);

    assert.ok(logs.includes('Schedule text error: web timed out'));
    assert.ok(!logs.some(line => line.startsWith('Schedule synth error:')));
    assert.equal(assistant.shellState.lastError, 'web timed out');
    assert.equal(ttsTexts.length, 1);
    assert.ok(ttsTexts[0].includes(scenario.expectedSpoken));
    assert.deepEqual(played, [scenario.expected]);
    assert.equal(emergencyCalls.length, 0);
    assert.deepEqual(loops, [rule.id]);
    assert.equal(assistant.storage.getMemory().recentTurns.at(-1)?.text, scenario.expected);
    if (scenario.kind === 'bedtime') assert.equal(bedtimeStarted, true);
  }
});

test('empty cleaned speech from web or API falls back to built-in TTS instead of say', async t => {
  for (const mode of ['gemini_web', 'api']) {
    const { assistant, rule, logs, played } = scheduleHarness(t);
    const cfg = assistant.storage.getConfig();
    cfg.userName = '测试者';
    cfg.schedules[0].brainChannel = mode;
    cfg.brains.api = { enabled: mode === 'api', baseUrl: 'https://llm.example/v1', model: 'synthetic', fallbackModel: '' };
    assistant.storage.saveConfig(cfg);
    assistant.sources.fetchPrewrittenGreeting = async () => null;
    assistant.geminiWeb.ask = async () => '[轻声]';
    const ttsTexts = [];
    const emergencyCalls = [];
    assistant.hardware.speakEmergencyFallback = async text => { emergencyCalls.push(text); };
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.messages) {
        return Response.json({ choices: [{ message: { content: '{"spoken_text":"[轻声]"}' } }] });
      }
      ttsTexts.push(body.contents[0].parts[0].text);
      return fakeAudioResponse();
    });

    await assistant.triggerScheduleNow(rule.id, true, triggerTime);

    assert.ok(logs.some(line => line.startsWith('Schedule text error:')));
    assert.ok(!logs.some(line => line.startsWith('Schedule synth error:')));
    assert.equal(ttsTexts.length, 1);
    assert.equal(emergencyCalls.length, 0);
    assert.deepEqual(played, ['测试者，还没起来吗？刚才已经叫过你一次啦，快醒醒神应我一声。']);
  }

  // auto mode falls back from empty web speech to API brain
  const { assistant, rule, logs, played } = scheduleHarness(t);
  const cfg = assistant.storage.getConfig();
  cfg.brains.api = { enabled: true, baseUrl: 'https://llm.example/v1', model: 'synthetic', fallbackModel: '' };
  assistant.storage.saveConfig(cfg);
  assistant.sources.fetchPrewrittenGreeting = async () => null;
  assistant.geminiWeb.ask = async () => '[轻声]';
  await assistant.triggerScheduleNow(rule.id, false, triggerTime);
  assert.ok(logs.includes(`Schedule "${rule.name}" Gemini web fallback: Gemini 网页返回内容为空`));
  assert.deepEqual(played, ['备用问候。']);
});

test('schedule falls back to emergency say only when TTS synthesis fails', async t => {
  const { assistant, rule, logs, played } = scheduleHarness(t);
  const emergencyCalls = [];
  assistant.hardware.speakEmergencyFallback = async text => { emergencyCalls.push(text); };
  t.mock.method(globalThis, 'fetch', async () => new Response('tts down', { status: 503 }));
  let lastErrorSeen = null;
  assistant.subscribers.add(() => {
    if (assistant.shellState.lastError) lastErrorSeen = assistant.shellState.lastError;
  });

  await assistant.triggerScheduleNow(rule.id, false, triggerTime);

  assert.ok(!logs.some(line => line.startsWith('Schedule text error:')));
  assert.ok(logs.some(line => line.startsWith('Schedule synth error: Gemini 发声失败 (HTTP 503)')));
  assert.match(lastErrorSeen, /Gemini 发声失败 \(HTTP 503\)/);
  assert.deepEqual(played, []);
  assert.equal(emergencyCalls.length, 1);
  assert.match(emergencyCalls[0], /网络刚刚没连上/);
  assert.equal(assistant.storage.getMemory().recentTurns.length, 0);
});

test('schedule cancellation during text generation or TTS never logs errors or triggers fallback say', async t => {
  for (const phase of ['text', 'synth']) {
    const { assistant, rule, logs, played } = scheduleHarness(t);
    assistant.sources.fetchPrewrittenGreeting = async () => null;
    const emergencyCalls = [];
    assistant.hardware.speakEmergencyFallback = async text => { emergencyCalls.push(text); };
    const gate = Promise.withResolvers();
    if (phase === 'text') {
      assistant.geminiWeb.ask = async (_p, _c, { signal }) => {
        gate.resolve(signal);
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      };
    } else {
      t.mock.method(globalThis, 'fetch', async (_url, init) => {
        gate.resolve(init.signal);
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
      });
    }
    const trigger = assistant.triggerScheduleNow(rule.id, false, triggerTime);
    const sig = await gate.promise;
    assistant.cancelSession();
    assert.ok(sig.aborted);
    await trigger;
    assert.ok(!logs.some(line => /Schedule (text|synth) error/.test(line)));
    assert.deepEqual(played, []);
    assert.equal(emergencyCalls.length, 0);
  }
});

test('schedule prewarm failure throws without writing fallback cache', async t => {
  const { assistant, rule, logs } = scheduleHarness(t);
  assistant.sources.fetchPrewrittenGreeting = async () => null;
  assistant.geminiWeb.ask = async () => { throw new Error('prewarm web failed'); };
  const cfg = assistant.storage.getConfig();
  cfg.brains.api.enabled = false;
  assistant.storage.saveConfig(cfg);

  await assert.rejects(assistant.prewarmSchedule(rule.id, prewarmTime), /prewarm web failed/);
  assert.ok(!logs.some(line => line.startsWith('Schedule text error:')));
  assert.equal(assistant.storage.hasPrewarmed(rule.id, '2026-11-30'), false);
  assert.deepEqual(readdirSync(assistant.storage.cacheDir).filter(f => f.startsWith('schedule-')), []);
});

test('snooze retry slims web and API context and converges API timeoutMs', async t => {
  const { assistant, rule } = scheduleHarness(t);
  const cfg = assistant.storage.getConfig();
  cfg.brains.api = { enabled: true, baseUrl: 'https://llm.example/v1', model: 'synthetic', fallbackModel: '' };
  assistant.storage.saveConfig(cfg);
  for (let i = 1; i <= 5; i++) {
    assistant.storage.appendTurn('user', `历史问话${i}`);
    assistant.storage.appendTurn('assistant', `历史回答${i}`);
  }
  assistant.lastExternal = { fetchedAt: '2026-11-30T08:00:00Z', stageSummary: '阶段主线A', latestSummary: '近期复盘内容B' };
  assistant.lastNews = { fetchedAt: '2026-11-30T08:00:00Z', headlines: ['要闻条目C'] };
  let prewrittenCalls = 0;
  assistant.sources.fetchPrewrittenGreeting = async () => { prewrittenCalls += 1; return null; };

  const webPrompts = [];
  assistant.geminiWeb.ask = async prompt => { webPrompts.push(prompt); return '网页催醒。'; };
  await assistant.generateScheduleReply(rule, '2026-11-30', triggerTime, true);
  assert.equal(prewrittenCalls, 0);
  assert.equal(webPrompts.length, 1);
  assert.doesNotMatch(webPrompts[0], /近期复盘内容B|要闻条目C/);

  await assistant.generateScheduleReply(rule, '2026-11-30', triggerTime, false);
  assert.equal(prewrittenCalls, 1);
  assert.equal(webPrompts.length, 2);
  assert.match(webPrompts[1], /近期复盘内容B/);
  assert.match(webPrompts[1], /要闻条目C/);

  const apiRule = { ...rule, brainChannel: 'api' };
  const apiBodies = [];
  const timeouts = [];
  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms >= 10_000) timeouts.push(ms);
    return origSetTimeout(fn, ms, ...args);
  });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    apiBodies.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: '{"spoken_text":"接口回复。"}' } }] });
  });

  await assistant.generateScheduleReply(apiRule, '2026-11-30', triggerTime, true);
  await assistant.generateScheduleReply(apiRule, '2026-11-30', triggerTime, false);

  assert.equal(apiBodies.length, 2);
  const [snoozeBody, normalBody] = apiBodies;
  assert.doesNotMatch(snoozeBody.messages[0].content, /阶段主线A|近期复盘内容B|要闻条目C/);
  assert.deepEqual(
    snoozeBody.messages.slice(1, -1).map(m => m.content),
    ['历史问话5', '历史回答5']
  );
  assert.match(normalBody.messages[0].content, /阶段主线A/);
  assert.match(normalBody.messages[0].content, /近期复盘内容B/);
  assert.match(normalBody.messages[0].content, /要闻条目C/);
  assert.equal(normalBody.messages.slice(1, -1).length, 8);
  assert.deepEqual(timeouts, [20_000, 45_000]);

  // callVoiceApiBrain respects custom timeoutMs and falls back to 45_000 for invalid/non-positive values
  const ctx = {
    config: cfg,
    language: 'zh',
    personaMarkdown: '温和',
    memory: assistant.storage.getMemory(),
    external: null,
    news: null,
    now: triggerTime
  };
  for (const invalidTimeout of [0, -50, NaN, Infinity]) {
    timeouts.length = 0;
    await callVoiceApiBrain('测试', ctx, 'key', { isSystemTrigger: false, timeoutMs: invalidTimeout });
    assert.deepEqual(timeouts, [45_000]);
  }
  t.mock.method(globalThis, 'fetch', (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  }));
  await assert.rejects(
    callVoiceApiBrain('超时测试', ctx, 'key', { isSystemTrigger: true, timeoutMs: 25 }),
    { name: 'AbortError' }
  );
});

test('prewritten greeting cache reuses same-day text and invalidates across day, source, config, dispose and bound', async t => {
  const prevShots = globalThis.uiShotsNode;
  t.after(() => { globalThis.uiShotsNode = prevShots; });
  globalThis.uiShotsNode = false;

  const { assistant, rule, events, logs } = scheduleHarness(t);
  const cfg = assistant.storage.getConfig();
  cfg.sources.external = { enabled: true, kind: 'personal_review', baseUrl: 'https://source.example', usePrewrittenGreetings: true };
  assistant.storage.saveConfig(cfg);

  let greetingReply = '今日预写问候。';
  let fetchCount = 0;
  assistant.sources.fetchPrewrittenGreeting = async (extCfg, _tok, day, slot, signal) => {
    if (!extCfg.enabled || !extCfg.usePrewrittenGreetings || !extCfg.baseUrl.trim() || !slot.trim()) return null;
    fetchCount += 1;
    return typeof greetingReply === 'function' ? greetingReply(day, slot, signal) : greetingReply;
  };

  // 1. Fresh hit populates cache
  const r1 = await assistant.generateScheduleReply(rule, '2026-11-30', triggerTime, false, undefined, async () => { events.push('refresh'); });
  assert.equal(r1.displayText, '今日预写问候。');
  assert.equal(fetchCount, 1);
  assert.ok(logs.includes(`Schedule "${rule.name}" using prewritten external greeting`));
  assert.deepEqual(events, []);

  // 2. Subsequent miss on same day/source reuses cache without refreshSources or web/API
  greetingReply = null;
  const r2 = await assistant.generateScheduleReply(rule, '2026-11-30', triggerTime, false, undefined, async () => { events.push('refresh'); });
  assert.equal(r2.displayText, '今日预写问候。');
  assert.equal(fetchCount, 2);
  assert.ok(logs.includes(`Schedule "${rule.name}" reusing cached prewritten external greeting`));
  assert.deepEqual(events, []);

  // 3. Cross-day misses cache
  const r3 = await assistant.generateScheduleReply(rule, '2026-12-01', triggerTime, false, undefined, async () => { events.push('refresh'); });
  assert.equal(r3.displayText, '网页问候。');
  assert.deepEqual(events, ['refresh', 'web']);

  // 4. Changing slot, baseUrl, or kind misses cache
  events.length = 0;
  await assistant.generateScheduleReply({ ...rule, externalGreetingSlot: 'bedtime' }, '2026-11-30', triggerTime, false);
  assert.deepEqual(events, ['web']);

  events.length = 0;
  const changedUrlCfg = assistant.storage.getConfig();
  changedUrlCfg.sources.external.baseUrl = 'https://other.example';
  assistant.storage.saveConfig(changedUrlCfg);
  await assistant.generateScheduleReply(rule, '2026-11-30', triggerTime, false);
  assert.deepEqual(events, ['web']);

  events.length = 0;
  const changedKindCfg = assistant.storage.getConfig();
  changedKindCfg.sources.external = { ...cfg.sources.external, kind: 'generic_json' };
  assistant.storage.saveConfig(changedKindCfg);
  await assistant.generateScheduleReply(rule, '2026-11-30', triggerTime, false);
  assert.deepEqual(events, ['web']);

  // Restore original external source config and verify disabling usePrewrittenGreetings / external.enabled skips reuse
  assistant.storage.saveConfig(cfg);
  events.length = 0;
  const noPrewrittenCfg = assistant.storage.getConfig();
  noPrewrittenCfg.sources.external.usePrewrittenGreetings = false;
  assistant.storage.saveConfig(noPrewrittenCfg);
  await assistant.generateScheduleReply(rule, '2026-11-30', triggerTime, false);
  assert.deepEqual(events, ['web']);

  events.length = 0;
  const disabledExtCfg = assistant.storage.getConfig();
  disabledExtCfg.sources.external.enabled = false;
  disabledExtCfg.sources.external.usePrewrittenGreetings = true;
  assistant.storage.saveConfig(disabledExtCfg);
  await assistant.generateScheduleReply(rule, '2026-11-30', triggerTime, false);
  assert.deepEqual(events, ['web']);

  // 5. Cache size is bounded to 16 entries (oldest evicted)
  assistant.storage.saveConfig(cfg);
  greetingReply = (_day, slot) => `问候-${slot}`;
  for (let i = 1; i <= 18; i++) {
    await assistant.generateScheduleReply(
      { ...rule, id: `rule-${i}` },
      '2026-11-30',
      triggerTime,
      false
    );
  }
  assert.equal(assistant.prewrittenTextCache.size, 16);
  assert.equal(assistant.prewrittenTextCache.has('rule-1:2026-11-30'), false);
  assert.equal(assistant.prewrittenTextCache.has('rule-2:2026-11-30'), false);
  assert.equal(assistant.prewrittenTextCache.has('rule-18:2026-11-30'), true);

  // 6. dispose() clears cache
  assistant.dispose();
  assert.equal(assistant.prewrittenTextCache.size, 0);
});

test('mid-flight external source config mutation prevents reusing or caching stale prewritten greeting', async t => {
  for (const mutation of ['baseUrl', 'kind', 'slot', 'disableExternal', 'disablePrewritten']) {
    const { assistant, rule, events, logs } = scheduleHarness(t);
    const cfg = assistant.storage.getConfig();
    cfg.sources.external = { enabled: true, kind: 'personal_review', baseUrl: 'https://source-a.example', usePrewrittenGreetings: true };
    assistant.storage.saveConfig(cfg);

    let call = 0;
    const gate = Promise.withResolvers();
    assistant.sources.fetchPrewrittenGreeting = async () => {
      call += 1;
      if (call === 1) return '来自来源A的旧问候。';
      return gate.promise;
    };

    // Populate cache from source A (simulate first prewarm where TTS failed)
    const first = await assistant.generateScheduleReply(rule, '2026-11-30', triggerTime, false);
    assert.equal(first.displayText, '来自来源A的旧问候。');

    // Start second prewarm, mutate config while in-flight, then resolve miss
    const pending = assistant.prewarmSchedule(rule.id, prewarmTime);
    await new Promise(resolve => setImmediate(resolve));
    const nextCfg = assistant.storage.getConfig();
    if (mutation === 'baseUrl') nextCfg.sources.external.baseUrl = 'https://source-b.example';
    else if (mutation === 'kind') nextCfg.sources.external.kind = 'generic_json';
    else if (mutation === 'slot') nextCfg.schedules[0].externalGreetingSlot = 'bedtime';
    else if (mutation === 'disableExternal') nextCfg.sources.external.enabled = false;
    else if (mutation === 'disablePrewritten') nextCfg.sources.external.usePrewrittenGreetings = false;
    assistant.storage.saveConfig(nextCfg);
    gate.resolve(null);

    assert.equal(await pending, true, `mutation=${mutation}`);
    assert.equal(assistant.findCachedScheduleAudio(rule.id, '2026-11-30')?.reply?.displayText, '网页问候。', `mutation=${mutation}`);
    assert.ok(events.includes('web'), `mutation=${mutation}`);
    assert.ok(!logs.some(line => line.includes('reusing cached prewritten')), `mutation=${mutation}`);
  }
});

test('gemini_native TTS converges default timeout to 45_000ms and aborts on opts.timeoutMs', async t => {
  const cfg = voice.defaultVoiceConfig();
  const secrets = { geminiApiKey: 'synthetic-gemini-key', fishApiKey: '', openaiTtsApiKey: '', colabStudioApiKey: '' };
  const timeouts = [];
  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms >= 10_000) timeouts.push(ms);
    return origSetTimeout(fn, ms, ...args);
  });
  t.mock.method(globalThis, 'fetch', async () => fakeAudioResponse());

  for (const timeoutMs of [undefined, 0, -1, NaN]) {
    timeouts.length = 0;
    await synthesizeVoiceAudio('测试超时收敛。', cfg.tts, secrets, { legacySupportDir: testRoot, timeoutMs });
    assert.deepEqual(timeouts, [45_000]);
  }

  t.mock.method(globalThis, 'fetch', (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  }));
  await assert.rejects(
    synthesizeVoiceAudio('触发超时。', cfg.tts, secrets, { legacySupportDir: testRoot, timeoutMs: 20 }),
    { name: 'AbortError' }
  );
});

const SAMPLE_2027_HOLIDAYS = {
  year: 2027,
  days: [
    { name: '元旦', date: '2027-01-01', isOffDay: true },
    { name: '元旦', date: '2027-01-02', isOffDay: true },
    { name: '元旦', date: '2027-01-03', isOffDay: true },
    { name: '春节', date: '2027-01-31', isOffDay: false },
    { name: '跨年测试', date: '2026-12-31', isOffDay: true }
  ]
};

test('normalizeVoiceConfig normalizes calendarMode while keeping legacy schedules compatible', () => {
  const cfg = voice.defaultVoiceConfig();
  cfg.schedules[0].calendarMode = 'cn_workday';
  cfg.schedules[1].calendarMode = 'invalid_mode';
  const normalized = voice.normalizeVoiceConfig(cfg);
  assert.equal(normalized.schedules[0].calendarMode, 'cn_workday');
  assert.equal(normalized.schedules[1].calendarMode, 'weekdays');
  assert.equal('calendarMode' in normalized.schedules[2], false);
});

test('China holiday calendar helpers handle statutory holidays, makeup workdays, cross-year overrides and offline fallback', () => {
  const calendar = {
    years: [2027],
    overrides: {
      '2027-01-01': true,
      '2027-01-02': true,
      '2027-01-03': true,
      '2027-01-31': false,
      '2026-12-31': true
    }
  };
  // 2027-01-01 (Fri, statutory offday), 2027-01-02 (Sat, offday), 2027-01-31 (Sun, makeup workday)
  assert.equal(voice.isChinaOffDay(new Date(2027, 0, 1, 8, 20), calendar), true);
  assert.equal(voice.isChinaOffDay(new Date(2027, 0, 2, 8, 20), calendar), true);
  assert.equal(voice.isChinaOffDay(new Date(2027, 0, 31, 8, 20), calendar), false);
  // Ordinary weekday (2027-01-04 Mon) and ordinary weekend (2027-01-09 Sat)
  assert.equal(voice.isChinaOffDay(new Date(2027, 0, 4, 8, 20), calendar), false);
  assert.equal(voice.isChinaOffDay(new Date(2027, 0, 9, 8, 20), calendar), true);
  // Cross-year adjacent override works even when 2026 is not in years
  assert.equal(voice.isChinaOffDay(new Date(2026, 11, 31, 8, 20), calendar), true);
  // Missing year returns null
  assert.equal(voice.isChinaOffDay(new Date(2028, 0, 2, 8, 20), calendar), null);
  assert.equal(voice.isChinaOffDay(new Date(2027, 0, 1, 8, 20), null), null);

  const workdayRule = { daysOfWeek: [1, 2, 3, 4, 5], calendarMode: 'cn_workday' };
  const offdayRule = { daysOfWeek: [0, 6], calendarMode: 'cn_offday' };
  const weekdayRule = { daysOfWeek: [1, 2, 3, 4, 5], calendarMode: 'weekdays' };

  assert.equal(voice.matchesVoiceScheduleDay(workdayRule, new Date(2027, 0, 1), calendar), false);
  assert.equal(voice.matchesVoiceScheduleDay(offdayRule, new Date(2027, 0, 1), calendar), true);
  assert.equal(voice.matchesVoiceScheduleDay(weekdayRule, new Date(2027, 0, 1), calendar), true);

  assert.equal(voice.matchesVoiceScheduleDay(workdayRule, new Date(2027, 0, 31), calendar), true);
  assert.equal(voice.matchesVoiceScheduleDay(offdayRule, new Date(2027, 0, 31), calendar), false);
  assert.equal(voice.matchesVoiceScheduleDay(weekdayRule, new Date(2027, 0, 31), calendar), false);

  // Offline fallback when calendar is missing: respects daysOfWeek, or defaults to Mon-Fri / Sat-Sun if empty
  assert.equal(voice.matchesVoiceScheduleDay(workdayRule, new Date(2027, 0, 1), null), true);
  assert.equal(voice.matchesVoiceScheduleDay(offdayRule, new Date(2027, 0, 1), null), false);
  assert.equal(voice.matchesVoiceScheduleDay({ daysOfWeek: [], calendarMode: 'cn_workday' }, new Date(2027, 0, 4), null), true);
  assert.equal(voice.matchesVoiceScheduleDay({ daysOfWeek: [], calendarMode: 'cn_workday' }, new Date(2027, 0, 9), null), false);
  assert.equal(voice.matchesVoiceScheduleDay({ daysOfWeek: [], calendarMode: 'cn_offday' }, new Date(2027, 0, 9), null), true);
  assert.equal(voice.matchesVoiceScheduleDay({ daysOfWeek: [1], calendarMode: 'cn_offday' }, new Date(2027, 0, 4), null), true);

  // evaluateDueWakeSound & evaluateDueVoiceSchedules pass calendar through
  const base = voice.defaultVoiceConfig().schedules[0];
  const offWakeRule = {
    ...base,
    id: 'offday-wakeup',
    enabled: true,
    calendarMode: 'cn_offday',
    daysOfWeek: [0, 6],
    hour: 9,
    minute: 30,
    prewarmMinutes: 5,
    sound: { scene: 'wake', id: 'birds', leadMinutes: 10, volume: 40, fadeInSeconds: 600, fadeOutSeconds: 5 }
  };
  const workWakeRule = {
    ...base,
    id: 'morning-wakeup',
    enabled: true,
    calendarMode: 'cn_workday',
    daysOfWeek: [1, 2, 3, 4, 5],
    hour: 8,
    minute: 20,
    prewarmMinutes: 5
  };

  assert.equal(voice.evaluateDueVoiceSchedules([workWakeRule], new Date(2027, 0, 1, 8, 20), () => false, () => false, calendar), null);
  assert.equal(voice.evaluateDueVoiceSchedules([workWakeRule], new Date(2027, 0, 31, 8, 20), () => false, () => false, calendar)?.action, 'trigger');
  assert.equal(voice.evaluateDueWakeSound([offWakeRule], new Date(2027, 0, 1, 9, 22), () => false, calendar)?.rule.id, 'offday-wakeup');
  assert.equal(voice.evaluateDueWakeSound([offWakeRule], new Date(2027, 0, 31, 9, 22), () => false, calendar), null);
});

test('VoiceSourcesClient.refreshHolidays writes valid cache, enforces TTL, and blocks malformed JSON without overwriting good cache', async t => {
  const previous = globalThis.uiShotsNode;
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.uiShotsNode = previous;
    globalThis.fetch = prevFetch;
  });
  globalThis.uiShotsNode = false;
  globalThis.fetch = realFetch;

  const cacheDir = mkdtempSync(join(testRoot, 'holidays-client-'));
  const client = new VoiceSourcesClient(cacheDir);

  let mode = 'valid';
  const server = await fakeHttp(t, req => {
    if (mode === 'valid') {
      if (req.url.pathname === '/2027.json') return { body: SAMPLE_2027_HOLIDAYS };
      if (req.url.pathname === '/2026.json') return { body: { year: 2026, days: [{ name: '元旦', date: '2026-01-01', isOffDay: true }] } };
      return { status: 404 };
    }
    if (mode === 'bad_schema') return { body: { year: 2027, days: [{ date: 'not-a-date', isOffDay: 'yes' }] } };
    if (mode === 'wrong_year') return { body: { year: 2025, days: [{ date: '2027-01-01', isOffDay: true }] } };
    if (mode === 'broken_json') return { raw: '{corrupted json' };
    return { status: 500 };
  });

  const jan2027 = new Date(2027, 0, 1);
  // 1. Valid fetch writes 2027.json and 2026.json (January includes previous year)
  const cal1 = await client.refreshHolidays(jan2027, '', undefined, { baseUrl: server.baseUrl });
  assert.deepEqual(cal1.years, [2026, 2027]);
  assert.equal(cal1.overrides['2027-01-01'], true);
  assert.equal(cal1.overrides['2027-01-31'], false);
  assert.equal(cal1.overrides['2026-01-01'], true);
  assert.equal(server.requests.length, 2);

  // 2. Within TTL: skips network requests completely
  const cal2 = await client.refreshHolidays(jan2027, '', undefined, { baseUrl: server.baseUrl });
  assert.deepEqual(cal2.years, [2026, 2027]);
  assert.equal(server.requests.length, 2);

  // 3. Expired mtime triggers refresh; bad schema / wrong year / broken JSON / 500 never overwrite valid cache
  const oldTime = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  utimesSync(join(client.holidaysDir, '2027.json'), oldTime, oldTime);
  for (const nextMode of ['bad_schema', 'wrong_year', 'broken_json', 'server_error']) {
    mode = nextMode;
    const cal = await client.refreshHolidays(jan2027, '', undefined, { baseUrl: server.baseUrl });
    assert.ok(cal.years.includes(2027), `mode=${nextMode} must retain cached 2027`);
    assert.equal(cal.overrides['2027-01-01'], true);
    assert.equal(cal.overrides['2027-01-31'], false);
  }
  assert.ok(server.requests.length > 2);

  // 4. Corrupted disk cache file is ignored silently without throwing
  writeFileSync(join(client.holidaysDir, '2028.json'), '{not valid json');
  const calCorrupt = client.getCachedHolidayCalendar(new Date(2027, 6, 1));
  assert.deepEqual(calCorrupt.years, [2026, 2027]);

  // 5. December refreshes current + next year, single-year failure never blocks the other year
  mode = 'valid';
  const decServer = await fakeHttp(t, req => {
    if (req.url.pathname === '/2027.json') return { status: 503 };
    if (req.url.pathname === '/2028.json') return { body: { year: 2028, days: [{ date: '2028-01-01', isOffDay: true }] } };
    return { status: 404 };
  });
  const decClient = new VoiceSourcesClient(mkdtempSync(join(testRoot, 'holidays-dec-')));
  const decCal = await decClient.refreshHolidays(new Date(2027, 11, 15), '', undefined, { baseUrl: decServer.baseUrl });
  assert.deepEqual(decCal.years, [2028]);
  assert.equal(decCal.overrides['2028-01-01'], true);
});

test('VoiceAssistant.runScheduleTick switches between cn_workday and cn_offday on 2027 New Year and makeup Sunday', async t => {
  const { assistant, events, played } = scheduleHarness(t);
  mkdirSync(assistant.sources.holidaysDir, { recursive: true });
  writeFileSync(join(assistant.sources.holidaysDir, '2027.json'), JSON.stringify(SAMPLE_2027_HOLIDAYS));
  assistant.holidayCalendar = assistant.sources.getCachedHolidayCalendar(new Date(2027, 0, 1));

  const wakeCalls = [];
  assistant.playSound = async (ruleId, scene, choice) => {
    wakeCalls.push({ ruleId, scene, id: choice.id });
    return true;
  };

  const cfg = assistant.storage.getConfig();
  cfg.schedules[0] = {
    ...cfg.schedules[0],
    enabled: true,
    calendarMode: 'cn_workday',
    daysOfWeek: [1, 2, 3, 4, 5],
    hour: 8,
    minute: 20,
    prewarmMinutes: 5,
    listenAfterSpeak: false,
    sound: undefined
  };
  cfg.schedules.push({
    ...cfg.schedules[0],
    id: 'offday-wakeup',
    name: '节假日叫醒',
    enabled: true,
    calendarMode: 'cn_offday',
    daysOfWeek: [0, 6],
    hour: 9,
    minute: 30,
    prewarmMinutes: 5,
    listenAfterSpeak: false,
    sound: { scene: 'wake', id: 'birds', volume: 40, leadMinutes: 10, fadeInSeconds: 600, fadeOutSeconds: 5 }
  });
  assistant.storage.saveConfig(cfg);

  // 2027-01-01 (Friday, New Year holiday): cn_workday skipped at 08:20; cn_offday prewarms + wakes at 09:25 and triggers at 09:30
  await assistant.tickSchedule(new Date(2027, 0, 1, 8, 20));
  assert.deepEqual(played, []);

  await assistant.tickSchedule(new Date(2027, 0, 1, 9, 25));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(wakeCalls, [{ ruleId: 'offday-wakeup', scene: 'wake', id: 'birds' }]);
  assert.ok(assistant.findCachedScheduleAudio('offday-wakeup', '2027-01-01'));

  await assistant.tickSchedule(new Date(2027, 0, 1, 9, 30));
  assert.deepEqual(played, ['早安。']);

  // 2027-01-31 (Sunday, Spring Festival makeup workday): cn_workday triggers at 08:20; cn_offday skipped at 09:25 and 09:30
  played.length = 0;
  events.length = 0;
  wakeCalls.length = 0;
  await assistant.tickSchedule(new Date(2027, 0, 31, 8, 20));
  assert.deepEqual(played, ['早安。']);

  played.length = 0;
  await assistant.tickSchedule(new Date(2027, 0, 31, 9, 25));
  await assistant.tickSchedule(new Date(2027, 0, 31, 9, 30));
  assert.deepEqual(wakeCalls, []);
  assert.deepEqual(played, []);
});

test('holiday refresh stays non-blocking, prevents stale concurrent overwrites, and rejects empty days', async t => {
  const prevShots = globalThis.uiShotsNode;
  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.uiShotsNode = prevShots;
    globalThis.fetch = prevFetch;
  });
  globalThis.uiShotsNode = false;
  globalThis.fetch = realFetch;
  {
    // 1. Concurrent out-of-order refresh & abort must not overwrite newer disk cache; empty days[] rejected.
    const cacheDir = mkdtempSync(join(testRoot, 'holiday-race-'));
    const sources = new VoiceSourcesClient(cacheDir);
    let releaseSlow;
    const slowGate = new Promise(resolve => { releaseSlow = resolve; });
    let count = 0;
    const { baseUrl } = await fakeHttp(t, async entry => {
      if (entry.url.pathname === '/2027.json') {
        count++;
        if (count === 1) {
          await slowGate;
          return { status: 200, body: { year: 2027, days: [{ date: '2027-01-01', isOffDay: false }] } };
        }
        if (count === 2) {
          return { status: 200, body: { year: 2027, days: [{ date: '2027-01-01', isOffDay: true }] } };
        }
        return { status: 200, body: { year: 2027, days: [] } };
      }
      return { status: 404, body: {} };
    });

    const ref = new Date(2027, 5, 1);
    const p1 = sources.refreshHolidays(ref, '', undefined, { force: true, baseUrl });
    await new Promise(resolve => setTimeout(resolve, 20));
    const p2 = sources.refreshHolidays(ref, '', undefined, { force: true, baseUrl });
    const cal2 = await p2;
    assert.equal(cal2.overrides['2027-01-01'], true);
    releaseSlow();
    await p1;
    // Older p1 finishing after newer p2 must NOT overwrite disk cache.
    assert.equal(sources.getCachedHolidayCalendar(ref).overrides['2027-01-01'], true);

    // Empty days: [] must NOT overwrite valid cached calendar.
    await sources.refreshHolidays(ref, '', undefined, { force: true, baseUrl });
    assert.equal(sources.getCachedHolidayCalendar(ref).overrides['2027-01-01'], true);

    // Aborted request must NOT write to disk.
    let releaseAbort;
    const abortGate = new Promise(resolve => { releaseAbort = resolve; });
    const { baseUrl: abortUrl } = await fakeHttp(t, async () => {
      await abortGate;
      return { status: 200, body: { year: 2027, days: [{ date: '2027-01-01', isOffDay: false }] } };
    });
    const ctrl = new AbortController();
    const aborted = sources.refreshHolidays(ref, '', ctrl.signal, { force: true, baseUrl: abortUrl });
    await new Promise(resolve => setTimeout(resolve, 20));
    ctrl.abort();
    releaseAbort();
    await assert.rejects(aborted);
    assert.equal(sources.getCachedHolidayCalendar(ref).overrides['2027-01-01'], true);

    // 2. refreshSources() must never wait on a stalled holiday refresh (legacy skips it; holiday runs in background).
    const { assistant } = harness();
    t.after(() => assistant.dispose());
    const cfg = assistant.storage.getConfig();
    cfg.sources.newsEnabled = false;
    cfg.sources.external.enabled = false;
    for (const r of cfg.schedules) r.calendarMode = 'weekdays';
    assistant.storage.saveConfig(cfg);
    let holidayStarted = false;
    assistant.sources.refreshHolidays = (_date, _proxy, signal) => new Promise((_resolve, reject) => {
      holidayStarted = true;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const t0 = Date.now();
    await assistant.refreshSources();
    assert.ok(Date.now() - t0 < 500, 'legacy refreshSources should not block on holiday calendar fetch');
    assert.equal(holidayStarted, false);

    cfg.schedules[0].enabled = true;
    cfg.schedules[0].calendarMode = 'cn_workday';
    assistant.storage.saveConfig(cfg);
    const t1 = Date.now();
    await assistant.refreshSources();
    assert.ok(Date.now() - t1 < 500, 'holiday refreshSources should not block on stalled holiday fetch');
    assert.equal(holidayStarted, true);
  }
});

function buildWavBuffer({ byteRate = 32000, dataBytes = 32000, extraChunk } = {}) {
  const extraSize = extraChunk ? 8 + extraChunk.length + (extraChunk.length & 1) : 0;
  const total = 12 + extraSize + 24 + 8 + dataBytes;
  const buf = Buffer.alloc(total);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(total - 8, 4);
  buf.write('WAVE', 8);
  let pos = 12;
  if (extraChunk) {
    buf.write('JUNK', pos);
    buf.writeUInt32LE(extraChunk.length, pos + 4);
    Buffer.from(extraChunk).copy(buf, pos + 8);
    pos += extraSize;
  }
  buf.write('fmt ', pos);
  buf.writeUInt32LE(16, pos + 4);
  buf.writeUInt16LE(1, pos + 8);
  buf.writeUInt16LE(1, pos + 10);
  buf.writeUInt32LE(16000, pos + 12);
  buf.writeUInt32LE(byteRate, pos + 16);
  buf.writeUInt16LE(2, pos + 20);
  buf.writeUInt16LE(16, pos + 22);
  pos += 24;
  buf.write('data', pos);
  buf.writeUInt32LE(dataBytes, pos + 4);
  return buf;
}

test('parseSystemAudioCapable and estimateAudioDurationMs handle DarkWake ioreg and audio durations', () => {
  const darkWakeIoreg = `+-o IOPMrootDomain  <class IOPMrootDomain, id 0x100000264>\n  {\n    "System Capabilities" = 9\n  }`;
  const fullWakeIoreg = `+-o IOPMrootDomain  <class IOPMrootDomain, id 0x100000264>\n  {\n    "System Capabilities" = 13\n  }`;
  assert.equal(voice.parseSystemAudioCapable(darkWakeIoreg), false);
  assert.equal(voice.parseSystemAudioCapable(fullWakeIoreg), true);
  assert.equal(voice.parseSystemAudioCapable('"System Capabilities" = 4'), true);
  assert.equal(voice.parseSystemAudioCapable('"System Capabilities" = 0x04'), true);
  assert.equal(voice.parseSystemAudioCapable('"System Capabilities" = 9.5'), null);
  assert.equal(voice.parseSystemAudioCapable('"System Capabilities" = bad'), null);
  assert.equal(voice.parseSystemAudioCapable(''), null);

  const wav2s = buildWavBuffer({ byteRate: 32000, dataBytes: 64000 });
  assert.equal(voice.estimateAudioDurationMs(wav2s, 'audio/wav'), 2000);

  // Non-zero byteOffset + odd-sized JUNK chunk padding must still parse accurately.
  const padded = Buffer.concat([Buffer.from([0xaa, 0xbb, 0xcc]), buildWavBuffer({ byteRate: 48000, dataBytes: 72000, extraChunk: 'odd' })]);
  assert.equal(voice.estimateAudioDurationMs(padded.subarray(3)), 1500);

  // Non-WAV & malformed inputs use 16KB/s clamped to [5_000, 180_000].
  assert.equal(voice.estimateAudioDurationMs(Buffer.alloc(320_000), 'audio/mpeg'), 20_000);
  assert.equal(voice.estimateAudioDurationMs(Buffer.alloc(100), 'audio/mpeg'), 5_000);
  assert.equal(voice.estimateAudioDurationMs(Buffer.alloc(5_000_000), 'audio/mpeg'), 180_000);
  assert.equal(voice.estimateAudioDurationMs(Buffer.from('RIFF\x00\x00\x00\x00WAVEbad')), 5_000);
});

test('VoiceHardwareController detects DarkWake, temporarily promotes bedtime only, and cleans up on abort', async t => {
  const prevShots = globalThis.uiShotsNode;
  globalThis.uiShotsNode = false;
  t.after(() => { globalThis.uiShotsNode = prevShots; });

  const spawned = [];
  let ioregResult = '"System Capabilities" = 9\n';
  let ioregShouldFail = false;

  const mockChildProcess = {
    execFile: Object.assign(
      (_cmd, args, _opts, cb) => {
        const callback = typeof _opts === 'function' ? _opts : cb;
        if (args.includes('IOPMrootDomain')) {
          if (ioregShouldFail) callback(new Error('ioreg failed'), '', '');
          else callback(null, ioregResult, '');
          return;
        }
        callback(null, '', '');
      },
      {
        [promisify.custom]: async (_cmd, args) => {
          if (args.includes('IOPMrootDomain')) {
            if (ioregShouldFail) throw new Error('ioreg failed');
            return { stdout: ioregResult, stderr: '' };
          }
          return { stdout: '', stderr: '' };
        }
      }
    ),
    spawn(cmd, args) {
      const proc = new EventEmitter();
      proc.cmd = cmd;
      proc.args = args;
      proc.killed = false;
      proc.kill = sig => {
        proc.killed = true;
        proc.killSignal = sig;
      };
      spawned.push(proc);
      return proc;
    }
  };

  const { VoiceHardwareController } = loadVoiceModuleWith('src/main/voice/hardware.ts', {
    'node:child_process': mockChildProcess
  });

  const logs = [];
  const createHw = (opts = {}) => {
    const hw = new VoiceHardwareController(msg => logs.push(msg), { audioWakePollIntervalMs: 10, audioWakeTimeoutMs: 60, ...opts });
    hw.getCurrentOutputName = async () => 'Mac';
    hw.switchOutputDevice = async name => name;
    hw.connectBluetooth = async () => true;
    hw.readCurrentVolume = async () => ({ volume: 30, muted: false });
    hw.setSystemVolume = async () => {};
    hw.applyVolumeState = async () => {};
    return hw;
  };

  // 1. holdWakeAssertion keeps bedtime without -d and wake with -u -d -i
  {
    spawned.length = 0;
    const hw = createHw();
    hw.holdWakeAssertion('bedtime');
    assert.deepEqual(spawned[0].args, ['-i', '-w', String(process.pid)]);
    hw.holdWakeAssertion('wake');
    assert.deepEqual(spawned[1].args, ['-u', '-d', '-i', '-w', String(process.pid)]);
    assert.equal(spawned[0].killed, true);
    hw.releaseWakeAssertion();
    assert.equal(spawned[1].killed, true);
  }

  // 2. isSystemAudioCapable reads ioreg and returns null on failure
  if (process.platform === 'darwin') {
    const hw = createHw();
    ioregResult = '"System Capabilities" = 9\n';
    assert.equal(await hw.isSystemAudioCapable(), false);
    ioregResult = '"System Capabilities" = 13\n';
    assert.equal(await hw.isSystemAudioCapable(), true);
    ioregShouldFail = true;
    assert.equal(await hw.isSystemAudioCapable(), null);
    ioregShouldFail = false;
  }

  // 3. FullWake (true or null) never calls promoteFromDarkWake
  {
    const hw = createHw();
    let promoted = 0;
    hw.promoteFromDarkWake = () => { promoted++; };
    hw.isSystemAudioCapable = async () => true;
    await hw.prepareScheduledAudioSession({ audioOutputName: 'Mac', bluetoothTarget: '', fallbackOutputName: '', targetVolume: -1, sound: { scene: 'bedtime' } });
    hw.isSystemAudioCapable = async () => null;
    await hw.prepareScheduledAudioSession({ audioOutputName: 'Mac', bluetoothTarget: '', fallbackOutputName: '', targetVolume: -1, sound: { scene: 'bedtime' } });
    assert.equal(promoted, 0);
    hw.releaseWakeAssertion();
  }

  // 4. DarkWake on bedtime calls promoteFromDarkWake, polls until audio ready, and releaseWakeAssertion cleans up both procs
  {
    spawned.length = 0;
    logs.length = 0;
    const hw = createHw();
    let checks = 0;
    hw.isSystemAudioCapable = async () => (++checks >= 3 ? true : false);
    await hw.prepareScheduledAudioSession({ audioOutputName: 'Mac', bluetoothTarget: '', fallbackOutputName: '', targetVolume: -1, sound: { scene: 'bedtime' } });
    assert.ok(logs.some(l => l.includes('检测到系统处于暗唤醒（无音频能力）')));
    assert.equal(spawned.length, 2);
    assert.deepEqual(spawned[1].args, ['-u', '-t', '2']);
    assert.ok(checks >= 3);
    hw.releaseWakeAssertion();
    assert.equal(spawned[0].killed, true);
    assert.equal(spawned[1].killed, true);
  }

  // 5. DarkWake on wake scene does NOT call promoteFromDarkWake; timeout logs and continues without throwing
  {
    logs.length = 0;
    const hw = createHw({ audioWakePollIntervalMs: 10, audioWakeTimeoutMs: 30 });
    let promoted = 0;
    hw.promoteFromDarkWake = () => { promoted++; };
    hw.isSystemAudioCapable = async () => false;
    await hw.prepareScheduledAudioSession({ audioOutputName: 'Mac', bluetoothTarget: '', fallbackOutputName: '', targetVolume: -1, sound: { scene: 'wake' } });
    assert.equal(promoted, 0);
    assert.ok(logs.some(l => l.includes('超时')));
    hw.releaseWakeAssertion();
  }

  // 6. AbortSignal aborts immediately during polling without changing output or volume
  {
    spawned.length = 0;
    const hw = createHw({ audioWakePollIntervalMs: 50, audioWakeTimeoutMs: 500 });
    let switched = 0;
    let volSet = 0;
    hw.isSystemAudioCapable = async () => false;
    hw.switchOutputDevice = async () => { switched++; return 'Mac'; };
    hw.setSystemVolume = async () => { volSet++; };
    const ctrl = new AbortController();
    const pending = hw.prepareScheduledAudioSession(
      { audioOutputName: 'Mac', bluetoothTarget: '', fallbackOutputName: '', targetVolume: 50, sound: { scene: 'bedtime' } },
      ctrl.signal
    );
    setTimeout(() => ctrl.abort(new DOMException('Aborted', 'AbortError')), 15);
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(switched, 0);
    assert.equal(volSet, 0);
    hw.releaseWakeAssertion();
    assert.ok(spawned.every(p => p.killed));
  }
});

test('LassoVoiceAudioEngine guards against stalled audio clock, duration timeout, interruption re-entry, and getUserMedia hang', async t => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  t.after(() => {
    for (const [key, desc] of [['window', prevWindow], ['AudioContext', prevAudioContext], ['navigator', prevNavigator]]) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });

  const sent = { chunkDone: [], queueEmpty: 0, recorded: [] };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      voiceCapsule: {
        sendPlaybackChunkDone: id => sent.chunkDone.push(id),
        sendPlaybackQueueEmpty: () => { sent.queueEmpty += 1; },
        sendRecordedAudio: (id, wav) => sent.recorded.push({ id, wav }),
        sendAudioLevel: () => {},
        soundEnded: () => {}
      }
    }
  });

  const contexts = [];
  let ctxBehavior = { state: 'running', resumeNever: false, stallClock: true, advanceClockTo: 0, autoEndMs: null, decodeGate: null, duration: 0.2 };

  class FakeAudioContext {
    constructor() {
      this.state = ctxBehavior.state;
      this.currentTime = 0;
      this.destination = {};
      this.closed = false;
      this.sources = [];
      contexts.push(this);
    }
    createAnalyser() { return { fftSize: 256, connect() {}, getByteTimeDomainData() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    resume() {
      if (ctxBehavior.resumeNever) return new Promise(() => {});
      this.state = 'running';
      return Promise.resolve();
    }
    close() {
      this.closed = true;
      this.state = 'closed';
      return Promise.resolve();
    }
    async decodeAudioData() {
      if (ctxBehavior.decodeGate) await ctxBehavior.decodeGate;
      return { duration: ctxBehavior.duration ?? 0.2, numberOfChannels: 1, getChannelData: () => new Float32Array(16) };
    }
    createBufferSource() {
      const ctx = this;
      const src = {
        buffer: null,
        onended: null,
        stopped: false,
        connect() {},
        start() {
          if (ctxBehavior.advanceClockTo > 0) ctx.currentTime = ctxBehavior.advanceClockTo;
          if (ctxBehavior.autoEndMs !== null) {
            setTimeout(() => { if (!src.stopped) src.onended?.(); }, ctxBehavior.autoEndMs);
          }
        },
        stop() { src.stopped = true; }
      };
      this.sources.push(src);
      return src;
    }
  }

  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: FakeAudioContext });
  const { LassoVoiceAudioEngine } = loadVoiceModule('src/renderer/voice/voice-engine.ts');
  const dummyB64 = Buffer.from('0123').toString('base64');

  // 1. Stalled audio clock resets damaged AudioContext, clears queue, sends queueEmpty, and next play uses a fresh context
  {
    sent.chunkDone.length = 0; sent.queueEmpty = 0; contexts.length = 0;
    ctxBehavior = { state: 'suspended', resumeNever: true, stallClock: true, advanceClockTo: 0, autoEndMs: null, decodeGate: null, duration: 0.2 };
    const engine = new LassoVoiceAudioEngine(undefined, { resumeTimeoutMs: 20, clockStallMs: 30, chunkTimeoutBaseMs: 200, chunkTimeoutPaddingMs: 50 });
    t.after(() => engine.dispose());
    engine.enqueueChunk({ chunkId: 'c1', audioBase64: dummyB64, mimeType: 'audio/wav', subtitle: '1' });
    engine.enqueueChunk({ chunkId: 'c2', audioBase64: dummyB64, mimeType: 'audio/wav', subtitle: '2' });
    await new Promise(r => setTimeout(r, 100));
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].closed, true);
    assert.equal(contexts[0].sources[0].stopped, true);
    assert.deepEqual(sent.chunkDone, ['c1']);
    assert.equal(sent.queueEmpty, 1);

    // Subsequent playback creates a brand-new AudioContext and finishes normally
    ctxBehavior = { state: 'running', resumeNever: false, stallClock: false, advanceClockTo: 0.2, autoEndMs: 10, decodeGate: null, duration: 0.2 };
    engine.enqueueChunk({ chunkId: 'c3', audioBase64: dummyB64, mimeType: 'audio/wav', subtitle: '3' });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(contexts.length, 2);
    assert.equal(contexts[1].closed, false);
    assert.deepEqual(sent.chunkDone, ['c1', 'c3']);
    assert.equal(sent.queueEmpty, 2);
    engine.dispose();
  }

  // 2. Duration cap timeout catches when clock advances past 0.05s but onended never fires
  {
    sent.chunkDone.length = 0; sent.queueEmpty = 0; contexts.length = 0;
    ctxBehavior = { state: 'running', resumeNever: false, stallClock: false, advanceClockTo: 0.5, autoEndMs: null, decodeGate: null, duration: 0.02 };
    const engine = new LassoVoiceAudioEngine(undefined, { clockStallMs: 20, chunkTimeoutBaseMs: 60, chunkTimeoutPaddingMs: 10 });
    t.after(() => engine.dispose());
    engine.enqueueChunk({ chunkId: 'd1', audioBase64: dummyB64, mimeType: 'audio/wav', subtitle: 'd1' });
    await new Promise(r => setTimeout(r, 110));
    assert.equal(contexts[0].closed, true);
    assert.equal(sent.queueEmpty, 1);
    engine.dispose();
  }

  // 3. stopPlayback() + immediate re-enqueue: old run settles without clobbering new run or emitting stale queueEmpty
  {
    sent.chunkDone.length = 0; sent.queueEmpty = 0; contexts.length = 0;
    ctxBehavior = { state: 'running', resumeNever: false, stallClock: false, advanceClockTo: 0.2, autoEndMs: null, decodeGate: null, duration: 0.2 };
    const engine = new LassoVoiceAudioEngine(undefined, { clockStallMs: 300, chunkTimeoutBaseMs: 500, chunkTimeoutPaddingMs: 100 });
    t.after(() => engine.dispose());
    engine.enqueueChunk({ chunkId: 'old', audioBase64: dummyB64, mimeType: 'audio/wav', subtitle: 'old' });
    await new Promise(r => setTimeout(r, 15));
    engine.stopPlayback();
    ctxBehavior.autoEndMs = 30;
    engine.enqueueChunk({ chunkId: 'new', audioBase64: dummyB64, mimeType: 'audio/wav', subtitle: 'new' });
    await new Promise(r => setTimeout(r, 70));
    assert.deepEqual(sent.chunkDone, ['new']);
    assert.equal(sent.queueEmpty, 1);
    engine.dispose();
  }

  // 4. getUserMedia timeout calls stopListening(false) and stops tracks if stream resolves late
  {
    sent.recorded.length = 0;
    let resolveGum;
    let trackStopped = false;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => new Promise(resolve => { resolveGum = resolve; })
        }
      }
    });
    const engine = new LassoVoiceAudioEngine(undefined, { getUserMediaTimeoutMs: 25 });
    t.after(() => engine.dispose());
    await engine.startListening({ requestId: 'req-1', maxInitialWaitMs: 5000, trailingSilenceMs: 1000, maxTotalDurationMs: 10_000 });
    assert.deepEqual(sent.recorded, [{ id: 'req-1', wav: null }]);
    resolveGum({ getTracks: () => [{ stop: () => { trackStopped = true; } }] });
    await new Promise(r => setImmediate(r));
    assert.equal(trackStopped, true);
    engine.dispose();
  }

  // 5. Late resolution of an older getUserMedia request does not cancel the newer request's timeout
  {
    sent.recorded.length = 0;
    const resolvers = [];
    let staleTrackStopped = false;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => new Promise(resolve => { resolvers.push(resolve); })
        }
      }
    });
    const engine = new LassoVoiceAudioEngine(undefined, { getUserMediaTimeoutMs: 35 });
    t.after(() => engine.dispose());
    const p1 = engine.startListening({ requestId: 'req-old', maxInitialWaitMs: 5000, trailingSilenceMs: 1000, maxTotalDurationMs: 10_000 });
    const p2 = engine.startListening({ requestId: 'req-new', maxInitialWaitMs: 5000, trailingSilenceMs: 1000, maxTotalDurationMs: 10_000 });
    assert.equal(resolvers.length, 2);
    // Resolve the superseded first request while req-new is still waiting
    resolvers[0]({ getTracks: () => [{ stop: () => { staleTrackStopped = true; } }] });
    await p1;
    await p2;
    assert.equal(staleTrackStopped, true);
    assert.deepEqual(sent.recorded, [{ id: 'req-old', wav: null }, { id: 'req-new', wav: null }]);
    engine.dispose();
  }
});

test('VoiceAssistant main-process timeouts, capsule loss cleanup, and next-day offday-wakeup recovery', async t => {
  // 1. waitForPlaybackDrain timeout unblocks triggerScheduleNow and allows next-day offday-wakeup
  {
    const { assistant, rule, logs } = scheduleHarness(t);
    assistant.deps.playbackDrainTimeoutMs = 35;
    const sent = [];
    const win = { isDestroyed: () => false, destroy() {}, webContents: { send: (ch, ...args) => sent.push({ ch, args }) } };
    assistant.capsuleWindow = win;
    assistant.ensureCapsuleWindow = () => win;
    // Use real enqueueAudio (not scheduleHarness mock) so isPlayingAudio & pendingPlaybackDurationMs are set without capsule reply
    delete assistant.enqueueAudio;
    assistant.updateShell = () => {};

    const cfg = assistant.storage.getConfig();
    const bedtimeIdx = cfg.schedules.findIndex(s => s.id === 'bedtime-reminder');
    cfg.schedules[bedtimeIdx] = {
      ...rule,
      id: 'bedtime-reminder',
      name: '睡前提醒',
      enabled: true,
      calendarMode: 'weekdays',
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
      hour: 23,
      minute: 30,
      prewarmMinutes: 5,
      listenAfterSpeak: false,
      sound: undefined
    };
    cfg.schedules.push({
      ...rule,
      id: 'offday-wakeup',
      name: '节假日叫醒',
      enabled: true,
      calendarMode: 'cn_offday',
      daysOfWeek: [0, 6],
      hour: 9,
      minute: 30,
      prewarmMinutes: 5,
      listenAfterSpeak: false,
      sound: undefined
    });
    assistant.storage.saveConfig(cfg);
    assistant.holidayCalendar = { years: [2027], overrides: { '2027-01-01': true, '2027-01-02': true } };

    // Simulate 2027-01-01 23:30 bedtime reminder where capsule never replies queue-empty
    await assistant.tickSchedule(new Date(2027, 0, 1, 23, 30));
    assert.equal(assistant.scheduleTickActive, false);
    assert.equal(assistant.isPlayingAudio, false);
    assert.equal(assistant.pendingPlaybackDurationMs, 0);
    assert.ok(logs.some(l => l.includes('Voice playback drain timeout')));
    assert.ok(sent.some(m => m.ch === 'voice:stop-playback'));

    // Next morning 2027-01-02 09:30 offday-wakeup must not be blocked and triggers normally
    await assistant.tickSchedule(new Date(2027, 0, 2, 9, 30));
    assert.equal(assistant.storage.hasTriggered('offday-wakeup', '2027-01-02'), true);
    assert.equal(assistant.scheduleTickActive, false);
    assistant.dispose();
  }

  // 2. requestRecording timeout clears pendingListen, sends voice:stop-listen(false), and returns null
  {
    const { assistant } = harness({ recordingTimeoutMs: 30 });
    const sent = [];
    assistant.ensureCapsuleWindow = () => ({ isDestroyed: () => false, webContents: { send: (ch, ...args) => sent.push({ ch, args }) } });
    const wav = await assistant.requestRecording(5000, new AbortController().signal);
    assert.equal(wav, null);
    assert.equal(assistant.pendingListen, null);
    assert.ok(sent.some(m => m.ch === 'voice:stop-listen' && m.args[0] === false));
    assistant.dispose();
  }

  // 3. stopSound timeout & playSound endAt fallback timer clean up sound and release hardware
  {
    const { assistant } = harness({ stopSoundTimeoutMs: 30, soundEndGraceMs: 25 });
    const storage = assistant.storage;
    writeFileSync(join(storage.soundsDir, 'rain.wav'), '');
    writeFileSync(join(storage.soundsDir, 'catalog.json'), JSON.stringify({
      version: 1,
      sounds: [{ id: 'rain', title: 'Rain', file: 'rain.wav', scene: 'night', source: 'https://example.org', license: 'CC0' }]
    }));
    assistant.ensureCapsuleWindow = () => ({ isDestroyed: () => false, webContents: { send() {} } });

    // stopSound timeout when renderer never replies voice:sound-ended
    const p1 = assistant.playSound('r1', 'night', { id: 'rain', volume: 40 }, { fadeInMs: 0 });
    await assistant.stopSound(10);
    assert.equal(await p1, true);
    assert.equal(assistant.sound, null);

    // playSound endAt fallback timer settles sound when endAt passes
    const p2 = assistant.playSound('r1', 'night', { id: 'rain', volume: 40 }, { fadeInMs: 0, endAt: Date.now() + 10 });
    assert.equal(await p2, true);
    assert.equal(assistant.sound, null);
    assistant.dispose();
  }

  // 4. ensureCapsuleWindow render-process-gone and closed clean up sound, playback resolvers, and pendingListen
  {
    const prevBW = electronMock.BrowserWindow;
    const prevScreen = electronMock.screen;
    t.after(() => {
      electronMock.BrowserWindow = prevBW;
      electronMock.screen = prevScreen;
    });
    electronMock.screen = {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } })
    };
    const createdWindows = [];
    electronMock.BrowserWindow = class MockWindow extends EventEmitter {
      constructor() {
        super();
        this.destroyed = false;
        this.sent = [];
        const wc = new EventEmitter();
        wc.send = (ch, ...args) => this.sent.push({ ch, args });
        wc.setWindowOpenHandler = () => {};
        this.webContents = wc;
        createdWindows.push(this);
      }
      setVisibleOnAllWorkspaces() {}
      setAlwaysOnTop() {}
      getSize() { return [420, 176]; }
      setPosition() {}
      isDestroyed() { return this.destroyed; }
      isVisible() { return false; }
      loadFile() { return Promise.resolve(); }
      destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.emit('closed');
      }
    };

    for (const eventName of ['render-process-gone', 'closed']) {
      createdWindows.length = 0;
      const { assistant } = harness({ playbackDrainTimeoutMs: 5000, recordingTimeoutMs: 5000 });
      delete assistant.ensureCapsuleWindow;
      writeFileSync(join(assistant.storage.soundsDir, 'rain.wav'), '');
      writeFileSync(join(assistant.storage.soundsDir, 'catalog.json'), JSON.stringify({
        version: 1,
        sounds: [
          { id: 'rain', title: 'Rain', file: 'rain.wav', scene: 'night', source: 'https://example.org', license: 'CC0' },
          { id: 'garden', title: 'Garden', file: 'rain.wav', scene: 'bedtime', source: 'https://example.org', license: 'CC0' }
        ]
      }));

      const soundDone = assistant.playSound('r1', 'night', { id: 'rain', volume: 40 }, { fadeInMs: 0 });
      const win = assistant.capsuleWindow;
      assistant.enqueueAudio({ buffer: Buffer.alloc(16000), mimeType: 'audio/wav', extension: 'wav' }, 'sub');
      const drainDone = assistant.waitForPlaybackDrain(new AbortController().signal);
      const recDone = assistant.requestRecording(5000, new AbortController().signal);

      if (eventName === 'render-process-gone') win.webContents.emit('render-process-gone');
      else win.emit('closed');

      assert.equal(await soundDone, false);
      await drainDone;
      assert.equal(await recDone, null);
      assert.equal(assistant.isPlayingAudio, false);
      assert.equal(assistant.pendingPlaybackDurationMs, 0);
      assert.equal(assistant.pendingListen, null);
      assert.equal(assistant.capsuleWindow, null);
      if (eventName === 'render-process-gone') assert.equal(win.isDestroyed(), true);

      // Subsequent bedtime/night sound playback must create a fresh capsule window and send voice:sound to it
      const nextSound = assistant.playSound('bedtime-reminder', 'bedtime', { id: 'garden', volume: 32 }, { fadeInMs: 0 });
      const freshWin = assistant.capsuleWindow;
      assert.equal(createdWindows.length, 2);
      assert.notEqual(freshWin, win);
      const markMounted = assistant.capsuleShellMounted;
      assistant.capsuleShellMounted = null;
      markMounted?.();
      await assistant.capsuleReady;
      await new Promise(r => setImmediate(r));
      assert.ok(freshWin.sent.some(m => m.ch === 'voice:sound' && m.args[0]?.kind === 'play' && m.args[0]?.volume === 32));
      assert.equal(win.sent.some(m => m.ch === 'voice:sound' && m.args[0]?.volume === 32), false);
      assistant.endSound(assistant.sound.token);
      assert.equal(await nextSound, true);
      assistant.dispose();
    }
  }
});
