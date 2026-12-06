import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDir, removeTmpDir } from '../helpers/tmpdir.js';
import { runCli } from '../helpers/cli.js';

// A trusted key makes one profile accept a certificate chain no CA vouches
// for, on any host. The failures guarded here do not crash: they trust the key
// in a profile that never asked for it, or put it in the config every profile
// shares.

const HOME = makeTmpDir('trust-keys-home');
process.env.HOME = HOME;
process.on('exit', () => removeTmpDir(HOME));

const { paths, CLI_CONFIG } = await import('../../lib/config.js');
const {
  parseTrustKey,
  profileTrustKeysPath,
  readProfileTrustKeys,
  trustKeyChromeArgs,
  writeProfileTrustKeys,
} = await import('../../lib/trust-keys.js');
const { parseProxy, writeProfileProxy } = await import('../../lib/proxy.js');
const { parseChromeLine } = await import('../../lib/procs.js');
const { launchConfigFor } = await import('../../lib/profile-runtime.js');
const { profileTrustKeyCommand } = await import('../../lib/profiles.js');

const keyOf = (label) => createHash('sha256').update(label).digest('base64');
const KEY_A = keyOf('a');
const KEY_B = keyOf('b');
const SPKI = '--ignore-certificate-errors-spki-list=';

const chromeLine = (session) =>
  `4242 ${paths.chromeBin} --remote-debugging-port=9333 --user-data-dir=${join(paths.profilesDir, session)}`;

const argsOf = (path) => JSON.parse(readFileSync(path, 'utf8')).browser.launchOptions.args;

test('only base64 of exactly 32 bytes is accepted as a key', () => {
  assert.equal(parseTrustKey(KEY_A), KEY_A);
  assert.equal(parseTrustKey(` ${KEY_A}\n`), KEY_A);
  for (const bad of [
    '',
    'not-base64',
    KEY_A.slice(0, -1), // missing padding
    createHash('sha1').update('a').digest('base64'), // 20 bytes
    createHash('sha512').update('a').digest('base64'), // 64 bytes
    KEY_A.replace(/[+/]/g, '_').replace(/^./, '-'), // base64url, not standard base64
    `${KEY_A},${KEY_B}`, // a list where one key is expected
  ]) {
    assert.throws(() => parseTrustKey(bad), /base64 SHA-256/, `accepted '${bad}'`);
  }
});

test('the switch Chrome receives lists the keys and nothing else', () => {
  assert.deepEqual(trustKeyChromeArgs([]), []);
  assert.deepEqual(trustKeyChromeArgs([KEY_A]), [`${SPKI}${KEY_A}`]);
  assert.deepEqual(trustKeyChromeArgs([KEY_A, KEY_B]), [`${SPKI}${KEY_A},${KEY_B}`]);
});

test('stored keys survive a round trip in a private file, and clear removes it', () => {
  writeProfileTrustKeys('rt', [KEY_A, KEY_B]);
  const path = profileTrustKeysPath('rt');
  assert.equal(path, join(paths.runtimeDir, 'profile-trust-keys', 'rt.json'));
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { keys: [KEY_A, KEY_B] });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readProfileTrustKeys('rt'), [KEY_A, KEY_B]);
  writeProfileTrustKeys('rt', []);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readProfileTrustKeys('rt'), []);
  writeProfileTrustKeys('rt', []); // clearing twice is not an error
});

test('stored keys reach only that profile; the shared config is left alone', () => {
  mkdirSync(paths.runtimeDir, { recursive: true });
  writeFileSync(paths.config, JSON.stringify(CLI_CONFIG));
  assert.equal(launchConfigFor('plain'), paths.config, 'a profile without keys launches exactly as before');

  writeProfileTrustKeys('helper', [KEY_A, KEY_B]);
  const path = launchConfigFor('helper');
  assert.notEqual(path, paths.config);
  const args = argsOf(path);
  assert.deepEqual(args.filter((a) => a.startsWith(SPKI)), [`${SPKI}${KEY_A},${KEY_B}`]);
  assert.ok(args.includes('--profile-directory=Default'), 'the managed launch flags are kept');
  assert.equal(argsOf(paths.config).some((a) => a.startsWith(SPKI)), false, 'the shared config gained a trusted key');
  assert.equal(launchConfigFor('plain'), paths.config, 'another profile picked up the keys');

  writeProfileTrustKeys('helper', [KEY_B]);
  assert.deepEqual(argsOf(launchConfigFor('helper')).filter((a) => a.startsWith(SPKI)), [`${SPKI}${KEY_B}`]);
  writeProfileTrustKeys('helper', []);
  assert.equal(launchConfigFor('helper'), paths.config, 'clearing the keys returns the profile to the shared config');
});

