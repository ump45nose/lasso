import { clipboard, ClipboardItem } from 'electron';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import type { NativeAx } from './native-ax';
import { normalizeTranslationMarkdown } from '../shared/translation-markdown';
import { withClipboardAccess } from './clipboard-access';

const converter = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
converter.use(gfm);
converter.remove(['script', 'style', 'iframe', 'object']);

const SEMANTIC_HTML_RE = /<(?:h[1-6]|strong|b|em|i|ul|ol|li|table|thead|tbody|tr|th|td|blockquote|a|del|s)\b/i;
const MARKDOWN_SYNTAX_RE = /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|\|.+\||`{3,}|~{3,})|\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]]+\]\([^)\n]+\)/;

export function selectionMarkdown(text: string, html: string): string {
  const plain = text.replace(/\r\n?|[\u2028\u2029]/g, '\n');
  if (plain.trim() && MARKDOWN_SYNTAX_RE.test(plain) && !SEMANTIC_HTML_RE.test(html)) {
    return normalizeTranslationMarkdown(plain);
  }
  const raw = html.trim() ? converter.turndown(html) || plain : plain;
  return normalizeTranslationMarkdown(raw);
}

const HTML_MIME_TYPES = [
  'text/html',
  'electron application/osclipboard;format="public.html"',
  'electron application/osclipboard;format="Apple HTML pasteboard type"'
];

async function readClipboardItemText(items: ClipboardItem[], types: string | readonly string[]): Promise<string> {
  const candidates = typeof types === 'string' ? [types] : types;
  for (const type of candidates) {
    const item = items.find(entry => entry.types.includes(type));
    if (!item) continue;
    try {
      const data = await item.getType(type);
      if (data && 'text' in data) {
        const text = await data.text();
        if (text) return text;
      }
    } catch {
      // Try next candidate representation.
    }
  }
  return '';
}

/** Read current clipboard as Markdown when rich HTML is available. */
export async function readClipboardMarkdown(): Promise<string> {
  const items = await clipboard.read();
  const [text, html] = await Promise.all([
    readClipboardItemText(items, 'text/plain'),
    readClipboardItemText(items, HTML_MIME_TYPES)
  ]);
  return selectionMarkdown(text, html);
}

async function snapshotClipboard(items: ClipboardItem[]): Promise<ClipboardItem[]> {
  const snapshot: ClipboardItem[] = [];
  for (const item of items) {
    const entries: [string, unknown][] = [];
    for (const type of item.types) {
      try {
        entries.push([type, await item.getType(type)]);
      } catch {
        // Ignore unreadable pasteboard representations instead of aborting rich copy.
      }
    }
    if (!entries.length) continue;
    try {
      snapshot.push(new ClipboardItem(Object.fromEntries(entries) as Record<string, string | Blob>));
    } catch {
      const safe = entries.filter(([type]) => type === 'text/plain' || type === 'text/html' || type.startsWith('image/'));
      if (safe.length) {
        try {
          snapshot.push(new ClipboardItem(Object.fromEntries(safe) as Record<string, string | Blob>));
        } catch {
          // Best-effort snapshot fallback.
        }
      }
    }
  }
  return snapshot;
}

/** Explicit translation only: copy the selected rich text and restore every clipboard format. */
export async function readSelectionMarkdown(pid: number, ax: Partial<NativeAx>): Promise<string | null> {
  return withClipboardAccess(() => readSelectionMarkdownUnlocked(pid, ax));
}

function logFallback(reason: string, detail?: Record<string, unknown>): null {
  console.warn('[selection-markdown] fallback:', reason, detail ?? {});
  return null;
}

async function readSelectionMarkdownUnlocked(pid: number, ax: Partial<NativeAx>): Promise<string | null> {
  const before = ax.pasteboardMeta?.();
  if (!before || !ax.copySelectionToProcess) return logFallback('unavailable', { pid });
  if (before.concealed) return logFallback('concealed-before', { pid });

  // Fallback if Lasso was already frontmost (ActionBar uses type:'panel' so normal clicks keep the source app active).
  const initialFront = ax.frontmostApp?.();
  if (!initialFront) return logFallback('no-frontmost', { pid });
  if (initialFront.pid !== pid) {
    if (initialFront.pid !== process.pid || !ax.activateProcess?.(pid)) {
      return logFallback('frontmost-mismatch', { pid, frontPid: initialFront.pid });
    }
    const activateDeadline = Date.now() + 250;
    while (Date.now() < activateDeadline && ax.frontmostApp?.().pid !== pid) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (ax.frontmostApp?.().pid !== pid) {
      return logFallback('activate-timeout', { pid, frontPid: ax.frontmostApp?.().pid ?? 0 });
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }

  const items = await clipboard.read();
  const snapshot = await snapshotClipboard(items);
  const preCopyMeta = ax.pasteboardMeta?.();
  const preCopyFront = ax.frontmostApp?.();
  if (preCopyMeta?.changeCount !== before.changeCount || preCopyFront?.pid !== pid) {
    return logFallback('changed-before-copy', { pid, frontPid: preCopyFront?.pid ?? 0 });
  }

  let copiedCount: number | null = null;
  try {
    if (!ax.copySelectionToProcess(pid, false)) return logFallback('copy-dispatch-failed', { pid });
    const startedAt = Date.now();
    const deadline = startedAt + 800;
    let retriedWithKey = false;
    while (Date.now() < deadline) {
      const current = ax.pasteboardMeta?.();
      if (current && current.changeCount !== before.changeCount) {
        if (copiedCount === null) {
          if (current.concealed || ax.frontmostApp?.().pid !== pid) {
            return logFallback(current.concealed ? 'concealed-after' : 'frontmost-lost', { pid });
          }
          copiedCount = current.changeCount;
        } else if (current.changeCount !== copiedCount) {
          // A newer changeCount arrived after our copy; never claim ownership or overwrite it.
          return logFallback('concurrent-copy', { pid });
        } else if (current.concealed || ax.frontmostApp?.().pid !== pid) {
          return logFallback(current.concealed ? 'concealed-after' : 'frontmost-lost', { pid });
        }
        const nativeRich = ax.pasteboardRich?.();
        let text = nativeRich?.text ?? '';
        let html = nativeRich?.html ?? '';
        if (!text && !html) {
          const copied = await clipboard.read();
          [text, html] = await Promise.all([
            readClipboardItemText(copied, 'text/plain'),
            readClipboardItemText(copied, HTML_MIME_TYPES)
          ]);
        }
        const afterRead = ax.pasteboardMeta?.();
        if (afterRead && afterRead.changeCount !== copiedCount) {
          return logFallback('concurrent-copy', { pid });
        }
        if (!text && !html) {
          // Same changeCount still being populated after clearContents; wait without chasing newer counts.
          await new Promise(resolve => setTimeout(resolve, 15));
          continue;
        }
        return selectionMarkdown(text, html) || logFallback('empty-markdown', { pid });
      }
      if (!retriedWithKey && Date.now() - startedAt >= 180) {
        retriedWithKey = true;
        ax.copySelectionToProcess(pid, true);
      }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    return logFallback(copiedCount !== null ? 'empty-copy-timeout' : 'copy-timeout', { pid, retriedWithKey });
  } finally {
    // Another user copy wins over restoration of our earlier snapshot.
    if (copiedCount !== null && ax.pasteboardMeta?.().changeCount === copiedCount) {
      try {
        if (snapshot.length) await clipboard.write(snapshot);
        else clipboard.clear();
      } catch {
        // Never discard an extracted Markdown result if clipboard restoration rejects.
      }
    }
  }
}
