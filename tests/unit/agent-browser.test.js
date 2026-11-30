import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  AGENT_BROWSER_CLIENT_SHA256,
  AGENT_BROWSER_ENTRY,
  agentBrowserSidecarPaths,
  clientEnablesRuntime,
  normalizeSpawnTimeout,
  runAgentBrowser,
  withoutRuntimeEnable,
} from '../../lib/agent-browser.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmpdir.js';

test('a bounded subprocess timeout becomes a named non-zero result', () => {
  const result = normalizeSpawnTimeout(
    { status: null, stderr: '', error: { code: 'ETIMEDOUT' } },
    { phase: 'Playwright hidden launch', timeoutMs: 45_000 }
  );
  assert.equal(result.status, 124);
  assert.equal(result.timedOut, true);
  assert.match(result.stderr, /Playwright hidden launch timed out after 45000ms/);
});

test('ordinary subprocess results are preserved', () => {
  const result = { status: 0, stderr: '' };
  assert.equal(normalizeSpawnTimeout(result, { phase: 'connect', timeoutMs: 1 }), result);
});

test('daemon sidecars cannot escape their runtime directory', () => {
  assert.equal(agentBrowserSidecarPaths('../other-session'), null);
  assert.equal(agentBrowserSidecarPaths('nested/other-session'), null);
  assert.equal(agentBrowserSidecarPaths('lane with spaces'), null);
  assert.equal(agentBrowserSidecarPaths('lane\nnewline'), null);
  const paths = agentBrowserSidecarPaths('safe_lane-1');
  assert.match(paths.pid, /safe_lane-1\.pid$/);
  assert.match(paths.sock, /safe_lane-1\.sock$/);
});

test("the caller's proxy never reaches the driver", () => {
  // A credentialed proxy makes agent-browser intercept every request in the
  // shared Chrome, so the driver must not inherit one from whoever runs us.
  const dir = makeTmpDir('driver-env');
  const fake = join(dir, 'agent-browser');
  writeFileSync(fake, '#!/bin/sh\nenv\n');
  chmodSync(fake, 0o755);
  const proxy = 'http://user:secret@127.0.0.1:9';
  const names = [
    'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy',
    'AGENT_BROWSER_PROXY', 'AGENT_BROWSER_PROXY_BYPASS',
    'AGENT_BROWSER_PROXY_USERNAME', 'AGENT_BROWSER_PROXY_PASSWORD',
  ];
  const saved = Object.fromEntries(
    ['WEB_PLANE_TEST_AGENT_BROWSER_BIN', ...names].map((name) => [name, process.env[name]])
  );
  try {
    process.env.WEB_PLANE_TEST_AGENT_BROWSER_BIN = fake;
    for (const name of names) process.env[name] = proxy;
    const result = runAgentBrowser(['--session', 'lane', 'get', 'title'], {
      cdpPort: 9222, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const seen = result.stdout.split('\n').map((line) => line.split('=')[0]);
    assert.deepEqual(names.filter((name) => seen.includes(name)), []);
    assert.ok(seen.includes('PATH'), 'the rest of the environment is passed through');
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    removeTmpDir(dir);
  }
});

test('the runtime client has its one Runtime.enable replaced, byte for byte', () => {
  const client = Buffer.from('xxPage.enableRuntime.enableNetwork.enableyy');
  const patched = withoutRuntimeEnable(client);
  assert.equal(patched.toString(), 'xxPage.enableNetwork.enableNetwork.enableyy');
  assert.equal(patched.length, client.length);
  assert.equal(client.toString(), 'xxPage.enableRuntime.enableNetwork.enableyy', 'input left untouched');
  assert.equal(clientEnablesRuntime(client), true);
  assert.equal(clientEnablesRuntime(patched), false);
  assert.throws(() => withoutRuntimeEnable(Buffer.from('none here')), /found 0/);
  assert.throws(() => withoutRuntimeEnable(Buffer.from('Runtime.enable Runtime.enable')), /found 2/);
});

test('every pinned macOS client is present and patches cleanly', () => {
  // A bumped agent-browser fails here before an install can patch it blind.
  for (const [name, sha256] of Object.entries(AGENT_BROWSER_CLIENT_SHA256)) {
    const body = readFileSync(join(dirname(AGENT_BROWSER_ENTRY), name));
    assert.equal(createHash('sha256').update(body).digest('hex'), sha256, name);
    assert.equal(clientEnablesRuntime(withoutRuntimeEnable(body)), false, name);
  }
});
