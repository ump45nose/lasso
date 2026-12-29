import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const localIdentity = 'Lasso Local Development';
export const directIdentity = 'Lasso Direct Distribution';
export const loginKeychain = join(homedir(), 'Library/Keychains/login.keychain-db');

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

// security -v excludes untrusted self-signed certificates. Match the certificate
// to its private key in the full identities list without changing system trust.
export function selectDirectIdentity(certificates, identities) {
  const hashes = [...certificates.matchAll(/^SHA-1 hash: ([0-9A-F]{40})$/gm)];
  if (!hashes.length) throw new Error(`缺少 ${directIdentity}，请先运行 node scripts/setup-signing.mjs --direct。`);
  if (hashes.length !== 1) throw new Error(`登录钥匙串里有多个 ${directIdentity} 匹配项，无法选择固定身份。`);
  const hash = hashes[0][1];
  if (!identities.includes(`${hash} "${directIdentity}"`)) {
    throw new Error(`${directIdentity} 的证书和私钥不匹配或不可用，请检查登录钥匙串；不会自动替换身份。`);
  }
  return hash;
}

export function requireSigningIdentity(identity) {
  if (identity === '-') return identity;
  if (identity === directIdentity) {
    const certificates = execFileSync('/usr/bin/security', ['find-certificate', '-a', '-Z', '-c', identity, loginKeychain], { encoding: 'utf8' });
    const identities = execFileSync('/usr/bin/security', ['find-identity', '-p', 'codesigning', loginKeychain], { encoding: 'utf8' });
    return selectDirectIdentity(certificates, identities);
  }
  try { execFileSync('/usr/bin/security', ['find-certificate', '-c', identity], { stdio: 'ignore' }); }
  catch { throw new Error('缺少本机固定签名身份 ' + identity + '，请先运行 npm run signing:setup。'); }
  return identity;
}

export async function signApp(app, identity = localIdentity, scratchRoot = dirname(app)) {
  const signer = requireSigningIdentity(identity);
  const { sign } = await import('@electron/osx-sign');
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, '.lasso-sign-'));
  const entitlements = join(scratch, 'entitlements.plist');
  writeFileSync(entitlements, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict/></plist>');
  try {
    await sign({
      app, identity: signer, identityValidation: false, platform: 'darwin', type: 'development',
      ...(identity === directIdentity ? { keychain: loginKeychain } : {}),
      ignore: resourceOnly,
      preAutoEntitlements: false, preEmbedProvisioningProfile: false,
      optionsForFile: () => ({ hardenedRuntime: false, entitlements, timestamp: 'none' }),
    });
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
