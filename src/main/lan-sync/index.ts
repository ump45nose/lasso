import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { connect, createServer, type Server, type TLSSocket } from 'node:tls';
import type { Socket } from 'node:net';
import type {
  LanPairingSession,
  LanPeerTarget,
  LanSyncPreferences,
  LanSyncSnapshot,
  LanTrustedPeer
} from '../../shared/lan-sync';
import type { ClipboardHistoryPanel } from '../island-clipboard';
import type { WebDavSyncService } from '../sync-webdav';
import { ClipSync } from './clipboard';
import { ConfigSync } from './config';
import { discover, type Found } from './discovery';
import { FileReceiver, sendFiles } from './files';
import { MobileWeb } from './mobile';
import { NotesSync } from './notes';
import { hash, Link, Store, uuid, type Frame } from './wire';

interface Options {
  root: string;
  downloads: string;
  notes: string;
  history: ClipboardHistoryPanel;
  config: WebDavSyncService;
  host?: string;
  discovery?: typeof discover | false;
  pin: (bytes: Buffer) => Promise<void>;
  publish?: (snapshot: LanSyncSnapshot) => void;
  toast?: (message: string, badge?: string) => void;
  refreshNotes?: () => void;
  normalizeImage?: (bytes: Buffer) => Buffer;
}
type Trusted = Omit<LanTrustedPeer, 'connected'>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
function address(host: string, port: number) {
  return (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
}
function parseAddress(input: string) {
  const match = typeof input === 'string' && input.trim().match(/^(?:\[([a-f\d:.%]+)\]|([\w.-]+)):(\d{1,5})$/i);
  if (!match || !Number(match[3]) || Number(match[3]) > 65535) throw Error('请填写主机地址和端口，例如 192.168.1.2:12345');
  return { host: match[1] || match[2], port: Number(match[3]) };
}
function preferences(base: LanSyncPreferences, patch: Partial<LanSyncPreferences>) {
  const prefs = { ...base };
  if (!patch || typeof patch !== 'object') throw Error('同步设置无效');
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(base, key) || typeof value !== typeof base[key as keyof LanSyncPreferences])
      throw Error('同步设置无效');
    Object.assign(prefs, { [key]: value });
  }
  prefs.deviceName = prefs.deviceName.trim();
  if (!prefs.deviceName || Buffer.byteLength(prefs.deviceName) > 120 || /[\x00-\x1f]/.test(prefs.deviceName))
    throw Error('设备名称无效');
  if (!Number.isInteger(prefs.recentLimit) || prefs.recentLimit < 10 || prefs.recentLimit > 100)
    throw Error('最近记录需为 10 到 100 条');
  if (!isAbsolute(prefs.receiveDirectory) || prefs.receiveDirectory.includes('\0')) throw Error('接收目录无效');
  return prefs;
}

export class LanSyncService {
  private store: Store;
  private identity: ReturnType<Store['identity']>;
  private prefs: LanSyncPreferences;
  private trusted = new Map<string, Trusted>();
  private seen = new Map<string, Found & { lastSeenAt: number }>();
  private links = new Map<string, Link>();
  private sockets = new Set<Socket>();
  private tasks = new Set<Promise<void>>();
  private dialing = new Set<string>();
  private retry = new Map<string, NodeJS.Timeout>();
  private sending = new Set<Link>();
  private server?: Server;
  private port: number | null = null;
  private stopDiscovery?: () => void;
  private pairing?: { session: LanPairingSession; link: Link; timer: NodeJS.Timeout };
  private lastError: string | null = null;
  private clips: ClipSync;
  private notes: NotesSync;
  private config: ConfigSync;
  private mobile: MobileWeb;
  private configTimer?: NodeJS.Timeout;
  private notesTimer?: NodeJS.Timeout;

