import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// osx-sign treats binary resources (including WOFF fonts) as signing targets.
// Resource integrity is sealed by the enclosing bundle; only Mach-O files need
// their own code signature. Keep app/framework containers in the normal walk.
function resourceOnly(file) {
  if (!lstatSync(file).isFile()) return false;
  const fd = openSync(file, 'r');
  const magic = Buffer.alloc(4);
  try {
    if (readSync(fd, magic, 0, 4, 0) < 4) return true;
    return !['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(magic.toString('hex'));
  } finally { closeSync(fd); }
}

export function isSigningIdentityTrusted(identity) {
  if (identity === '-') return false;
  const scratch = mkdtempSync(join(tmpdir(), 'lasso-cert-check-'));
  chmodSync(scratch, 0o700);
  try {
    const certPath = join(scratch, 'certificate.pem');
    const certPem = execFileSync('/usr/bin/security', ['find-certificate', '-c', identity, '-p'], { encoding: 'utf8' });
    writeFileSync(certPath, certPem, { mode: 0o600 });
    return spawnSync('/usr/bin/security', ['verify-cert', '-c', certPath, '-p', 'codeSign'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function requireSigningIdentity(identity) {
  if (identity === '-') return;
  try { execFileSync('/usr/bin/security', ['find-certificate', '-c', identity], { stdio: 'ignore' }); }
  catch { throw new Error('缺少本机固定签名身份 ' + identity + '，请先运行 npm run signing:setup。'); }
  if (!isSigningIdentityTrusted(identity)) {
    console.warn(`提示：签名证书 ${identity} 尚未加入代码签名信任，重装后可能重复弹出钥匙串密码框；请运行 npm run signing:setup 完成一次信任授权。`);
  }
}

export async function signApp(app, identity = 'Lasso Local Development', scratchRoot = dirname(app)) {
  requireSigningIdentity(identity);
  const { sign } = await import('@electron/osx-sign');
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, '.lasso-sign-'));
  const entitlements = join(scratch, 'entitlements.plist');
  writeFileSync(entitlements, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict/></plist>');
  try {
    await sign({
      app, identity, identityValidation: false, platform: 'darwin', type: 'development',
      ignore: resourceOnly,
      preAutoEntitlements: false, preEmbedProvisioningProfile: false,
      optionsForFile: () => ({ hardenedRuntime: false, entitlements, timestamp: 'none' }),
    });
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
