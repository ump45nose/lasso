import { renameSync, writeFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
/** Owner-only because several callers store credentials. */
export function writeFileAtomic(path: string, data: string | Buffer) {
  writeFileSync(path + '.tmp', data, { mode: 0o600 }); renameSync(path + '.tmp', path);
}

/** Callers serialize replacements of the same file; separate temporary names avoid collisions. */
export async function writeFileAtomicAsync(path: string, data: string | Buffer) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}
