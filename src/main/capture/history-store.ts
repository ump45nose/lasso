import { nativeImage } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateCaptureHistoryPolicy, type CaptureHistoryItem, type CaptureHistoryPolicy, type CaptureHistoryState } from '../../shared/history-sync';
import { encodeHistoryPng } from './native';
import { validateAnnotations, type PinnedDocument } from './document';
import { writeFileAtomicAsync } from '../files';

type Entry = Omit<CaptureHistoryItem, 'thumbnailDataUrl'> & { storage: string };
interface HistoryMeta { id?: string; captureKind?: string; ocrSnippet?: string }
const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,128}$/.test(id);

/** Every index mutation and read shares one queue, including captures whose pixels are still loading. */
export class CaptureHistoryStore {
  private entries: Entry[] = [];
  private persistence: Promise<void> = Promise.resolve();
  private closing = false;
  constructor(private directory: string, private policy: () => CaptureHistoryPolicy) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, 'index.json');
    if (existsSync(path)) {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (saved.version !== 1 || !Array.isArray(saved.items) || !saved.items.every((item: Entry) => validId(item.id) && validId(item.storage) && Number.isFinite(item.createdAt) && Number.isSafeInteger(item.byteSize) && item.byteSize > 0)) throw Error('截图历史索引无效');
      this.entries = saved.items;
    }
    void this.enqueue(async () => {
      if (!existsSync(path)) await this.commit([]);
      await this.pruneNow();
      await this.cleanOrphans();
    }).catch(error => console.error('截图历史整理失败', error));
  }
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(Error('截图历史已关闭'));
    const result = this.persistence.then(operation);
    this.persistence = result.then(() => {}, () => {});
    return result;
  }
  async flush(): Promise<void> { await this.persistence; }
  close(): Promise<void> { this.closing = true; return this.flush(); }
  private index(items = this.entries): string { return JSON.stringify({ version: 1, items }) + '\n'; }
  private bytes(items = this.entries): number { return items.reduce((sum, item) => sum + item.byteSize, Buffer.byteLength(this.index(items))); }
  private async commit(items: Entry[]) {
    await writeFileAtomicAsync(join(this.directory, 'index.json'), this.index(items));
    const previous = this.entries;
    this.entries = items;
    for (const item of previous) if (!items.some(next => next.storage === item.storage)) await rm(join(this.directory, item.storage), { recursive: true, force: true });
  }
  private async cleanOrphans() {
    const live = new Set(this.entries.map(item => item.storage));
    for (const name of await readdir(this.directory)) if (name !== 'index.json' && !live.has(name)) await rm(join(this.directory, name), { recursive: true, force: true });
  }
  private retained(items: Entry[]): Entry[] {
    const policy = this.policy(); validateCaptureHistoryPolicy(policy);
    const cutoff = Date.now() - policy.maxDays * 86400000;
    const next = items.filter(item => item.createdAt >= cutoff).sort((a, b) => b.createdAt - a.createdAt).slice(0, policy.maxItems);
    while (next.length && this.bytes(next) > policy.maxBytesMB * 1024 * 1024) next.pop();
    return next;
  }
  private async pruneNow() {
    const next = this.retained(this.entries);
    if (next.length !== this.entries.length || next.some((item, index) => item !== this.entries[index])) await this.commit(next);
  }
  prune(): Promise<void> { return this.enqueue(() => this.pruneNow()); }
  async add(document: PinnedDocument | Promise<PinnedDocument>, meta: HistoryMeta = {}, encodedResult?: Buffer | Promise<Buffer>): Promise<string> {
    if (this.closing) return '';
    const policy = this.policy(); validateCaptureHistoryPolicy(policy);
    if (!policy.enabled) return Promise.resolve('');
    const id = meta.id ?? randomUUID(), storage = randomUUID(), createdAt = Date.now();
    const bound = Promise.resolve(document).then(value => ({ ...value, annotations: structuredClone(value.annotations) }));
    // Attach a handler immediately while earlier operations are still using the queue.
    void bound.catch(() => {});
    return this.enqueue(async () => {
      const value = await bound;
      if (!validId(id) || value.source.isEmpty() || value.image.isEmpty()) throw Error('截图历史图片或标识无效');
      const annotations = validateAnnotations(value.annotations, value.source, value.annotations.crop);
      const { width, height } = value.image.getSize(), ratio = Math.min(1, 240 / width, 160 / height);
      const supplied = await encodedResult;
      const sourcePng = value.source === value.image && supplied ? supplied : await encodeHistoryPng(value.source);
      const resultPng = supplied ?? (value.source === value.image ? sourcePng : await encodeHistoryPng(value.image));
      const files = { 'source.png': sourcePng, 'result.png': resultPng, 'annotations.json': Buffer.from(JSON.stringify(annotations) + '\n'), 'thumbnail.png': value.image.resize({ width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) }).toPNG() };
      const previous = this.entries.find(item => item.id === id);
      const item: Entry = { id, storage, createdAt: previous?.createdAt ?? createdAt, width, height, byteSize: Object.values(files).reduce((sum, data) => sum + data.length, 0), captureKind: meta.captureKind ?? 'rect', ocrSnippet: (meta.ocrSnippet ?? '').slice(0, 2000), hasAnnotations: annotations.objects.length > 0 || annotations.privacy.length > 0, pixelScale: value.pixelScale };
      const pending = join(this.directory, storage + '.tmp'), complete = join(this.directory, storage);
      await mkdir(pending, { mode: 0o700 });
      try {
        for (const [name, data] of Object.entries(files)) await writeFile(join(pending, name), data, { mode: 0o600 });
        await rename(pending, complete);
        await this.commit(this.retained([item, ...this.entries.filter(entry => entry.id !== id)]));
        if (!this.entries.some(entry => entry.storage === storage)) await rm(complete, { recursive: true, force: true });
      } catch (error) {
        await rm(pending, { recursive: true, force: true });
        if (!this.entries.some(entry => entry.storage === storage)) await rm(complete, { recursive: true, force: true });
        throw error;
      }
      return id;
    });
  }
  state(query = ''): Promise<CaptureHistoryState> {
    return this.enqueue(async () => {
      await this.pruneNow();
      const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const items = await Promise.all(this.entries.filter(item => words.every(word => `${item.ocrSnippet} ${item.captureKind} ${item.id}`.toLocaleLowerCase().includes(word))).map(async ({ storage, ...item }) => ({ ...item, thumbnailDataUrl: 'data:image/png;base64,' + (await readFile(join(this.directory, storage, 'thumbnail.png'))).toString('base64') })));
      return structuredClone({ items, totalBytes: this.bytes() });
    });
  }
  load(id: string): Promise<PinnedDocument> {
    return this.enqueue(async () => {
      const entry = this.entries.find(item => item.id === id);
      if (!entry) throw Error('截图历史已删除');
      const path = join(this.directory, entry.storage);
      const [sourceBytes, imageBytes, savedBytes] = await Promise.all([readFile(join(path, 'source.png')), readFile(join(path, 'result.png')), readFile(join(path, 'annotations.json'), 'utf8')]);
      const source = nativeImage.createFromBuffer(sourceBytes), image = nativeImage.createFromBuffer(imageBytes);
      if (source.isEmpty() || image.isEmpty()) throw Error('截图历史图片损坏');
      const saved = JSON.parse(savedBytes);
      return { source, image, annotations: validateAnnotations(saved, source, saved.crop), pixelScale: entry.pixelScale };
    });
  }
  delete(id: string): Promise<void> { return this.enqueue(() => this.commit(this.entries.filter(item => item.id !== id))); }
  clear(): Promise<void> { return this.enqueue(async () => { await this.commit([]); await this.cleanOrphans(); }); }
}
