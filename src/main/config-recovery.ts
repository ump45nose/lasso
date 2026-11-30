import { copyFileSync, constants, existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from './files';

/** Read/backup/write errors propagate. Only JSON parsing and the supplied pure validation recover. */
export function readRecoverableConfig<T>(path: string, decode: (raw: unknown) => T, defaults: () => T, recovered?: (message: string) => void): T {
  if (!existsSync(path)) return defaults();
  const contents = readFileSync(path, 'utf8');
  let value: T;
  try {
    value = decode(JSON.parse(contents));
  } catch {
    const backup = `${path}.corrupt-${Date.now()}-${randomUUID()}.bak`;
    copyFileSync(path, backup, constants.COPYFILE_EXCL);
    value = defaults();
    writeFileAtomic(path, JSON.stringify(value, null, 2) + '\n');
    recovered?.(`${basename(path)} 已恢复默认值，原文件保留为 ${basename(backup)}`);
  }
  return value;
}
