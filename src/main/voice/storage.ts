import { app } from 'electron';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_VOICE_PERSONA,
  defaultVoiceConfig,
  normalizeVoiceConfig,
  type VoiceConfig,
  type VoiceSoundCatalog,
  isSceneSoundLoudness,
  type VoiceSoundEntry,
  type VoiceSoundScene,
  type VoiceMemory,
  type VoiceSecretKey,
  type VoiceSessionRecord,
  type VoiceSecretStatus
} from '../../shared/voice';
import { writeFileAtomic } from '../files';
import type { SecretBox } from '../local-secrets';

const ENV_FALLBACKS: Record<VoiceSecretKey, string[]> = {
  geminiApiKey: ['GEMINI_API_KEY'],
  llmApiKey: ['VOICEPET_LLM_API_KEY', 'OPENAI_API_KEY'],
  asrApiKey: ['VOICEPET_ASR_API_KEY', 'SILICONFLOW_API_KEY', 'OPENAI_API_KEY'],
  fishApiKey: ['FISH_API_KEY'],
  openaiTtsApiKey: ['VOICEPET_OPENAI_TTS_API_KEY', 'OPENAI_API_KEY'],
  colabStudioApiKey: ['COLAB_STUDIO_API_KEY'],
  externalSourceToken: ['VOICEPET_REVIEW_TOKEN', 'VOICEPET_EXTERNAL_TOKEN']
};

export function isIsolatedShotsEnv(): boolean {
  return Boolean((globalThis as { uiShotsNode?: unknown }).uiShotsNode);
}

export class VoiceStorage {
  readonly rootDir: string;
  readonly soundsDir: string;
  readonly cacheDir: string;
  readonly legacySupportDir: string;
  readonly configPath: string;
  readonly personaPath: string;
  readonly memoryPath: string;
  readonly secretsPath: string;
  readonly historyPath: string;
  readonly logPath: string;

  private config: VoiceConfig;
  private memory: VoiceMemory;
  private storedSecrets: Partial<Record<VoiceSecretKey, string>> = {};
  private recentLogs: string[] = [];

  constructor(private readonly secretBox: SecretBox, baseDir?: string) {
    this.rootDir = baseDir || join(app.getPath('userData'), 'voice');
    this.soundsDir = join(this.rootDir, 'sounds');
    this.cacheDir = join(this.rootDir, 'cache');
    this.legacySupportDir = join(homedir(), 'Library', 'Application Support', 'VoicePet');
    this.configPath = join(this.rootDir, 'config.json');
    this.personaPath = join(this.rootDir, 'persona.md');
    this.memoryPath = join(this.rootDir, 'memory.json');
    this.historyPath = join(this.rootDir, 'history.json');
    this.secretsPath = join(this.rootDir, 'secrets.enc');
    this.logPath = join(this.rootDir, 'events.log');

    mkdirSync(this.rootDir, { recursive: true });
    mkdirSync(this.cacheDir, { recursive: true });
    try { mkdirSync(this.soundsDir, { recursive: true }); }
    catch (error) { this.log(`声音目录创建失败 ${error}`); }

    this.maybeImportLegacyVoicePet();
    this.config = this.loadConfig();
    this.memory = this.loadMemory();
    this.storedSecrets = this.loadSecrets();
  }

  private soundPath(file: string): string {
    if (isAbsolute(file) || file.split(sep).includes('..')) throw new Error('声音路径越界');
    const root = realpathSync(this.soundsDir);
    const path = realpathSync(join(root, file));
    const local = relative(root, path);
    if (!local || local.startsWith('..' + sep) || isAbsolute(local) || !statSync(path).isFile()) {
      throw new Error('声音文件必须位于 sounds 目录内');
    }
    return path;
  }

  getSoundCatalog(): VoiceSoundCatalog {
    try {
      const data = JSON.parse(readFileSync(this.soundPath('catalog.json'), 'utf8'));
      if (data?.version !== 1 || !Array.isArray(data.sounds)) throw new Error('清单格式错误');
      const ids = new Set<string>();
      for (const entry of data.sounds as VoiceSoundEntry[]) {
        if (!entry || ![entry.id, entry.title, entry.file, entry.source, entry.license].every(v => typeof v === 'string' && v.trim()) ||
            (entry.loudnessLufs !== undefined && !isSceneSoundLoudness(entry.loudnessLufs)) ||
            ids.has(entry.id) || !['bedtime', 'night', 'wake'].includes(entry.scene) ||
            !/^https?:\/\//i.test(entry.source) || !/\.(mp3|m4a|wav|ogg)$/i.test(entry.file)) {
          throw new Error('清单条目无效或声音编号重复');
        }
        ids.add(entry.id);
      }
      return { sounds: data.sounds, error: null };
    } catch (error) {
      this.log(`声音清单读取失败 ${error}`);
      return { sounds: [], error: '无法读取 voice/sounds/catalog.json，请检查清单是否存在且格式正确。' };
    }
  }

