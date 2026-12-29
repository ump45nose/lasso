import { app, clipboard, ClipboardItem, ipcMain, nativeImage, protocol, screen, shell } from 'electron';
import type { BrowserWindow, Display, IpcMainEvent, IpcMainInvokeEvent, NativeImage, Point, Rectangle } from 'electron';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendExcerpt, appearanceOf, type EdgeNotesState, type IslandState, type NotesResizeEdge, type Settings } from '../shared/contracts';
import { writeFileAtomic } from './files';
import { IdleWindowTimer } from './idle-sleep';
import { createIslandWindow } from './island-window';
import { fitToWorkArea } from './position';

const NOTES_W = 448, NOTES_H = 528;
const DEFAULT_NOTES_IDLE_MS = Number(process.env.LASSO_SUITE_IDLE_MS) > 0 ? Number(process.env.LASSO_SUITE_IDLE_MS) : 90_000;
const NOTES_MIN_W = 360, NOTES_MIN_H = 320;
const RESIZE_EDGES = new Set<NotesResizeEdge>(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']);
const SCRATCHPAD = 'Scratchpad.md';
const ASSETS_DIR = 'assets';
const MAX_NOTE_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_NOTE_IMAGE_PIXELS = 40_000_000;

export const NOTE_ASSET_SCHEME = 'lasso-note';

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
};

