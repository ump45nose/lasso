import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TranslationSettings } from '../shared/media';
import { writeFileAtomic } from './files';
import { createLocalSecrets, type SecretBox } from './local-secrets';

type Provider = 'deepl' | 'google';
type SavedCredentials = Partial<Record<Provider, string>>;

/** Translation credentials use the same local encryption as API connections. */
export class TranslationCredentials {
  private saved: SavedCredentials;
  private readonly path: string;

  constructor(directory: string, private readonly secrets: SecretBox = createLocalSecrets(directory)) {
    this.path = join(directory, 'translation-credentials.json');
    const saved = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) ||
      Object.entries(saved).some(([key, value]) => !['deepl', 'google'].includes(key) || typeof value !== 'string')) {
      throw Error('翻译凭据文件损坏，原文件已保留，请恢复后重试');
    }
    this.saved = saved;
  }

  get(provider: Provider): string {
    const value = this.saved[provider];
    if (!value) return '';
    try { return this.secrets.decrypt(Buffer.from(value, 'base64')); }
    catch { throw Error(`${provider === 'deepl' ? 'DeepL' : 'Google'} 翻译凭据无法解密，原文件已保留，请重新配置密钥`); }
  }

  /** Omitted keys preserve credentials; explicit empty strings clear them. */
  update(settings: TranslationSettings): TranslationSettings {
    const next = { ...this.saved };
    for (const [provider, field] of [['deepl', 'deeplApiKey'], ['google', 'googleApiKey']] as const) {
      const value = settings[field];
      if (value === undefined) continue;
      if (!value.trim()) delete next[provider];
      else {
        if (!this.secrets.available()) throw Error('本地凭据存储不可用，翻译密钥未保存');
        next[provider] = this.secrets.encrypt(value.trim()).toString('base64');
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(this.saved)) {
      writeFileAtomic(this.path, JSON.stringify(next, null, 2) + '\n');
      this.saved = next;
    }
    const { deeplApiKey: _deepl, googleApiKey: _google, ...publicSettings } = settings;
    return { ...publicSettings, hasDeepLCredential: Boolean(this.saved.deepl), hasGoogleCredential: Boolean(this.saved.google) };
  }
}
