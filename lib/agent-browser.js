import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { arch, homedir, platform } from 'os';
import { dirname, join, resolve } from 'path';
import { PROJECT_DIR, paths } from './config.js';
import { recallLane } from './lane-state.js';

// npm keeps dependency binaries private to the package that declared them. A
// global web-plane install therefore does not put agent-browser on the user's
// PATH, and consulting PATH here can silently select an older Homebrew copy.
// web-plane runs only the pinned package's client, as patched into the runtime.
export const AGENT_BROWSER_ENTRY = join(
  PROJECT_DIR,
  'node_modules',
  'agent-browser',
  'bin',
  'agent-browser.js'
);

// The packaged native client for this Mac, which `install` copies into the
// runtime. agent-browser.js only spawns it and does not forward signals to
// it, so killing the wrapper on a timeout orphaned the client; web-plane runs
// the client directly so a timeout stops the process that is actually waiting.
export function packagedAgentBrowserClient() {
  const archKey = ['x64', 'x86_64'].includes(arch()) ? 'x64'
    : ['arm64', 'aarch64'].includes(arch()) ? 'arm64' : null;
  if (platform() !== 'darwin' || !archKey) return null;
  const name = `agent-browser-darwin-${archKey}`;
  return { name, path: join(dirname(AGENT_BROWSER_ENTRY), name) };
}

// agent-browser enables the Runtime domain on every page, out-of-process
// iframe and worker it attaches to, and uses it only to buffer console
// messages and exceptions (it evaluates without execution-context ids). While
// any client has Runtime enabled in a target, V8 serializes every console
// argument there; hCaptcha's hsw.js detects that from its cross-origin iframe
// and fails the check, so a site rejects the submission. `install` therefore
// runs a copy whose one `Runtime.enable` method name is replaced by
// `Network.enable`, which the same enable sequence already sends. The hashes
// pin the 0.34.0 clients this substitution was verified against; a different
// client fails the install rather than being patched blind.
export const AGENT_BROWSER_CLIENT_SHA256 = {
  'agent-browser-darwin-arm64': 'd680a7a96ab86e9ab9d2b571b12919b761e93682ad1de714bbd5ac849c8d7c9c',
  'agent-browser-darwin-x64': 'dad3c9f9e67791a44a768a98847510c61a7b568a0499c602632b8aee411101e7',
};
const RUNTIME_ENABLE = Buffer.from('Runtime.enable');
const RUNTIME_ENABLE_SUBSTITUTE = Buffer.from('Network.enable');

function occurrences(buffer, needle) {
  const found = [];
  for (let at = buffer.indexOf(needle); at !== -1; at = buffer.indexOf(needle, at + 1)) found.push(at);
  return found;
}

/** Return a copy of the client with its only `Runtime.enable` literal replaced. */
export function withoutRuntimeEnable(client) {
  const found = occurrences(client, RUNTIME_ENABLE);
  if (found.length !== 1) {
    throw new Error(`expected exactly one 'Runtime.enable' in the agent-browser client, found ${found.length}`);
  }
  const patched = Buffer.from(client);
  RUNTIME_ENABLE_SUBSTITUTE.copy(patched, found[0]);
  return patched;
}

/**
 * Write the pinned packaged client, without Runtime.enable and ad-hoc signed
 * again (the edit invalidates its signature), to `out`. Throws for any client
 * other than a pinned one.
 */
export function writePatchedAgentBrowserClient(out) {
  const client = packagedAgentBrowserClient();
  if (!client || !existsSync(client.path)) throw new Error('the packaged agent-browser has no client for this Mac');
  const body = readFileSync(client.path);
  const digest = createHash('sha256').update(body).digest('hex');
  if (digest !== AGENT_BROWSER_CLIENT_SHA256[client.name]) {
    throw new Error(
      `${client.path} is not the pinned agent-browser client (sha256 ${digest}); ` +
        'its Runtime.enable substitution has not been verified for this build'
    );
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, withoutRuntimeEnable(body), { mode: 0o755 });
  execFileSync('codesign', ['--force', '--sign', '-', out], { stdio: ['ignore', 'ignore', 'pipe'] });
}

