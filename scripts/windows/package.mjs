import { packager } from '@electron/packager';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
mkdirSync('outputs', { recursive: true });
const stage = mkdtempSync(resolve('outputs/windows-'));
try {
  writeFileSync(join(stage, 'package.json'), JSON.stringify({
    name: 'lasso', author: 'Lasso contributors', description: 'Lasso', version: pkg.version, productName: 'Lasso', main: 'dist/main.cjs'
  }));
  const copy = (file, target = file) => cpSync(file, join(stage, target), { recursive: true });
  copy('dist/windows', 'dist');
  copy('dist/renderer');
  for (const file of ['package.json', 'index.js', 'LICENSE', 'prebuilds/win32-x64']) copy('node_modules/selection-hook/' + file);
  copy('node_modules/node-gyp-build');
  copy('assets/third-party-prompts.txt');
  copy('LICENSE');
  const [out] = await packager({
    dir: stage, out: 'release', name: 'Lasso', platform: 'win32', arch: 'x64', overwrite: true,
    electronVersion: pkg.devDependencies.electron, icon: resolve('assets/lasso.ico'),
    appVersion: pkg.version, prune: false, asar: false, tmpdir: resolve('outputs'),
    download: {
      cacheRoot: resolve('outputs/.electron-cache'),
      checksums: JSON.parse(readFileSync('node_modules/electron/checksums.json', 'utf8'))
    }
  });
  if (!existsSync(join(out, 'resources/app/dist/SelectionGuard.exe'))) throw Error('Missing SelectionGuard.exe. Compile the Windows helper before packaging.');
  console.log(out);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
