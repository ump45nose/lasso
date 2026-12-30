import { build } from 'esbuild';
import { copyFileSync } from 'node:fs';

await build({
  entryPoints: {
    main: 'src/main/windows/index.ts',
    'action-bar-preload': 'src/preload/action-bar.ts',
    'capture-preload': 'src/preload/capture.ts'
  },
  outdir: 'dist/windows', outExtension: { '.js': '.cjs' },
  bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'selection-hook']
});
copyFileSync('assets/lasso.ico', 'dist/windows/lasso.ico');
if (process.platform === 'win32') await import('./guard.mjs');
