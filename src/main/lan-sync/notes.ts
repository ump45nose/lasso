import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../files';
import { safeName } from './files';
import { hash, MiB, Store, validTime, type Link, type Frame } from './wire';

interface Revision {
  hash: string | null;
  updatedAt: number;
  author: string;
}
interface Local extends Revision {
  mtime?: number;
  lastSyncedHash: Record<string, string | null>;
}
interface Item extends Revision {
  name: string;
}
const scratch = 'Scratchpad.md';
const emptyScratch = hash('# 随手记\n\n');
function validName(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  const asset = name.startsWith('assets/'),
    file = asset ? name.slice(7) : name;
  return safeName(file) && !file.startsWith('.') && (asset ? /\.(png|jpe?g|gif|webp)$/i.test(file) : file.endsWith('.md'));
}
function valid(item: Item) {
  return (
    item &&
    validName(item.name) &&
    validTime(item.updatedAt) &&
    typeof item.author === 'string' &&
    (item.hash === null || (typeof item.hash === 'string' && /^[\da-f]{64}$/.test(item.hash)))
  );
}
function wins(a: Revision, b?: Revision) {
  return !b || a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && String(a.hash) > String(b.hash));
}
function item(name: string, { hash, updatedAt, author }: Revision): Item {
  return { name, hash, updatedAt, author };
}

export class NotesSync {
  private files: Map<string, Local>;
  constructor(
    private store: Store,
    private dir: string,
    private self: () => string,
    private changed: () => void,
    private fail: (e: unknown) => void
  ) {
    this.files = new Map(Object.entries(store.read<Record<string, Local>>('notes', {})));
  }
  private save() {
    this.store.save('notes', Object.fromEntries(this.files));
  }
  private checkAssets() {
    const dir = join(this.dir, 'assets');
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw Error('便签插图目录不能是链接');
    return !!stat;
  }
  private refresh(name: string) {
    const path = join(this.dir, name);
    const old = this.files.get(name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw Error('便签必须是普通文件');
    if (stat && stat.size > 100 * MiB) throw Error('便签或插图超过 100 MB');
    if (old && old.mtime === stat?.mtimeMs) return old;
    const digest = stat ? hash(readFileSync(path)) : null;
    if (old?.hash === digest) {
      old.mtime = stat?.mtimeMs;
      return old;
    }
    if (!old && !stat) return;
    const file: Local = {
      hash: digest,
      mtime: stat?.mtimeMs,
      updatedAt: Math.max(Math.round(stat?.mtimeMs ?? Date.now()), (old?.updatedAt ?? 0) + 1),
      author: this.self(),
      lastSyncedHash: old?.lastSyncedHash ?? {}
    };
    this.files.set(name, file);
    return file;
  }
  summary(link: Link) {
    const names = new Set([...this.files.keys(), ...readdirSync(this.dir)]);
    if (this.checkAssets()) for (const name of readdirSync(join(this.dir, 'assets'))) names.add('assets/' + name);
    const items: Item[] = [];
    for (const name of names) {
      if (!validName(name)) continue;
      const file = this.refresh(name);
      if (file) items.push(item(name, file));
    }
    this.save();
    void link.send({ type: 'notes', items }).catch(this.fail);
  }

  private preserve(name: string, old: Local) {
    const dot = name.lastIndexOf('.');
    const label = old.author.replace(/[\\/:\x00-\x1f]/g, '-').slice(0, 32);
    let title = name.slice(0, dot);
    while (Buffer.byteLength(title) > 100) title = title.slice(0, -1);
    const base = title + ' (冲突副本 - ' + label + ')';
    for (let i = 0; ; i++) {
      const copy = base + (i ? '-' + i : '') + name.slice(dot);
      const current = this.refresh(copy);
      if (current?.hash === old.hash) return;
      if (current?.hash) continue;
      writeFileAtomic(join(this.dir, copy), readFileSync(join(this.dir, name)));
      this.refresh(copy);
      return;
    }
  }

  private shouldPull(remote: Item, local?: Local) {
    if (!local) return true;
    if (remote.name === scratch && !remote.hash) return false;
    if (
      remote.name === scratch &&
      (remote.hash === emptyScratch || local.hash === emptyScratch) &&
      !Object.keys(local.lastSyncedHash).length
    )
      return local.hash === emptyScratch;
    return wins(remote, local);
  }

  async receive(link: Link, { header: h, data }: Frame, enabled: () => boolean) {
    this.checkAssets();
    if (h.type === 'notes') {
      if (!Array.isArray(h.items)) throw Error('便签清单无效');
      const want: string[] = [];
      for (const remote of h.items as Item[]) {
        if (!valid(remote)) throw Error('便签路径或版本无效');
        const local = this.refresh(remote.name);
        if (local && local.hash === remote.hash) {
          local.lastSyncedHash[link.deviceId] = local.hash;
          local.updatedAt = Math.max(local.updatedAt, remote.updatedAt);
        } else if (this.shouldPull(remote, local)) want.push(remote.name);
      }
      this.save();
      if (want.length) void link.send({ type: 'notes-get', names: want }).catch(this.fail);
      return;
    }
    if (h.type === 'notes-get') {
      if (!Array.isArray(h.names) || !h.names.every(validName)) throw Error('便签路径无效');
      const names = [...new Set<string>(h.names)].sort(
        (a, b) => Number(b.startsWith('assets/')) - Number(a.startsWith('assets/'))
      );
      void (async () => {
        for (const name of names) {
          if (!enabled() || !link.features.syncNotes || !link.authenticated) return;
          if (name.startsWith('assets/')) this.checkAssets();
          const file = this.refresh(name);
          if (file)
            await link.send(
              { type: 'note', item: item(name, file), base: file.lastSyncedHash[link.deviceId] },
              file.hash ? readFileSync(join(this.dir, name)) : undefined
            );
        }
      })().catch(this.fail);
      return;
    }
    const remote = h.item as Item;
    if (!valid(remote) || (remote.hash ? remote.hash !== hash(data) : data.length !== 0)) throw Error('便签校验失败');
    const name = remote.name,
      path = join(this.dir, name);
    if (name === scratch && !remote.hash) return;
    const local = this.refresh(name);
    if (local && (local.hash === remote.hash || !this.shouldPull(remote, local))) return;
    if (
      local?.hash &&
      local.hash !== h.base &&
      local.hash !== local.lastSyncedHash[link.deviceId] &&
      !(name === scratch && local.hash === emptyScratch)
    ) {
      this.preserve(name, local);
    }
    if (remote.hash) {
      if (name.startsWith('assets/')) mkdirSync(join(this.dir, 'assets'), { recursive: true, mode: 0o700 });
      writeFileAtomic(path, data);
    } else if (existsSync(path)) unlinkSync(path);
    this.files.set(name, {
      hash: remote.hash,
      author: remote.author,
      updatedAt: remote.updatedAt,
      mtime: lstatSync(path, { throwIfNoEntry: false })?.mtimeMs,
      lastSyncedHash: { ...local?.lastSyncedHash, [link.deviceId]: remote.hash }
    });
    this.save();
    this.changed();
  }
}