/** Whether a client binary can still enable the Runtime domain. */
export function clientEnablesRuntime(client) {
  return occurrences(client, RUNTIME_ENABLE).length > 0;
}

function nativeAgentBrowserBinary() {
  return existsSync(paths.agentBrowserBin) ? paths.agentBrowserBin : null;
}

// A lane command runs while its caller holds the profile-wide command lock, and
// spawnSync blocks the event loop, so nothing else can end it. An `eval` whose
// promise never settles used to hold that lock forever and turn every other
// agent's command on the profile into LANE_BUSY. Every driver call now has a
// ceiling unless its caller set one: a `wait --timeout N` gets N plus a margin,
// anything else WEB_PLANE_DRIVER_TIMEOUT_MS (default 60 s).
const DEFAULT_DRIVER_TIMEOUT_MS = 60_000;
const WAIT_TIMEOUT_MARGIN_MS = 15_000;

export function defaultDriverTimeout(args) {
  const waitIndex = args.indexOf('wait');
  if (waitIndex >= 0) {
    const flag = args.indexOf('--timeout', waitIndex);
    const requested = flag >= 0 ? Number(args[flag + 1]) : NaN;
    if (Number.isFinite(requested) && requested > 0) return requested + WAIT_TIMEOUT_MARGIN_MS;
  }
  const configured = Number(process.env.WEB_PLANE_DRIVER_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_DRIVER_TIMEOUT_MS;
}

export function normalizeSpawnTimeout(result, { phase, timeoutMs }) {
  if (result?.error?.code !== 'ETIMEDOUT') return result;
  const message = `${phase} timed out after ${timeoutMs}ms`;
  const priorStderr = result.stderr == null ? '' : String(result.stderr).trim();
  const stderr = [priorStderr, message].filter(Boolean).join('\n');
  return { ...result, status: 124, stderr: `${stderr}\n`, timedOut: true };
}

/** Run web-plane's packaged agent-browser, never an unrelated PATH entry. */
export function runAgentBrowser(args, { cdpPort = null, ...options } = {}) {
  const value = (flag) => {
    const index = args.findIndex(arg => arg === flag || arg.startsWith(`${flag}=`));
    return index < 0 ? null : args[index].includes('=')
      ? args[index].slice(flag.length + 1) : args[index + 1];
  };
  const session = value('--session') ?? 'default';
  const connectIndex = args.indexOf('connect');
  const endpoint = cdpPort ?? value('--cdp') ?? recallLane(session)?.port ??
    (connectIndex >= 0 ? args[connectIndex + 1] : null);
  const informational = !args.length || args.some(arg => ['--version', '-v', '--help', '-h'].includes(arg));
  if (!endpoint && !informational) {
    const stderr = 'web-plane: agent-browser requires a connected lane or an explicit --cdp endpoint. ' +
      'Use web-plane attach, or pass --cdp <port> for a manual connection.\n';
    if (options.stdio === 'inherit') process.stderr.write(stderr);
    return { status: 1, stdout: '', stderr };
  }
  // --cdp also sets the daemon's reconnect endpoint. A lost connection must
  // fail against that endpoint instead of launching a temporary Chrome.
  const driverArgs = endpoint && !value('--cdp') ? ['--cdp', String(endpoint), ...args] : args;
  // The override exists for tests that prove an old or broken dependency is
  // rejected. Production installs always use the runtime's patched client.
  const override = process.env.WEB_PLANE_TEST_AGENT_BROWSER_BIN;
  const native = override ?? nativeAgentBrowserBinary();
  if (!native) {
    // No fallback to the unpatched package client: it would put the Runtime
    // domain back into every iframe without anything saying so.
    const stderr = `web-plane: the runtime agent-browser client is missing (${paths.agentBrowserBin}). ` +
      'Fix: web-plane install\n';
    if (options.stdio === 'inherit') process.stderr.write(stderr);
    return { status: 1, stdout: '', stderr };
  }
  const bounded = options.timeout === undefined && !informational;
  const env = driverEnvironment(options.env ?? process.env);
  const spawnOptions = bounded
    ? { ...options, env, timeout: defaultDriverTimeout(args), killSignal: options.killSignal ?? 'SIGTERM' }
    : { ...options, env };
  const result = spawnSync(native, driverArgs, spawnOptions);
  if (!bounded) return result;
  const command = args.find((arg, i) => !String(arg).startsWith('-') && !['--session', '--cdp'].includes(args[i - 1])) ?? 'command';
  const normalized = normalizeSpawnTimeout(result, {
    phase: `agent-browser ${command} for lane '${session}'`,
    timeoutMs: spawnOptions.timeout,
  });
  if (normalized.timedOut) {
    const reset = resetAgentBrowserDaemon(session);
    const driver = reset.reset
      ? `restarted lane '${session}'s driver, still pinned to its tab, so later commands do not queue behind it ` +
        '(take a fresh snapshot: earlier refs are gone)'
      : `could not restart lane '${session}'s driver (${reset.reason}), so later commands may wait behind it`;
    const note = `web-plane: stopped it so the profile's command lock is released, and ${driver}. ` +
      'The page may still be running it. Raise WEB_PLANE_DRIVER_TIMEOUT_MS for a command that is meant to run longer.\n';
    if (options.stdio === 'inherit') process.stderr.write(normalized.stderr + note);
    else normalized.stderr += note;
  }
  return normalized;
}

// agent-browser reads these as the proxy of a browser it launches itself. It
// never launches one for web-plane, but a proxy URL with credentials still
// makes its daemon enable Fetch interception, for proxy authentication, on
// every tab in the shared Chrome. Each request then waits for that daemon to
// continue it, and 0.34.0 can lose the CDP connection that interception
// belongs to while the connection stays open, which stalls every tab until
// the daemon exits. A caller's proxy (an agent host routing its own API
// traffic) must therefore never reach the driver.
const DRIVER_PROXY_VARIABLES = [
  'AGENT_BROWSER_PROXY',
  'AGENT_BROWSER_PROXY_BYPASS',
  'AGENT_BROWSER_PROXY_USERNAME',
  'AGENT_BROWSER_PROXY_PASSWORD',
  'HTTP_PROXY', 'http_proxy',
  'HTTPS_PROXY', 'https_proxy',
  'ALL_PROXY', 'all_proxy',
];

export function driverEnvironment(env) {
  const result = { ...env };
  for (const name of DRIVER_PROXY_VARIABLES) delete result[name];
  return result;
}

const AGENT_BROWSER_SIDECAR_SUFFIXES = [
  'pid',
  'config',
  'version',
  'stream',
  'sock',
  'target',
];

function daemonIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function agentBrowserSidecarPaths(session) {
  if (!/^[A-Za-z0-9._-]+$/.test(session)) return null;
  const dir = resolve(
    process.env.AGENT_BROWSER_SOCKET_DIR ?? join(homedir(), '.agent-browser')
  );
  const stem = resolve(dir, session);
  if (dirname(stem) !== dir) return null;
  return Object.fromEntries(
    AGENT_BROWSER_SIDECAR_SUFFIXES.map((suffix) => [suffix, `${stem}.${suffix}`])
  );
}

function removeAgentBrowserSidecars(pathsForSession, { keepBinding = false } = {}) {
  if (!pathsForSession) return;
  for (const [suffix, path] of Object.entries(pathsForSession)) {
    if (keepBinding && suffix === 'target') continue;
    try { unlinkSync(path); } catch {}
  }
}

// The daemon's own pid file names it; only a process started from the runtime
// client, the packaged one an older release ran, or the test override's
// directory may be signalled through it.
function ownedDaemon(sidecars) {
  let pid;
  try {
    pid = Number(readFileSync(sidecars.pid, 'utf8').trim());
  } catch {
    return { running: false };
  }
  if (!daemonIsAlive(pid)) return { running: false, pid };
  let command = '';
  try {
    command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
    }).trim();
  } catch {}
  const override = process.env.WEB_PLANE_TEST_AGENT_BROWSER_BIN;
  const ownerDirs = [paths.agentBrowserDir, join(PROJECT_DIR, 'node_modules', 'agent-browser', 'bin')];
  if (override) ownerDirs.push(dirname(resolve(override)));
  if (!ownerDirs.some((dir) => command.startsWith(`${dir}/`))) {
    return { running: true, pid, owned: false, command };
  }
  return { running: true, pid, owned: true };
}

