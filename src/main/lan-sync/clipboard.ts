import type { ClipboardEntry } from '../../shared/contracts';
import type { LanPeerTarget, LanSyncPreferences } from '../../shared/lan-sync';
import type { ClipboardHistoryPanel } from '../island-clipboard';
import { hash, MiB, Store, validTime, type Frame, type Link } from './wire';

export interface ClipState {
  favorite: boolean;
  deletedAt: number | null;
  updatedAt: number;
}
export interface ClipInfo extends ClipState {
  syncKey: string;
  createdAt: number;
  originDeviceId: string;
  originDeviceName: string;
}
const validKey = (key: unknown): key is string => typeof key === 'string' && /^(text|image):[a-f\d]{64}$/.test(key);
const validState = (s: ClipState) =>
  s && typeof s.favorite === 'boolean' && validTime(s.updatedAt) && (s.deletedAt === null || validTime(s.deletedAt));
const newer = (a: ClipState, b?: ClipState) =>
  !b ||
  a.updatedAt > b.updatedAt ||
  (a.updatedAt === b.updatedAt &&
    Number(!!a.deletedAt) * 2 + Number(a.favorite) > Number(!!b.deletedAt) * 2 + Number(b.favorite));

export class ClipSync {
  private states: Map<string, ClipState>;
  constructor(
    private store: Store,
    private history: ClipboardHistoryPanel,
    private prefs: () => LanSyncPreferences,
    private links: () => Link[],
    private target: (id?: string) => Link,
    private fail: (error: unknown) => void
  ) {
    this.states = new Map(Object.entries(store.read<Record<string, ClipState>>('clipboard', {})));
    this.prune();
    history.sync = this;
  }
  private prune() {
    for (const [key, s] of this.states) if (s.deletedAt && s.deletedAt < Date.now() - 30 * 86400000) this.states.delete(key);
  }
  private save() {
    this.prune();
    this.store.save('clipboard', Object.fromEntries(this.states));
  }
  private peers() {
    return this.links().filter((link) => link.features.syncClipboard);
  }
  copied(entry: ClipboardEntry) {
    if (!this.prefs().enabled || !this.prefs().syncClipboard) return;
    const key = this.history.syncKey(entry);
    if (!key) return;
    const old = this.states.get(key);
    const localFav = this.history.hasFavoriteSyncKey(key);
    if (old || localFav) {
      const keepFav = localFav || Boolean(old?.favorite && !old.deletedAt);
      entry.updatedAt = Math.max(entry.createdAt, (old?.updatedAt ?? 0) + 1);
      this.states.set(key, { favorite: keepFav, updatedAt: entry.updatedAt, deletedAt: null });
      this.save();
    }
    const wireEntry = localFav && !entry.favorite ? { ...entry, favorite: true } : entry;
    for (const link of this.peers()) void this.send(link, wireEntry, 'live').catch(this.fail);
  }

  reconcileKeys(touched: ClipboardEntry[]) {
    if (!this.prefs().enabled || !this.prefs().syncClipboard) return;
    const keys = new Set<string>();
    for (const entry of touched) {
      const key = this.history.syncKey(entry);
      if (key) keys.add(key);
    }
    if (!keys.size) return;
    const surviving = this.history.entriesForSyncKeys(keys);
    for (const key of keys) {
      const live = surviving.get(key) ?? [];
      const deleted = live.length === 0;
      const favorite = !deleted && live.some((e) => e.favorite);
      const maxLive = live.reduce((m, e) => Math.max(m, e.updatedAt ?? e.createdAt), 0);
      const maxTouched = touched.reduce(
        (m, e) => (this.history.syncKey(e) === key ? Math.max(m, e.updatedAt ?? e.createdAt) : m),
        maxLive
      );
      const updatedAt = Math.max(Date.now(), (this.states.get(key)?.updatedAt ?? maxTouched) + 1);
      for (const item of live) item.updatedAt = updatedAt;
      this.states.set(key, { updatedAt, deletedAt: deleted ? updatedAt : null, favorite });
    }
    this.save();
    for (const link of this.peers()) this.summary(link);
  }

  summary(link: Link) {
    this.prune();
    const items = [...this.history.syncEntries(this.prefs().recentLimit)].map(([key, e]) => ({
      key,
      createdAt: e.createdAt,
      favorite: e.favorite,
      updatedAt: e.updatedAt ?? e.createdAt,
      deletedAt: null
    }));
    const states = Object.fromEntries(this.states);
    void link.send({ type: 'clip-summary', items, states }).catch(this.fail);
  }
  private async send(link: Link, entry: ClipboardEntry, mode: 'live' | 'recent' | 'manual') {
    const key = this.history.syncKey(entry, mode === 'manual');
    if (!key) throw Error('只能发送文字或 100 MB 以内的图片');
    const bytes = await this.history.syncBytes(entry);
    if (mode !== 'manual' && (!link.features.syncClipboard || !this.prefs().syncClipboard)) return;
    await link.send(
      {
        type: 'clipboard',
        key,
        mode,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt ?? entry.createdAt,
        favorite: entry.favorite
      },
      bytes
    );
  }
  manual(entry: ClipboardEntry, id?: string) {
    return this.send(this.target(id), entry, 'manual');
  }

