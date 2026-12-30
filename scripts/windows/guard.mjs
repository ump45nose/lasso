import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

mkdirSync('dist/windows', { recursive: true });
const framework = join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319');
execFileSync(join(framework, 'csc.exe'), [
  '/nologo', '/target:exe', '/optimize+', '/platform:x64', '/out:' + join('dist', 'windows', 'SelectionGuard.exe'),
  ...['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'].map(name => '/reference:' + join(framework, 'WPF', name + '.dll')),
  join('native', 'windows', 'SelectionGuard.cs')
], { stdio: 'inherit' });