  soundUrl(scene: VoiceSoundScene, id: string): string {
    return this.soundAsset(scene, id).url;
  }

  soundAsset(scene: VoiceSoundScene, id: string): { url: string; loudnessLufs?: number } {
    const catalog = this.getSoundCatalog();
    const entry = catalog.sounds.find(item => item.id === id && item.scene === scene);
    if (!entry) throw new Error(catalog.error || '声音已不在对应的场景清单中');
    return { url: pathToFileURL(this.soundPath(entry.file)).href, loudnessLufs: entry.loudnessLufs };
  }

  private maybeImportLegacyVoicePet(): void {
    if (isIsolatedShotsEnv() || existsSync(this.configPath)) return;
    const legacyConfig = join(this.legacySupportDir, 'config.json');
    const legacyV1 = join(this.legacySupportDir, 'config.v1.backup.json');
    const srcConfig = existsSync(legacyConfig) ? legacyConfig : existsSync(legacyV1) ? legacyV1 : null;
    if (!srcConfig) return;

    try {
      const parsed = JSON.parse(readFileSync(srcConfig, 'utf8'));
      const normalized = normalizeVoiceConfig(parsed);
      writeFileAtomic(this.configPath, JSON.stringify(normalized, null, 2) + '\n');

      const legacyPersona = join(this.legacySupportDir, 'persona.md');
      if (existsSync(legacyPersona) && !existsSync(this.personaPath)) {
        copyFileSync(legacyPersona, this.personaPath);
      }
      const legacyMemory = join(this.legacySupportDir, 'memory.json');
      if (existsSync(legacyMemory) && !existsSync(this.memoryPath)) {
        copyFileSync(legacyMemory, this.memoryPath);
      }
      this.log('Imported existing VoicePet configuration, persona, and memory into Lasso');
    } catch {
      // Non-fatal; default config will be initialized.
    }
  }

  private loadConfig(): VoiceConfig {
    if (!existsSync(this.configPath)) {
      const defaults = defaultVoiceConfig();
      writeFileAtomic(this.configPath, JSON.stringify(defaults, null, 2) + '\n');
      return defaults;
    }
    try {
      return normalizeVoiceConfig(JSON.parse(readFileSync(this.configPath, 'utf8')));
    } catch {
      return defaultVoiceConfig();
    }
  }

  private loadMemory(): VoiceMemory {
    const empty: VoiceMemory = { facts: [], recentTurns: [], prewarmedKeys: {}, triggeredKeys: {}, completedReviewKeys: {} };
    if (!existsSync(this.memoryPath)) return empty;
    try {
      const raw = JSON.parse(readFileSync(this.memoryPath, 'utf8')) as Record<string, unknown>;
      const prewarmedKeys: Record<string, string> =
        raw.prewarmedKeys && typeof raw.prewarmedKeys === 'object'
          ? { ...(raw.prewarmedKeys as Record<string, string>) }
          : {};
      const triggeredKeys: Record<string, string> =
        raw.triggeredKeys && typeof raw.triggeredKeys === 'object'
          ? { ...(raw.triggeredKeys as Record<string, string>) }
          : {};

      if (typeof raw.lastPrewarmDate === 'string') prewarmedKeys[`morning-wakeup:${raw.lastPrewarmDate}`] = raw.lastPrewarmDate;
      if (typeof raw.lastWakeDate === 'string') triggeredKeys[`morning-wakeup:${raw.lastWakeDate}`] = raw.lastWakeDate;
      if (typeof raw.lastBedtimePrewarmDate === 'string') prewarmedKeys[`bedtime-reminder:${raw.lastBedtimePrewarmDate}`] = raw.lastBedtimePrewarmDate;
      if (typeof raw.lastBedtimeRemindDate === 'string') triggeredKeys[`bedtime-reminder:${raw.lastBedtimeRemindDate}`] = raw.lastBedtimeRemindDate;

      const facts = Array.isArray(raw.facts) ? raw.facts.filter((x): x is string => typeof x === 'string') : [];
      const recentTurns = Array.isArray(raw.recentTurns)
        ? raw.recentTurns
            .filter((x): x is { role: 'user' | 'assistant'; text: string; timestamp?: string } => Boolean(x && typeof x === 'object' && typeof (x as { text?: unknown }).text === 'string'))
            .map(t => ({
              role: t.role === 'user' ? ('user' as const) : ('assistant' as const),
              text: t.text,
              timestamp: t.timestamp || new Date().toISOString()
            }))
        : [];
      return { facts, recentTurns, prewarmedKeys, triggeredKeys, completedReviewKeys: raw.completedReviewKeys && typeof raw.completedReviewKeys === 'object' ? { ...(raw.completedReviewKeys as Record<string, string>) } : {} };
    } catch {
      return empty;
    }
  }