  constructor(private options: Options) {
    this.store = new Store(join(options.root, 'lan-sync'));
    this.identity = this.store.identity();
    this.prefs = preferences(
      {
        enabled: false,
        deviceName: hostname().replace(/\.local$/i, ''),
        recentLimit: 30,
        autoWriteClipboard: true,
        syncClipboard: true,
        syncNotes: true,
        syncPresets: false,
        receiveDirectory: options.downloads,
        mobileWebEnabled: false
      },
      this.store.read('prefs', {})
    );
    for (const peer of this.store.read<Trusted[]>('trusted-peers', [])) this.trusted.set(peer.deviceId, peer);
    this.clips = new ClipSync(
      this.store,
      options.history,
      () => this.prefs,
      () => [...this.links.values()],
      (id) => this.target(id),
      this.fail
    );
    this.config = new ConfigSync(this.store, options.config, this.fail);
    this.notes = new NotesSync(
      this.store,
      options.notes,
      () => this.prefs.deviceName,
      () => {
        options.refreshNotes?.();
        this.notesChanged();
      },
      this.fail
    );
    this.mobile = new MobileWeb(
      options.history,
      () => this.prefs.recentLimit,
      async (kind, bytes) => {
        if (kind === 'image' && options.normalizeImage) bytes = options.normalizeImage(bytes);
        await this.clips.deliver({ deviceId: 'mobile', deviceName: '手机' }, kind, bytes);
        options.toast?.('已收到手机发来的内容');
      },
      options.host
    );
  }
  private get self() {
    return { deviceId: this.identity.deviceId, deviceName: this.prefs.deviceName };
  }
  private get credentials() {
    return { key: this.identity.key, cert: this.identity.cert, rejectUnauthorized: false, minVersion: 'TLSv1.3' as const };
  }
  snapshot(): LanSyncSnapshot {
    return structuredClone({
      selfDeviceId: this.self.deviceId,
      fingerprintShort: this.identity.fingerprint.split(':').slice(0, 6).join(':'),
      listeningPort: this.port,
      prefs: this.prefs,
      trustedPeers: [...this.trusted.values()].map((p) => ({ ...p, connected: this.links.has(p.deviceId) })),
      discoveredPeers: [...this.seen.values()].map((p) => ({
        ...p,
        paired: this.trusted.has(p.deviceId),
        connected: this.links.has(p.deviceId)
      })),
      activePairing: this.pairing?.session ?? null,
      mobileWeb: this.mobile.state,
      lastError: this.lastError
    });
  }
  onlinePeers(): LanPeerTarget[] {
    return [...this.links.values()].map(({ deviceId, deviceName }) => ({ deviceId, deviceName }));
  }
  private publish() {
    this.options.publish?.(this.snapshot());
  }
  private fail = (reason: unknown) => {
    this.lastError = message(reason);
    this.publish();
  };
  private track(socket: Socket) {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  }
  async start() {
    if (!this.prefs.enabled || this.server) return;
    this.lastError = null;
    const server = createServer({ ...this.credentials, requestCert: true, handshakeTimeout: 10000 }, (socket) => {
      if (this.server !== server) {
        socket.destroy();
        return;
      }
      this.attach(socket, false);
    });
    this.server = server;
    server.maxConnections = 48;
    server.on('connection', (socket) => this.track(socket));
    try {
      // Preserve manually paired addresses even if both machines restart without Bonjour.
      const previous = this.store.read<number>('port', 0);
      try {
        server.listen(previous, this.options.host);
        await once(server, 'listening');
      } catch (error) {
        if (!previous || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
        server.listen(0, this.options.host);
        await once(server, 'listening');
      }
      if (this.server !== server) return;
      this.port = (server.address() as { port: number }).port;
      if (this.port !== previous) this.store.save('port', this.port);
      this.discover();
      for (const id of this.trusted.keys()) this.reconnect(id, true);
      if (this.prefs.mobileWebEnabled) await this.mobile.start().catch(this.fail);
      this.publish();
    } catch (error) {
      await this.dispose();
      this.fail(error);
      throw error;
    }
  }
  private discover() {
    this.stopDiscovery?.();
    this.seen.clear();
    const run = this.options.discovery ?? (!process.env.LASSO_DATA_ROOT && discover);
    if (!run || !this.port) return;
    this.stopDiscovery = run(
      this.self,
      this.port,
      (id, found) => {
        if (id === this.self.deviceId) return;
        if (found) {
          this.seen.set(id, { ...found, lastSeenAt: Date.now() });
          this.reconnect(id, true);
        } else this.seen.delete(id);
        this.publish();
      },
      this.fail
    );
  }
  async savePrefs(patch: Partial<LanSyncPreferences>) {
    const old = this.prefs,
      next = preferences(old, patch);
    this.store.save('prefs', next);
    this.prefs = next;
    this.lastError = null;
    if (!next.enabled) await this.dispose();
    else if (!this.server) await this.start();
    else {
      if (old.deviceName !== next.deviceName) this.discover();
      if (next.mobileWebEnabled) await this.mobile.start();
      else this.mobile.close();
      for (const link of this.links.values()) {
        this.features(link);
        // The peer will now send its inventory. Send ours as well when joining an existing channel.
        if (!old.syncClipboard && next.syncClipboard && link.features.syncClipboard) this.clips.summary(link);
        if (!old.syncNotes && next.syncNotes && link.features.syncNotes) this.notes.summary(link);
        if (!old.syncPresets && next.syncPresets && link.features.syncPresets) this.config.summary(link);
      }
    }
    this.publish();
  }
  refreshMobileToken() {
    this.mobile.refresh();
    this.publish();
  }
  async dispose() {
    const server = this.server;
    this.server = undefined;
    this.port = null;
    this.stopDiscovery?.();
    this.stopDiscovery = undefined;
    this.seen.clear();
    this.clearPair();
    this.mobile.close();
    clearTimeout(this.configTimer);
    clearTimeout(this.notesTimer);
    for (const timer of this.retry.values()) clearTimeout(timer);
    this.retry.clear();
    server?.close();
    for (const socket of this.sockets) socket.destroy();
    for (const link of this.links.values()) link.socket.destroy();
    await Promise.allSettled([...this.tasks]);
    this.links.clear();
    this.dialing.clear();
  }
  private reconnect(id: string, immediate = false) {
    if (!this.port || !this.trusted.has(id) || this.dialing.has(id) || this.links.has(id)) return;
    const found = this.seen.get(id);
    const addr = found ? address(found.host, found.port) : this.trusted.get(id)?.address;
    if (!addr) return;
    clearTimeout(this.retry.get(id));
    this.retry.set(
      id,
      setTimeout(
        () => {
          this.retry.delete(id);
          if (!this.port || !this.trusted.has(id) || this.links.has(id)) return;
          this.dialing.add(id);
          void this.dial(addr, id, true)
            .catch(() => {})
            .finally(() => {
              this.dialing.delete(id);
              this.reconnect(id);
            });
        },
        immediate ? (this.self.deviceId < id ? 0 : 250) : 2500 + Math.random() * 1500
      )
    );
  }
  connectAddress(addr: string) {
    return this.dial(addr);
  }
  startPairing(id: string) {
    const found = this.seen.get(id);
    if (!found) throw Error('未发现该设备');
    return this.dial(address(found.host, found.port), id);
  }
  private async dial(addr: string, expected?: string, auto = false) {
    if (!this.port) throw Error('请先开启局域网同步');
    const socket = connect({ ...this.credentials, ...parseAddress(addr) });
    this.track(socket);
    socket.setTimeout(12000, () => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('close', () => reject(Error('无法连接设备或证书不匹配')));
      socket.once('secureConnect', () => this.attach(socket, true, { expected, auto, addr, resolve, reject }));
    });
  }
  private attach(
    socket: TLSSocket,
    outgoing: boolean,
    dial?: { expected?: string; auto: boolean; addr: string; resolve: () => void; reject: (e: unknown) => void }
  ) {
    let link: Link;
    try {
      link = new Link(socket, outgoing);
    } catch (e) {
      socket.destroy();
      dial?.reject(e);
      return;
    }
    if (!outgoing) socket.setTimeout(12000, () => socket.destroy());
    socket.setKeepAlive(true, 10000);
    socket.setNoDelay(true);
    const files = new FileReceiver();
    const nonce = randomUUID();
    if (outgoing)
      void link
        .send({ type: 'hello', ...this.self, port: this.port, sessionId: nonce, pair: !dial?.auto })
        .catch(() => socket.destroy());
    const task = link
      .read(async (frame) => {
        const h = frame.header;
        if (!this.port) throw Error('同步已关闭');
        if (!link.deviceId) {
          if (
            h.type !== (outgoing ? 'welcome' : 'hello') ||
            !uuid(h.deviceId) ||
            h.deviceId === this.self.deviceId ||
            (dial?.expected && h.deviceId !== dial.expected) ||
            !uuid(h.sessionId) ||
            (outgoing && h.sessionId !== nonce) ||
            typeof h.deviceName !== 'string' ||
            !h.deviceName.trim() ||
            Buffer.byteLength(h.deviceName) > 120 ||
            typeof h.port !== 'number' ||
            !Number.isInteger(h.port) ||
            h.port < 1 ||
            h.port > 65535
          )
            throw Error('对端身份无效');
          link.deviceId = h.deviceId;
          link.deviceName = h.deviceName;
          link.address = dial?.addr ?? address((socket.remoteAddress ?? '').replace(/^::ffff:/, ''), h.port);
          const peer = this.trusted.get(h.deviceId);
          if (peer && peer.fingerprint !== link.fingerprint) throw Error('设备证书已更改，请先移除旧设备');
          if (!peer && (outgoing ? dial?.auto : h.pair !== true)) throw Error('设备未经配对');
          if (!outgoing)
            await link.send({ type: 'welcome', ...this.self, port: this.port, sessionId: h.sessionId, pair: !peer });
          if (outgoing && h.pair !== !peer) throw Error('两端配对状态不同，请移除旧设备后重新配对');
          if (peer) this.activate(link);
          else this.beginPair(link, h.sessionId);
          dial?.resolve();
          return;
        }
        if (!link.authenticated) {
          const session = this.pairing?.session;
          if (
            !session ||
            this.pairing?.link !== link ||
            h.sessionId !== session.sessionId ||
            session.expiresAt <= Date.now() ||
            h.type !== 'decision' ||
            (h.accept === true && !link.outgoing)
          )
            throw Error('配对请求无效');
          this.clearPair();
          if (h.accept === true) this.activate(link);
          else {
            socket.destroy();
            this.publish();
          }
          return;
        }
        if (this.links.get(link.deviceId) !== link || this.trusted.get(link.deviceId)?.fingerprint !== link.fingerprint)
          throw Error('未经授权');
        await this.receive(link, frame, files);
      })
      .catch((error) => {
        dial?.reject(error);
        if (this.port && (link.authenticated || (outgoing && !dial?.auto)) && !(error as NodeJS.ErrnoException).code)
          this.fail(error);
      })
      .finally(async () => {
        socket.destroy();
        link.authenticated = false;
        if (this.pairing?.link === link) this.clearPair();
        if (this.links.get(link.deviceId) === link) {
          this.links.delete(link.deviceId);
          this.reconnect(link.deviceId);
        }
        if (this.port) this.publish();
        await files.close().catch(this.fail);
      });
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task));
  }

  private beginPair(link: Link, sessionId: string) {
    if (this.pairing) throw Error('已有待确认的配对');
    // Bind the comparison to the negotiated TLS session as well as both certificates.
    const salt = link.socket.exportKeyingMaterial(32, 'EXPORTER-Lasso-pair', Buffer.from(sessionId));
    const digest = createHash('sha256')
      .update([this.identity.fingerprint, link.fingerprint].sort().join(''))
      .update(salt)
      .digest();
    const code = String(digest.readUInt32BE() % 1000000).padStart(6, '0');
    const session: LanPairingSession = {
      sessionId,
      peerDeviceId: link.deviceId,
      peerDeviceName: link.deviceName,
      code,
      direction: link.outgoing ? 'outgoing' : 'incoming',
      expiresAt: Date.now() + 90000
    };
    link.socket.setTimeout(0);
    this.pairing = { session, link, timer: setTimeout(() => link.socket.destroy(), 90000) };
    if (!link.outgoing) this.options.toast?.(link.deviceName + ' 请求配对，请在设置核对配对码');
    this.publish();
  }
  private clearPair() {
    clearTimeout(this.pairing?.timer);
    this.pairing = undefined;
  }
  async respondPairing(id: string, accept: boolean) {
    const pending = this.pairing;
    if (
      !pending ||
      pending.session.sessionId !== id ||
      pending.session.expiresAt <= Date.now() ||
      typeof accept !== 'boolean'
    )
      throw Error('配对已失效');
    const { link } = pending;
    if (accept && link.outgoing) throw Error('请在接收设备确认配对');
    this.clearPair();
    await link.send({ type: 'decision', sessionId: id, accept });
    if (accept) this.activate(link);
    else {
      link.socket.end();
      this.publish();
    }
  }
  private activate(link: Link) {
    if (!this.port || link.socket.destroyed) throw Error('连接已关闭');
    const { deviceId, deviceName, fingerprint, address } = link,
      old = this.links.get(deviceId);
    if (old && !old.socket.destroyed) {
      if (old.outgoing === this.self.deviceId < deviceId || old.outgoing === link.outgoing) {
        link.socket.destroy();
        return;
      }
      old.socket.destroy();
    }
    const peer = this.trusted.get(deviceId);
    if (peer && peer.fingerprint !== fingerprint) throw Error('证书不匹配');
    this.trusted.set(deviceId, {
      deviceId,
      deviceName,
      fingerprint,
      address,
      pairedAt: peer?.pairedAt ?? Date.now(),
      lastConnectedAt: Date.now()
    });
    this.store.save('trusted-peers', [...this.trusted.values()]);
    this.links.set(deviceId, link);
    link.authenticated = true;
    link.socket.setTimeout(0);
    this.lastError = null;
    this.features(link);
    this.publish();
  }
  removePeer(id: string) {
    this.trusted.delete(id);
    this.store.save('trusted-peers', [...this.trusted.values()]);
    this.links.get(id)?.socket.destroy();
    this.links.delete(id);
    clearTimeout(this.retry.get(id));
    this.retry.delete(id);
    this.publish();
  }
  private features(link: Link) {
    const { syncClipboard, syncNotes, syncPresets, deviceName } = this.prefs;
    void link.send({ type: 'features', syncClipboard, syncNotes, syncPresets, deviceName }).catch(this.fail);
  }
  private sync(link: Link) {
    if (this.prefs.syncClipboard && link.features.syncClipboard) this.clips.summary(link);
    if (this.prefs.syncNotes && link.features.syncNotes) this.notes.summary(link);
    if (this.prefs.syncPresets && link.features.syncPresets) this.config.summary(link);
  }
  private async receive(link: Link, frame: Frame, files: FileReceiver) {
    const { header: h, data } = frame;
    switch (h.type) {
      case 'features': {
        link.features = {
          syncClipboard: h.syncClipboard === true,
          syncNotes: h.syncNotes === true,
          syncPresets: h.syncPresets === true
        };
        if (typeof h.deviceName === 'string' && h.deviceName !== link.deviceName && h.deviceName.length <= 120) {
          this.trusted.get(link.deviceId)!.deviceName = link.deviceName = h.deviceName;
          this.store.save('trusted-peers', [...this.trusted.values()]);
          this.publish();
        }
        this.sync(link);
        break;
      }
      case 'clipboard':
      case 'clip-get':
      case 'clip-summary':
        if (await this.clips.receive(link, frame)) this.options.toast?.('已收到 ' + link.deviceName + ' 的剪贴板内容');
        break;
      case 'notes':
      case 'notes-get':
      case 'note':
        if (this.prefs.syncNotes && link.features.syncNotes)
          await this.notes.receive(link, frame, () => this.prefs.syncNotes);
        break;
      case 'config':
        if (this.prefs.syncPresets && link.features.syncPresets) {
          // A local shortcut or account conflict must not disconnect the other channels.
          try {
            this.config.receive(h);
          } catch (error) {
            this.fail(error);
          }
        }
        break;
      case 'pin':
        await this.options.pin(data);
        this.options.toast?.('已收到 ' + link.deviceName + ' 的贴图');
        break;
      case 'file-received':
        if (typeof h.hash === 'string') link.acknowledge?.(h.hash);
        break;
      case 'file-start':
      case 'file-chunk':
      case 'file-end': {
        const name = await files.receive(frame, this.prefs.receiveDirectory);
        if (name) {
          this.options.toast?.(name, '收到文件');
          void link.send({ type: 'file-received', hash: h.hash }).catch(this.fail);
        }
        break;
      }
      default:
        throw Error('未知的同步消息');
    }
  }
  configChanged() {
    if (!this.prefs.enabled) return;
    try {
      if (!this.config.changed()) return;
    } catch (error) {
      this.fail(error);
      return;
    }
    clearTimeout(this.configTimer);
    this.configTimer = setTimeout(() => {
      try {
        if (this.prefs.syncPresets)
          for (const link of this.links.values()) if (link.features.syncPresets) this.config.summary(link);
      } catch (error) {
        this.fail(error);
      }
    }, 180);
  }
  notesChanged() {
    if (!this.prefs.enabled || !this.prefs.syncNotes) return;
    clearTimeout(this.notesTimer);
    this.notesTimer = setTimeout(() => {
      if (!this.prefs.syncNotes) return;
      try {
        for (const link of this.links.values()) if (link.features.syncNotes) this.notes.summary(link);
      } catch (error) {
        this.fail(error);
      }
    }, 150);
  }
  private target(id?: string) {
    const link = id ? this.links.get(id) : this.links.size === 1 ? [...this.links.values()][0] : undefined;
    if (!link) throw Error('请选择一台在线设备');
    return link;
  }
  async sendImage(bytes: Buffer, pin: boolean, id?: string) {
    const link = this.target(id);
    await link.send(pin ? { type: 'pin' } : { type: 'clipboard', mode: 'manual', key: 'image:' + hash(bytes) }, bytes);
  }
  async sendFiles(paths: string[], id?: string) {
    const link = this.target(id);
    if (this.sending.has(link)) throw Error('正在向该设备发送文件');
    this.sending.add(link);
    try {
      const count = await sendFiles(link, paths);
      if (!count) throw Error('请选择常规文件，已跳过目录和链接');
      this.options.toast?.('已发送 ' + count + ' 个文件' + (count < paths.length ? '，已跳过目录或链接' : ''));
    } finally {
      this.sending.delete(link);
    }
  }
}
