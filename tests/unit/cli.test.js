import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { packagedAgentBrowserClient } from '../../lib/agent-browser.js';
import { makeTmpDir, removeTmpDir, REPO_ROOT } from '../helpers/tmpdir.js';
import { runCli } from '../helpers/cli.js';

// The CLI is run as a subprocess here so the exit codes are the real ones. A
// command that fails while exiting 0 is this tool's characteristic bug, and only
// the process boundary can catch it.

const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));

// An empty $HOME: no runtime, no profiles, and — importantly — no way for these
// tests to touch a session the developer has open.
let home;
before(() => (home = makeTmpDir('cli-home')));
after(() => home && removeTmpDir(home));

test('the code needs the Node version package.json promises', () => {
  // agent-browser 0.34 declares Node 24 as its floor. CI runs these tests on the
  // exact major web-plane advertises, so lowering `engines` cannot make an
  // impossible dependency graph look supported.
  assert.ok(Number(process.versions.node.split('.')[0]) >= 24, process.version);
  assert.equal(typeof WebSocket, 'function', `no global WebSocket on ${process.version}`);
  assert.equal(typeof fetch, 'function', `no global fetch on ${process.version}`);
});

test('--version prints the version and nothing else', () => {
  const r = runCli(['--version'], { home });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), pkg.version);
});

test('--help lists the commands that exist', () => {
  const r = runCli(['--help'], { home });
  assert.equal(r.code, 0);
  for (const cmd of ['doctor', 'profiles', 'attach', 'lane', 'agent-browser', 'show', 'hide', 'status', 'panel', 'ui']) {
    assert.match(r.stdout, new RegExp(`\\n  ${cmd}\\b`), `help does not document '${cmd}'`);
  }
});

test('attach help exposes readiness flags without starting a browser', () => {
  const r = runCli(['attach', '--help'], { home });
  assert.equal(r.code, 0, r.all);
  for (const flag of ['--wait-for', '--timeout', '--no-wait']) assert.ok(r.stdout.includes(flag));
  assert.match(r.stdout, /Waits for load by default/);
});

test('lane help describes lane commands without requiring an attached lane', () => {
  const r = runCli(['lane', 'example', '--help'], { home });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Lane input:/);
  assert.match(r.stdout, /netlog --failed/);
  assert.match(r.stdout, /24-hour hard idle timeout/);
  assert.match(r.stdout, /Maximum Memory Saver/);
  assert.doesNotMatch(r.stdout, /One-time setup/);
});

test('removed keep and unkeep commands fail before Chrome or agent-browser are needed', () => {
  const runtime = join(home, 'keep-runtime');
  const lane = 'offline-lane';
  const laneDir = join(runtime, 'lanes');
  const statePath = join(
    laneDir,
    `${createHash('sha256').update(lane).digest('hex')}.json`
  );
  mkdirSync(laneDir, { recursive: true, mode: 0o700 });
  writeFileSync(statePath, `${JSON.stringify({
    version: 1,
    lane,
    session: 'offline-profile',
    port: 54321,
    targetId: 'gone-target',
    openedAt: '2026-08-28T00:00:00.000Z',
    lastCommandAt: '2026-08-28T00:00:00.000Z',
    keep: false,
    updatedAt: '2026-08-28T00:00:00.000Z',
  })}\n`, { mode: 0o600 });

  const kept = runCli(['lane', lane, 'keep'], {
    home,
    env: { WEB_PLANE_RUNTIME_DIR: runtime },
  });
  assert.equal(kept.code, 2, kept.all);
  assert.match(kept.stderr, /lane keep was removed/);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).keep, false);
  assert.doesNotMatch(kept.all, /agent-browser|recovery failed|not set up/);

  const unkept = runCli(['lane', lane, 'unkeep'], {
    home,
    env: { WEB_PLANE_RUNTIME_DIR: runtime },
  });
  assert.equal(unkept.code, 2, unkept.all);
  assert.match(unkept.stderr, /lane unkeep was removed/);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).keep, false);
  assert.doesNotMatch(unkept.all, /agent-browser|recovery failed|not set up/);
});

test('unknown top-level commands fail and suggest the nearest real command', () => {
  const r = runCli(['tabs'], { home });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown command 'tabs'/);
  assert.match(r.stderr, /Did you mean 'tab-list'/);
  assert.equal(r.stdout, '');
});

function agentBrowserProxyEnv() {
  const bin = join(home, 'old-agent-browser');
  const fake = join(bin, 'agent-browser');
  mkdirSync(bin, { recursive: true });
  writeFileSync(fake, '#!/bin/sh\nprintf "agent-browser 0.33.2\\n"\n');
  chmodSync(fake, 0o755);
  return { PATH: `${bin}:${process.env.PATH}`, WEB_PLANE_RUNTIME_DIR: '' };
}

test('without the runtime client the agent-browser proxy refuses instead of falling back', () => {
  const runtimeHome = join(home, 'missing-client-home');
  mkdirSync(runtimeHome, { recursive: true });
  const missing = runCli(['agent-browser', '--version'], { home: runtimeHome, env: agentBrowserProxyEnv() });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /runtime agent-browser client is missing/);
});

