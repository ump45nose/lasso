import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync,
  readFileSync, readlinkSync, rmSync, rmdirSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { directIdentity, requireSigningIdentity, signApp } from './sign-app.mjs';
import { sourceInfo } from './source-info.mjs';

export const defaultDirectory = 'outputs/direct-release';
export const diskImageName = version => `Lasso-${version}-macos-arm64.dmg`;
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

export function checkDirectBuild({ plist, arch, version, build, dist }, expectedVersion, source, mounted) {
  if (plist.CFBundleIdentifier !== 'local.mac-ai-prompt' || plist.CFBundleExecutable !== 'MacAIPrompt') {
    throw new Error('应用标识或主程序与 Lasso 不符。');
  }
  if (arch !== 'arm64' || source.arch !== 'arm64') throw new Error('直装包仅支持 arm64。');
  if (plist.CFBundleShortVersionString !== expectedVersion || version !== expectedVersion) {
    throw new Error(`应用版本与当前 package.json 的 ${expectedVersion} 不符。`);
  }
  for (const metadata of [build, dist]) {
    if (metadata.arch !== arch || metadata.sourceCommit !== source.sourceCommit || metadata.inputDigest !== source.inputDigest) {
      throw new Error('应用与当前源码不一致，请重新构建并打包。');
    }
  }
  if (mounted && plist.LassoDirectDistribution !== true) throw new Error('缺少 Lasso 直装标志。');
}

function checkApp(app, mounted) {
  const contents = join(app, 'Contents');
  const resources = join(contents, 'Resources');
  checkDirectBuild({
    plist: JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(contents, 'Info.plist')])),
    arch: execFileSync('/usr/bin/lipo', ['-archs', join(contents, 'MacOS/MacAIPrompt')], { encoding: 'utf8' }).trim(),
    version: readJson(join(resources, 'app/package.json')).version,
    build: readJson(join(resources, 'lasso-build.json')),
    dist: readJson(join(resources, 'app/dist/build-source.json')),
  }, readJson('package.json').version, sourceInfo(), mounted);
}

export function verifyDirectDmg(dmg) {
  const fingerprint = requireSigningIdentity(directIdentity);
  mkdirSync('outputs', { recursive: true });
  const mount = mkdtempSync(resolve('outputs/.lasso-mount-'));
  try {
    execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-verify', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, resolve(dmg)]);
    try {
      const app = join(mount, 'Lasso.app');
      if (readlinkSync(join(mount, 'Applications')) !== '/Applications') throw new Error('安装镜像中的 Applications 链接错误。');
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=certificate leaf = H"${fingerprint}"`, app]);
      checkApp(app, true);
      return fingerprint;
    } finally {
      execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', mount]);
    }
  } finally {
    // Never recurse into a mount point if detaching fails.
    rmdirSync(mount);
  }
}

async function buildDirectDmg(app, output) {
  requireSigningIdentity(directIdentity);
  if (output === app || output.startsWith(app + '/')) throw new Error('输出目录不能位于原始应用内。');
  checkApp(app, false);
  const filename = diskImageName(readJson('package.json').version);
  const destination = join(output, filename);
  if (existsSync(destination) || existsSync(destination + '.sha256')) {
    throw new Error(`${filename} 或校验文件已存在，请指定空的 --output 目录。`);
  }
  mkdirSync('outputs', { recursive: true });
  const scratch = mkdtempSync(resolve('outputs/.lasso-direct-'));
  try {
    const folder = join(scratch, 'image');
    const stagedApp = join(folder, 'Lasso.app');
    const dmg = join(scratch, filename);
    mkdirSync(folder);
    execFileSync('/usr/bin/ditto', [app, stagedApp]);
    execFileSync('/usr/bin/plutil', ['-insert', 'LassoDirectDistribution', '-bool', 'true', join(stagedApp, 'Contents/Info.plist')]);
    await signApp(stagedApp, directIdentity, scratch);
    symlinkSync('/Applications', join(folder, 'Applications'));
    execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-format', 'UDZO', '-fs', 'HFS+', '-volname', '将 Lasso 拖到 Applications', '-srcfolder', folder, dmg]);
    verifyDirectDmg(dmg);

    const hash = createHash('sha256');
    for await (const chunk of createReadStream(dmg)) hash.update(chunk);
    mkdirSync(output, { recursive: true });
    copyFileSync(dmg, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    writeFileSync(destination + '.sha256', `${hash.digest('hex')}  ${filename}\n`, { flag: 'wx' });
    console.log(destination);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    app: { type: 'string', default: 'release/Lasso-darwin-arm64/Lasso.app' },
    output: { type: 'string', default: defaultDirectory },
  } });
  await buildDirectDmg(resolve(values.app), resolve(values.output));
}