  private loadSecrets(): Partial<Record<VoiceSecretKey, string>> {
    if (!existsSync(this.secretsPath)) return {};
    try {
      const plain = this.secretBox.decrypt(readFileSync(this.secretsPath));
      const parsed = JSON.parse(plain);
      return parsed && typeof parsed === 'object' ? (parsed as Partial<Record<VoiceSecretKey, string>>) : {};
    } catch {
      return {};
    }
  }

  private saveSecrets(): void {
    writeFileAtomic(this.secretsPath, this.secretBox.encrypt(JSON.stringify(this.storedSecrets)));
  }

  getConfig(): VoiceConfig {
    return structuredClone(this.config);
  }

  saveConfig(next: VoiceConfig): VoiceConfig {
    this.config = normalizeVoiceConfig(next);
    writeFileAtomic(this.configPath, JSON.stringify(this.config, null, 2) + '\n');
    return this.getConfig();
  }

  getPersonaMarkdown(): string {
    if (existsSync(this.personaPath)) {
      const text = readFileSync(this.personaPath, 'utf8').trim();
      if (text) return text;
    }
    return DEFAULT_VOICE_PERSONA;
  }

  savePersonaMarkdown(markdown: string): void {
    writeFileAtomic(this.personaPath, markdown.trimEnd() + '\n');
  }

  getSecret(key: VoiceSecretKey): string {
    const stored = this.storedSecrets[key];
    if (stored?.trim()) return stored.trim();
    for (const envName of ENV_FALLBACKS[key]) {
      const val = process.env[envName];
      if (val?.trim()) return val.trim();
    }
    return '';
  }

  setSecret(key: VoiceSecretKey, value: string): VoiceSecretStatus {
    const trimmed = value.trim();
    if (!trimmed) delete this.storedSecrets[key];
    else this.storedSecrets[key] = trimmed;
    this.saveSecrets();
    return this.getSecretStatus();
  }

  clearSecret(key: VoiceSecretKey): VoiceSecretStatus {
    delete this.storedSecrets[key];
    this.saveSecrets();
    return this.getSecretStatus();
  }

  getSecretStatus(): VoiceSecretStatus {
    const check = (key: VoiceSecretKey): 'stored' | 'env' | 'missing' => {
      if (this.storedSecrets[key]?.trim()) return 'stored';
      for (const envName of ENV_FALLBACKS[key]) {
        if (process.env[envName]?.trim()) return 'env';
      }
      return 'missing';
    };
    return {
      geminiApiKey: check('geminiApiKey'),
      llmApiKey: check('llmApiKey'),
      asrApiKey: check('asrApiKey'),
      fishApiKey: check('fishApiKey'),
      openaiTtsApiKey: check('openaiTtsApiKey'),
      colabStudioApiKey: check('colabStudioApiKey'),
      externalSourceToken: check('externalSourceToken')
    };
  }

  getMemory(): VoiceMemory {
    return structuredClone(this.memory);
  }

  reloadMemory(): VoiceMemory {
    this.memory = this.loadMemory();
    return this.getMemory();
  }

  private saveMemory(): void {
    writeFileAtomic(this.memoryPath, JSON.stringify(this.memory, null, 2) + '\n');
  }

  appendTurn(role: 'user' | 'assistant', text: string): VoiceMemory {
    const trimmed = text.trim();
    if (!trimmed) return this.getMemory();
    this.memory.recentTurns.push({ role, text: trimmed, timestamp: new Date().toISOString() });
    if (this.memory.recentTurns.length > 30) this.memory.recentTurns = this.memory.recentTurns.slice(-30);
    this.saveMemory();
    return this.getMemory();
  }

