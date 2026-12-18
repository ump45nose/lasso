import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const vision = createRequire(import.meta.url)('../dist/native/capture-vision.node');
const png = readFileSync(new URL('../docs/assets/screenshot-validation/text-and-annotations.png', import.meta.url));
const recognize = token => vision.recognize(png, token, 'text', false, ['zh-Hans', 'en-US', 'zh-Hant']);

test('Vision recognizes mixed text promptly and returns selectable glyphs', async t => {
  const start = performance.now();
  const { lines } = await recognize(1);
  const elapsed = performance.now() - start;
  const glyphs = lines.flatMap(line => line.glyphs).filter(g => g.text.trim());
  t.diagnostic(`${elapsed.toFixed(1)} ms, ${lines.length} lines, ${glyphs.length} non-space glyphs`);
  assert.ok(elapsed < 3000, 'Recognition exceeded 3 seconds');
  assert.ok(lines.length && glyphs.length);
  const fullText = lines.map(line => line.text).join('\n');
  for (const expected of ['如何让截图不打断工作', 'demo@example.test', 'Review the screenshot']) {
    assert.ok(fullText.includes(expected), `Missing recognized phrase: ${expected}`);
  }
  for (const g of glyphs) assert.ok(g.width > 0 && g.height > 0, JSON.stringify(g));
});

test('cancel returns an empty result and tolerates a completed token', async () => {
  const pending = recognize(2);
  vision.cancel(2);
  assert.deepEqual(await pending, { lines: [], barcodes: [] });
  vision.cancel(2);
});
