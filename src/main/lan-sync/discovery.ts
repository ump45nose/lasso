import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { LanPeerTarget } from '../../shared/lan-sync';
import { uuid } from './wire';

const service = '_lasso-sync._tcp';
export type Found = LanPeerTarget & { host: string; port: number };

// dns-sd keeps each lookup alive and reports address/port changes until a Remove event.
export function discover(
  self: LanPeerTarget,
  port: number,
  update: (id: string, found?: Found) => void,
  error: (reason: Error) => void
) {
  const children = new Set<ChildProcess>(),
    lookups = new Map<string, ChildProcess>();
  let stopped = false;
  function run(args: string[], line?: (text: string) => void) {
    const child = spawn('/usr/bin/dns-sd', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    children.add(child);
    child.on('error', error);
    child.once('exit', (code) => {
      children.delete(child);
      if (!stopped && !child.killed && code) error(Error('局域网发现进程意外退出'));
    });
    const output = createInterface({ input: child.stdout });
    if (line)
      output.on('line', (text) => {
        if (!stopped && !child.killed) line(text);
      });
    return child;
  }
  run(['-R', self.deviceId, service, 'local.', String(port), 'name=' + Buffer.from(self.deviceName).toString('hex')]);
  run(['-B', service, 'local.'], (line) => {
    const match = line.match(/\b(Add|Rmv)\s+\S+\s+(\d+)\s+local\.\s+_lasso-sync\._tcp\.?\s+([a-f\d-]+)\s*$/i);
    if (!match) return;
    const [, action, iface, id] = match;
    if (!uuid(id) || id === self.deviceId) return;
    const key = id + ':' + iface;
    if (action === 'Rmv') {
      lookups.get(key)?.kill();
      lookups.delete(key);
      if (![...lookups.keys()].some((k) => k.startsWith(id + ':'))) update(id);
      return;
    }
    if (lookups.has(key)) return;
    let host = '',
      port = 0;
    lookups.set(
      key,
      run(['-L', id, service, 'local.'], (text) => {
        const address = text.match(/can be reached at (\S+?)\.?(?::)(\d+)/);
        if (address) {
          host = address[1];
          port = Number(address[2]);
        }
        const name = text.match(/\bname=([a-f\d]+)/i);
        if (name && host && port)
          update(id, { deviceId: id, deviceName: Buffer.from(name[1], 'hex').toString().slice(0, 64), host, port });
      })
    );
  });
  return () => {
    stopped = true;
    for (const child of children) child.kill();
  };
}
