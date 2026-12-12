import { session } from 'electron';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  deduplicateVoiceHeadlines,
  extractVoiceRssTitles,
  parseVoiceBrainReply,
  stripAcousticEmoji,
  stripSpeechArtifacts,
  type VoiceBrainReply,
  type VoiceConfig,
  type VoiceExternalSnapshot,
  type VoiceMemory,
  type VoiceNewsSnapshot,
  type VoicePreset
} from '../../shared/voice';
import { writeFileAtomic } from '../files';
import { isIsolatedShotsEnv } from './storage';

const execFileAsync = promisify(execFile);
const VOICE_NET_PARTITION = 'persist:lasso-voice-net';
let configuredProxy = '';

async function fetchWithOptionalProxy(url: string, init: RequestInit, proxyUrl?: string): Promise<Response> {
  const trimmed = (proxyUrl || '').trim();
  if (trimmed) {
    if (trimmed !== configuredProxy) {
      configuredProxy = trimmed;
      await session.fromPartition(VOICE_NET_PARTITION).setProxy({ proxyRules: trimmed, proxyBypassRules: '<local>' });
    }
    return session.fromPartition(VOICE_NET_PARTITION).fetch(url, init);
  }
  return fetch(url, init);
}

export function formatChineseDateTime(date: Date): string {
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${weekdays[date.getDay()]} ${hh}:${mm}`;
}

export interface VoicePromptContext {
  config: VoiceConfig;
  personaMarkdown: string;
  memory: VoiceMemory;
  external: VoiceExternalSnapshot | null;
  news: VoiceNewsSnapshot | null;
  now?: Date;
}

export function buildApiSystemPrompt(ctx: VoicePromptContext): string {
  const now = ctx.now ?? new Date();
  const factsBlock = ctx.memory.facts.length ? ctx.memory.facts.map(f => `- ${f}`).join('\n') : '（暂无额外记忆）';
  const sections: string[] = [
    `你正在与 ${ctx.config.userName} 进行桌面语音对话，你的名字是 ${ctx.config.personaName}。当前时间：${formatChineseDateTime(now)}。`,
    `【人设与说话风格】\n${ctx.personaMarkdown}`,
    `【语音输出要求】\n1. 回复会直接用语音朗读出来：使用自然现代口语，严禁 Markdown 符号、编号列表或括号舞台动作。\n2. 日常语音聊天尽量控制在 1～3 句简洁口语；定时播报按场景提示字数展开。`
  ];
  if (ctx.external?.stageSummary?.trim()) sections.push(`【当前阶段目标】\n${ctx.external.stageSummary}`);
  if (ctx.external?.latestSummary?.trim()) sections.push(`【近期复盘与待办摘要】\n${ctx.external.latestSummary}`);
  if (ctx.news?.headlines?.length) {
    sections.push(`【今日实时要闻候选】\n${ctx.news.headlines.map((h, i) => `${i + 1}. ${h}`).join('\n')}`);
  }
  sections.push(`【长期记忆】\n${factsBlock}`);
  sections.push(`【输出格式（严格只输出合法 JSON 对象）】
{
  "spoken_text": "直接用于语音朗读的自然中文口语",
  "display_text": "胶囊字幕展示的纯中文文本",
  "intent": "continue 或 end 或 snooze",
  "snooze_minutes": 10,
  "remember": ["值得长期记住的新安排或事实，否则 []"]
}`);
  return sections.join('\n\n');
}

export async function callVoiceApiBrain(
  userMessage: string,
  ctx: VoicePromptContext,
  apiKey: string,
  opts: { isSystemTrigger: boolean; imagePath?: string; signal?: AbortSignal }
): Promise<VoiceBrainReply> {
  opts.signal?.throwIfAborted();
  const api = ctx.config.brains.api;
  if (!api.baseUrl.trim()) throw new Error('尚未配置模型接口地址。');
  if (!apiKey.trim()) throw new Error('缺少模型接口密钥，请在设置 → 语音助手中填写。');

  const messages: Array<{ role: string; content: unknown }> = [{ role: 'system', content: buildApiSystemPrompt(ctx) }];
  for (const turn of ctx.memory.recentTurns.slice(-8)) {
    messages.push({ role: turn.role, content: turn.text });
  }
  const promptText = opts.isSystemTrigger ? `[系统场景触发] ${userMessage}` : userMessage;
  if (opts.imagePath && existsSync(opts.imagePath)) {
    const b64 = readFileSync(opts.imagePath).toString('base64');
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: promptText },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } }
      ]
    });
  } else {
    messages.push({ role: 'user', content: promptText });
  }

  const models = [api.model, api.fallbackModel].filter((m, i, arr) => m.trim() && arr.indexOf(m) === i);
  const endpoint = `${api.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let lastErr: unknown;

  for (const model of models) {
    opts.signal?.throwIfAborted();
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), 45_000);
    const sig = opts.signal ? AbortSignal.any([opts.signal, timeoutCtrl.signal]) : timeoutCtrl.signal;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey.trim()}` },
        body: JSON.stringify({ model, messages, response_format: { type: 'json_object' } }),
        signal: sig
      });
      if (!res.ok) throw new Error(`模型接口请求失败 (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 140)}`);
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      opts.signal?.throwIfAborted();
      const content = data.choices?.[0]?.message?.content;
      if (!content) throw new Error('模型接口返回内容为空');
      return parseVoiceBrainReply(content, ctx.config.pronunciationRules);
    } catch (err) {
      opts.signal?.throwIfAborted();
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('模型接口调用失败');
}

export async function transcribeVoiceWav(
  wavBuffer: Buffer,
  asrConfig: VoiceConfig['asr'],
  apiKey: string,
  signal?: AbortSignal
): Promise<{ cleanText: string; rawText: string }> {
  signal?.throwIfAborted();
  if (!apiKey.trim()) throw new Error('缺少语音听写密钥，请在设置 → 语音助手中填写。');
  if (wavBuffer.byteLength < 1024) throw new Error('未采集到有效语音。');
  const form = new FormData();
  form.append('model', asrConfig.model || 'FunAudioLLM/SenseVoiceSmall');
  form.append('file', new Blob([Uint8Array.from(wavBuffer)], { type: 'audio/wav' }), 'speech.wav');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 18_000);
  try {
    const res = await fetch(`${asrConfig.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey.trim()}` },
      body: form,
      signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
    });
    if (!res.ok) throw new Error(`语音听写失败 (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 140)}`);
    const data = (await res.json()) as { text?: string };
    signal?.throwIfAborted();
    const rawText = (data.text || '').trim();
    const cleanText = stripAcousticEmoji(rawText);
    if (!cleanText) throw new Error('没有听清你说的内容。');
    return { cleanText, rawText };
  } finally {
    clearTimeout(timer);
  }
}

export interface SynthesizedVoiceAudio {
  buffer: Buffer;
  mimeType: string;
  extension: 'wav' | 'mp3';
}

function wrapPCM24kMonoWAV(pcm: Buffer, sampleRate = 24000): Buffer {
  const header = Buffer.alloc(44);
  const totalDataLen = pcm.byteLength;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + totalDataLen, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(totalDataLen, 40);
  return Buffer.concat([header, pcm]);
}

export async function synthesizeVoiceAudio(
  spokenText: string,
  ttsConfig: VoiceConfig['tts'],
  secrets: { geminiApiKey: string; fishApiKey: string; openaiTtsApiKey: string; colabStudioApiKey: string },
  opts: { presetId?: string; proxyUrl?: string; legacySupportDir: string }
): Promise<SynthesizedVoiceAudio> {
  const cleanText = stripSpeechArtifacts(spokenText);
  if (!cleanText) throw new Error('待合成文本为空');
  const preset: VoicePreset | undefined =
    ttsConfig.presets.find(p => p.id === (opts.presetId || ttsConfig.activePresetId)) || ttsConfig.presets[0];
  if (!preset) throw new Error('未找到可用声线预设');

  if (preset.provider === 'gemini_native') {
    if (!secrets.geminiApiKey.trim()) throw new Error('缺少 Gemini 语音密钥，请在设置 → 语音助手中填写。');
    const model = preset.model.trim() || 'gemini-3.8-flash-tts';
    const voiceName = preset.voiceId.trim() || 'Leda';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(secrets.geminiApiKey.trim())}`;
    const prompt = ttsConfig.styleInstruction.trim() ? `[${ttsConfig.styleInstruction.trim()}] ${cleanText}` : cleanText;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 75_000);
    try {
      const res = await fetchWithOptionalProxy(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } }
            }
          }),
          signal: ctrl.signal
        },
        opts.proxyUrl
      );
      if (!res.ok) throw new Error(`Gemini 发声失败 (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 140)}`);
      const root = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }>;
      };
      for (const part of root.candidates?.[0]?.content?.parts ?? []) {
        if (!part.inlineData?.data) continue;
        const raw = Buffer.from(part.inlineData.data, 'base64');
        if (raw.byteLength < 512) continue;
        const wav = raw.subarray(0, 4).toString('ascii') === 'RIFF' ? raw : wrapPCM24kMonoWAV(raw);
        return { buffer: wav, mimeType: 'audio/wav', extension: 'wav' };
      }
      throw new Error('Gemini 语音接口未返回音频');
    } finally {
      clearTimeout(timer);
    }
  }

  if (preset.provider === 'fish') {
    if (!secrets.fishApiKey.trim()) throw new Error('缺少 Fish Audio 密钥。');
    const res = await fetch(`${ttsConfig.fishBaseUrl.replace(/\/+$/, '')}/v1/tts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secrets.fishApiKey.trim()}`,
        'Content-Type': 'application/json',
        model: preset.model || 's2.1-pro-free'
      },
      body: JSON.stringify({ text: spokenText.trim(), reference_id: preset.voiceId, format: 'mp3', mp3_bitrate: 192, normalize: true })
    });
    if (!res.ok) throw new Error(`Fish Audio 合成失败 (HTTP ${res.status})`);
    return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: 'audio/mpeg', extension: 'mp3' };
  }

  if (preset.provider === 'local_mlx') {
    const pyPath = join(opts.legacySupportDir, 'engines', 'mlx-indextts2', '.venv', 'bin', 'python');
    const scriptPath = join(opts.legacySupportDir, 'engines', 'run_local_mlx.py');
    if (!existsSync(pyPath) || !existsSync(scriptPath)) {
      throw new Error('未检测到本机离线 MLX 语音引擎。');
    }
    const spkPath = preset.voiceId.startsWith('/') ? preset.voiceId : join(opts.legacySupportDir, 'voices', preset.voiceId);
    const outPath = join(tmpdir(), `lasso-voice-mlx-${randomUUID()}.mp3`);
    try {
      await execFileAsync(pyPath, [scriptPath, '--text', cleanText, '--speaker', spkPath, '--output', outPath], { timeout: 120_000 });
      return { buffer: readFileSync(outPath), mimeType: 'audio/mpeg', extension: 'mp3' };
    } finally {
      try { if (existsSync(outPath)) unlinkSync(outPath); } catch {}
    }
  }

  const baseUrl = preset.provider === 'colab_studio' ? ttsConfig.colabStudioBaseUrl : ttsConfig.openaiBaseUrl;
  const key = preset.provider === 'colab_studio' ? secrets.colabStudioApiKey : secrets.openaiTtsApiKey;
  if (!baseUrl.trim()) throw new Error('尚未配置语音接口地址。');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key.trim()) headers.Authorization = `Bearer ${key.trim()}`;
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/audio/speech`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: preset.model || 'gpt-4o-mini-tts', voice: preset.voiceId || 'nova', input: cleanText, response_format: 'mp3' })
  });
  if (!res.ok) throw new Error(`语音接口合成失败 (HTTP ${res.status})`);
  return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: 'audio/mpeg', extension: 'mp3' };
}

export class VoiceSourcesClient {
  private readonly newsCachePath: string;
  private readonly extCachePath: string;

  constructor(cacheDir: string) {
    this.newsCachePath = join(cacheDir, 'news-snapshot.json');
    this.extCachePath = join(cacheDir, 'external-snapshot.json');
  }

  getCachedNews(): VoiceNewsSnapshot | null {
    if (!existsSync(this.newsCachePath)) return null;
    try { return JSON.parse(readFileSync(this.newsCachePath, 'utf8')) as VoiceNewsSnapshot; } catch { return null; }
  }

  getCachedExternal(): VoiceExternalSnapshot | null {
    if (!existsSync(this.extCachePath)) return null;
    try { return JSON.parse(readFileSync(this.extCachePath, 'utf8')) as VoiceExternalSnapshot; } catch { return null; }
  }

  async refreshNews(cfg: VoiceConfig['sources'], proxyUrl: string): Promise<VoiceNewsSnapshot> {
    if (isIsolatedShotsEnv() || !cfg.newsEnabled) {
      return this.getCachedNews() ?? { fetchedAt: new Date().toISOString(), headlines: [] };
    }
    const feeds = cfg.newsFeeds.filter(Boolean).length
      ? cfg.newsFeeds.filter(Boolean)
      : [
          'https://news.google.com/rss?hl=zh-CN&gl=CN&ceid=CN:zh-Hans',
          'https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=zh-CN&gl=CN&ceid=CN:zh-Hans'
        ];
    const results = await Promise.all(feeds.map(url => this.fetchRss(url, 4, proxyUrl)));
    let merged = deduplicateVoiceHeadlines(results.flat());
    if (merged.length < 3) {
      merged = deduplicateVoiceHeadlines([...merged, ...(await this.fetchRss('https://www.ithome.com/rss/', 5))]);
    }
    if (!merged.length) {
      const cached = this.getCachedNews();
      if (cached && Date.now() - Date.parse(cached.fetchedAt) < 18 * 3600 * 1000) return cached;
    }
    const snap: VoiceNewsSnapshot = { fetchedAt: new Date().toISOString(), headlines: merged.slice(0, 8) };
    if (snap.headlines.length) writeFileAtomic(this.newsCachePath, JSON.stringify(snap, null, 2) + '\n');
    return snap;
  }

  private async fetchRss(url: string, limit: number, proxyUrl?: string): Promise<string[]> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
      const res = await fetchWithOptionalProxy(url, { headers: { 'User-Agent': 'Mozilla/5.0 LassoVoice/1.0' }, signal: ctrl.signal }, proxyUrl);
      if (!res.ok) return [];
      return extractVoiceRssTitles(await res.text(), limit);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async refreshExternal(cfg: VoiceConfig['sources']['external'], token: string): Promise<VoiceExternalSnapshot> {
    if (isIsolatedShotsEnv() || !cfg.enabled || !cfg.baseUrl.trim()) {
      return this.getCachedExternal() ?? { fetchedAt: new Date().toISOString(), stageSummary: '', latestSummary: '' };
    }
    const base = cfg.baseUrl.replace(/\/+$/, '');
    if (cfg.kind === 'generic_json') {
      const data = await this.fetchJson(base, token);
      const snap: VoiceExternalSnapshot = {
        fetchedAt: new Date().toISOString(),
        stageSummary: typeof data?.stage_summary === 'string' ? data.stage_summary : '',
        latestSummary: typeof data?.latest_summary === 'string' ? data.latest_summary : ''
      };
      writeFileAtomic(this.extCachePath, JSON.stringify(snap, null, 2) + '\n');
      return snap;
    }
    const [stageSummary, latestSummary] = await Promise.all([
      this.fetchReviewStage(base, token),
      this.fetchLatestReviews(base, token)
    ]);
    const prev = this.getCachedExternal();
    const snap: VoiceExternalSnapshot = {
      fetchedAt: new Date().toISOString(),
      stageSummary: stageSummary || prev?.stageSummary || '',
      latestSummary: latestSummary || prev?.latestSummary || ''
    };
    if (snap.stageSummary || snap.latestSummary) writeFileAtomic(this.extCachePath, JSON.stringify(snap, null, 2) + '\n');
    return snap;
  }

  async fetchPrewrittenGreeting(
    cfg: VoiceConfig['sources']['external'],
    token: string,
    dayKey: string,
    slot: string
  ): Promise<string | null> {
    if (isIsolatedShotsEnv() || !cfg.enabled || !cfg.usePrewrittenGreetings || !cfg.baseUrl.trim() || !slot.trim()) return null;
    const base = cfg.baseUrl.replace(/\/+$/, '');
    if (cfg.kind === 'generic_json') {
      const data = await this.fetchJson(base, token);
      const raw = typeof (data?.greetings as Record<string, unknown> | undefined)?.[slot] === 'string'
        ? ((data!.greetings as Record<string, string>)[slot])
        : '';
      return stripSpeechArtifacts(raw) || null;
    }
    const json = await this.fetchJson(`${base}/v2/voice-greetings?date=${encodeURIComponent(dayKey)}&slot=${encodeURIComponent(slot)}`, token);
    const items = json?.items as Record<string, Record<string, unknown>> | undefined;
    const raw = typeof items?.[slot]?.spoken_text === 'string' ? (items[slot].spoken_text as string) : '';
    return stripSpeechArtifacts(raw) || null;
  }

  private async fetchJson(url: string, token: string): Promise<Record<string, unknown> | null> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
      const headers: Record<string, string> = {};
      if (token.trim()) headers.Authorization = `Bearer ${token.trim()}`;
      const res = await fetch(url, { headers, signal: ctrl.signal });
      if (!res.ok) return null;
      const obj = await res.json();
      return obj && typeof obj === 'object' ? (obj as Record<string, unknown>) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchReviewStage(base: string, token: string): Promise<string> {
    const json = await this.fetchJson(`${base}/v2/stage`, token);
    if (!json) return '';
    const lines: string[] = [];
    for (const m of (Array.isArray(json.mainlines) ? (json.mainlines as Array<Record<string, unknown>>) : []).slice(0, 2)) {
      const p = (m.payload && typeof m.payload === 'object' ? m.payload : m) as Record<string, unknown>;
      const dir = String(m.direction || p.direction || '');
      if (dir) lines.push(`主线方向：${dir}`);
      const md = String(p.markdown || m.markdown || '');
      if (md) lines.push(md.slice(0, 1600));
    }
    for (const g of (Array.isArray(json.goals) ? (json.goals as Array<Record<string, unknown>>) : []).slice(0, 6)) {
      if (g.status === 'archived') continue;
      const p = (g.payload && typeof g.payload === 'object' ? g.payload : g) as Record<string, unknown>;
      const goal = String(p.goal || g.goal || '');
      const deadline = String(p.deadline || '');
      if (goal) lines.push(`[${String(g.domain || '')}] ${goal}${deadline ? `（截止 ${deadline}）` : ''}`);
    }
    return lines.join('\n');
  }

  private async fetchLatestReviews(base: string, token: string): Promise<string> {
    const list = await this.fetchJson(`${base}/v2/reviews?limit=2`, token);
    const items = Array.isArray(list?.items) ? (list.items as Array<Record<string, unknown>>) : [];
    const chunks: string[] = [];
    for (let i = 0; i < Math.min(2, items.length); i++) {
      const item = items[i];
      const cap = i === 0 ? 3200 : 1000;
      let content = String(item.final_content || item.content || item.markdown || '');
      if (!content) {
        const id = String(item.id || item.review_id || '');
        if (id) {
          const detail = await this.fetchJson(`${base}/v2/review?id=${encodeURIComponent(id)}`, token);
          const rev = (detail?.review && typeof detail.review === 'object' ? detail.review : detail) as Record<string, unknown> | null;
          content = String(rev?.final_content || rev?.content || rev?.markdown || '');
        }
      }
      if (content) chunks.push(content.slice(0, cap));
    }
    return chunks.join('\n\n---\n\n');
  }
}
