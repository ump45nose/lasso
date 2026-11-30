import { safeStorage } from 'electron';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './files';

export interface SecretBox {
  available(): boolean;
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
  needsMigration?(value: Buffer): boolean;
}

const MAGIC = Buffer.from('LSL1');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.byteLength + IV_BYTES + TAG_BYTES;

function isLocalCiphertext(buffer: Buffer): boolean {
  return buffer.byteLength >= HEADER_BYTES && buffer.subarray(0, MAGIC.byteLength).equals(MAGIC);
}

/**
 * Local owner-only (0600) AES-256-GCM credential encryption.
 * Avoids macOS Keychain partition_id (cdhash) prompts on every self-signed reinstall,
 * while still transparently decrypting legacy Electron safeStorage entries for one-time migration.
 */
export function createLocalSecrets(directory: string): SecretBox {
  const keyPath = join(directory, 'local-secret.key');
  let cachedKey: Buffer | null = null;

  const ensureKey = (create = true): Buffer => {
    if (cachedKey) return cachedKey;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (existsSync(keyPath)) {
      const existing = readFileSync(keyPath);
      if (existing.byteLength === 32) {
        cachedKey = existing;
        return existing;
      }
      throw Error('本地凭据加密密钥损坏，原文件已保留');
    }
    if (!create) throw Error('本地凭据加密密钥缺失');
    const fresh = randomBytes(32);
    writeFileAtomic(keyPath, fresh);
    cachedKey = fresh;
    return fresh;
  };

  return {
    available: () => true,
    needsMigration: buffer => !isLocalCiphertext(buffer),
    encrypt(value: string): Buffer {
      const key = ensureKey();
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), encrypted]);
    },
    decrypt(buffer: Buffer): string {
      if (isLocalCiphertext(buffer)) {
        const key = ensureKey(false);
        const iv = buffer.subarray(MAGIC.byteLength, MAGIC.byteLength + IV_BYTES);
        const tag = buffer.subarray(MAGIC.byteLength + IV_BYTES, HEADER_BYTES);
        const ciphertext = buffer.subarray(HEADER_BYTES);
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      }
      if (!safeStorage.isEncryptionAvailable()) {
        throw Error('无法解密旧版系统钥匙串凭据');
      }
      return safeStorage.decryptString(buffer);
    }
  };
}
