import { app, clipboard, ClipboardItem, ipcMain, nativeImage, screen } from 'electron';
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, NativeImage } from 'electron';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appearanceOf, type ClipboardEntry, type ClipboardWindowState, type IslandAPI, type Settings } from '../shared/contracts';
import { applicationIcon } from './app-icons';
import { writeFileAtomicAsync } from './files';
import { createIslandWindow } from './island-window';
import { nativeAx, type NativeAx } from './native-ax';
import { readSelectionMarkdown, selectionMarkdown } from './selection-markdown';
import { withClipboardAccess } from './clipboard-access';
import { replaceSelectedText, type SelectionSource } from './selection-replacement';

const WIN_W = 708, WIN_H = 508;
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
}

export class ClipboardHistoryPanel {
  readonly window: BrowserWindow;
  private readonly ax: Partial<NativeAx>;
  private readonly directory = join(app.getPath('userData'), 'clipboard-history');
  private readonly statePath = join(this.directory, 'entries.json');
  private state: ClipboardWindowState;
  private changeCount = -1;
  private targetPid = 0;
  private polling = false;
  private writing = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private quitting = false;
  private pendingImages = new Map<string, Buffer>();
  private imageHashes = new Map<string, string>();
  private knownImages = new Set<string>();
  private persistence: Promise<void> = Promise.resolve();