test('a profile with both a proxy and keys gets both switches in one config', () => {
  writeProfileProxy('both', parseProxy('socks5://127.0.0.1:1088'));
  writeProfileTrustKeys('both', [KEY_A]);
  const args = argsOf(launchConfigFor('both'));
  assert.ok(args.includes('--proxy-server=socks5://127.0.0.1:1088'), args.join(' '));
  assert.ok(args.includes(`${SPKI}${KEY_A}`), args.join(' '));
  writeProfileProxy('both', null);
  assert.deepEqual(argsOf(launchConfigFor('both')).filter((a) => a.startsWith('--proxy')), []);
  writeProfileTrustKeys('both', []);
});

test('trust-key add and clear need an explicit profile and a stopped browser', () => {
  const quiet = { log: console.log, error: console.error };
  const lines = [];
  console.log = console.error = (line) => lines.push(String(line));
  try {
    assert.equal(profileTrustKeyCommand('default', null, ['add', KEY_A], null), 2);
    assert.equal(existsSync(profileTrustKeysPath('default')), false);
    assert.equal(profileTrustKeyCommand('default', null, ['clear'], null), 2);

    const running = parseChromeLine(chromeLine('cmd'));
    assert.equal(profileTrustKeyCommand('cmd', 'cmd', ['add', KEY_A], running), 1);
    assert.deepEqual(readProfileTrustKeys('cmd'), [], 'a refused add must not be stored');

    assert.equal(profileTrustKeyCommand('cmd', 'cmd', ['add', 'nope'], null), 2);
    assert.equal(profileTrustKeyCommand('cmd', 'cmd', ['add'], null), 2);
    assert.equal(profileTrustKeyCommand('cmd', 'cmd', ['add', KEY_A], null), 0);
    assert.equal(profileTrustKeyCommand('cmd', 'cmd', ['add', KEY_A], null), 0, 'adding a stored key again is a no-op');
    assert.equal(profileTrustKeyCommand('cmd', 'cmd', ['add', KEY_B], null), 0);
    assert.deepEqual(readProfileTrustKeys('cmd'), [KEY_A, KEY_B]);

    lines.length = 0;
    assert.equal(profileTrustKeyCommand('cmd', 'cmd', [], running), 0);
    assert.match(lines.join('\n'), new RegExp(`Trusted keys: ${KEY_A.replace(/[+/]/g, '\\$&')}, `));
    assert.match(lines.join('\n'), /pid 4242/);

    assert.equal(profileTrustKeyCommand('cmd', 'cmd', ['clear'], running), 1);
    assert.deepEqual(readProfileTrustKeys('cmd'), [KEY_A, KEY_B], 'a refused clear must not remove keys');
    assert.equal(profileTrustKeyCommand('cmd', 'cmd', ['clear'], null), 0);
    assert.deepEqual(readProfileTrustKeys('cmd'), []);
    assert.equal(profileTrustKeyCommand('cmd', 'cmd', ['remove'], null), 2);
  } finally {
    Object.assign(console, quiet);
  }
});

test('the CLI stores, shows and clears a key for the named profile', () => {
  const home = makeTmpDir('trust-keys-cli-home');
  try {
    const implicit = runCli(['trust-key', 'add', KEY_A], { home });
    assert.equal(implicit.code, 2, implicit.all);
    assert.match(implicit.stderr, /-s=<name>/);

    const add = runCli(['-s=helper', 'trust-key', 'add', KEY_A], { home });
    assert.equal(add.code, 0, add.all);
    const shown = runCli(['-s=helper', 'trust-key'], { home });
    assert.match(shown.stdout, new RegExp(`Trusted keys: ${KEY_A.replace(/[+/]/g, '\\$&')}`));
    assert.match(shown.stdout, /Running:\s+no/);
    const other = runCli(['-s=other', 'trust-key'], { home });
    assert.match(other.stdout, /Trusted keys: none/);

    const bad = runCli(['-s=helper', 'trust-key', 'add', 'abc'], { home });
    assert.equal(bad.code, 2, bad.all);
    const clear = runCli(['-s=helper', 'trust-key', 'clear'], { home });
    assert.equal(clear.code, 0, clear.all);
    assert.equal(existsSync(join(home, '.web-plane', 'profile-trust-keys', 'helper.json')), false);
  } finally {
    removeTmpDir(home);
  }
});
