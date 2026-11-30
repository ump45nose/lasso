import type { SelectionContext } from '../shared/contracts';
import type { NativeAx } from './native-ax';
import { withClipboardAccess } from './clipboard-access';

export type SelectionSource = NonNullable<SelectionContext['sourceSelection']>;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function captureSelectionSource(pid: number, text: string, ax: Partial<NativeAx>): SelectionSource | undefined {
  const selected = ax.captureSelectionSource?.(pid);
  const normalize = (value: string) => value.replace(/\r\n?|[\u2028\u2029]/g, '\n').trim();
  return selected && normalize(selected.text) === normalize(text) ? { pid, token: selected.token } : undefined;
}

/** Only the original native selection can receive a replacement. Newer user copies win. */
export async function replaceSelectedText(source: SelectionSource | undefined, text: string, ax: Partial<NativeAx>): Promise<number | undefined> {
  if (!source || source.pid <= 0 || source.pid === process.pid || !ax.pasteToSelection || !ax.restoreReplacementClipboard || !ax.pasteboardMeta || !ax.frontmostApp) {
    throw Error('无法确认原应用选区，请重新划词；结果已保留，可复制后手动粘贴');
  }
  if (!text.trim() || text.length > 1_000_000) throw Error('没有可回贴的结果');
  return withClipboardAccess(async () => {
    const before = ax.pasteboardMeta!();
    if (before.concealed) throw Error('当前剪贴板包含受保护内容，未执行回贴；结果已保留');
    const front = ax.frontmostApp!().pid;
    if (front !== source.pid) {
      if (front !== process.pid || !ax.activateProcess?.(source.pid)) throw Error('未能返回原应用；结果已保留');
      const deadline = Date.now() + 300;
      while (ax.frontmostApp!().pid !== source.pid && Date.now() < deadline) await pause(15);
    }
    if (ax.frontmostApp!().pid !== source.pid || ax.pasteboardMeta!().changeCount !== before.changeCount) {
      throw Error('原应用或剪贴板已变化，未执行回贴；结果已保留');
    }
    const writtenCount = ax.pasteToSelection!(source.pid, source.token, text, before.changeCount);
    if (writtenCount < 0) {
      throw Error('无法确认原窗口与选区，或无法完整保留剪贴板，未执行回贴；结果已保留');
    }
    let restoredCount = -2;
    try {
      // Give the recipient time to consume the posted Cmd+V before restoring formats.
      await pause(280);
    } finally {
      restoredCount = ax.restoreReplacementClipboard!(writtenCount);
      if (restoredCount === -2) {
        throw Error('已发送粘贴，但剪贴板恢复失败；结果已保留，请检查原应用');
      }
    }
    return restoredCount >= 0 ? restoredCount : undefined;
  });
}
