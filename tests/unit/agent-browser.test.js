import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  AGENT_BROWSER_CLIENT_SHA256,
  AGENT_BROWSER_ENTRY,
  agentBrowserSidecarPaths,
  clientEnablesRuntime,
  normalizeSpawnTimeout,
  runAgentBrowser,
  stopAgentBrowserDaemon,
  withoutRuntimeEnable,
} from '../../lib/agent-browser.js';
import { reapDisconnectedDaemon } from '../../lib/lane-monitor.js';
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

// stopAgentBrowserDaemon had no coverage before the monitor started calling it
// on a dropped browser connection. What matters there is that it reaps a lane's
// own dead daemon and refuses to touch anything else.

const daemonDir = makeTmpDir('agent-browser-daemon');
const savedSocketDir = process.env.AGENT_BROWSER_SOCKET_DIR;
process.env.AGENT_BROWSER_SOCKET_DIR = daemonDir;
test.after(() => {
  if (savedSocketDir === undefined) delete process.env.AGENT_BROWSER_SOCKET_DIR;
  else process.env.AGENT_BROWSER_SOCKET_DIR = savedSocketDir;
  removeTmpDir(daemonDir);
});

const writeSidecars = (lane, pid) => {
  const paths = agentBrowserSidecarPaths(lane);
  for (const [suffix, path] of Object.entries(paths)) {
    writeFileSync(path, suffix === 'pid' && pid != null ? `${pid}\n` : 'x');
  }
  return paths;
};

test('a lane with no pid file is already stopped, and its sidecars go', async () => {
  const paths = writeSidecars('no-pid-lane', null);
  unlinkSync(paths.pid);
  const result = await stopAgentBrowserDaemon('no-pid-lane');
  assert.equal(result.stopped, true);
  assert.equal(result.reason, 'not-running');
  assert.equal(existsSync(paths.sock), false);
  assert.equal(existsSync(paths.config), false);
});

test('a pid whose process is gone is reaped and its sidecars go', async () => {
  const dead = spawnSync('/usr/bin/true').pid;
  const paths = writeSidecars('dead-pid-lane', dead);
  const result = await stopAgentBrowserDaemon('dead-pid-lane');
  assert.equal(result.stopped, true);
  assert.equal(result.reason, 'not-running');
  assert.equal(result.pid, dead);
  assert.equal(existsSync(paths.pid), false);
  assert.equal(existsSync(paths.stream), false);
});

test('a live pid that is not our packaged binary is left completely alone', async () => {
  // This process is alive and is definitely not node_modules/agent-browser/bin,
  // so the owner check must refuse it -- signalling it would kill the test run.
  const paths = writeSidecars('foreign-pid-lane', process.pid);
  const result = await stopAgentBrowserDaemon('foreign-pid-lane');
  assert.equal(result.stopped, false);
  assert.equal(result.reason, 'pid-owner-mismatch');
  assert.equal(result.pid, process.pid);
  // Sidecars stay: they belong to whatever really owns that pid.
  assert.equal(existsSync(paths.pid), true);
  assert.equal(existsSync(paths.sock), true);
});

test('an unsafe lane name reaps nothing', async () => {
  const result = await stopAgentBrowserDaemon('../escape');
  assert.equal(result.stopped, false);
  assert.equal(result.reason, 'unsafe-session-name');
});