  addFacts(incoming: string[]): VoiceMemory {
    let changed = false;
    for (const raw of incoming) {
      const clean = raw.trim();
      if (clean.length < 3 || this.memory.facts.includes(clean)) continue;
      this.memory.facts.push(clean);
      changed = true;
    }
    if (this.memory.facts.length > 50) {
      this.memory.facts = this.memory.facts.slice(-50);
      changed = true;
    }
    if (changed) this.saveMemory();
    return this.getMemory();
  }

  removeFact(index: number): VoiceMemory {
    if (index >= 0 && index < this.memory.facts.length) {
      this.memory.facts.splice(index, 1);
      this.saveMemory();
    }
    return this.getMemory();
  }

  clearRecentTurns(): VoiceMemory {
    this.memory.recentTurns = [];
    this.saveMemory();
    return this.getMemory();
  }

  hasPrewarmed(scheduleId: string, dayKey: string): boolean {
    return Boolean(this.memory.prewarmedKeys[`${scheduleId}:${dayKey}`]);
  }

  markPrewarmed(scheduleId: string, dayKey: string): void {
    this.memory.prewarmedKeys[`${scheduleId}:${dayKey}`] = new Date().toISOString();
    this.pruneMap(this.memory.prewarmedKeys);
    this.saveMemory();
  }

  hasTriggered(scheduleId: string, dayKey: string): boolean {
    return Boolean(this.memory.triggeredKeys[`${scheduleId}:${dayKey}`]);
  }

  markTriggered(scheduleId: string, dayKey: string): void {
    this.memory.triggeredKeys[`${scheduleId}:${dayKey}`] = new Date().toISOString();
    this.pruneMap(this.memory.triggeredKeys);
    this.saveMemory();
  }

  hasCompletedReview(kind: 'daily' | 'weekly', date: string): boolean {
    return Boolean(this.memory.completedReviewKeys[`${kind}:${date}`]);
  }

  markCompletedReview(kind: 'daily' | 'weekly', date: string): void {
    this.memory.completedReviewKeys[`${kind}:${date}`] = new Date().toISOString();
    this.pruneMap(this.memory.completedReviewKeys);
    this.saveMemory();
  }

  getHistory(): VoiceSessionRecord[] {
    try {
      const rows: unknown = JSON.parse(readFileSync(this.historyPath, 'utf8'));
      return Array.isArray(rows) ? rows.filter(r => r && typeof r.id === 'string')
        .sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt))).slice(0, 30) : [];
    } catch { return []; }
  }

  saveSession(record: VoiceSessionRecord): void {
    const rows = [structuredClone(record), ...this.getHistory().filter(r => r.id !== record.id)]
      .sort((a, b) => b.endedAt.localeCompare(a.endedAt)).slice(0, 30);
    writeFileAtomic(this.historyPath, JSON.stringify(rows, null, 2) + '\n');
  }

  updateHistoryRecord(id: string, updater: (record: VoiceSessionRecord) => VoiceSessionRecord): VoiceSessionRecord | null {
    const rows = this.getHistory();
    const index = rows.findIndex(r => r.id === id);
    if (index < 0) return null;
    rows[index] = updater(structuredClone(rows[index]));
    writeFileAtomic(this.historyPath, JSON.stringify(rows, null, 2) + '\n');
    return structuredClone(rows[index]);
  }

  deleteHistoryRecord(id: string): VoiceSessionRecord[] {
    const rows = this.getHistory().filter(r => r.id !== id);
    writeFileAtomic(this.historyPath, JSON.stringify(rows, null, 2) + '\n');
    return rows;
  }

  private pruneMap(map: Record<string, string>): void {
    const keys = Object.keys(map);
    if (keys.length <= 60) return;
    keys.sort();
    for (const k of keys.slice(0, keys.length - 60)) delete map[k];
  }

  log(message: string): void {
    const line = `[${new Date().toISOString()}] ${message}`;
    this.recentLogs.push(line);
    if (this.recentLogs.length > 80) this.recentLogs = this.recentLogs.slice(-80);
    try {
      appendFileSync(this.logPath, line + '\n', 'utf8');
    } catch {
      // ignore
    }
  }

  getRecentLogs(): string[] {
    return [...this.recentLogs];
  }
}