  async deliver(peer: LanPeerTarget, kind: 'text' | 'image', data: Buffer) {
    const key = kind + ':' + hash(data),
      old = this.states.get(key);
    const now = Date.now(),
      updatedAt = Math.max(now, (old?.updatedAt ?? 0) + 1);
    const state = { favorite: old?.favorite ?? false, updatedAt, deletedAt: null };
    if (old) {
      this.states.set(key, state);
      this.save();
    }
    await this.history.receiveSync(
      { ...state, syncKey: key, createdAt: now, originDeviceId: peer.deviceId, originDeviceName: peer.deviceName },
      data,
      true
    );
  }

  async receive(link: Link, { header: h, data }: Frame) {
    if (h.type === 'clipboard' && h.mode === 'manual' && validKey(h.key)) {
      const kind = h.key.startsWith('text:') ? 'text' : 'image';
      if (h.key !== kind + ':' + hash(data)) throw Error('剪贴板内容校验失败');
      await this.deliver(link, kind, data);
      return true;
    }
    if (!this.prefs().syncClipboard || !link.features.syncClipboard) return;
    if (h.type === 'clip-summary') {
      const items = h.items as (ClipState & { key: string; createdAt: number })[];
      if (!Array.isArray(items) || !h.states || typeof h.states !== 'object') throw Error('剪贴板摘要无效');
      const local = this.history.syncEntries(this.prefs().recentLimit);
      const changes = new Map<string, ClipState>();
      const merge = (key: string, s: ClipState) => {
        if (!validKey(key) || !validState(s)) throw Error('剪贴板状态无效');
        const current = local.get(key);
        if (current && (current.updatedAt ?? current.createdAt) > s.updatedAt) return;
        if (!newer(s, this.states.get(key))) return;
        const state = { updatedAt: s.updatedAt, deletedAt: s.deletedAt, favorite: s.favorite };
        this.states.set(key, state);
        changes.set(key, state);
      };
      for (const [key, state] of Object.entries(h.states)) merge(key, state);
      const want: string[] = [];
      for (const item of items) {
        if (!validKey(item.key) || !validTime(item.createdAt) || !validState(item)) throw Error('剪贴板条目无效');
        if (item.favorite || this.states.has(item.key)) merge(item.key, item);
        const entry = local.get(item.key);
        if (!this.states.get(item.key)?.deletedAt && (!entry || item.createdAt > entry.createdAt)) want.push(item.key);
      }
      if (changes.size) {
        this.save();
        this.history.mergeSyncStates(changes);
      }
      if (want.length) void link.send({ type: 'clip-get', keys: want }).catch(this.fail);
    } else if (h.type === 'clip-get') {
      const entries = this.history.syncEntries(this.prefs().recentLimit);
      if (!Array.isArray(h.keys)) throw Error('剪贴板请求无效');
      const keys = new Set(h.keys);
      void (async () => {
        for (const [key, entry] of [...entries].reverse()) if (keys.has(key)) await this.send(link, entry, 'recent');
      })().catch(this.fail);
    } else if (h.type === 'clipboard') {
      if (
        !validKey(h.key) ||
        !validTime(h.createdAt) ||
        !validTime(h.updatedAt) ||
        typeof h.favorite !== 'boolean' ||
        !['live', 'recent'].includes(String(h.mode)) ||
        (h.key.startsWith('image:') && data.length > 10 * MiB) ||
        h.key.split(':')[1] !== hash(data)
      )
        throw Error('剪贴板数据无效');
      const existing = this.history.syncEntries(this.prefs().recentLimit).get(h.key);
      if (existing && existing.createdAt >= h.createdAt && (!h.favorite || existing.favorite)) return;
      const old = this.states.get(h.key);
      let state: ClipState = {
        favorite: Boolean(h.favorite || (existing?.favorite && !old)),
        updatedAt: h.updatedAt,
        deletedAt: null
      };
      if (old && !newer(state, old)) state = old;
      if (state.deletedAt) return;
      if (old || state.favorite) {
        this.states.set(h.key, state);
        this.save();
      }
      await this.history.receiveSync(
        {
          ...state,
          syncKey: h.key,
          createdAt: h.createdAt,
          originDeviceId: link.deviceId,
          originDeviceName: link.deviceName
        },
        data,
        h.mode === 'live' && this.prefs().autoWriteClipboard
      );
    }
  }
}
