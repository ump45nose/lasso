import type { SelectionContext, WritebackStatus } from '../shared/contracts';
import type { NativeAx } from './native-ax';

export type SelectionSource = NonNullable<SelectionContext['sourceSelection']>;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function captureSelectionSource(pid: number, text: string, ax: Partial<NativeAx>): SelectionSource | undefined {
  const selected = ax.captureSelectionSource?.(pid);
  const normalize = (value: string) => value.replace(/\r\n?|[\u2028\u2029]/g, '\n').trim();
  return selected && normalize(selected.text) === normalize(text) ? { pid, token: selected.token } : undefined;
}

export class SelectionWriteError extends Error {
  constructor(readonly status: Exclude<WritebackStatus, 'verified' | 'writing'>, message: string) {
    super(message);
  }
}

/** Replace once through AX and confirm the original range; never borrow the clipboard. */
export async function replaceSelectedText(source: SelectionSource | undefined, text: string, ax: Partial<NativeAx>): Promise<undefined> {
  if (!source || source.pid <= 0 || source.pid === process.pid || !ax.replaceSelectionText || !ax.selectionReplacementStatus || !ax.frontmostApp) {
    throw new SelectionWriteError('stale', '无法确认原应用选区，请重新划词；结果已保留，可复制后手动粘贴');
  }
  if (!text.trim() || text.length > 1_000_000) throw new SelectionWriteError('retry', '没有可回贴的结果');
  const front = ax.frontmostApp().pid;
  if (front !== source.pid) {
    if (front !== process.pid || !ax.activateProcess?.(source.pid)) throw new SelectionWriteError('retry', '未能返回原应用；结果已保留');
    const deadline = Date.now() + 300;
    while (ax.frontmostApp().pid !== source.pid && Date.now() < deadline) await pause(15);
  }
  if (ax.frontmostApp().pid !== source.pid) throw new SelectionWriteError('retry', '原应用已变化，未执行回贴；结果已保留');
  let status = ax.replaceSelectionText(source.pid, source.token, text);
  if (status === 'unsupported') throw new SelectionWriteError('unsupported', '当前输入框不支持安全写入并核对原选区；结果已保留，请复制后手动粘贴');
  if (status === 'attempted') throw new SelectionWriteError('unconfirmed', '本次写入已尝试，已阻止重复回贴；结果已保留，请先检查原应用');
  if (status === 'stale') throw new SelectionWriteError('stale', '原窗口或选区已变化，未执行回贴；结果已保留，请重新划词');
  const deadline = Date.now() + 600;
  while (status === 'pending' && Date.now() < deadline) {
    await pause(25);
    const observed = ax.selectionReplacementStatus(source.pid, source.token);
    if (observed === 'unavailable') break;
    status = observed;
  }
  if (status !== 'replaced') throw new SelectionWriteError('unconfirmed', '已尝试写入，但未能确认原选区已替换；结果已保留，请到原应用检查，勿重复回贴');
  return undefined;
}
