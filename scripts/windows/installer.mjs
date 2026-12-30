import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected a numeric Windows version');
const source = resolve('release/Lasso-win32-x64');
const uninstall = [];
// Only remove files shipped in this version. Never recursively remove the
// installation folder, even if setup was redirected via the NSIS /D option.
function files(dir) {
  for (const item of readdirSync(join(source, dir), { withFileTypes: true })) {
    const file = join(dir, item.name);
    const path = '$INSTDIR\\' + file.split(sep).join('\\').replaceAll('$', '$$$$');
    if (item.isDirectory()) {
      files(file);
      uninstall.push('RMDir "' + path + '"');
    } else uninstall.push('Delete "' + path + '"');
  }
}
files('');
mkdirSync('outputs', { recursive: true });
const list = resolve('outputs/uninstall-windows.nsh');
writeFileSync(list, '\uFEFF' + uninstall.join('\r\n'));
execFileSync(process.env.MAKENSIS || 'makensis', [
  ...(process.env.GITHUB_ACTIONS ? ['/DCI_FAST'] : []),
  '/V2', '/INPUTCHARSET', 'UTF8', '/DVERSION=' + version,
  '/DSOURCE=' + source, '/DLIST=' + list, '/DICON=' + resolve('assets/lasso.ico'),
  '/DSETUP=' + resolve('release/Lasso-' + version + '-windows-x64-setup.exe'),
  resolve('scripts/windows/setup.nsi')
], { stdio: 'inherit' });
