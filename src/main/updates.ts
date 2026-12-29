import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ShellState } from '../shared/contracts';

const repository = 'ump45nose/lasso';
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export async function isDirectDistribution(resourcesPath: string): Promise<boolean> {
  // Only the public app opts in. Missing keys, unreadable plists and string values stay internal.
  try {
    const plist = join(resourcesPath, '..', 'Info.plist');
    const { stdout } = await promisify(execFile)('/usr/bin/plutil', [
      '-extract', 'LassoDirectDistribution', 'raw', '-expect', 'bool', '-o', '-', plist
    ], { timeout: 2000 });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

interface UpdateCheck {
  current: string;
  arch: string;
  direct: boolean;
  manual: boolean;
}

export async function checkForUpdate({ current, arch, direct, manual }: UpdateCheck): Promise<ShellState['notice']> {
  const failed = manual ? '无法检查更新，请稍后重试' : null;
  try {
    const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
      signal: AbortSignal.timeout(5000),
      redirect: 'error'
    });
    if (!response.ok) return failed;
    const release = await response.json() as {
      draft: boolean;
      prerelease: boolean;
      tag_name: string;
      assets: { name: string; state: string; size: number; browser_download_url: string }[];
    };
    if (release?.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string') return failed;
    const latest = release.tag_name.replace(/^v/, '');
    if (!versionPattern.test(latest) || !versionPattern.test(current)) return failed;
    const installed = current.split('.').map(Number);
    const candidate = latest.split('.').map(Number);
    if (!candidate.every(Number.isSafeInteger) || !installed.every(Number.isSafeInteger)) return failed;
    const first = candidate.findIndex((part, i) => part !== installed[i]);
    if (first < 0 || candidate[first] < installed[first]) return manual ? { message: `Lasso ${current} 已是最新版本` } : null;
    if (!direct) return { message: `发现新版本 ${latest}，请通过原安装渠道更新` };

    const name = `Lasso-${latest}-macos-arm64.dmg`;
    const downloadUrl = `https://github.com/${repository}/releases/download/${release.tag_name}/${name}`;
    const available = arch === 'arm64' && Array.isArray(release.assets) && release.assets.some(
      asset => asset?.name === name && asset.state === 'uploaded' && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.browser_download_url === downloadUrl
    );
    if (!available) return manual ? { message: `版本 ${latest} 暂无适用于此 Mac 的安装包` } : null;
    return { message: `发现新版本 Lasso ${latest}`, downloadUrl };
  } catch {
    return failed;
  }
}
