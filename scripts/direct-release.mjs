// Stage the tested disk image before macauto publishes the same draft with the portable ZIP.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { defaultDirectory, diskImageName, verifyDirectDmg } from './direct-dmg.mjs';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceInfo } from './source-info.mjs';

const repo = 'ump45nose/lasso';
// This public fingerprint identifies the certificate, never its private key.
// A replacement must be reviewed as a migration for existing macOS permissions.
const releaseIdentity = '76E8871CB3C7276709AE3DB2D96004002E5A4665';
const run = (bin, args) => execFileSync(bin, args, { encoding: 'utf8' }).trim();
const api = (...args) => JSON.parse(run('gh', ['api', ...args]));

export function requireDelivery(job, source, version) {
  const installed = ['MacPro', 'MacAir'].every(host => {
    const result = job.results?.[host];
    return result?.status === 'healthy' && result.sourceCommit === source.sourceCommit && result.version === version;
  });
  if (source.sourceDirty || source.arch !== 'arm64' || job.project !== 'lasso' ||
      job.sourceCommit !== source.sourceCommit || job.status !== 'installed' || !installed) {
    throw new Error('请在干净的 arm64 工作树中使用同一提交、同一版本且双机启动通过的 Lasso 交付任务。');
  }
}

export function missingAssets(release, commit, files) {
  if (!release.draft || release.prerelease !== false || release.target_commitish !== commit) throw new Error('需要指向同一提交的正式版草稿，停止上传。');
  return files.filter(file => {
    const asset = release.assets.find(item => item.name === file.name);
    if (!asset) return true;
    if (asset.digest !== file.digest) throw new Error('草稿中已有同名但内容不同的附件：' + file.name);
    return false;
  });
}

async function stage() {
  const { values, positionals } = parseArgs({ options: { output: { type: 'string', default: defaultDirectory } }, allowPositionals: true });
  const [jobId] = positionals;
  if (!jobId || positionals.length !== 1) throw new Error('用法：npm run stage:direct -- <双机交付任务编号> [--output 产物目录]');
  const source = sourceInfo();
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('仅可暂存正式版本。');
  requireDelivery(JSON.parse(run('macauto', ['delivery', 'status', jobId])), source, version);
  const tag = 'v' + version;
  const name = diskImageName(version);
  const directory = resolve(values.output);
  const files = [name, name + '.sha256'].map(filename => {
    const path = join(directory, filename);
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
    return { name: filename, path, digest: 'sha256:' + digest };
  });
  const expected = files[0].digest.slice(7) + '  ' + name;
  if (readFileSync(files[1].path, 'utf8').trim() !== expected) throw new Error('直装包校验值不匹配。');
  if (verifyDirectDmg(files[0].path) !== releaseIdentity) throw new Error('此签名身份与 Lasso 正式直装版不一致。');

  const base = 'repos/' + repo;
  const commit = source.sourceCommit;
  const tags = api(base + '/git/matching-refs/tags/' + tag);
  if (tags.some(ref => ref.ref === 'refs/tags/' + tag && ref.object.sha !== commit)) {
    throw new Error('远端同名标签指向其他提交。');
  }
  const releases = api('--paginate', '--slurp', base + '/releases?per_page=100').flat();
  let release = releases.find(item => item.tag_name === tag);
  if (!release) {
    const body = `**[下载 Lasso for Mac](https://github.com/${repo}/releases/download/${tag}/${name})** · Apple 芯片 · macOS 14.2+\n\n` +
      '将 Lasso 拖入「应用程序」后打开。此版本未经 Apple 公证。如果提示无法验证开发者，请确认下载来源后到「系统设置 → 隐私与安全性」点「仍要打开」。' +
      '[安装与更新说明](https://github.com/' + repo + '/blob/' + tag + '/README.md#安装)\n\n' +
      '已使用脚本安装的用户请沿用原有更新方式。\n\nSource: `' + commit + '`';
    release = api(base + '/releases', '-X', 'POST', '-f', 'tag_name=' + tag, '-f', 'name=' + tag,
      '-f', 'target_commitish=' + commit, '-F', 'draft=true', '-f', 'body=' + body);
  }
  const pending = missingAssets(release, commit, files);
  if (pending.length) run('gh', ['release', 'upload', tag, '--repo', repo, ...pending.map(f => f.path)]);
  const checked = api(base + '/releases/' + release.id);
  if (missingAssets(checked, commit, files).length) throw new Error('草稿缺少直装包或校验文件。');
  console.log('已核对发布草稿的两个附件，尚未公开。完成实机验收后再用 macauto delivery accept 发布。');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await stage();