// The runtime client is a copy of the package's macOS client; other platforms have none to copy.
test('the agent-browser proxy uses the runtime client instead of PATH or the package', {
  skip: process.platform !== 'darwin' && 'the runtime agent-browser client exists only on macOS',
}, () => {
  const runtimeHome = join(home, 'runtime-client-home');
  const client = join(runtimeHome, '.web-plane', 'agent-browser', 'agent-browser');
  mkdirSync(dirname(client), { recursive: true });
  copyFileSync(packagedAgentBrowserClient().path, client);
  chmodSync(client, 0o755);
  const r = runCli(['agent-browser', '--version'], { home: runtimeHome, env: agentBrowserProxyEnv() });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'agent-browser 0.34.0');
});

test('an unbound agent-browser command cannot launch a temporary browser', () => {
  const r = runCli(['agent-browser', '--session', 'unbound', 'open', 'about:blank'], { home });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /requires a connected lane or an explicit --cdp endpoint/);
});

test('a lane keeps its CDP endpoint when page arguments contain connect', () => {
  const runtime = join(home, 'driver-runtime');
  const lane = 'bound-driver';
  const dir = join(runtime, 'lanes');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${createHash('sha256').update(lane).digest('hex')}.json`), JSON.stringify({
    version: 2, lane, session: 'profile', port: 54321, targetId: 'owned-tab',
  }));
  const driver = join(home, 'capture-driver');
  writeFileSync(driver, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n');
  chmodSync(driver, 0o755);
  const r = runCli(['agent-browser', '--session', lane, 'fill', 'connect', 'text'], {
    home, env: { WEB_PLANE_RUNTIME_DIR: runtime, WEB_PLANE_TEST_AGENT_BROWSER_BIN: driver },
  });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(JSON.parse(r.stdout), ['--cdp', '54321', '--session', lane, 'fill', 'connect', 'text']);
});

function boundLaneRuntime(lane) {
  const runtime = join(home, `runtime-${lane}`);
  const dir = join(runtime, 'lanes');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${createHash('sha256').update(lane).digest('hex')}.json`), JSON.stringify({
    version: 2, lane, session: 'profile', port: 54321, targetId: 'owned-tab',
  }));
  return runtime;
}

