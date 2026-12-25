import type { LanPeerTarget } from '../shared/lan-sync';
import type { ClipSync, ClipInfo, ClipState } from './lan-sync/clipboard';
import { app, clipboard, ClipboardItem, ipcMain, nativeImage, protocol, screen } from 'electron';
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, NativeImage, Point } from 'electron';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { basename, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appearanceOf, type ClipboardEntry, type ClipboardWindowState, type IslandAPI, type Settings } from '../shared/contracts';
import { applicationIcon } from './app-icons';
import { writeFileAtomic, writeFileAtomicAsync } from './files';
import { IdleWindowTimer } from './idle-sleep';
import { createIslandWindow } from './island-window';
import { nativeAx, type NativeAx } from './native-ax';
import { readSelectionMarkdown, selectionMarkdown } from './selection-markdown';
import { withClipboardAccess } from './clipboard-access';
import { replaceSelectedText, type SelectionSource } from './selection-replacement';

const WIN_W = 708, WIN_H = 508;
const DEFAULT_CLIPBOARD_IDLE_MS = Number(process.env.LASSO_SUITE_IDLE_MS) > 0 ? Number(process.env.LASSO_SUITE_IDLE_MS) : 90_000;
const THUMBS_DIR_NAME = 'thumbs';
const UUID_THUMB_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|webp|gif)$/i;
const LEGACY_DATA_THUMB_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;
const THUMB_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

export const CLIPBOARD_THUMB_SCHEME = 'lasso-clip';

let pendingThumbReader: ((fileName: string) => Buffer | undefined) | null = null;

