import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { runCli } from '../helpers/cli.js';
import { requireMacGui } from '../helpers/browser.js';
import { makeTmpDir, removeTmpDir, REPO_ROOT } from '../helpers/tmpdir.js';

// While any CDP client has the Runtime domain enabled in a target, V8 formats
// every console argument there, which calls Error.prepareStackTrace for an
// Error argument. hCaptcha's hsw.js detects exactly that from its cross-origin
// iframe and then fails the check, so a site such as Lever answers the submit
// with HTTP 400. Playwright, agent-browser, the lane monitor and the per-command
// diagnostics all used to enable it in every out-of-process iframe. This test
// asks the framed page itself whether anything is listening, after the lane
// has attached and run the commands that open diagnostic connections.
const home = makeTmpDir('child-target-runtime');
const runtime = join(home, '.web-plane');
const socketDir = join(REPO_ROOT, 'tmp', `r${process.pid}`);
const session = `cr${process.pid}`;
const lane = `child${process.pid}`;
let server;
let port;

function cli(args, { timeout = 70_000 } = {}) {
  return runCli(args, {
    home,
    timeout,
    env: { WEB_PLANE_RUNTIME_DIR: runtime, AGENT_BROWSER_SOCKET_DIR: socketDir },
  });
}

function laneState(name) {
  const key = createHash('sha256').update(name).digest('hex');
  const path = join(runtime, 'lanes', `${key}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

const PROBE = `(() => {
  let calls = 0;
  const previous = Error.prepareStackTrace;
  Error.prepareStackTrace = (error, frames) => { calls++; return previous ? previous(error, frames) : String(error); };
  console.debug(new EvalError('probe'));
  Error.prepareStackTrace = previous;
  return calls;
})()`;

/**
 * Evaluate the probe in the child frame over a connection of our own, which
 * never enables Runtime unless `enableFirst` asks it to (the positive control).
 */
async function probeChild(cdpPort, { enableFirst = false } = {}) {
  const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
  const child = targets.find((t) => t.type === 'iframe' && t.url === `http://localhost:${port}/child`);
  assert.ok(child, 'the cross-site child is not an out-of-process iframe target');
  const ws = new WebSocket(child.webSocketDebuggerUrl);
  await once(ws, 'open');
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mine = ++id;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 5_000);
    ws.addEventListener('message', function onMessage(event) {
      const message = JSON.parse(event.data);
      if (message.id !== mine) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      resolve(message.result);
    });
    ws.send(JSON.stringify({ id: mine, method, params }));
  });
  try {
    if (enableFirst) await send('Runtime.enable');
    const result = await send('Runtime.evaluate', { expression: PROBE, returnByValue: true });
    return result?.result?.value;
  } finally {
    ws.close();
  }
}

before(async () => {
  requireMacGui();
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  chmodSync(socketDir, 0o700);
  server = spawn(process.execPath, [join(REPO_ROOT, 'tests', 'fixtures', 'oopif-server.mjs')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [line] = await once(createInterface({ input: server.stdout }), 'line');
  port = JSON.parse(line).port;
  console.log('child-target-runtime: installing an isolated exact-checkout runtime');
  const installed = cli(['install']);
  assert.equal(installed.code, 0, installed.all);
});

after(async () => {
  try { cli([`-s=${session}`, 'close']); } catch {}
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await once(server, 'exit');
  }
  removeTmpDir(socketDir);
  removeTmpDir(home);
});

test('no web-plane client enables Runtime in a cross-site iframe', async () => {
  const attached = cli([`-s=${session}`, 'attach', '--as', lane, `http://127.0.0.1:${port}/`]);
  assert.equal(attached.code, 0, attached.all);
  const state = laneState(lane);
  assert.ok(state?.port > 0, `missing state for ${lane}`);
  const titled = await waitFor(async () => {
    const targets = await fetch(`http://127.0.0.1:${state.port}/json/list`).then((r) => r.json());
    return targets.some((t) => t.type === 'page' && t.title === 'Fetched pong');
  }, 15_000);
  assert.ok(titled, 'the page never framed its cross-site child');

  // snapshot runs the canvas probe in every frame; key probes every frame's focus.
  for (const args of [['snapshot'], ['key', 'End'], ['errors'], ['console']]) {
    const result = cli(['lane', lane, ...args]);
    assert.equal(result.code, 0, `${args.join(' ')}:\n${result.all}`);
  }

  // Playwright's own snapshot walks into the visible cross-site frame through
  // a utility world created without Runtime, instead of waiting for one.
  const started = Date.now();
  const snapshot = cli([`-s=${session}`, 'snapshot'], { timeout: 30_000 });
  assert.equal(snapshot.code, 0, snapshot.all);
  assert.doesNotMatch(snapshot.all, /timed out/i);
  assert.ok(Date.now() - started < 10_000, `proxied snapshot took ${Date.now() - started}ms`);
  const file = snapshot.stdout.match(/\[Snapshot\]\(([^)]+\.yml)\)/)?.[1];
  assert.ok(file, snapshot.stdout);
  assert.match(readFileSync(join(process.cwd(), file), 'utf8'), /iframe \[ref=[^\]]+\]:\n\s+- main \[ref=[^\]]+\]: child frame/);

  assert.equal(await probeChild(state.port), 0, 'a client has Runtime enabled in the child frame');
  // The probe is not blind: with Runtime enabled on our own connection it fires.
  assert.ok(await probeChild(state.port, { enableFirst: true }) >= 1, 'the probe cannot see an enabled Runtime');

  // The driver keeps no console or error buffer now; the lane views read the
  // monitor's log of the lane's own page instead.
  const fired = cli(['lane', lane, 'eval',
    "console.warn('lane console marker'); setTimeout(() => { throw new Error('lane error marker'); }, 0); 1"]);
  assert.equal(fired.code, 0, fired.all);
  assert.ok(await waitFor(() => /lane error marker/.test(cli(['lane', lane, 'errors']).stdout), 5_000),
    'lane errors did not report the page error');
  assert.match(cli(['lane', lane, 'console']).stdout, /\[warning\] lane console marker/);

  const closed = cli(['lane', lane, 'close']);
  assert.equal(closed.code, 0, closed.all);
});