export function registerNoteAssetScheme() {
  protocol.registerSchemesAsPrivileged([
    { scheme: NOTE_ASSET_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
  ]);
}

/** Serves only image files directly inside the note assets directory. */
export function serveNoteAssets(notesDir: string) {
  const assetsDir = join(notesDir, ASSETS_DIR);
  protocol.handle(NOTE_ASSET_SCHEME, async request => {
    const url = new URL(request.url);
    if (url.hostname !== ASSETS_DIR) return new Response(null, { status: 404 });
    const name = decodeURIComponent(url.pathname.slice(1));
    const type = IMAGE_MIME_BY_EXT[extname(name).toLowerCase()];
    if (!type || !name || basename(name) !== name) return new Response(null, { status: 404 });
    try {
      return new Response(await readFile(join(assetsDir, name)), {
        headers: {
          'content-type': type,
          'cache-control': 'public, max-age=31536000, immutable'
        }
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

export function resolveNotesFolder(): string {
  const folder = process.env.LASSO_DATA_ROOT
    ? join(app.getPath('userData'), 'notes')
    : join(homedir(), 'Documents/LassoNotes');
  mkdirSync(folder, { recursive: true });
  const scratchPath = join(folder, SCRATCHPAD);
  if (!existsSync(scratchPath)) writeFileSync(scratchPath, '# 随手记\n\n', 'utf8');
  return folder;
}

function detectImageExtension(bytes: Buffer): '.png' | '.jpg' | '.gif' | '.webp' | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return '.png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg';
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) return '.gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  return null;
}

function formatImageStamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function saveImageBufferToAssets(notesDir: string, input: Buffer | Uint8Array): { relativePath: string; filePath: string } {
  const raw = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (raw.byteLength === 0 || raw.byteLength > MAX_NOTE_IMAGE_BYTES) {
    throw new Error('图片内容为空或超过 32 MB 限制');
  }

  let ext = detectImageExtension(raw);
  let output = raw;
  if (ext === '.png' || ext === '.jpg') {
    const decoded = nativeImage.createFromBuffer(raw);
    const size = decoded.getSize();
    if (decoded.isEmpty() || size.width < 1 || size.height < 1 || size.width * size.height > MAX_NOTE_IMAGE_PIXELS) {
      throw new Error('图片内容无效或尺寸过大');
    }
  } else if (!ext) {
    const decoded = nativeImage.createFromBuffer(raw);
    const size = decoded.getSize();
    if (decoded.isEmpty() || size.width < 1 || size.height < 1 || size.width * size.height > MAX_NOTE_IMAGE_PIXELS) {
      throw new Error('不支持的图片格式或图片内容无效');
    }
    output = decoded.toPNG();
    ext = '.png';
  }

  const assetsDir = join(notesDir, ASSETS_DIR);
  mkdirSync(assetsDir, { recursive: true });
  const stamp = formatImageStamp();
  let fileName = '';
  let filePath = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    fileName = `img-${stamp}-${randomBytes(3).toString('hex')}${ext}`;
    filePath = join(assetsDir, fileName);
    try {
      writeFileSync(filePath, output, { flag: 'wx' });
      return { relativePath: `${ASSETS_DIR}/${fileName}`, filePath };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('保存便签图片失败');
}

async function readClipboardData(items: ClipboardItem[], type: string): Promise<Buffer> {
  const item = items.find(entry => entry.types.includes(type));
  if (!item) return Buffer.alloc(0);
  const value = await item.getType(type);
  return 'arrayBuffer' in value ? Buffer.from(await value.arrayBuffer()) : Buffer.alloc(0);
}

async function readClipboardFiles(items: ClipboardItem[]): Promise<string[]> {
  const formats = items.flatMap(item => item.types);
  const filenamesType = formats.find(type => type === 'NSFilenamesPboardType' || type === 'electron application/osclipboard;format="NSFilenamesPboardType"');
  if (filenamesType) {
    const payload = await readClipboardData(items, filenamesType);
    if (payload.length) {
      try {
        const files: unknown = JSON.parse(
          execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
            input: payload,
            encoding: 'utf8',
            timeout: 1000,
            maxBuffer: 8 * 1024 * 1024
          })
        );
        return Array.isArray(files) ? files.filter((file): file is string => typeof file === 'string' && file.startsWith('/')) : [];
      } catch {
        return [];
      }
    }
  }
  const format = ['text/uri-list', 'electron application/osclipboard;format="public.file-url"', 'public.file-url'].find(type => formats.includes(type));
  if (!format) return [];
  return (await readClipboardData(items, format))
    .toString('utf8')
    .split(/[\r\n\0]+/)
    .filter(line => line.startsWith('file://'))
    .map(line => fileURLToPath(line));
}

async function readClipboardImagePayload(): Promise<Buffer | null> {
  const items = await clipboard.read();
  const files = await readClipboardFiles(items);
  if (files.length > 0) {
    const imageFile = files.find(file => Boolean(IMAGE_MIME_BY_EXT[extname(file).toLowerCase()]) && existsSync(file) && statSync(file).isFile());
    if (!imageFile) return null;
    const info = statSync(imageFile);
    if (info.size === 0 || info.size > MAX_NOTE_IMAGE_BYTES) throw new Error('图片文件为空或超过 32 MB 限制');
    return readFileSync(imageFile);
  }

  const preferredTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const matchedType = preferredTypes.find(type => items.some(item => item.types.includes(type)))
    ?? items.flatMap(item => item.types).find(type => type.startsWith('image/'));
  if (matchedType) {
    const data = await readClipboardData(items, matchedType);
    if (data.length > 0) return data;
  }

  return null;
}

function resolveNoteImageSource(notesDir: string, src: string): { kind: 'file'; filePath: string } | { kind: 'data'; bytes: Buffer; ext: string } {
  const trimmed = src.trim();
  const dataMatch = /^data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(trimmed);
  if (dataMatch) {
    const ext = dataMatch[1].toLowerCase() === 'jpeg' ? '.jpg' : `.${dataMatch[1].toLowerCase()}`;
    return { kind: 'data', bytes: Buffer.from(dataMatch[2], 'base64'), ext };
  }
  const normalized = trimmed.replace(/^\.\//, '');
  if (!normalized.startsWith(`${ASSETS_DIR}/`)) throw new Error('只支持操作当前便签目录内的图片');
  const fileName = normalized.slice(ASSETS_DIR.length + 1);
  if (!fileName || basename(fileName) !== fileName || !IMAGE_MIME_BY_EXT[extname(fileName).toLowerCase()]) {
    throw new Error('便签图片路径无效');
  }
  const filePath = join(notesDir, ASSETS_DIR, fileName);
  if (!existsSync(filePath) || !statSync(filePath).isFile()) throw new Error('图片文件不存在，可能已被移动或删除');
  return { kind: 'file', filePath };
}

function loadNativeImageFromSource(source: { kind: 'file'; filePath: string } | { kind: 'data'; bytes: Buffer; ext: string }): NativeImage {
  const bytes = source.kind === 'file' ? readFileSync(source.filePath) : source.bytes;
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) throw new Error('当前图片格式暂不支持直接复制或贴图，请用系统预览打开');
  return image;
}

export interface EdgeNotesDeps {
  check: (event: IpcMainEvent | IpcMainInvokeEvent) => void;
  toast: (text: string, badge?: string) => void;
  onPinImage: (image: NativeImage) => Promise<void>;
  writeDraftClipboard: (text: string) => Promise<void>;
  onDraftStatus: (failure?: string) => void;
  writeClipboardImage?: (image: NativeImage) => Promise<void>;
  settings: () => Settings;
  idleMs?: number;
}

export class EdgeNotes {
  private win: BrowserWindow | null = null;
  private ready: Promise<void> | null = null;
  private openSeq = 0;
  private readonly idle: IdleWindowTimer;
  private state: Omit<EdgeNotesState, 'notes'>;
  private boundsByDisplay = new Map<number, Rectangle>();
  private lastSize = { width: NOTES_W, height: NOTES_H };
  private resizeDrag: { edge: NotesResizeEdge; cursor: Point; bounds: Rectangle; workArea: Rectangle } | null = null;
  private quitting = false;
  private saveErrors = new Map<string, string>();
  private drafts = new Map<string, string>();
  private watcher: FSWatcher | null = null;
  private diskTimer: ReturnType<typeof setTimeout> | null = null;

  get window(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  constructor(fonts: IslandState['fonts'], private deps: EdgeNotesDeps) {
    app.on('before-quit', () => { this.quitting = true; });
    const notesDir = resolveNotesFolder();
    const shortcut = deps.settings().actionShortcuts?.['toggle-notes'] ?? 'Alt+N';
    this.state = {
      open: false,
      focused: false,
      pinnedOnTop: true,
      activeFile: SCRATCHPAD,
      scratchpadRevision: 0,
      content: '',
      files: [],
      notesDir,
      shortcut,
      fonts
    };
    this.reload();
    this.watchNotesFolder();
    this.idle = new IdleWindowTimer({
      delayMs: () => deps.idleMs ?? DEFAULT_NOTES_IDLE_MS,
      isHidden: () => Boolean(this.win && !this.win.isDestroyed() && !this.win.isVisible() && !this.state.open),
      isBusy: () => Boolean(this.state.open || this.resizeDrag || this.drafts.size > 0 || this.saveErrors.size > 0),
      destroy: () => {
        const win = this.win;
        if (!win || win.isVisible() || this.state.open || this.drafts.size > 0 || this.saveErrors.size > 0) return;
        this.win = null;
        this.ready = null;
        if (!win.isDestroyed()) win.destroy();
      }
    });

    const { check } = deps;
    ipcMain.handle('notes:state', event => {
      check(event);
      return this.snapshot();
    });
    ipcMain.on('notes:open', (event, open: boolean) => {
      check(event);
      this.toggleDrawer(Boolean(open));
    });
    ipcMain.handle('notes:select', (event, name: string) => {
      check(event);
      this.reload();
      const file = this.noteFile(name);
      if (!file) return;
      this.state.activeFile = file;
      this.reload();
      this.publish();
      return this.snapshot();
    });
    ipcMain.handle('notes:copy-draft', async (event, text: string) => {
      check(event);
      if (typeof text !== 'string') throw Error('便签内容无效');
      await deps.writeDraftClipboard(text);
    });
    ipcMain.handle('notes:save', (event, name: string, content: string, revision?: number) => {
      check(event);
      if (typeof content !== 'string') throw new Error('便签内容无效');
      const file = this.noteFile(name);
      if (!file) return;
      // An excerpt may have arrived while the editor's save was in flight.
      if (file === SCRATCHPAD && revision !== undefined && revision !== this.state.scratchpadRevision) return 'stale';
      this.saveContent(file, content);
    });
    ipcMain.handle('notes:create', (event, title?: string) => {
      check(event);
      const stamp = new Date().toISOString().slice(5, 16).replace(/[:T]/g, '-');
      const id = title?.trim().replace(/\.md$/i, '').replace(/[^a-zA-Z0-9一-龥_-]/g, '-') || `Note-${stamp}`;
      let file = `${id}.md`;
      for (let suffix = 2; existsSync(join(this.state.notesDir, file)); suffix++) file = `${id}-${suffix}.md`;
      writeFileSync(join(this.state.notesDir, file), `# ${title?.trim().replace(/\.md$/i, '') || file.slice(0, -3)}\n\n`, { encoding: 'utf8', flag: 'wx' });
      this.onNotesChanged?.();
      this.state.activeFile = file;
      this.reload();
      this.publish();
    });
    ipcMain.handle('notes:rename', (event, name: string, nextTitle: string) => {
      check(event);
      this.reload();
      const file = this.noteFile(name);
      if (!file) return { error: '便签不存在' };
      if (file === SCRATCHPAD) return { error: 'Scratchpad.md 不能重命名' };
      if (typeof nextTitle !== 'string') return { error: '请输入新的笔记名称' };
      const cleaned = nextTitle
        .trim()
        .replace(/\.md$/i, '')
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
        .replace(/^\.+/, '')
        .trim();
      if (!cleaned) return { error: '请输入有效的笔记名称' };
      const nextFile = `${cleaned}.md`;
      if (basename(nextFile) !== nextFile) return { error: '笔记名称包含非法路径字符' };
      if (nextFile.toLowerCase() === SCRATCHPAD.toLowerCase()) return { error: '不能重命名为 Scratchpad.md' };
      if (nextFile === file) return { state: this.snapshot(), error: null };
      const conflict = this.state.files.some(existing => existing !== file && existing.toLowerCase() === nextFile.toLowerCase());
      const sourcePath = join(this.state.notesDir, file);
      const targetPath = join(this.state.notesDir, nextFile);
      if (conflict || (nextFile.toLowerCase() !== file.toLowerCase() && existsSync(targetPath))) {
        return { error: `已存在同名笔记「${nextFile}」` };
      }
      try {
        renameSync(sourcePath, targetPath);
        this.onNotesChanged?.();
      } catch (error) {
        return { error: error instanceof Error ? error.message : '重命名失败' };
      }
      const draft = this.drafts.get(file);
      if (draft !== undefined) {
        this.drafts.delete(file);
        this.drafts.set(nextFile, draft);
        const reason = this.saveErrors.get(file);
        this.saveErrors.delete(file);
        if (reason) this.saveErrors.set(nextFile, reason);
        this.deps.onDraftStatus();
      }
      if (this.state.activeFile === file) this.state.activeFile = nextFile;
      this.reload();
      this.publish();
      return { state: this.snapshot(), error: null };
    });
    ipcMain.handle('notes:delete', (event, name: string) => {
      check(event);
      const file = this.noteFile(name);
      if (!file) throw new Error('便签不存在');
      if (file === SCRATCHPAD) throw new Error('不能删除 Scratchpad.md');
      unlinkSync(join(this.state.notesDir, file));
      this.onNotesChanged?.();
      if (this.saveErrors.delete(file)) this.deps.onDraftStatus();
      this.drafts.delete(file);
      if (this.state.activeFile === file) this.state.activeFile = SCRATCHPAD;
      this.reload();
      this.publish();
      return this.snapshot();
    });
    ipcMain.handle('notes:set-pinned', (event, pinned: boolean) => {
      check(event);
      this.state.pinnedOnTop = Boolean(pinned);
      this.window?.setAlwaysOnTop(this.state.pinnedOnTop, 'floating');
      this.publish();
      return this.snapshot();
    });
    ipcMain.handle('notes:pin', async (event, name: string) => {
      check(event);
      const file = this.noteFile(name);
      const win = this.window;
      if (!file || !win) return;
      const [contentW, contentH] = win.getContentSize();
      const image = await win.webContents.capturePage({
        x: 14,
        y: 14,
        width: Math.max(1, contentW - 28),
        height: Math.max(1, contentH - 28)
      });
      if (!image.isEmpty()) {
        await this.deps.onPinImage(image);
        this.deps.toast(`已将「${file.replace(/\.md$/i, '')}」钉为桌面贴图`, 'Pin');
      }
    });
    ipcMain.on('notes:resize-start', (event, edge: NotesResizeEdge) => {
      check(event);
      const win = this.window;
      if (!win || !RESIZE_EDGES.has(edge)) return;
      const bounds = win.getBounds();
      const workArea = screen.getDisplayMatching(bounds).workArea;
      this.resizeDrag = { edge, cursor: screen.getCursorScreenPoint(), bounds, workArea };
    });
    ipcMain.on('notes:resize-move', event => {
      check(event);
      const win = this.window;
      if (!this.resizeDrag || !win) return;
      const { edge, cursor: startCursor, bounds, workArea } = this.resizeDrag;
      const cursor = screen.getCursorScreenPoint();
      const dx = cursor.x - startCursor.x;
      const dy = cursor.y - startCursor.y;
      const minW = Math.min(NOTES_MIN_W, workArea.width);
      const minH = Math.min(NOTES_MIN_H, workArea.height);
      let x = bounds.x;
      let y = bounds.y;
      let width = bounds.width;
      let height = bounds.height;
      if (edge.includes('e')) {
        const maxW = Math.max(minW, workArea.x + workArea.width - bounds.x);
        width = Math.max(minW, Math.min(bounds.width + dx, maxW));
      } else if (edge.includes('w')) {
        const right = bounds.x + bounds.width;
        const maxW = Math.max(minW, right - workArea.x);
        width = Math.max(minW, Math.min(bounds.width - dx, maxW));
        x = right - width;
      }
      if (edge.includes('s')) {
        const maxH = Math.max(minH, workArea.y + workArea.height - bounds.y);
        height = Math.max(minH, Math.min(bounds.height + dy, maxH));
      } else if (edge.includes('n')) {
        const bottom = bounds.y + bounds.height;
        const maxH = Math.max(minH, bottom - workArea.y);
        height = Math.max(minH, Math.min(bounds.height - dy, maxH));
        y = bottom - height;
      }
      win.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }, false);
    });
    ipcMain.on('notes:resize-end', event => {
      check(event);
      if (!this.resizeDrag) return;
      this.resizeDrag = null;
      const win = this.window;
      if (win) {
        const bounds = win.getBounds();
        const display = screen.getDisplayMatching(bounds);
        this.boundsByDisplay.set(display.id, bounds);
        this.lastSize = { width: bounds.width, height: bounds.height };
      }
      this.idle.sync();
    });
    ipcMain.handle('notes:save-image', (event, payload: { bytes: Uint8Array; name?: string; mimeType?: string }) => {
      check(event);
      if (!payload || !(payload.bytes instanceof Uint8Array)) throw new Error('图片数据无效');
      const saved = saveImageBufferToAssets(this.state.notesDir, payload.bytes);
      this.onNotesChanged?.();
      return { relativePath: saved.relativePath };
    });
    ipcMain.handle('notes:paste-clipboard-image', async event => {
      check(event);
      const bytes = await readClipboardImagePayload();
      if (!bytes) return null;
      const saved = saveImageBufferToAssets(this.state.notesDir, bytes);
      this.onNotesChanged?.();
      return { relativePath: saved.relativePath };
    });
    ipcMain.handle('notes:copy-image', async (event, src: string) => {
      check(event);
      try {
        const source = resolveNoteImageSource(this.state.notesDir, src);
        const image = loadNativeImageFromSource(source);
        if (this.deps.writeClipboardImage) {
          await this.deps.writeClipboardImage(image);
        } else {
          const png = image.toPNG();
          await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]);
        }
        this.deps.toast('已复制图片', 'Copy');
        return { error: null };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    });
    ipcMain.handle('notes:open-image', async (event, src: string, action: 'open' | 'pin') => {
      check(event);
      try {
        const source = resolveNoteImageSource(this.state.notesDir, src);
        if (action === 'pin') {
          const image = loadNativeImageFromSource(source);
          await this.deps.onPinImage(image);
          this.deps.toast('已将图片钉为桌面贴图', 'Pin');
          return { error: null };
        }
        if (action === 'open') {
          let targetPath = '';
          if (source.kind === 'file') {
            targetPath = source.filePath;
          } else {
            const tempPath = join(app.getPath('temp'), `lasso-note-preview-${randomBytes(4).toString('hex')}${source.ext}`);
            writeFileSync(tempPath, source.bytes, { mode: 0o600 });
            targetPath = tempPath;
          }
          const openError = await shell.openPath(targetPath);
          if (openError) throw new Error(openError);
          return { error: null };
        }
        throw new Error('不支持的图片操作');
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    });

  }

  private async ensureWindow(): Promise<BrowserWindow> {
    this.idle.cancel();
    if (!this.win || this.win.isDestroyed()) {
      const win = createIslandWindow(NOTES_W, NOTES_H, { focusable: true });
      this.win = win;
      win.setMovable(true);
      win.setResizable(true);
      win.setMinimumSize(NOTES_MIN_W, NOTES_MIN_H);
      win.setAlwaysOnTop(this.state.pinnedOnTop, 'floating');
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      win.on('close', event => {
        if (!this.quitting) {
          event.preventDefault();
          this.hideDrawer();
        }
      });
      win.on('show', () => this.idle.sync());
      win.on('hide', () => this.idle.sync());
      win.on('focus', () => {
        this.state.focused = true;
        this.publish();
      });
      win.on('blur', () => {
        this.state.focused = false;
        this.publish();
      });
      const rememberBounds = () => {
        if (win.isDestroyed() || !this.state.open) return;
        const bounds = win.getBounds();
        const display = screen.getDisplayMatching(bounds);
        this.boundsByDisplay.set(display.id, bounds);
        this.lastSize = { width: bounds.width, height: bounds.height };
      };
      win.on('moved', rememberBounds);
      win.on('resized', rememberBounds);
      win.on('closed', () => {
        if (this.win === win) {
          this.win = null;
          this.ready = null;
          this.idle.cancel();
        }
      });
      win.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown' || !input.meta || input.control || input.alt || input.shift) return;
        const key = input.key.toLowerCase();
        if (key === 'w') {
          event.preventDefault();
          this.hideDrawer();
        } else if (key === 'n') {
          event.preventDefault();
          win.webContents.send('notes:new');
        }
      });
      this.ready = win.loadFile(join(__dirname, 'renderer/index.html'), { query: { surface: 'edge-notes' } }).catch(error => {
        if (!win.isDestroyed()) win.destroy();
        throw error;
      });
    }
    await this.ready;
    return this.win!;
  }

  place(display: Display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())) {
    const win = this.window;
    if (!win) return;
    const area = display.workArea;
    const saved = this.boundsByDisplay.get(display.id);
    const width = Math.max(Math.min(NOTES_MIN_W, area.width), Math.min(saved?.width ?? this.lastSize.width, area.width));
    const height = Math.max(Math.min(NOTES_MIN_H, area.height), Math.min(saved?.height ?? this.lastSize.height, area.height));
    const target: Rectangle = saved
      ? { x: saved.x, y: saved.y, width, height }
      : { x: area.x + area.width - width - 24, y: area.y + 44, width, height };
    win.setBounds(fitToWorkArea(target, area));
  }

  fitOnScreen() {
    const win = this.window;
    if (!win || !this.state.open) return;
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const fitted = fitToWorkArea(bounds, display.workArea);
    if (fitted.x !== bounds.x || fitted.y !== bounds.y || fitted.width !== bounds.width || fitted.height !== bounds.height) {
      win.setBounds(fitted);
    }
  }

  latestFailure() {
    const last = Array.from(this.saveErrors).at(-1);
    return last ? { file: last[0], message: last[1] } : null;
  }

  async openDrawer(file?: string) {
    if (this.quitting) return;
    if (file && this.drafts.has(file)) this.state.activeFile = file;
    const targetDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const wasVisible = Boolean(this.window?.isVisible());
    this.reload();
    this.state.open = true;
    this.state.focused = true;
    const seq = ++this.openSeq;
    const win = await this.ensureWindow();
    if (this.quitting || seq !== this.openSeq || !this.state.open || win.isDestroyed()) {
      this.idle.sync();
      return;
    }
    if (!wasVisible) this.place(targetDisplay);
    this.publish(undefined, true);
    win.show();
    win.focus();
    this.idle.sync();
  }

  hideDrawer() {
    this.openSeq++;
    this.resizeDrag = null;
    this.state.open = false;
    this.state.focused = false;
    const win = this.window;
    if (win) {
      this.publish(undefined, true);
      win.hide();
    }
    this.idle.sync();
  }

  toggleDrawer(open = !this.state.open) {
    if (open) void this.openDrawer();
    else this.hideDrawer();
  }

  appendScratchpad(text: string, sourceApp?: string) {
    if (!text.trim()) return;
    const path = join(this.state.notesDir, SCRATCHPAD);
    const latest = this.drafts.get(SCRATCHPAD) ?? (existsSync(path) ? readFileSync(path, 'utf8') : '# 随手记\n');
    const now = new Date(), pad = (value: number) => String(value).padStart(2, '0');
    const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const header = `## 摘录 ${timeStr}${sourceApp ? ` · ${sourceApp}` : ''}`;
    const excerpt = `${header}\n${text.trim()}\n`;
    this.state.scratchpadRevision++;
    this.saveContent(SCRATCHPAD, appendExcerpt(latest, excerpt), excerpt);
    this.deps.toast('已追加到 Scratchpad', 'Note');
  }

  appendScratchpadImage(imagePath: string, alt = '', sourceApp?: string) {
    if (!existsSync(imagePath)) throw new Error('图片文件不存在');
    const saved = saveImageBufferToAssets(this.state.notesDir, readFileSync(imagePath));
    this.onNotesChanged?.();
    const safeAlt = alt.replace(/[\[\]\r\n]/g, ' ').trim();
    this.appendScratchpad(`![${safeAlt}](${saved.relativePath})`, sourceApp);
  }

  updateSettings(settings: Settings) {
    this.state.fonts = appearanceOf(settings);
    this.state.shortcut = settings.actionShortcuts?.['toggle-notes'] ?? '';
    this.publish();
  }

  destroy() {
    this.quitting = true;
    this.idle.dispose();
    if (this.diskTimer) clearTimeout(this.diskTimer);
    this.watcher?.close();
    this.watcher = null;
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
    this.ready = null;
  }

  private noteFile(name: string): string | undefined {
    return this.state.files.find(file => file === name || file.replace(/\.md$/i, '') === name);
  }

  private saveContent(file: string, content: string, appendedExcerpt?: string) {
    this.drafts.set(file, content);
    if (this.state.activeFile === file) this.state.content = content;
    try {
      writeFileAtomic(join(this.state.notesDir, file), content);
      this.onNotesChanged?.();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const reason = code === 'ENOSPC' ? '磁盘空间不足' : code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? '这个位置没有写入权限' : code === 'ENOENT' ? '保存位置不存在' : '无法写入文件，请检查保存位置';
      const first = this.saveErrors.get(file) !== reason;
      this.saveErrors.delete(file);
      this.saveErrors.set(file, reason);
      this.deps.onDraftStatus(first ? '便签保存失败' : undefined);
      this.publish(appendedExcerpt, true);
      this.idle.sync();
      throw Error(reason + '，草稿已保留');
    }
    this.drafts.delete(file);
    if (this.saveErrors.delete(file)) this.deps.onDraftStatus();
    this.publish(appendedExcerpt);
    this.idle.sync();
  }

  onNotesChanged?: () => void;

  refreshFromSync() {
    const previous = this.state.content;
    this.reload();
    if (this.state.activeFile === SCRATCHPAD && previous !== this.state.content) this.state.scratchpadRevision++;
    this.publish(undefined, true);
  }

  // Notes are plain files that other apps (editors, sync tools) may change while the drawer is open.
  // Pick those edits up so the next save builds on them instead of overwriting them.
  private watchNotesFolder() {
    try {
      this.watcher = watch(this.state.notesDir, (_event, name) => {
        if (name && !name.endsWith('.md')) return;
        if (this.diskTimer) clearTimeout(this.diskTimer);
        this.diskTimer = setTimeout(() => {
          this.diskTimer = null;
          this.refreshFromDisk();
        }, 150);
      });
      this.watcher.on('error', error => {
        console.warn('[notes] folder watch stopped', error.message);
        this.watcher?.close();
        this.watcher = null;
      });
    } catch (error) {
      console.warn('[notes] folder watch unavailable', (error as Error).message);
    }
  }

  private refreshFromDisk() {
    if (this.quitting) return;
    const { activeFile, content } = this.state;
    const files = this.state.files.join('\n');
    try {
      this.reload();
    } catch (error) {
      console.warn('[notes] reload after disk change', (error as Error).message);
      return;
    }
    if (activeFile === this.state.activeFile && content === this.state.content && files === this.state.files.join('\n')) return;
    this.publish(undefined, true);
    this.onNotesChanged?.();
  }

  private reload() {
    let diskFiles: string[];
    try {
      diskFiles = readdirSync(this.state.notesDir)
        .filter(name => name.endsWith('.md') && statSync(join(this.state.notesDir, name)).isFile())
        .sort((a, b) => (a === SCRATCHPAD ? -1 : b === SCRATCHPAD ? 1 : a.localeCompare(b)));
    } catch (error) {
      if (!this.drafts.size) throw error;
      diskFiles = [];
    }
    this.state.files = [...new Set([...diskFiles, ...this.drafts.keys()])];
    if (!this.state.files.includes(this.state.activeFile)) {
      this.state.activeFile = this.state.files.includes(SCRATCHPAD) ? SCRATCHPAD : this.state.files[0] ?? SCRATCHPAD;
    }
    this.state.content = this.drafts.get(this.state.activeFile) ?? readFileSync(join(this.state.notesDir, this.state.activeFile), 'utf8');
  }

  private snapshot(): EdgeNotesState {
    const notes = this.state.files.flatMap(fileName => {
      const path = join(this.state.notesDir, fileName);
      const draft = this.drafts.get(fileName);
      try {
        return [{ fileName, content: draft ?? readFileSync(path, 'utf8'), updatedAt: statSync(path).mtimeMs }];
      } catch {
        return draft === undefined ? [] : [{ fileName, content: draft, updatedAt: 0 }];
      }
    });
    return { ...this.state, activeSaveError: this.saveErrors.get(this.state.activeFile), files: [...this.state.files], notes, unsavedFiles: [...this.drafts.keys()] };
  }

  private publish(appendedExcerpt?: string, force = false) {
    const win = this.window;
    if (win && (force || win.isVisible() || this.drafts.size > 0 || this.saveErrors.size > 0)) {
      win.webContents.send('notes:changed', { ...this.snapshot(), appendedExcerpt });
    }
  }
}