export function registerClipboardThumbScheme() {
  protocol.registerSchemesAsPrivileged([
    { scheme: CLIPBOARD_THUMB_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
  ]);
}

export function clipboardThumbUrl(fileName: string): string {
  return `${CLIPBOARD_THUMB_SCHEME}://${THUMBS_DIR_NAME}/${fileName}`;
}

/** Validates a `lasso-clip://thumbs/<uuid>.<ext>` URL and resolves it strictly inside `thumbsDir`. */
export function resolveClipboardThumbPath(
  thumbsDir: string,
  rawUrl: string
): { filePath: string; fileName: string; mimeType: string } | null {
  if (
    typeof rawUrl !== 'string' ||
    !rawUrl ||
    rawUrl.includes('\0') ||
    rawUrl.includes('\\') ||
    /%(?:2f|5c|00|2e)/i.test(rawUrl) ||
    /(?:^|\/)\.\.?(?:\/|$)/.test(rawUrl)
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== `${CLIPBOARD_THUMB_SCHEME}:` ||
    url.hostname !== THUMBS_DIR_NAME ||
    Boolean(url.username || url.password || url.port || url.search || url.hash)
  ) {
    return null;
  }
  const rawPath = url.pathname;
  if (!rawPath.startsWith('/') || rawPath.slice(1).includes('/') || /%(?:2f|5c|00|2e)/i.test(rawPath)) {
    return null;
  }
  let name: string;
  try {
    name = decodeURIComponent(rawPath.slice(1));
  } catch {
    return null;
  }
  if (!name || name.includes('..') || name.includes('/') || name.includes('\\') || basename(name) !== name || !UUID_THUMB_RE.test(name)) {
    return null;
  }
  const mimeType = THUMB_MIME_BY_EXT[extname(name).toLowerCase()];
  if (!mimeType) return null;
  const root = resolve(thumbsDir);
  const filePath = resolve(root, name);
  if (!filePath.startsWith(root + sep)) return null;
  return { filePath, fileName: name, mimeType };
}

/** Reads a validated clipboard thumbnail from pending memory or regular file (rejecting symlinks). */
export async function readClipboardThumbFile(
  thumbsDir: string,
  rawUrl: string,
  readPending?: (fileName: string) => Buffer | undefined
): Promise<{ bytes: Buffer; mimeType: string } | null> {
  const resolved = resolveClipboardThumbPath(thumbsDir, rawUrl);
  if (!resolved) return null;
  const pending = readPending?.(resolved.fileName);
  if (pending) return { bytes: pending, mimeType: resolved.mimeType };
  try {
    const st = await lstat(resolved.filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return { bytes: await readFile(resolved.filePath), mimeType: resolved.mimeType };
  } catch {
    return null;
  }
}

/** Serves only image thumbnails directly inside `clipboard-history/thumbs/`. */
export function serveClipboardThumbs(clipboardDir: string) {
  const thumbsDir = join(clipboardDir, THUMBS_DIR_NAME);
  protocol.handle(CLIPBOARD_THUMB_SCHEME, async request => {
    const hit = await readClipboardThumbFile(thumbsDir, request.url, name => pendingThumbReader?.(name));
    if (!hit) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(hit.bytes), {
      headers: {
        'content-type': hit.mimeType,
        'cache-control': 'public, max-age=31536000, immutable'
      }
    });
  });
}

function extensionForMimeSubtype(subtype: string): '.png' | '.jpg' | '.webp' | '.gif' {
  const lower = subtype.toLowerCase();
  if (lower === 'jpeg' || lower === 'jpg') return '.jpg';
  if (lower === 'webp') return '.webp';
  if (lower === 'gif') return '.gif';
  return '.png';
}

/** Loads `entries.json` and losslessly migrates any legacy `data:image/...;base64,...` thumbnails to `thumbs/`. */
export function loadAndMigrateClipboardEntries(
  directory: string,
  regenerateThumb?: (imagePath: string) => Buffer | null
): { entries: ClipboardEntry[]; migratedCount: number; thumbFiles: string[] } {
  const statePath = join(directory, 'entries.json');
  const thumbsDir = join(directory, THUMBS_DIR_NAME);
  try {
    mkdirSync(thumbsDir, { recursive: true, mode: 0o700 });
  } catch {
    // Keep reading entries.json even if thumbs/ cannot be created yet.
  }
  if (!existsSync(statePath)) return { entries: [], migratedCount: 0, thumbFiles: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return { entries: [], migratedCount: 0, thumbFiles: [] };
  }
  if (!Array.isArray(parsed)) return { entries: [], migratedCount: 0, thumbFiles: [] };
  let migratedCount = 0;
  const entries = parsed
    .filter((entry): entry is ClipboardEntry => Boolean(entry && /^[a-f0-9-]{36}$/i.test(entry.id) && ['text', 'image', 'files'].includes(entry.kind) && typeof entry.text === 'string'))
    .filter(entry => entry.kind !== 'image' || (entry.imagePath === join(directory, `${entry.id}.png`) && existsSync(entry.imagePath)))
    .map(entry => {
      if (entry.kind !== 'image' || !entry.imagePath) return entry;
      const imagePath = entry.imagePath;
      let next = entry;
      if (!next.imageBytes && existsSync(imagePath)) {
        try {
          next = { ...next, imageBytes: statSync(imagePath).size };
        } catch {
          // Ignore stat failure and preserve the entry.
        }
      }
      const thumb = next.imageThumbnail;
      if (typeof thumb === 'string' && thumb.startsWith(`${CLIPBOARD_THUMB_SCHEME}://`)) {
        const resolved = resolveClipboardThumbPath(thumbsDir, thumb);
        if (resolved && existsSync(resolved.filePath)) return next;
      }
      if (typeof thumb === 'string') {
        const dataMatch = thumb.match(LEGACY_DATA_THUMB_RE);
        if (dataMatch) {
          const ext = extensionForMimeSubtype(dataMatch[1]);
          const raw = Buffer.from(dataMatch[2].replace(/\s+/g, ''), 'base64');
          if (raw.byteLength > 0) {
            const fileName = `${next.id}${ext}`;
            try {
              writeFileAtomic(join(thumbsDir, fileName), raw);
              migratedCount++;
              return { ...next, imageThumbnail: clipboardThumbUrl(fileName) };
            } catch {
              // Preserve the entry with its original data: thumbnail if disk write fails.
              return next;
            }
          }
        }
      }
      try {
        const fallback = regenerateThumb?.(imagePath);
        if (fallback && fallback.byteLength > 0) {
          const fileName = `${next.id}.png`;
          writeFileAtomic(join(thumbsDir, fileName), fallback);
          migratedCount++;
          return { ...next, imageThumbnail: clipboardThumbUrl(fileName) };
        }
      } catch {
        // Ignore thumbnail regeneration / write failure and preserve the entry.
      }
      return next;
    });
  if (migratedCount > 0) {
    try {
      writeFileAtomic(statePath, JSON.stringify(entries));
    } catch {
      // Keep the in-memory entries even if persisting the migrated state fails.
    }
  }
  let thumbFiles: string[] = [];
  try {
    thumbFiles = readdirSync(thumbsDir)
      .filter(name => UUID_THUMB_RE.test(name))
      .map(name => join(thumbsDir, name));
  } catch {
    thumbFiles = [];
  }
  return { entries, migratedCount, thumbFiles };
}

const SENSITIVE_APPS = /^(?:com\.agilebits\.onepassword(?:[0-9]|\.|$)|com\.1password(?:\.|$)|com\.bitwarden(?:\.|$)|com\.apple\.Passwords$|com\.apple\.keychainaccess$|org\.keepassxc\.keepassxc$|com\.lastpass(?:\.|$)|com\.keepassx(?:\.|$))/i;

/** Both copy translation and history must apply this before reading clipboard payloads. */
export function isSensitiveCopy(bundleId: string, concealed: boolean): boolean { return concealed || SENSITIVE_APPS.test(bundleId); }

export interface ClipboardCopyEvent { entry: ClipboardEntry; pid: number; changeCount: number; timestamp: number; markdown?: string }
export interface ClipboardHistoryPanelDeps {
  check: (event: IpcMainEvent | IpcMainInvokeEvent) => void;
  pinImage: (image: NativeImage, title?: string) => Promise<void>;
  pinText: (text: string, title?: string) => Promise<void>;
  noteText: (text: string, sourceApp?: string) => void | Promise<void>;
  noteImage?: (imagePath: string, alt: string, sourceApp?: string) => void | Promise<void>;
  translateText: (text: string) => void;
  askAi: (payload: { kind: 'text'; text: string } | { kind: 'image'; imagePath: string }) => void;
  settings: () => Settings;
  onCopy?: (event: ClipboardCopyEvent) => void;
  onHistoryError?: (message: string) => void;
  ax?: Partial<NativeAx>;
  directory?: string;
  idleMs?: number;
}

export class ClipboardHistoryPanel {
  private win: BrowserWindow | null = null;
  private winReady: Promise<void> | null = null;
  private opening = false;
  private readonly idle: IdleWindowTimer;
  private readonly ax: Partial<NativeAx>;
  private readonly directory: string;
  private readonly thumbsDir: string;
  private readonly statePath: string;
  private state: ClipboardWindowState;
  private changeCount = -1;
  private targetPid = 0;
  private polling = false;
  private writing = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private quitting = false;
  private pendingImages = new Map<string, Buffer>();
  private pendingThumbs = new Map<string, Buffer>();
  private imageHashes = new Map<string, string>();
  private knownImages = new Set<string>();
  private knownThumbs = new Set<string>();
  private persistence: Promise<void> = Promise.resolve();

  constructor(fonts: ClipboardWindowState['fonts'], private readonly deps: ClipboardHistoryPanelDeps) {
    app.on('before-quit', () => { this.quitting = true; if (this.timer) clearInterval(this.timer); });
    this.ax = deps.ax ?? (process.env.LASSO_DATA_ROOT ? {} : nativeAx());
    this.directory = deps.directory ?? join(app.getPath('userData'), 'clipboard-history');
    this.thumbsDir = join(this.directory, THUMBS_DIR_NAME);
    this.statePath = join(this.directory, 'entries.json');
    try {
      mkdirSync(this.thumbsDir, { recursive: true, mode: 0o700 });
    } catch {
      // Allow read-only startup without crashing; loadAndMigrateClipboardEntries preserves entries.json.
    }
    const loaded = loadAndMigrateClipboardEntries(this.directory, imagePath => {
      const img = nativeImage.createFromPath(imagePath);
      if (img.isEmpty()) return null;
      const size = img.getSize();
      return img.resize({ width: Math.min(640, size.width) }).toPNG();
    });
    this.state = { entries: loaded.entries, pinnedOnTop: false, fonts };
    for (const entry of this.state.entries) {
      if (entry.kind === 'image' && entry.imagePath === join(this.directory, `${entry.id}.png`)) {
        this.knownImages.add(entry.imagePath);
      }
    }
    for (const thumbPath of loaded.thumbFiles) this.knownThumbs.add(thumbPath);
    pendingThumbReader = fileName => this.pendingThumbs.get(fileName);
    this.idle = new IdleWindowTimer({
      delayMs: () => this.deps.idleMs ?? DEFAULT_CLIPBOARD_IDLE_MS,
      isHidden: () => Boolean(this.win && !this.win.isDestroyed() && !this.win.isVisible()),
      isBusy: () => Boolean(this.opening || this.writing > 0 || this.pendingImages.size > 0 || this.pendingThumbs.size > 0),
      destroy: () => {
        const win = this.win;
        if (!win || win.isVisible() || this.opening) return;
        this.win = null;
        this.winReady = null;
        if (!win.isDestroyed()) win.destroy();
      }
    });
    const { check } = deps;
    ipcMain.handle('clipboard-history:state', event => { check(event); return this.snapshot(); });
    ipcMain.handle('clipboard-history:act', (event, req: Parameters<IslandAPI['clipboardAct']>[0]) => { check(event); return this.act(req); });
    ipcMain.on('clipboard-history:close', event => { check(event); this.close(); });
    if (this.ax.pasteboardMeta) {
      this.changeCount = this.ax.pasteboardMeta().changeCount;
      this.timer = setInterval(() => { void this.poll().catch(error => console.error('剪贴板历史采集失败', error)); }, 200);
      this.timer.unref();
    }
  }

  get window(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  private async ensureWindow(): Promise<BrowserWindow> {
    if (!this.win || this.win.isDestroyed()) {
      const win = createIslandWindow(WIN_W, WIN_H, { focusable: true });
      this.win = win;
      win.setMovable(true);
      win.setAlwaysOnTop(this.state.pinnedOnTop, 'floating');
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      win.on('show', () => this.idle.sync());
      win.on('hide', () => this.idle.sync());
      win.on('close', event => {
        if (!this.quitting) {
          event.preventDefault();
          this.close();
        }
      });
      win.on('closed', () => {
        if (this.win === win) {
          this.win = null;
          this.winReady = null;
          this.idle.cancel();
        }
      });
      win.on('blur', () => { if (!this.state.pinnedOnTop) this.close(); });
      win.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && (input.key === 'Escape' || (input.meta && input.key.toLowerCase() === 'w'))) {
          event.preventDefault();
          this.close();
        }
      });
      this.winReady = win.loadFile(join(__dirname, 'renderer/index.html'), { query: { surface: 'clipboard' } }).catch(error => {
        if (!win.isDestroyed()) win.destroy();
        throw error;
      });
    }
    if (this.winReady) await this.winReady;
    return this.win!;
  }

  private maxItems(): number {
    const raw = this.deps.settings().clipboardMaxItems;
    return typeof raw === 'number' && raw >= 20 ? Math.min(1000, Math.round(raw)) : 200;
  }

  snapshot(): ClipboardWindowState { return structuredClone(this.state); }

  open(sourcePid?: number) {
    if (this.quitting) return;
    const current = this.window;
    if (!current?.isVisible() || sourcePid !== undefined) {
      const pid = sourcePid ?? this.ax.frontmostApp?.().pid ?? 0;
      this.targetPid = Number.isInteger(pid) && pid > 0 && pid !== process.pid ? pid : 0;
    }
    const cursor = screen.getCursorScreenPoint();
    void this.presentAt(cursor);
  }

  private async presentAt(cursor: Point) {
    this.opening = true;
    this.idle.cancel();
    try {
      const win = await this.ensureWindow();
      if (this.quitting || win.isDestroyed()) return;
      const area = screen.getDisplayNearestPoint(cursor).workArea;
      win.setPosition(
        Math.round(Math.max(area.x, Math.min(cursor.x - WIN_W / 2, area.x + area.width - WIN_W))),
        Math.round(Math.max(area.y, Math.min(cursor.y + 12, area.y + area.height - WIN_H)))
      );
      win.setAlwaysOnTop(this.state.pinnedOnTop, 'floating');
      win.show();
      win.focus();
      this.publish(true);
    } catch (error) {
      console.error('剪贴板历史窗口未能打开', error);
    } finally {
      this.opening = false;
      this.idle.sync();
    }
  }

  close() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide();
      this.idle.sync();
    }
  }

  /** Use for all Lasso writes so history and copy translation ignore the same changeCount. */
  ignoreCurrentCopy() { this.changeCount = this.ax.pasteboardMeta?.().changeCount ?? this.changeCount; }

  async selectionMarkdown(pid: number): Promise<string | null> {
    const source = this.ax.frontmostApp?.();
    if (this.writing || !source || (source.pid !== pid && source.pid !== process.pid) || (source.pid === pid && isSensitiveCopy(source.bundleId, false))) {
      console.warn('[selection-markdown] skipped', { pid, writing: this.writing, frontPid: source?.pid ?? 0 });
      return null;
    }
    ++this.writing;
    try { return await readSelectionMarkdown(pid, this.ax); }
    finally { this.ignoreCurrentCopy(); --this.writing; this.idle.sync(); }
  }

  async replaceSelection(source: SelectionSource | undefined, text: string): Promise<void> {
    await replaceSelectedText(source, text, this.ax);
  }

  private retained(entries: ClipboardEntry[]): ClipboardEntry[] {
    const ordinaryLimit = this.maxItems();
    let ordinary = 0;
    return entries.filter(item => item.favorite || ++ordinary <= ordinaryLimit);
  }

  private imageHash(entry: ClipboardEntry): string | undefined {
    const cached = this.imageHashes.get(entry.id);
    if (cached) return cached;
    let bytes = this.pendingImages.get(entry.id);
    if (!bytes && entry.imagePath) {
      try { bytes = readFileSync(entry.imagePath); } catch { return; }
    }
    if (!bytes) return;
    const hash = createHash('sha256').update(bytes).digest('hex');
    this.imageHashes.set(entry.id, hash);
    return hash;
  }

  sync?: ClipSync;

  setOnlinePeers(peers: LanPeerTarget[]) {
    this.state.onlinePeers = peers;
    this.publish();
  }

  syncKey(entry: ClipboardEntry, manual = false): string | undefined {
    if (entry.kind === 'files' || isSensitiveCopy(entry.sourceBundleId, false)) return;
    if (entry.kind === 'image' && (entry.imageBytes ?? 0) > (manual ? 100 : 10) * 1024 * 1024) return;
    if (entry.syncKey) return entry.syncKey;
    const digest = entry.kind === 'image' ? this.imageHash(entry) : createHash('sha256').update(entry.text).digest('hex');
    if (digest) return entry.syncKey = entry.kind + ':' + digest;
  }

  syncEntries(limit: number, favorites = true) {
    const result = new Map<string, ClipboardEntry>();
    let ordinary = 0;
    for (const entry of this.state.entries) {
      const key = this.syncKey(entry);
      if (!key) continue;
      const existing = result.get(key);
      if (existing) {
        if (entry.favorite && !existing.favorite) {
          result.set(key, {
            ...existing,
            favorite: true,
            updatedAt: Math.max(existing.updatedAt ?? existing.createdAt, entry.updatedAt ?? entry.createdAt)
          });
        }
        continue;
      }
      const include = entry.favorite ? favorites : ordinary < limit;
      if (!entry.favorite && ordinary < limit) ordinary++;
      if (include) result.set(key, entry);
    }
    return result;
  }

  entriesForSyncKeys(keys: ReadonlySet<string>): Map<string, ClipboardEntry[]> {
    const map = new Map<string, ClipboardEntry[]>();
    for (const entry of this.state.entries) {
      const key = this.syncKey(entry);
      if (!key || !keys.has(key)) continue;
      const list = map.get(key);
      if (list) list.push(entry);
      else map.set(key, [entry]);
    }
    return map;
  }

  hasFavoriteSyncKey(key: string): boolean {
    return this.state.entries.some(entry => entry.favorite && this.syncKey(entry) === key);
  }

  async syncBytes(entry: ClipboardEntry, thumbnail = false): Promise<Buffer> {
    if (entry.kind === 'text') return Buffer.from(entry.text);
    if (!entry.imagePath) throw Error('不支持发送这条记录');
    if (thumbnail && entry.imageThumbnail) {
      const thumb = await readClipboardThumbFile(this.thumbsDir, entry.imageThumbnail, name => this.pendingThumbs.get(name));
      if (thumb) return thumb.bytes;
    }
    return this.pendingImages.get(entry.id) ?? readFile(entry.imagePath);
  }

  mergeSyncStates(changes: Map<string, ClipState>, persist = true) {
    let changed = false;
    const maxLocalByKey = new Map<string, number>();
    for (const entry of this.state.entries) {
      const key = this.syncKey(entry);
      if (!key || !changes.has(key)) continue;
      const t = entry.updatedAt ?? entry.createdAt;
      maxLocalByKey.set(key, Math.max(maxLocalByKey.get(key) ?? 0, t));
    }
    const starredKeys = new Set<string>();
    this.state.entries = this.state.entries.filter(entry => {
      const key = this.syncKey(entry);
      const state = key ? changes.get(key) : undefined;
      if (!key || !state || state.updatedAt < (maxLocalByKey.get(key) ?? 0)) return true;
      changed = true;
      entry.updatedAt = state.updatedAt;
      if (state.deletedAt) return false;
      const nextFav = state.favorite && !starredKeys.has(key);
      if (nextFav) starredKeys.add(key);
      entry.favorite = nextFav;
      return true;
    });
    if (changed && persist) { void this.persist().catch(() => {}); this.publish(); }
  }

  async receiveSync(info: ClipInfo, bytes: Buffer, write: boolean) {
    const entry = info.syncKey.startsWith('image:')
      ? this.recordImage(bytes, undefined, info)
      : this.recordText(bytes.toString(), info);
    if (!entry) throw Error('剪贴板内容无效');
    if (write && this.state.entries[0] === entry) await this.writeEntry(entry);
  }

  private pushEntry(entry: ClipboardEntry, png?: Buffer, thumb?: { fileName: string; bytes: Buffer }): ClipboardEntry {
    if (png) this.imageHashes.set(entry.id, createHash('sha256').update(png).digest('hex'));
    const head = this.state.entries[0];
    if (!entry.originDeviceId && head && head.kind === entry.kind && Math.abs(entry.createdAt - head.createdAt) < 1000) {
      if ((entry.kind === 'text' && head.text === entry.text) || (entry.kind === 'image' && this.imageHash(head) === this.imageHash(entry))) {
        this.imageHashes.delete(entry.id);
        return head;
      }
    }
    if (png) this.pendingImages.set(entry.id, png);
    if (thumb) this.pendingThumbs.set(thumb.fileName, thumb.bytes);
    if (entry.originDeviceId) {
      if (entry.syncKey && this.hasFavoriteSyncKey(entry.syncKey)) entry.favorite = true;
      const rest = this.state.entries.filter(item => this.syncKey(item) !== entry.syncKey);
      this.state.entries = this.retained([entry, ...rest].sort((a, b) => b.createdAt - a.createdAt));
    } else {
      this.state.entries = this.retained([entry, ...this.state.entries]);
      this.sync?.copied(entry);
    }
    void this.persist().catch(() => {});
    this.publish();
    return entry;
  }

  async recordScreenshot(png: Buffer) {
    this.ignoreCurrentCopy();
    await new Promise<void>(resolve => setImmediate(resolve));
    this.recordImage(png);
  }

  private recordImage(png: Buffer, previewTitle?: string, info?: ClipInfo): ClipboardEntry | null {
    if (this.quitting) return null;
    const image = nativeImage.createFromBuffer(png);
    if (image.isEmpty()) return null;
    const size = image.getSize(), id = randomUUID(), imagePath = join(this.directory, `${id}.png`);
    const thumbName = `${id}.png`;
    const thumbBytes = image.resize({ width: Math.min(640, size.width) }).toPNG();
    const entry: ClipboardEntry = {
      id,
      kind: 'image',
      text: '',
      preview: previewTitle || `图片 ${size.width} × ${size.height}`,
      charCount: 0,
      lineCount: 0,
      imagePath,
      imageWidth: size.width,
      imageHeight: size.height,
      imageBytes: png.byteLength,
      imageThumbnail: clipboardThumbUrl(thumbName),
      sourceBundleId: 'local.mac-ai-prompt',
      sourceAppName: 'Lasso',
      sourceAppIcon: applicationIcon('local.mac-ai-prompt'),
      createdAt: Date.now(),
      favorite: false,
      ...info
    };
    return this.pushEntry(entry, png, { fileName: thumbName, bytes: thumbBytes });
  }

  recordText(text: string, info?: ClipInfo): ClipboardEntry | null {
    if (this.quitting || !text.trim()) return null;
    const entry: ClipboardEntry = {
      id: randomUUID(),
      kind: 'text',
      text,
      preview: text.replace(/\s+/g, ' ').slice(0, 240),
      charCount: Array.from(text).length,
      lineCount: text.split(/\r\n|\r|\n/).length,
      sourceBundleId: 'local.mac-ai-prompt',
      sourceAppName: 'Lasso',
      sourceAppIcon: applicationIcon('local.mac-ai-prompt'),
      createdAt: Date.now(),
      favorite: false,
      ...info
    };
    return this.pushEntry(entry);
  }

  async writeText(text: string, options?: { transient?: boolean }) {
    ++this.writing;
    try { await withClipboardAccess(() => clipboard.writeText(text)); }
    finally { this.ignoreCurrentCopy(); --this.writing; this.idle.sync(); }
    if (!options?.transient) this.recordText(text);
  }

  async writeImage(image: NativeImage, options?: { transient?: boolean; title?: string }) {
    if (image.isEmpty()) throw Error('图片内容为空');
    const png = image.toPNG();
    ++this.writing;
    try {
      await withClipboardAccess(() => clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]));
    } finally {
      this.ignoreCurrentCopy();
      --this.writing;
      this.idle.sync();
    }
    if (!options?.transient) this.recordImage(png, options?.title);
  }

  async poll(): Promise<ClipboardEntry | null> {
    if (this.polling || this.writing || this.quitting) return null;
    const meta = this.ax.pasteboardMeta?.();
    if (!meta || meta.changeCount === this.changeCount) return null;
    this.changeCount = meta.changeCount;
    const source = this.ax.frontmostApp?.();
    const isSelf = source?.pid === process.pid;
    const ephemeral = Boolean(meta.concealed || meta.transient);
    if (!source || ephemeral || (!isSelf && isSensitiveCopy(source.bundleId, ephemeral))) return null;
    this.polling = true;
    try {
      const timestamp = Date.now(), id = randomUUID();
      const bundleId = isSelf ? 'local.mac-ai-prompt' : source.bundleId;
      const appName = isSelf ? 'Lasso' : source.name;
      const common = {
        id, text: '', preview: '', charCount: 0, lineCount: 0, sourceBundleId: bundleId,
        sourceAppName: appName, sourceAppIcon: applicationIcon(bundleId), createdAt: timestamp, favorite: false
      };
      const items = await clipboard.read();
      if (!this.copyStillCurrent(meta.changeCount)) return null;
      const files = await this.readFiles(items);
      if (!this.copyStillCurrent(meta.changeCount)) return null;
      let entry: ClipboardEntry;
      let markdown: string | undefined;
      let imagePng: Buffer | undefined;
      let imageThumb: { fileName: string; bytes: Buffer } | undefined;
      if (files.length) {
        const text = files.join('\n');
        const label = files.length === 1 ? basename(files[0]) : `${basename(files[0])} 等 ${files.length} 个文件`;
        entry = { ...common, kind: 'files', files, text, preview: label, charCount: text.length, lineCount: files.length };
      } else if (items.some(item => item.types.some(type => type.startsWith('image/')))) {
        const type = items.some(item => item.types.includes('image/png')) ? 'image/png' : items.flatMap(item => item.types).find(type => type.startsWith('image/'))!;
        const image = nativeImage.createFromBuffer(await this.readData(items, type));
        if (image.isEmpty()) return null;
        const png = image.toPNG();
        imagePng = png;
        const size = image.getSize(), imagePath = join(this.directory, `${id}.png`);
        const thumbName = `${id}.png`;
        imageThumb = { fileName: thumbName, bytes: image.resize({ width: Math.min(640, size.width) }).toPNG() };
        entry = {
          ...common,
          kind: 'image',
          preview: `图片 ${size.width} × ${size.height}`,
          imagePath,
          imageWidth: size.width,
          imageHeight: size.height,
          imageBytes: png.byteLength,
          imageThumbnail: clipboardThumbUrl(thumbName)
        };
        if (!this.copyStillCurrent(meta.changeCount)) return null;
      } else {
        const [plainBuf, htmlBuf, publicHtmlBuf] = await Promise.all([
          this.readData(items, 'text/plain'),
          this.readData(items, 'text/html'),
          this.readData(items, 'electron application/osclipboard;format="public.html"')
        ]);
        const text = plainBuf.toString('utf8');
        if (!text.trim()) return null;
        const html = (htmlBuf.length ? htmlBuf : publicHtmlBuf).toString('utf8');
        if (html.trim()) markdown = selectionMarkdown(text, html);
        entry = { ...common, kind: 'text', text, preview: text.replace(/\s+/g, ' ').slice(0, 240), charCount: Array.from(text).length, lineCount: text.split(/\r\n|\r|\n/).length };
      }
      if (!this.copyStillCurrent(meta.changeCount)) return null;
      entry = this.pushEntry(entry, imagePng, imageThumb);
      if (!isSelf) {
        this.deps.onCopy?.({ entry: structuredClone(entry), pid: source.pid, changeCount: meta.changeCount, timestamp, markdown });
      }
      return entry;
    } finally { this.polling = false; }
  }

  async act(req: Parameters<IslandAPI['clipboardAct']>[0]): Promise<{ error: string | null }> {
    try {
      if (!req || typeof req.action !== 'string') throw Error('剪贴板操作无效');
      if (req.action === 'set-pinned') {
        this.state.pinnedOnTop = Boolean(req.pinned);
        this.window?.setAlwaysOnTop(this.state.pinnedOnTop, 'floating');
        this.publish();
        return { error: null };
      }
      if (req.action === 'clear-all') {
        const removed = this.state.entries.filter(e => !e.favorite);
        this.state.entries = this.state.entries.filter(e => e.favorite);
        this.sync?.reconcileKeys(removed);
        const saved = this.persist();
        this.publish();
        await saved;
        return { error: null };
      }
      const entry = this.state.entries.find(item => item.id === req.id);
      if (!entry) throw Error('剪贴板条目不存在');
      if (req.action === 'send-peer') {
        if (!this.sync) throw Error('未启用局域网同步');
        await this.sync.manual(entry, req.peerId);
      } else if (req.action === 'copy' || req.action === 'paste' || req.action === 'paste-plain') {
        if ((req.action === 'paste' || req.action === 'paste-plain') && !this.targetPid) throw Error('没有可回贴的原应用');
        if (req.action === 'paste-plain') {
          ++this.writing;
          try { await withClipboardAccess(() => clipboard.writeText(entry.text || entry.preview)); }
          finally { this.ignoreCurrentCopy(); --this.writing; this.idle.sync(); }
        } else {
          await this.writeEntry(entry);
        }
        if (req.action === 'paste' || req.action === 'paste-plain') {
          this.close();
          if (!this.ax.pasteToProcess?.(this.targetPid)) throw Error('未能回贴到原应用，请检查辅助功能权限');
        }
      } else if (req.action === 'toggle-fav') {
        entry.favorite = !entry.favorite;
        this.state.entries = this.retained(this.state.entries);
        this.sync?.reconcileKeys([entry]);
        const saved = this.persist();
        this.publish();
        await saved;
      } else if (req.action === 'delete') {
        this.state.entries = this.state.entries.filter(item => item.id !== entry.id);
        this.sync?.reconcileKeys([entry]);
        const saved = this.persist();
        this.publish();
        await saved;
      } else if (req.action === 'pin') {
        if (entry.kind === 'image' && entry.imagePath) await this.deps.pinImage(this.imageForEntry(entry), entry.preview);
        else await this.deps.pinText(entry.text, entry.sourceAppName);
      } else if (req.action === 'note') {
        if (entry.kind === 'image' && entry.imagePath && existsSync(entry.imagePath) && this.deps.noteImage) {
          await this.deps.noteImage(entry.imagePath, entry.preview, entry.sourceAppName);
        } else {
          const content = entry.kind === 'image' && entry.imagePath
            ? `![${entry.preview}](data:image/png;base64,${(this.pendingImages.get(entry.id) ?? readFileSync(entry.imagePath)).toString('base64')})`
            : entry.text;
          await this.deps.noteText(content, entry.sourceAppName);
        }
      } else if (req.action === 'translate') {
        if (!entry.text.trim()) throw Error('当前条目没有可翻译的文本');
        if (!this.state.pinnedOnTop) this.close();
        this.deps.translateText(entry.text);
      } else if (req.action === 'ask-ai') {
        if (!this.state.pinnedOnTop) this.close();
        if (entry.kind === 'image' && this.pendingImages.has(entry.id)) await this.persist();
        if (entry.kind === 'image' && entry.imagePath && existsSync(entry.imagePath)) {
          this.deps.askAi({ kind: 'image', imagePath: entry.imagePath });
        } else if (entry.text.trim()) {
          this.deps.askAi({ kind: 'text', text: entry.text });
        } else {
          throw Error('当前条目为空');
        }
      } else {
        throw Error('不支持的剪贴板操作');
      }
      return { error: null };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  updateSettings(settings: Settings) {
    this.state.fonts = appearanceOf(settings);
    const retained = this.retained(this.state.entries);
    if (retained.length !== this.state.entries.length) {
      this.state.entries = retained;
      void this.persist().catch(() => {});
    }
    this.publish();
  }

  destroy() {
    this.quitting = true;
    this.idle.dispose();
    if (this.timer) clearInterval(this.timer);
    if (pendingThumbReader) pendingThumbReader = null;
    ipcMain.removeHandler('clipboard-history:state');
    ipcMain.removeHandler('clipboard-history:act');
    ipcMain.removeAllListeners('clipboard-history:close');
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
    this.winReady = null;
  }

  private async readFiles(items: ClipboardItem[]): Promise<string[]> {
    const formats = items.flatMap(item => item.types);
    const filenamesType = formats.find(type => type === 'NSFilenamesPboardType' || type === 'electron application/osclipboard;format="NSFilenamesPboardType"');
    if (filenamesType) {
      const payload = await this.readData(items, filenamesType);
      if (payload.length) {
        const files: unknown = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: payload, encoding: 'utf8', timeout: 1000, maxBuffer: 8 * 1024 * 1024 }));
        return Array.isArray(files) ? files.filter((file): file is string => typeof file === 'string' && file.startsWith('/')) : [];
      }
    }
    const format = ['text/uri-list', 'electron application/osclipboard;format="public.file-url"', 'public.file-url'].find(type => formats.includes(type));
    if (!format) return [];
    return (await this.readData(items, format)).toString('utf8').split(/[\r\n\0]+/).filter(line => line.startsWith('file://')).map(line => fileURLToPath(line));
  }

  private async readData(items: ClipboardItem[], type: string): Promise<Buffer> {
    const item = items.find(item => item.types.includes(type));
    if (!item) return Buffer.alloc(0);
    const value = await item.getType(type);
    return 'arrayBuffer' in value ? Buffer.from(await value.arrayBuffer()) : Buffer.alloc(0);
  }

  private copyStillCurrent(changeCount: number): boolean {
    const current = this.ax.pasteboardMeta?.();
    return !this.quitting && !this.writing && this.changeCount === changeCount && current?.changeCount === changeCount && !current.concealed && !current.transient;
  }

  private async writeEntry(entry: ClipboardEntry) {
    ++this.writing;
    try { await withClipboardAccess(async () => {
      if (entry.kind === 'image' && entry.imagePath) {
        const image = this.imageForEntry(entry);
        if (image.isEmpty()) throw Error('历史图片已不存在');
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
      } else if (entry.kind === 'files' && entry.files?.length) {
        await clipboard.write([new ClipboardItem({ 'text/uri-list': entry.files.map(file => pathToFileURL(file).href).join('\r\n') })]);
      } else {
        await clipboard.writeText(entry.text);
      }
    }); } finally { this.ignoreCurrentCopy(); --this.writing; this.idle.sync(); }
  }

  private imageForEntry(entry: ClipboardEntry): NativeImage {
    const pending = this.pendingImages.get(entry.id);
    return pending ? nativeImage.createFromBuffer(pending) : nativeImage.createFromPath(entry.imagePath!);
  }

  private persist(): Promise<void> {
    const entries = structuredClone(this.state.entries);
    const images = new Map(entries.flatMap(entry => {
      const bytes = this.pendingImages.get(entry.id);
      return bytes ? [[entry.id, bytes] as const] : [];
    }));
    const thumbs = new Map(entries.flatMap(entry => {
      const resolved = entry.imageThumbnail ? resolveClipboardThumbPath(this.thumbsDir, entry.imageThumbnail) : null;
      if (!resolved) return [];
      const bytes = this.pendingThumbs.get(resolved.fileName);
      return bytes ? [[resolved.fileName, bytes] as const] : [];
    }));
    const saved = this.persistence.then(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      for (const [id, bytes] of images) {
        const path = join(this.directory, `${id}.png`);
        if (!this.knownImages.has(path)) await writeFileAtomicAsync(path, bytes);
        this.knownImages.add(path);
      }
      if (thumbs.size > 0) {
        await mkdir(this.thumbsDir, { recursive: true, mode: 0o700 });
      }
      for (const [fileName, bytes] of thumbs) {
        const path = join(this.thumbsDir, fileName);
        if (!this.knownThumbs.has(path)) await writeFileAtomicAsync(path, bytes);
        this.knownThumbs.add(path);
      }
      await writeFileAtomicAsync(this.statePath, JSON.stringify(entries));
      const liveImages = new Set(entries.flatMap(entry => entry.kind === 'image' && entry.imagePath ? [entry.imagePath] : []));
      for (const path of this.knownImages) if (!liveImages.has(path)) {
        await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
        this.knownImages.delete(path);
      }
      const liveThumbs = new Set(entries.flatMap(entry => {
        const resolved = entry.kind === 'image' && entry.imageThumbnail ? resolveClipboardThumbPath(this.thumbsDir, entry.imageThumbnail) : null;
        return resolved ? [resolved.filePath] : [];
      }));
      for (const path of this.knownThumbs) if (!liveThumbs.has(path)) {
        await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
        this.knownThumbs.delete(path);
      }
      for (const [id, bytes] of images) if (this.pendingImages.get(id) === bytes) this.pendingImages.delete(id);
      for (const [fileName, bytes] of thumbs) if (this.pendingThumbs.get(fileName) === bytes) this.pendingThumbs.delete(fileName);
      const current = new Set(this.state.entries.map(entry => entry.id));
      const currentThumbNames = new Set(this.state.entries.flatMap(entry => {
        const resolved = entry.imageThumbnail ? resolveClipboardThumbPath(this.thumbsDir, entry.imageThumbnail) : null;
        return resolved ? [resolved.fileName] : [];
      }));
      for (const id of this.pendingImages.keys()) if (!current.has(id)) this.pendingImages.delete(id);
      for (const fileName of this.pendingThumbs.keys()) if (!currentThumbNames.has(fileName)) this.pendingThumbs.delete(fileName);
      for (const id of this.imageHashes.keys()) if (!current.has(id)) this.imageHashes.delete(id);
      this.idle.sync();
    });
    this.persistence = saved.catch(error => {
      const message = '剪贴板历史保存失败：' + (error instanceof Error ? error.message : String(error));
      console.error(message);
      this.deps.onHistoryError?.(message);
    });
    return saved;
  }

  async flush(): Promise<void> { await this.persistence; }

  private publish(force = false) {
    const win = this.window;
    if (!win || (!force && !win.isVisible())) return;
    win.webContents.send('clipboard-history:changed', this.snapshot());
  }
}
