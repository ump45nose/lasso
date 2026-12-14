import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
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
function loadVoiceModule(path) {
  const result = esbuild.buildSync({ entryPoints: [path], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['electron'] });
  const module = { exports: {} };
  new Function('exports', 'require', 'module', result.outputFiles[0].text)(module.exports, name => name === 'electron' ? electronMock : require(name), module);
  return module.exports;
}
const { VoiceSourcesClient, summarizeVoiceReview } = loadVoiceModule('src/main/voice/clients.ts');
const { VoiceStorage } = loadVoiceModule('src/main/voice/storage.ts');
const { VoiceAssistant } = loadVoiceModule('src/main/voice/coordinator.ts');
const secretBox = { encrypt: text => Buffer.from(text), decrypt: data => data.toString() };
const fullReview = { reviewId: 'daily:2026-12-14', kind: 'daily', date: '2026-12-14', content: '合成复盘正文：完成示例计划，明天继续。', stageSummary: '合成阶段目标' };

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
  assert.equal(restarted.getHistory().length, 30); assert.equal(restarted.getHistory()[0].id, 'synthetic-2'); assert.equal(restarted.getHistory().at(-1).turns[0].text, '合成对话');
  const latest = restarted.getHistory().at(-1); latest.savedBullets = ['更新的合成要点']; restarted.saveSession(latest);
  assert.equal(restarted.getHistory().length, 30); assert.equal(JSON.parse(readFileSync(restarted.historyPath, 'utf8')).at(-1).savedBullets[0], '更新的合成要点');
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