export function readAgentBrowserDaemonPid(session) {
  const sidecars = agentBrowserSidecarPaths(session);
  if (!sidecars) return null;
  try {
    const pid = Number(readFileSync(sidecars.pid, 'utf8').trim());
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

/** Stop only the packaged daemon belonging to one lane; never close shared Chrome. */
export async function stopAgentBrowserDaemon(
  session,
  { timeoutMs = 2_000, expectedPid } = {}
) {
  const sidecars = agentBrowserSidecarPaths(session);
  if (!sidecars) return { stopped: false, reason: 'unsafe-session-name' };

  const daemon = ownedDaemon(sidecars);
  if (expectedPid !== undefined && daemon.pid && daemon.pid !== expectedPid) {
    return { stopped: false, reason: 'pid-changed', pid: daemon.pid, expectedPid };
  }
  if (!daemon.running) {
    if (expectedPid === undefined || !daemon.pid || daemon.pid === expectedPid) {
      removeAgentBrowserSidecars(sidecars);
    }
    return { stopped: true, reason: 'not-running', ...(daemon.pid ? { pid: daemon.pid } : {}) };
  }
  const { pid } = daemon;
  if (expectedPid !== undefined && expectedPid === null) {
    return { stopped: false, reason: 'pid-changed', pid, expectedPid: null };
  }
  if (!daemon.owned) return { stopped: false, reason: 'pid-owner-mismatch', pid, command: daemon.command };

  try { process.kill(pid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + timeoutMs;
  while (daemonIsAlive(pid) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  if (daemonIsAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  if (daemonIsAlive(pid)) return { stopped: false, reason: 'did-not-exit', pid };

  // Re-check the pid file before removing sidecars: if another daemon started
  // for this lane during the exit wait, leave its sidecars intact.
  try {
    const currentPid = Number(readFileSync(sidecars.pid, 'utf8').trim());
    if (Number.isInteger(currentPid) && currentPid > 1 && currentPid !== pid) {
      return { stopped: true, reason: 'replaced', pid, replacementPid: currentPid };
    }
  } catch {}

  removeAgentBrowserSidecars(sidecars);
  return { stopped: true, reason: 'stopped', pid };
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Stop a lane's daemon after one of its commands timed out, keeping the
 * persisted tab binding, so the next command starts a fresh daemon that
 * re-selects the same pinned target.
 *
 * Killing the client does not cancel the command inside the daemon. agent-browser
 * 0.34 runs one command at a time under a single state lock; a Runtime.evaluate
 * that never settles holds it for its 30 s CDP timeout, and the client re-sends
 * the command on each 30 s socket read timeout (up to five times), so the daemon
 * keeps queued copies running long after web-plane gave up. Every later command
 * on the lane waited behind them. Synchronous because runAgentBrowser is.
 */
export function resetAgentBrowserDaemon(session) {
  const sidecars = agentBrowserSidecarPaths(session);
  if (!sidecars) return { reset: false, reason: 'unsafe-session-name' };
  const daemon = ownedDaemon(sidecars);
  if (!daemon.running) return { reset: true, reason: 'not-running' };
  if (!daemon.owned) return { reset: false, reason: 'pid-owner-mismatch', pid: daemon.pid };
  const { pid } = daemon;
  // Its SIGTERM handler waits for the state lock the stuck command holds, so a
  // short grace is all it gets. It owns no browser state worth saving: Chrome
  // drops the CDP session, and the pending evaluation with it, when it dies.
  try { process.kill(pid, 'SIGTERM'); } catch {}
  for (let waited = 0; daemonIsAlive(pid) && waited < 500; waited += 50) sleepSync(50);
  if (daemonIsAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
    for (let waited = 0; daemonIsAlive(pid) && waited < 1_000; waited += 50) sleepSync(50);
  }
  if (daemonIsAlive(pid)) return { reset: false, reason: 'did-not-exit', pid };
  removeAgentBrowserSidecars(sidecars, { keepBinding: true });
  return { reset: true, reason: 'stopped', pid };
}
