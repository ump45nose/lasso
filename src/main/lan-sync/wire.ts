import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID, X509Certificate, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { writeFileAtomic } from '../files';

export const MiB = 1024 * 1024;
export const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(value);
export const validTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}
function derTime(date: Date): Buffer {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const year = date.getUTCFullYear();
  const rest =
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return year >= 1950 && year < 2050
    ? der(0x17, Buffer.from(pad(year % 100) + rest, 'ascii'))
    : der(0x18, Buffer.from(pad(year, 4) + rest, 'ascii'));
}
function selfSignedCert(commonName: string, privateKey: KeyObject, publicKey: KeyObject): string {
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;
  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2), parameters omitted per RFC 5758.
  const ecdsaSha256 = Buffer.from([0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]);
  const cnOid = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
  const name = der(0x30, der(0x31, der(0x30, cnOid, der(0x0c, Buffer.from(commonName, 'utf8')))));
  const now = Date.now();
  const validity = der(0x30, derTime(new Date(now - 5 * 60_000)), derTime(new Date(now + 3650 * 86_400_000)));
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const version = Buffer.from([0xa0, 0x03, 0x02, 0x01, 0x02]);
  const tbs = der(0x30, version, der(0x02, serial), ecdsaSha256, name, validity, name, spki);
  const sig = createSign('SHA256').update(tbs).sign(privateKey);
  const certDer = der(0x30, tbs, ecdsaSha256, der(0x03, Buffer.from([0x00]), sig));
  const pemBody = certDer.toString('base64').match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN CERTIFICATE-----\n${pemBody}\n-----END CERTIFICATE-----\n`;
}

export class Store {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  read<T>(key: string, fallback: T): T {
    const file = join(this.dir, key + '.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
  }
  save(key: string, value: unknown) {
    writeFileAtomic(join(this.dir, key + '.json'), JSON.stringify(value));
  }
  identity() {
    let value = this.read<{ deviceId: string; key: string; cert: string } | null>('identity', null);
    if (!value) {
      const deviceId = randomUUID();
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const cert = selfSignedCert(deviceId, privateKey, publicKey);
      value = { deviceId, key, cert };
      this.save('identity', value);
    }
    return { ...value, fingerprint: new X509Certificate(value.cert).fingerprint256 };
  }
}

export type Header = { type: string; [key: string]: unknown };
export type Frame = { header: Header; data: Buffer };
export type Features = { syncClipboard: boolean; syncNotes: boolean; syncPresets: boolean };

// 4-byte header length, UTF-8 JSON, then the exact number of raw bytes declared by size.
// Bound allocations before reading either header or payload. Only a pinned session can carry bytes.
export class Link {
  private pending = Promise.resolve();
  deviceId = '';
  deviceName = '';
  address = '';
  authenticated = false;
  acknowledge?: (digest: string) => void;
  features: Features = { syncClipboard: false, syncNotes: false, syncPresets: false };
  readonly fingerprint: string;
  constructor(
    readonly socket: TLSSocket,
    readonly outgoing: boolean
  ) {
    this.fingerprint = socket.getPeerX509Certificate()?.fingerprint256 ?? '';
    if (!this.fingerprint) throw Error('缺少对端证书');
  }

  async send(header: Header, data: Buffer = Buffer.alloc(0)) {
    const bytes = Buffer.from(JSON.stringify({ ...header, size: data.length }));
    if (bytes.length > 8 * MiB || data.length > 100 * MiB) throw Error('同步内容过大');
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(bytes.length);
    const next = this.pending.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (this.socket.destroyed) return reject(Error('设备已断开'));
          this.socket.write(prefix);
          this.socket.write(bytes);
          this.socket.write(data, (error) => (error ? reject(error) : resolve()));
        })
    );
    this.pending = next.catch(() => {
      this.socket.destroy();
    });
    return next;
  }

  async read(receive: (frame: Frame) => Promise<void>) {
    let part: Buffer = Buffer.alloc(4),
      used = 0,
      header: Header | undefined;
    let stage: 'length' | 'header' | 'body' = 'length';
    for await (const chunk of this.socket) {
      let offset = 0;
      while (offset < chunk.length && !this.socket.destroyed) {
        const n = chunk.copy(part, used, offset);
        used += n;
        offset += n;
        if (used < part.length) continue;
        used = 0;
        if (stage === 'length') {
          const length = part.readUInt32BE();
          if (!length || length > (this.authenticated ? 8 * MiB : 4096)) throw Error('无效的消息头');
          part = Buffer.allocUnsafe(length);
          stage = 'header';
          continue;
        }
        if (stage === 'header') {
          header = JSON.parse(part.toString());
          if (!header || typeof header.type !== 'string') throw Error('无效的同步消息');
          const size = header.size;
          const limit = !this.authenticated ? 0 : header.type === 'file-chunk' ? 256 * 1024 : 100 * MiB;
          if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > limit)
            throw Error('无效的消息长度');
          part = Buffer.allocUnsafe(size);
          stage = 'body';
          if (size) continue;
        }
        await receive({ header: header!, data: part });
        part = Buffer.alloc(4);
        stage = 'length';
      }
    }
  }
}
