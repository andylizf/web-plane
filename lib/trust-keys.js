/**
 * Extra TLS keys one profile trusts.
 *
 * Some local helpers serve HTTPS on loopback with a certificate chained to a
 * private CA. Installing that CA in the system keychain would make every
 * program on the machine trust anything it signs. Chrome's
 * `--ignore-certificate-errors-spki-list` instead accepts a certificate chain
 * that contains one of the listed public keys (base64 SHA-256 of the
 * SubjectPublicKeyInfo), and Chrome honours it only with a custom
 * `--user-data-dir`, which every web-plane profile has. So the trust is
 * scoped to one profile and to those keys.
 *
 * It is not scoped to a host: a listed key is accepted for any site that
 * profile visits. That is why the keys belong on a dedicated profile, never
 * the main login profile.
 *
 * Like the proxy (lib/proxy.js), the keys are stored per profile and applied
 * to every launch of it, and changing them is refused while the profile's
 * browser runs, because Chrome reads the switch only at launch.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from './config.js';

const SWITCH = '--ignore-certificate-errors-spki-list';

/** Validate one key: standard base64 of exactly 32 bytes (a SHA-256 digest). */
export function parseTrustKey(value) {
  const key = String(value ?? '').trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, 'base64').length !== 32) {
    throw new Error(
      `'${key}' is not a base64 SHA-256 of a public key (44 characters ending in '='). Compute it with:\n` +
        '  openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | ' +
        'openssl dgst -sha256 -binary | base64'
    );
  }
  return key;
}

/** The Chrome switch that trusts these keys, or nothing for none. */
export function trustKeyChromeArgs(keys) {
  if (!keys?.length) return [];
  return [`${SWITCH}=${keys.join(',')}`];
}

export function isTrustKeyArg(arg) {
  return String(arg).startsWith(`${SWITCH}=`);
}

export function profileTrustKeysPath(session) {
  return join(paths.profileTrustKeysDir, `${encodeURIComponent(session)}.json`);
}

/** The keys stored for this profile, [] for none. */
export function readProfileTrustKeys(session) {
  const path = profileTrustKeysPath(session);
  if (!existsSync(path)) return [];
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  return (stored.keys ?? []).map(parseTrustKey);
}

export function writeProfileTrustKeys(session, keys) {
  const path = profileTrustKeysPath(session);
  if (!keys.length) {
    try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return path;
  }
  mkdirSync(paths.profileTrustKeysDir, { recursive: true, mode: 0o700 });
  const staged = `${path}.web-plane-staged`;
  writeFileSync(staged, JSON.stringify({ keys }), { mode: 0o600 });
  renameSync(staged, path);
  return path;
}
