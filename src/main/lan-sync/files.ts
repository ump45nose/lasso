import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import { basename, join, parse } from 'node:path';
import type { Frame, Link } from './wire';

export function safeName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    !!name.trim() &&
    !/[\\/:\x00-\x1f]/.test(name) &&
    name !== '.' &&
    name !== '..' &&
    basename(name) === name &&
    Buffer.byteLength(name) <= 255
  );
}

export async function sendFiles(link: Link, paths: string[]) {
  let sent = 0;
  for (const path of paths) {
    if (!(await lstat(path)).isFile()) continue;
    const name = basename(path);
    if (!safeName(name)) throw Error('文件名无效');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) continue;
      const digest = createHash('sha256');
      await link.send({ type: 'file-start', name, length: info.size });
      try {
        for await (const chunk of file.createReadStream({ highWaterMark: 256 * 1024, autoClose: false })) {
          digest.update(chunk);
          await link.send({ type: 'file-chunk' }, chunk);
        }
        const hash = digest.digest('hex');
        // Only one file per link is in flight. Confirm publication before reporting success.
        await new Promise<void>((resolve, reject) => {
          const finish = (error?: Error) => {
            clearTimeout(timeout);
            link.socket.off('close', closed);
            link.acknowledge = undefined;
            if (error) reject(error);
            else resolve();
          };
          const closed = () => finish(Error('传输中断，文件未确认'));
          const timeout = setTimeout(() => finish(Error('接收设备没有确认文件')), 60000);
          link.socket.once('close', closed);
          link.acknowledge = (received) => {
            if (received === hash) finish();
          };
          void link.send({ type: 'file-end', hash }).catch(finish);
        });
        sent++;
      } catch (error) {
        link.socket.destroy();
        throw error;
      }
    } finally {
      await file.close();
    }
  }
  return sent;
}

export class FileReceiver {
  private current?: {
    file: FileHandle;
    temp: string;
    dir: string;
    name: string;
    length: number;
    bytes: number;
    digest: ReturnType<typeof createHash>;
  };
  async close() {
    const state = this.current;
    if (!state) return;
    this.current = undefined;
    try {
      await state.file.close();
    } finally {
      await unlink(state.temp);
    }
  }
  async receive({ header: h, data }: Frame, dir: string) {
    const state = this.current;
    if (h.type === 'file-start') {
      if (state || !safeName(h.name) || typeof h.length !== 'number' || !Number.isSafeInteger(h.length) || h.length < 0)
        throw Error('文件名或长度无效');
      await mkdir(dir, { recursive: true });
      const temp = join(dir, '.' + randomUUID() + '.lasso-part');
      const file = await open(temp, 'wx', 0o600);
      this.current = { file, temp, dir, name: h.name, length: h.length, bytes: 0, digest: createHash('sha256') };
      return;
    }
    if (!state) throw Error('文件传输未开始');
    if (h.type === 'file-chunk') {
      if (!data.length || state.bytes + data.length > state.length) throw Error('文件长度无效');
      await state.file.writeFile(data);
      state.bytes += data.length;
      state.digest.update(data);
      return;
    }
    if (h.type !== 'file-end' || state.bytes !== state.length || state.digest.digest('hex') !== h.hash)
      throw Error('文件完整性校验失败');
    await state.file.close();
    const { name, ext } = parse(state.name);
    // link(2) publishes the finished file atomically without overwriting a racing download.
    for (let suffix = 0; ; suffix++) {
      const target = suffix ? name + '-' + suffix + ext : state.name;
      try {
        await link(state.temp, join(state.dir, target));
        await this.close();
        return target;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }
}