test('stopAgentBrowserDaemon keeps sidecars if a new daemon replaces the pid during exit wait', async () => {
  const binDir = makeTmpDir('fake-daemon-bin');
  const fakeBin = join(binDir, 'agent-browser');
  const paths = agentBrowserSidecarPaths('replaced-daemon-lane');
  symlinkSync(process.execPath, fakeBin);
  const savedBin = process.env.WEB_PLANE_TEST_AGENT_BROWSER_BIN;
  process.env.WEB_PLANE_TEST_AGENT_BROWSER_BIN = fakeBin;
  const { spawn } = await import('node:child_process');
  const child = spawn(
    fakeBin,
    [
      '-e',
      "const fs = require('node:fs');"
        + "process.on('SIGTERM', () => { fs.writeFileSync(process.argv[1], '999999\\n'); process.exit(0); });"
        + "fs.writeFileSync(process.argv[2], 'ready');"
        + "setInterval(() => {}, 1000);",
      paths.pid,
      join(binDir, 'ready'),
    ],
    { stdio: 'ignore' }
  );
  try {
    const deadline = Date.now() + 2_000;
    while (!existsSync(join(binDir, 'ready')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    writeSidecars('replaced-daemon-lane', child.pid);
    const result = await stopAgentBrowserDaemon('replaced-daemon-lane', { timeoutMs: 2_000 });
    assert.equal(result.stopped, true);
    assert.equal(result.reason, 'replaced');
    assert.equal(result.replacementPid, 999999);
    assert.equal(existsSync(paths.pid), true);
    assert.equal(existsSync(paths.sock), true);
    assert.equal(existsSync(paths.target), true);
  } finally {
    try { process.kill(child.pid, 'SIGKILL'); } catch {}
    if (savedBin === undefined) delete process.env.WEB_PLANE_TEST_AGENT_BROWSER_BIN;
    else process.env.WEB_PLANE_TEST_AGENT_BROWSER_BIN = savedBin;
    removeTmpDir(binDir);
  }
});

test('reapDisconnectedDaemon skips reaping if a replacement monitor or re-attach owns the lane', async () => {
  const calls = [];
  const base = { lane: 'demo', session: 'default', port: 9222, targetId: 'T1' };
  const unlocked = () => () => {};

  const r1 = await reapDisconnectedDaemon(base, {
    acquireLock: async () => unlocked(),
    monitorAlive: () => true,
    getLaneState: () => ({ port: 9222, targetId: 'T1' }),
    stopDaemon: async (lane) => { calls.push(lane); return { stopped: true }; },
  });
  assert.equal(r1.skipped, true);
  assert.equal(r1.reason, 'replaced-by-monitor');

  const r2 = await reapDisconnectedDaemon(base, {
    acquireLock: async () => unlocked(),
    monitorAlive: () => false,
    getLaneState: () => ({ port: 9222, targetId: 'T2' }),
    stopDaemon: async (lane) => { calls.push(lane); return { stopped: true }; },
  });
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, 'lane-reattached');

  const r3 = await reapDisconnectedDaemon(base, {
    acquireLock: async () => unlocked(),
    monitorAlive: () => false,
    getLaneState: () => null,
    stopDaemon: async (lane) => { calls.push(lane); return { stopped: true }; },
  });
  assert.equal(r3.skipped, true);
  assert.equal(r3.reason, 'lane-forgotten');

  const r4 = await reapDisconnectedDaemon(base, {
    acquireLock: async () => { const e = new Error('busy'); e.code = 'LANE_BUSY'; throw e; },
    monitorAlive: () => false,
    getLaneState: () => ({ port: 9222, targetId: 'T1' }),
    stopDaemon: async (lane) => { calls.push(lane); return { stopped: true }; },
  });
  assert.equal(r4.skipped, true);
  assert.equal(r4.reason, 'profile-busy');

  assert.deepEqual(calls, []);

  const r5 = await reapDisconnectedDaemon(
    { ...base, expectedPid: 42 },
    {
      acquireLock: async () => unlocked(),
      monitorAlive: () => false,
      getLaneState: () => ({ port: 9222, targetId: 'T1' }),
      stopDaemon: async (lane, opts) => {
        calls.push({ lane, opts });
        return { stopped: true, reason: 'stopped', pid: 42 };
      },
    }
  );
  assert.equal(r5.skipped, false);
  assert.equal(r5.stopped, true);
  assert.deepEqual(calls, [{ lane: 'demo', opts: { expectedPid: 42 } }]);
});

test('stopAgentBrowserDaemon with expectedPid refuses to touch a daemon started by another profile', async () => {
  const paths = writeSidecars('cross-profile-lane', process.pid);
  const result = await stopAgentBrowserDaemon('cross-profile-lane', { expectedPid: 111 });
  assert.equal(result.stopped, false);
  assert.equal(result.reason, 'pid-changed');
  assert.equal(result.pid, process.pid);
  assert.equal(result.expectedPid, 111);
  assert.equal(existsSync(paths.pid), true);
  assert.equal(existsSync(paths.sock), true);
  assert.equal(existsSync(paths.target), true);
});