  constructor(fonts: ClipboardWindowState['fonts'], private readonly deps: ClipboardHistoryPanelDeps) {
    app.on('before-quit', () => { this.quitting = true; if (this.timer) clearInterval(this.timer); });
    this.ax = deps.ax ?? (process.env.LASSO_DATA_ROOT ? {} : nativeAx());
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.state = { entries: this.loadEntries(), pinnedOnTop: false, fonts };
    for (const entry of this.state.entries) if (entry.kind === 'image' && entry.imagePath === join(this.directory, `${entry.id}.png`)) this.knownImages.add(entry.imagePath);
    this.window = createIslandWindow(WIN_W, WIN_H, { focusable: true });
    this.window.setMovable(true);
    this.window.setAlwaysOnTop(false);
    this.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.window.on('close', event => {
      if (!this.quitting) {
        event.preventDefault();
        this.close();
      }
    });
    this.window.on('blur', () => { if (!this.state.pinnedOnTop) this.close(); });
    this.window.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && (input.key === 'Escape' || (input.meta && input.key.toLowerCase() === 'w'))) {
        event.preventDefault();
        this.close();
      }
    });
    const { check } = deps;
    ipcMain.handle('clipboard-history:state', event => { check(event); return this.snapshot(); });
    ipcMain.handle('clipboard-history:act', (event, req: Parameters<IslandAPI['clipboardAct']>[0]) => { check(event); return this.act(req); });
    ipcMain.on('clipboard-history:close', event => { check(event); this.close(); });
    void this.window.loadFile(join(__dirname, 'renderer/index.html'), { query: { surface: 'clipboard' } });
    if (this.ax.pasteboardMeta) {
      this.changeCount = this.ax.pasteboardMeta().changeCount;
      this.timer = setInterval(() => { void this.poll().catch(error => console.error('剪贴板历史采集失败', error)); }, 200);
      this.timer.unref();
    }
  }

  private maxItems(): number {
    const raw = this.deps.settings().clipboardMaxItems;
    return typeof raw === 'number' && raw >= 20 ? Math.min(1000, Math.round(raw)) : 200;
  }

  snapshot(): ClipboardWindowState { return structuredClone(this.state); }

  open(sourcePid?: number) {
    if (this.window.isDestroyed()) return;
    if (!this.window.isVisible() || sourcePid !== undefined) {
      const pid = sourcePid ?? this.ax.frontmostApp?.().pid ?? 0;
      this.targetPid = Number.isInteger(pid) && pid > 0 && pid !== process.pid ? pid : 0;
    }
    const cursor = screen.getCursorScreenPoint(), area = screen.getDisplayNearestPoint(cursor).workArea;
    this.window.setPosition(
      Math.round(Math.max(area.x, Math.min(cursor.x - WIN_W / 2, area.x + area.width - WIN_W))),
      Math.round(Math.max(area.y, Math.min(cursor.y + 12, area.y + area.height - WIN_H)))
    );
    this.window.show();
    this.window.focus();
    this.publish();
  }

  close() { if (!this.window.isDestroyed()) this.window.hide(); }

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
    finally { this.ignoreCurrentCopy(); --this.writing; }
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

  private pushEntry(entry: ClipboardEntry, png?: Buffer): ClipboardEntry {
    if (png) this.imageHashes.set(entry.id, createHash('sha256').update(png).digest('hex'));
    const head = this.state.entries[0];
    if (head && head.kind === entry.kind && Math.abs(entry.createdAt - head.createdAt) < 1000) {
      if ((entry.kind === 'text' && head.text === entry.text) || (entry.kind === 'image' && this.imageHash(head) === this.imageHash(entry))) {
        this.imageHashes.delete(entry.id);
        return head;
      }
    }
    if (png) this.pendingImages.set(entry.id, png);
    this.state.entries = this.retained([entry, ...this.state.entries]);
    void this.persist().catch(() => {});
    this.publish();
    return entry;
  }

  async recordScreenshot(png: Buffer) {
    this.ignoreCurrentCopy();
    await new Promise<void>(resolve => setImmediate(resolve));
    this.recordImage(png);
  }

  private recordImage(png: Buffer, previewTitle?: string): ClipboardEntry | null {
    if (this.quitting) return null;
    const image = nativeImage.createFromBuffer(png);
    if (image.isEmpty()) return null;
    const size = image.getSize(), id = randomUUID(), imagePath = join(this.directory, `${id}.png`);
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
      imageThumbnail: image.resize({ width: Math.min(640, size.width) }).toDataURL(),
      sourceBundleId: 'local.mac-ai-prompt',
      sourceAppName: 'Lasso',
      sourceAppIcon: applicationIcon('local.mac-ai-prompt'),
      createdAt: Date.now(),
      favorite: false
    };
    return this.pushEntry(entry, png);
  }

  recordText(text: string): ClipboardEntry | null {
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
      favorite: false
    };
    return this.pushEntry(entry);
  }

  async writeText(text: string, options?: { transient?: boolean }) {
    ++this.writing;
    try { await withClipboardAccess(() => clipboard.writeText(text)); }
    finally { this.ignoreCurrentCopy(); --this.writing; }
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
        entry = {
          ...common,
          kind: 'image',
          preview: `图片 ${size.width} × ${size.height}`,
          imagePath,
          imageWidth: size.width,
          imageHeight: size.height,
          imageBytes: png.byteLength,
          imageThumbnail: image.resize({ width: Math.min(640, size.width) }).toDataURL()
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
      entry = this.pushEntry(entry, imagePng);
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
        this.window.setAlwaysOnTop(this.state.pinnedOnTop, 'floating');
        this.publish();
        return { error: null };
      }
      if (req.action === 'clear-all') {
        this.state.entries = this.state.entries.filter(e => e.favorite);
        const saved = this.persist();
        this.publish();
        await saved;
        return { error: null };
      }
      const entry = this.state.entries.find(item => item.id === req.id);
      if (!entry) throw Error('剪贴板条目不存在');
      if (req.action === 'copy' || req.action === 'paste' || req.action === 'paste-plain') {
        if ((req.action === 'paste' || req.action === 'paste-plain') && !this.targetPid) throw Error('没有可回贴的原应用');
        if (req.action === 'paste-plain') {
          ++this.writing;
          try { await withClipboardAccess(() => clipboard.writeText(entry.text || entry.preview)); }
          finally { this.ignoreCurrentCopy(); --this.writing; }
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
        const saved = this.persist();
        this.publish();
        await saved;
      } else if (req.action === 'delete') {
        this.state.entries = this.state.entries.filter(item => item.id !== entry.id);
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
    if (this.timer) clearInterval(this.timer);
    ipcMain.removeHandler('clipboard-history:state');
    ipcMain.removeHandler('clipboard-history:act');
    ipcMain.removeAllListeners('clipboard-history:close');
    if (!this.window.isDestroyed()) this.window.destroy();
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
    return !this.quitting && !this.window.isDestroyed() && !this.writing && this.changeCount === changeCount && current?.changeCount === changeCount && !current.concealed && !current.transient;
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
    }); } finally { this.ignoreCurrentCopy(); --this.writing; }
  }

  private loadEntries(): ClipboardEntry[] {
    if (!existsSync(this.statePath)) return [];
    try {
      const entries: unknown = JSON.parse(readFileSync(this.statePath, 'utf8'));
      if (!Array.isArray(entries)) return [];
      return entries
        .filter((entry): entry is ClipboardEntry => Boolean(entry && /^[a-f0-9-]{36}$/.test(entry.id) && ['text', 'image', 'files'].includes(entry.kind) && typeof entry.text === 'string'))
        .filter(entry => entry.kind !== 'image' || (entry.imagePath === join(this.directory, `${entry.id}.png`) && existsSync(entry.imagePath)))
        .map(entry => {
          if (entry.kind === 'image' && entry.imagePath && !entry.imageBytes && existsSync(entry.imagePath)) {
            return { ...entry, imageBytes: statSync(entry.imagePath).size };
          }
          return entry;
        });
    } catch {
      return [];
    }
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
    const saved = this.persistence.then(async () => {
      for (const [id, bytes] of images) {
        const path = join(this.directory, `${id}.png`);
        if (!this.knownImages.has(path)) await writeFileAtomicAsync(path, bytes);
        this.knownImages.add(path);
      }
      await writeFileAtomicAsync(this.statePath, JSON.stringify(entries));
      const live = new Set(entries.flatMap(entry => entry.kind === 'image' && entry.imagePath ? [entry.imagePath] : []));
      for (const path of this.knownImages) if (!live.has(path)) {
        await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
        this.knownImages.delete(path);
      }
      for (const [id, bytes] of images) if (this.pendingImages.get(id) === bytes) this.pendingImages.delete(id);
      const current = new Set(this.state.entries.map(entry => entry.id));
      for (const id of this.pendingImages.keys()) if (!current.has(id)) this.pendingImages.delete(id);
      for (const id of this.imageHashes.keys()) if (!current.has(id)) this.imageHashes.delete(id);
    });
    this.persistence = saved.catch(error => {
      const message = '剪贴板历史保存失败：' + (error instanceof Error ? error.message : String(error));
      console.error(message);
      this.deps.onHistoryError?.(message);
    });
    return saved;
  }

  async flush(): Promise<void> { await this.persistence; }
  private publish() { if (!this.window.isDestroyed()) this.window.webContents.send('clipboard-history:changed', this.snapshot()); }
}