test('a driver command that never returns is stopped instead of holding the profile', () => {
  // A page eval whose promise never settles used to block forever while the
  // caller held the profile-wide command lock, so every other agent on the
  // profile got LANE_BUSY until someone killed the process by hand.
  const lane = 'hung-eval';
  const runtime = boundLaneRuntime(lane);
  const driver = join(home, 'hanging-driver');
  writeFileSync(driver, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n');
  chmodSync(driver, 0o755);
  const started = Date.now();
  const r = runCli(['agent-browser', '--session', lane, 'eval', 'new Promise(() => {})'], {
    home,
    env: { WEB_PLANE_RUNTIME_DIR: runtime, WEB_PLANE_TEST_AGENT_BROWSER_BIN: driver, WEB_PLANE_DRIVER_TIMEOUT_MS: '500' },
  });
  assert.equal(r.code, 124, r.all);
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  assert.match(r.stderr, /agent-browser eval for lane 'hung-eval' timed out after 500ms/);
  assert.match(r.stderr, /command lock is released/);
});

test('a timed-out command does not leave the lane\'s next command waiting behind it', () => {
  // agent-browser runs one command at a time inside its daemon and keeps
  // running a command after its client is killed. A never-settling eval used
  // to keep the daemon busy, so the lane's next command hung behind it. This
  // fake reproduces that: the hung eval leaves a daemon behind, and any
  // command waits while that daemon lives.
  const lane = 'busy-daemon';
  const runtime = boundLaneRuntime(lane);
  const socketDir = join(home, `sockets-${lane}`);
  const bin = join(home, `fake-agent-browser-${lane}`);
  mkdirSync(bin, { recursive: true });
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  // A link in the driver's own directory: ps reports the path it was started
  // by, as it does for the packaged daemon.
  symlinkSync('/bin/sleep', join(bin, 'daemon'));
  const driver = join(bin, 'agent-browser');
  writeFileSync(driver, `#!/usr/bin/env node
const { spawn } = await import('node:child_process');
const fs = await import('node:fs');
const path = await import('node:path');
const args = process.argv.slice(2);
const session = args[args.indexOf('--session') + 1];
const pidFile = path.join(process.env.AGENT_BROWSER_SOCKET_DIR, session + '.pid');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const daemon = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : null;
if (args.includes('new Promise(() => {})')) {
  const child = spawn(path.join(path.dirname(process.argv[1]), 'daemon'), ['600'], { detached: true, stdio: 'ignore' });
  child.unref();
  fs.writeFileSync(pidFile, String(child.pid));
  fs.writeFileSync(path.join(process.env.AGENT_BROWSER_SOCKET_DIR, session + '.target'), '{"targetId":"owned-tab","pinned":true}');
  setInterval(() => {}, 1000);
} else if (daemon && alive(daemon)) {
  setInterval(() => {}, 1000);
} else {
  console.log('"answered"');
}
`);
  chmodSync(driver, 0o755);
  const env = {
    WEB_PLANE_RUNTIME_DIR: runtime,
    WEB_PLANE_TEST_AGENT_BROWSER_BIN: driver,
    AGENT_BROWSER_SOCKET_DIR: socketDir,
    WEB_PLANE_DRIVER_TIMEOUT_MS: '1000',
  };
  let daemonPid = null;
  try {
    const hung = runCli(['agent-browser', '--session', lane, 'eval', 'new Promise(() => {})'], { home, env });
    assert.equal(hung.code, 124, hung.all);
    const next = runCli(['agent-browser', '--session', lane, 'eval', 'location.href'], {
      home, env: { ...env, WEB_PLANE_DRIVER_TIMEOUT_MS: '5000' },
    });
    assert.equal(next.code, 0, next.all);
    assert.equal(next.stdout.trim(), '"answered"');
    assert.ok(existsSync(join(socketDir, `${lane}.target`)), 'the tab binding must survive the driver restart');
  } finally {
    try { daemonPid = Number(readFileSync(join(socketDir, `${lane}.pid`), 'utf8')); } catch {}
    if (daemonPid) try { process.kill(daemonPid, 'SIGKILL'); } catch {}
  }
});

test('a readiness wait keeps the timeout it asked for', () => {
  const lane = 'slow-wait';
  const runtime = boundLaneRuntime(lane);
  const driver = join(home, 'slow-driver');
  writeFileSync(driver, '#!/usr/bin/env node\nsetTimeout(() => console.log("ready"), 1200);\n');
  chmodSync(driver, 0o755);
  const r = runCli(['agent-browser', '--session', lane, 'wait', '--load', 'load', '--timeout', '1000'], {
    home,
    env: { WEB_PLANE_RUNTIME_DIR: runtime, WEB_PLANE_TEST_AGENT_BROWSER_BIN: driver, WEB_PLANE_DRIVER_TIMEOUT_MS: '300' },
  });
  assert.equal(r.code, 0, r.all);
  assert.equal(r.stdout.trim(), 'ready');
});

test('custom commands reject --profile instead of ignoring it or reading it as a URL', () => {
  for (const args of [
    ['--profile', '/some/dir', 'cdp'],
    ['attach', '--profile=/some/dir', 'https://example.com'],
  ]) {
    const r = runCli(args, { home });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--profile is not supported/);
    assert.match(r.stderr, /-s=<name>/);
    assert.doesNotMatch(r.all, /not set up/);
  }
});

test('`list` is refused rather than answered by playwright-cli', () => {
  // Proxying it succeeds and prints playwright-cli's own session registry, which
  // keeps names whose profile dirs are gone and omits profiles it never opened.
  // Believing it costs a real login: you conclude the user's profile isn't there
  // and start a fresh logged-out one.
  const r = runCli(['list'], { home });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /web-plane profiles/);
});

test('a proxied command on an unconfigured machine says so instead of half-working', () => {
  const r = runCli(['snapshot'], { home });
  assert.equal(r.code, 1);
  assert.match(r.all, /not set up\. Run: web-plane install/);
});

test("status reports no session rather than the user's own Chrome", () => {
  // The developer running this may well have Chrome open. web-plane must not
  // claim it: it has no suppression hook, and a SIGUSR1 to it would kill it.
  const r = runCli(['status'], { home });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /No browser session running\./);
});

test('show, hide and toggle with no browser fail in one line, not a stack trace', () => {
  for (const cmd of ['show', 'hide', 'toggle']) {
    const r = runCli(['-s=definitely-not-running', cmd], { home });
    assert.equal(r.code, 1, r.all);
    assert.match(r.stderr, new RegExp(`^web-plane ${cmd}: No Chrome process`));
    assert.doesNotMatch(r.all, /\n\s+at /, `${cmd} printed a stack trace`);
  }
});

test('panel control refuses to signal an unversioned runtime', () => {
  const r = runCli(['-s=not-running', 'panel', 'status'], { home });
  assert.equal(r.code, 1);
  const response = JSON.parse(r.stdout);
  assert.equal(response.error.code, 'RUNTIME_MISMATCH');
  assert.match(response.error.message, /web-plane install/);
});

test('UI status refuses to signal an unversioned runtime', () => {
  const r = runCli(['-s=not-running', 'ui', 'status'], { home });
  assert.equal(r.code, 1);
  const response = JSON.parse(r.stdout);
  assert.equal(response.error.code, 'RUNTIME_MISMATCH');
  assert.match(response.error.message, /web-plane install/);
});

test('close never claims success for a session it could not find', () => {
  const r = runCli(['-s=definitely-not-running', 'close'], { home });
  assert.notEqual(r.code, 0);
  assert.doesNotMatch(r.all, /Closed session/);
});
