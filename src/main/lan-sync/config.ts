import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { WebDavSyncService } from '../sync-webdav';
import type { PortableConfigBundle } from '../../shared/history-sync';
import { hash, Store, validTime, type Header, type Link } from './wire';

interface Version {
  updatedAt: number;
  digest: string;
}
function portable(bundle: PortableConfigBundle) {
  const { fonts, ...settings } = bundle.settings;
  return { ...bundle, settings };
}
function digest({ settings, presets }: PortableConfigBundle) {
  return hash(JSON.stringify({ settings, presets }));
}

export class ConfigSync {
  private version: Version;
  private applying = false;
  constructor(
    private store: Store,
    private config: WebDavSyncService,
    private fail: (error: unknown) => void
  ) {
    this.version = store.read('config', { updatedAt: 1, digest: '' });
  }
  changed() {
    if (this.applying) return false;
    const next = digest(portable(this.config.bundle()));
    if (this.version.digest === next) return false;
    this.version = { updatedAt: Math.max(Date.now(), this.version.updatedAt + 1), digest: next };
    this.store.save('config', this.version);
    return true;
  }
  summary(link: Link) {
    const bundle = portable(this.config.bundle());
    const current = digest(bundle);
    if (current !== this.version.digest) {
      const modified = ['settings.json', 'presets.json'].map((file) =>
        Math.round(statSync(join(this.store.dir, '..', file), { throwIfNoEntry: false })?.mtimeMs ?? 1)
      );
      this.version = { digest: current, updatedAt: Math.max(this.version.updatedAt, ...modified) };
      this.store.save('config', this.version);
    }
    void link.send({ type: 'config', ...this.version, bundle }).catch(this.fail);
  }
  receive(h: Header) {
    if (!validTime(h.updatedAt) || typeof h.digest !== 'string') throw Error('预设版本无效');
    if (h.updatedAt < this.version.updatedAt || (h.updatedAt === this.version.updatedAt && h.digest <= this.version.digest))
      return;
    const bundle = portable(h.bundle as PortableConfigBundle);
    if (digest(bundle) !== h.digest) throw Error('预设校验失败');
    this.applying = true;
    try {
      if (h.digest !== this.version.digest) this.config.applyBundle(bundle);
      this.version = { updatedAt: h.updatedAt, digest: h.digest };
      this.store.save('config', this.version);
    } finally {
      this.applying = false;
    }
  }
}
