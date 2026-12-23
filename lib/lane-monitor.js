import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { basename } from 'node:path';
import { watch } from 'node:fs';
import { LANE_FOCUS_IDLE_MS, LANE_TTL_MS, paths, REAP_INTERVAL_MS } from './config.js';
import { readAgentBrowserDaemonPid, stopAgentBrowserDaemon } from './agent-browser.js';
import { CdpConnection } from './cdp-client.js';
import { laneFocusDecision, laneReapDecision, nextLaneSweepDelay } from './lane-lifecycle.js';
import { listRestoredPageTargets, resolveDiscardReplacement } from './lane-recovery.js';
import { appendLaneEvent, laneEventsPath } from './lane-events.js';
import { forgetLane, laneStatePaths, recallLane, updateLaneTarget } from './lane-state.js';
import { acquireProfileCommandLock } from './profile-command-lock.js';
import { stopClientlessServiceWorkers } from './service-workers.js';
import { appendSessionEvent } from './profile-runtime.js';

const THIS_FILE = fileURLToPath(import.meta.url);

function monitorKey(lane) {
  return createHash('sha256').update(lane).digest('hex');
}

export function laneMonitorPaths(lane) {
  const key = monitorKey(lane);
  return {
    pid: resolve(paths.runDir, `.lane-monitor-${key}.json`),
    ready: resolve(paths.runDir, `.lane-monitor-${key}.ready.json`),
  };
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Whether the detached monitor recorded for this lane is still running. */
export function laneMonitorAlive(lane) {
  try {
    const state = JSON.parse(readFileSync(laneMonitorPaths(lane).pid, 'utf8'));
    return processIsAlive(state.pid);
  } catch {
    return false;
  }
}

export function stopLaneMonitor(lane) {
  const statePaths = laneMonitorPaths(lane);
  try {
    const state = JSON.parse(readFileSync(statePaths.pid, 'utf8'));
    if (processIsAlive(state.pid)) process.kill(state.pid, 'SIGTERM');
  } catch {}
  for (const path of [statePaths.pid, statePaths.ready]) {
    try { unlinkSync(path); } catch {}
  }
}

export async function startLaneMonitor({ lane, session, port, targetId }) {
  stopLaneMonitor(lane);
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  chmodSync(paths.runDir, 0o700);
  const statePaths = laneMonitorPaths(lane);
  const token = randomUUID();
  const config = { lane, session, port, targetId, token,
    webauthnDisabled: recallLane(lane)?.webauthnDisabled === true };
  const child = spawn(process.execPath, [THIS_FILE, '--worker', JSON.stringify(config)], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
  writeFileSync(
    statePaths.pid,
    `${JSON.stringify({ pid: child.pid, lane, session, targetId, token })}\n`,
    { mode: 0o600, flag: 'wx' }
  );

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      const ready = JSON.parse(readFileSync(statePaths.ready, 'utf8'));
      if (ready.token === token) {
        return { pid: child.pid, events: laneEventsPath(session, lane) };
      }
    } catch {}
    if (!processIsAlive(child.pid)) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  stopLaneMonitor(lane);
  throw new Error(`lane diagnostics did not become ready; inspect ${laneEventsPath(session, lane)}`);
}

function remoteValueText(arg) {
  if (Object.hasOwn(arg ?? {}, 'value')) {
    try { return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value); } catch {}
  }
  return arg?.description ?? arg?.unserializableValue ?? arg?.type ?? '';
}

export async function reapDisconnectedDaemon(
  { lane, session, port, targetId, expectedPid },
  {
    acquireLock = (name) => acquireProfileCommandLock(name, { timeoutMs: 2_000 }),
    monitorAlive = laneMonitorAlive,
    getLaneState = recallLane,
    stopDaemon = stopAgentBrowserDaemon,
    record = () => {},
  } = {}
) {
  let releaseLock = null;
  try {
    releaseLock = await acquireLock(session);
  } catch (error) {
    if (error?.code === 'LANE_BUSY') {
      record({ type: 'daemon-reap-on-disconnect-skipped', reason: 'profile-busy' });
      return { stopped: false, skipped: true, reason: 'profile-busy' };
    }
    throw error;
  }
  try {
    if (monitorAlive(lane)) {
      record({ type: 'daemon-reap-on-disconnect-skipped', reason: 'replaced-by-monitor' });
      return { stopped: false, skipped: true, reason: 'replaced-by-monitor' };
    }
    const current = getLaneState(lane);
    if (!current) {
      record({ type: 'daemon-reap-on-disconnect-skipped', reason: 'lane-forgotten' });
      return { stopped: false, skipped: true, reason: 'lane-forgotten' };
    }
    if (current.port !== port || current.targetId !== targetId) {
      record({ type: 'daemon-reap-on-disconnect-skipped', reason: 'lane-reattached' });
      return { stopped: false, skipped: true, reason: 'lane-reattached' };
    }
    const daemon = await stopDaemon(lane, expectedPid !== undefined ? { expectedPid } : undefined);
    record({
      type: 'daemon-reaped-on-disconnect',
      stopped: daemon.stopped,
      reason: daemon.reason,
      ...(daemon.pid ? { pid: daemon.pid } : {}),
    });
    return { ...daemon, skipped: false };
  } finally {
    releaseLock();
  }
}

async function runWorker(config) {
  const { lane, session, port, token } = config;
  // Reassigned when Memory Saver replaces the tab with a placeholder target.
  let targetId = config.targetId;
  const statePaths = laneMonitorPaths(lane);
  const clearMonitorFiles = () => {
    for (const path of [statePaths.pid, statePaths.ready]) {
      try {
        const state = JSON.parse(readFileSync(path, 'utf8'));
        if (state.token === token) unlinkSync(path);
      } catch {}
    }
  };
  const requests = new Map();
  let connection;
  try {
    connection = await CdpConnection.connect(port);
  } catch (error) {
    clearMonitorFiles();
    throw error;
  }
  let stopping = false;
  let mainSession = null;
  let mainFrameId = null;
  let reapTimer = null;
  let reaping = false;
  let activeSweep = null;
  let daemonReaped = false;
  // Track the daemon pid observed while this browser connection is live so a
  // cross-profile attach reusing the same lane name after disconnect cannot
  // have its newly spawned daemon signalled or cleaned up by this monitor.
  let knownDaemonPid = readAgentBrowserDaemonPid(lane);
  const refreshKnownDaemonPid = () => {
    if (stopping) return;
    const pid = readAgentBrowserDaemonPid(lane);
    if (pid) knownDaemonPid = pid;
  };
  let targetDestroyed = false;
  let focusHeld = false;
  let focusTimer = null;
  let stateWatcher = null;
  let scheduleFocus = null;
  // True from a discard until the replacement tab has a renderer again: a
  // placeholder answers no page command, so nothing is sent to it meanwhile.
  let placeholder = false;
  let instrumenting = null;
  const recentPages = [];

  const record = (event) => appendLaneEvent(session, lane, event);
  const requestKey = (message) => `${message.sessionId ?? 'browser'}:${message.params?.requestId ?? ''}`;

  // Runtime is enabled on the lane's own page only. While any client has it
  // enabled in a target, V8 serializes every console argument there, and a
  // script can detect that: hCaptcha's hsw.js does from its cross-origin
  // iframe and then fails the check. Child targets (out-of-process iframes,
  // workers) therefore get Network and Page only, and their console output
  // stays out of the lane log.
  const enableSession = async (sessionId, timeoutMs = 5_000, { child = false } = {}) => {
    if (!child) await connection.send('Runtime.enable', {}, sessionId, timeoutMs);
    await connection.send('Network.enable', {}, sessionId, timeoutMs);
    await connection.send('Page.enable', {}, sessionId, timeoutMs);
  };

  // Once Chrome has reloaded the replacement (it does so on activation),
  // attach to it and enable the domains as at start-up. Before that every
  // page command hangs, so a failed attempt is silent and retried later.
  const instrumentReplacement = () => {
    if (!placeholder || instrumenting) return instrumenting ?? Promise.resolve();
    instrumenting = (async () => {
      let sessionId = null;
      try {
        sessionId = await connection.attachTarget(targetId);
        await connection.send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          sessionId,
          2_000
        );
        await enableSession(sessionId, 2_000);
        const { frameTree } = await connection.send('Page.getFrameTree', {}, sessionId, 2_000);
        mainSession = sessionId;
        mainFrameId = frameTree?.frame?.id ?? null;
        placeholder = false;
        record({ type: 'replacement-instrumented', targetId });
      } catch {
        if (sessionId) {
          try { await connection.send('Target.detachFromTarget', { sessionId }, null, 1_000); } catch {}
        }
      } finally {
        instrumenting = null;
      }
    })();
    return instrumenting;
  };

  // Memory Saver discards an idle tab by replacing its WebContents: Chrome
  // creates a placeholder with the same URL and title under a new target id
  // just before destroying the old one. Follow it, or the reaper and the next
  // command would both be looking for a tab that no longer exists.
  const adoptReplacement = async (oldId) => {
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    if (stopping) return;
    const state = recallLane(lane);
    const recent = recentPages.filter((page) => Date.now() - page.at < 10_000);
    let resolution = resolveDiscardReplacement(state, recent, oldId);
    if (resolution.status !== 'matched') {
      let live = [];
      try { live = await listRestoredPageTargets(port); } catch {}
      resolution = resolveDiscardReplacement(state, live, oldId);
    }
    if (resolution.status !== 'matched') {
      targetDestroyed = true;
      record({ type: 'target-lost', targetId: oldId, replacement: resolution.reason });
      return;
    }
    const next = resolution.target;
    targetId = next.id;
    mainSession = null;
    mainFrameId = null;
    focusHeld = false;
    placeholder = true;
    updateLaneTarget(lane, { targetId: next.id, url: next.url, title: next.title });
    record({ type: 'target-replaced', from: oldId, to: next.id, url: next.url });
  };

  connection.onEvent((message) => {
    const params = message.params ?? {};
    if (message.method === 'Target.targetCreated' && params.targetInfo?.type === 'page') {
      recentPages.push({
        id: params.targetInfo.targetId,
        url: params.targetInfo.url ?? '',
        title: params.targetInfo.title ?? '',
        at: Date.now(),
      });
      if (recentPages.length > 8) recentPages.shift();
      return;
    }
    if (message.method === 'Target.attachedToTarget') {
      const type = params.targetInfo?.type;
      if (params.sessionId && ['iframe', 'worker', 'shared_worker'].includes(type)) {
        enableSession(params.sessionId, undefined, { child: true }).catch((error) => record({
          type: 'monitor-error',
          operation: 'enable-child-target',
          message: error.message,
        }));
      }
      return;
    }
    if (message.method === 'Target.targetDestroyed' && params.targetId === targetId) {
      adoptReplacement(params.targetId).catch((error) => {
        targetDestroyed = true;
        record({ type: 'monitor-error', operation: 'adopt-replacement', message: error.message });
      });
      return;
    }
    if (message.method === 'Target.targetInfoChanged' && params.targetInfo?.type === 'page') {
      const seen = recentPages.find((page) => page.id === params.targetInfo.targetId);
      if (seen) Object.assign(seen, { url: params.targetInfo.url ?? '', title: params.targetInfo.title ?? '' });
    }
    if (message.method === 'Target.targetInfoChanged' && params.targetInfo?.targetId === targetId) {
      updateLaneTarget(lane, {
        targetId,
        url: params.targetInfo.url,
        title: params.targetInfo.title,
      });
      if (placeholder) instrumentReplacement().then(() => { if (!placeholder) scheduleFocus?.(); });
      return;
    }
    if (
      message.method === 'Page.frameNavigated' &&
      message.sessionId === mainSession &&
      !params.frame?.parentId
    ) {
      mainFrameId = params.frame.id;
      updateLaneTarget(lane, { targetId, url: params.frame.url });
      record({ type: 'navigation', kind: 'document', targetId, url: params.frame.url });
      return;
    }
    if (
      message.method === 'Page.navigatedWithinDocument' &&
      message.sessionId === mainSession &&
      params.frameId === mainFrameId
    ) {
      updateLaneTarget(lane, { targetId, url: params.url });
      record({ type: 'navigation', kind: 'same-document', targetId, url: params.url });
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      record({
        type: 'console',
        level: params.type ?? 'log',
        text: (params.args ?? []).map(remoteValueText).filter(Boolean).join(' '),
      });
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails ?? {};
      record({
        type: 'page-error',
        text: details.exception?.description ?? details.text ?? 'Unknown page error',
        url: details.url ?? null,
        line: details.lineNumber ?? null,
        column: details.columnNumber ?? null,
      });
      return;
    }
    if (message.method === 'Network.requestWillBeSent') {
      const req = params.request ?? {};
      requests.set(requestKey(message), {
        method: req.method ?? 'GET',
        url: req.url ?? '',
        resourceType: params.type ?? 'Other',
      });
      return;
    }
    if (message.method === 'Network.responseReceived') {
      const request = requests.get(requestKey(message)) ?? {};
      const response = params.response ?? {};
      if (Number(response.status) >= 400) {
        record({
          type: 'response-failed',
          ...request,
          status: response.status,
          statusText: response.statusText ?? '',
        });
      }
      return;
    }
    if (message.method === 'Network.loadingFailed') {
      const request = requests.get(requestKey(message)) ?? {};
      record({
        type: 'request-failed',
        ...request,
        errorText: params.errorText ?? 'Failed',
        canceled: Boolean(params.canceled),
        blockedReason: params.blockedReason ?? null,
      });
      requests.delete(requestKey(message));
      return;
    }
    if (message.method === 'Network.loadingFinished') requests.delete(requestKey(message));
    if (message.method === 'Page.downloadWillBegin' || message.method === 'Browser.downloadWillBegin') {
      record({ type: 'download-started', guid: params.guid ?? null });
      return;
    }
    if (message.method === 'Page.downloadProgress' || message.method === 'Browser.downloadProgress') {
      record({
        type: 'download-progress',
        guid: params.guid ?? null,
        state: params.state ?? 'unknown',
      });
    }
  });

  let resolveClosed;
  // Why the monitor is unwinding decides whether the lane's agent-browser
  // daemon goes with it. A TTL reap stops the daemon itself; a SIGTERM may just
  // be startLaneMonitor replacing this worker, and the lane keeps running. Only
  // a dropped browser connection means the daemon can never be useful again.
  let exitReason = null;
  const closed = new Promise((resolveClosedPromise) => (resolveClosed = resolveClosedPromise));
  connection.onClose(() => {
    if (!stopping) {
      record({ type: 'browser-disconnected', targetId });
      exitReason = 'browser-disconnected';
    }
    stopping = true;
    // Drop our liveness files immediately so a fast Chrome restart never mistakes
    // a disconnecting monitor (awaiting daemon teardown) for a live one.
    clearMonitorFiles();
    if (reapTimer) {
      clearTimeout(reapTimer);
      reapTimer = null;
    }
    if (focusTimer) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    stateWatcher?.close();
    resolveClosed();
  });

  try {
  await connection.send('Target.setDiscoverTargets', { discover: true });
  mainSession = await connection.attachTarget(targetId);
  if (config.webauthnDisabled) {
    // Keep the virtual environment empty: adding an authenticator could let a
    // site register a credential that disappears when this monitor disconnects.
    await connection.send('WebAuthn.enable', { enableUI: false }, mainSession);
  }
  await connection.send(
    'Target.setAutoAttach',
    { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
    mainSession
  );
  await enableSession(mainSession);
  const [{ frameTree }, { targetInfo }] = await Promise.all([
    connection.send('Page.getFrameTree', {}, mainSession),
    connection.send('Target.getTargetInfo', { targetId }),
  ]);
  mainFrameId = frameTree?.frame?.id ?? null;
  updateLaneTarget(lane, {
    targetId,
    url: targetInfo?.url,
    title: targetInfo?.title,
  });
  // Focus emulation makes Chrome count the tab as captured, which keeps it
  // visible and rendering at full rate. Hold it while the lane is active so
  // pages behave as focused for commands, and release it once the lane idles
  // so a background tab goes hidden and Chrome's own throttling applies. The
  // handle belongs to this session, so a dead monitor cannot leave it held.
  // One write to the lane record raises several watcher events; serialize so
  // they cannot race past the held/released check and log the same hold twice.
  let focusOp = Promise.resolve();
  const setFocus = (enabled, reason) => {
    focusOp = focusOp.then(async () => {
      if (focusHeld === enabled || !mainSession) return;
      await connection.send('Emulation.setFocusEmulationEnabled', { enabled }, mainSession);
      focusHeld = enabled;
      record({ type: enabled ? 'focus-held' : 'focus-released', targetId, reason });
    });
    return focusOp;
  };
  scheduleFocus = async () => {
    if (stopping) return;
    refreshKnownDaemonPid();
    if (focusTimer) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    const decision = laneFocusDecision({ state: recallLane(lane), idleMs: LANE_FOCUS_IDLE_MS });
    // A command against a discarded tab reloads it first; that is the moment
    // the replacement can be instrumented, and focus follows only then.
    if (placeholder && decision.hold) await instrumentReplacement();
    try {
      await setFocus(decision.hold, decision.hold ? 'lane-active' : 'lane-idle');
    } catch (error) {
      record({ type: 'monitor-error', operation: 'focus-emulation', message: error.message });
    }
    if (decision.hold && !stopping) focusTimer = setTimeout(scheduleFocus, decision.releaseInMs);
  };
  // The CLI rewrites the lane record before every command, so a change to that
  // file is the signal that the lane is active again.
  const lanePaths = laneStatePaths(lane);
  try {
    stateWatcher = watch(lanePaths.dir, (_event, filename) => {
      if (filename === basename(lanePaths.state)) scheduleFocus();
    });
    stateWatcher.unref?.();
  } catch (error) {
    record({ type: 'monitor-error', operation: 'watch-lane-state', message: error.message });
  }
  await scheduleFocus();

  record({ type: 'monitor-ready', targetId, port, token });
  writeFileSync(statePaths.ready, `${JSON.stringify({ token, pid: process.pid })}\n`, {
    mode: 0o600,
    flag: 'wx',
  });

  const reapRecord = (type, details) => {
    appendSessionEvent(session, { type, lane, ...details });
    record({ type, ...details });
  };

  // The caller has re-read the lease while holding the profile command lock.
  // Target.closeTarget is deliberate: the hard timeout must not be cancelled
  // by beforeunload or other page-owned state.
  const closeReapTarget = async () => {
    if (targetDestroyed) return { closed: true, reason: 'already-closed' };
    try {
      const { targetInfos } = await connection.send('Target.getTargets', {}, null, 2_000);
      if (!targetInfos.some((target) => target.targetId === targetId)) {
        return { closed: true, reason: 'already-closed' };
      }
    } catch (error) {
      if (targetDestroyed) return { closed: true, reason: 'already-closed' };
      return { closed: false, reason: 'close-not-confirmed', error: error.message };
    }
    try {
      const result = await connection.send('Target.closeTarget', { targetId }, null, 5_000);
      if (result?.success === false) return { closed: false, reason: 'close-refused' };
    } catch (error) {
      if (targetDestroyed) return { closed: true, reason: 'hard-timeout' };
      return { closed: false, reason: 'close-failed', error: error.message };
    }

    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      // Closing the last page can end Chrome's CDP connection. Its destruction
      // event already confirms the close even when a later query cannot reply.
      if (targetDestroyed) return { closed: true, reason: 'hard-timeout' };
      try {
        const { targetInfos } = await connection.send('Target.getTargets', {}, null, 2_000);
        if (!targetInfos.some((target) => target.targetId === targetId)) {
          return { closed: true, reason: 'hard-timeout' };
        }
      } catch (error) {
        if (targetDestroyed) return { closed: true, reason: 'hard-timeout' };
        return { closed: false, reason: 'close-not-confirmed', error: error.message };
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    return { closed: false, reason: 'close-not-confirmed', targetPresent: true };
  };

  const sweep = async () => {
    if (stopping || reaping) return;
    const preliminary = recallLane(lane);
    if (!preliminary) return;
    const preliminaryCommandMs = Date.parse(preliminary?.lastCommandAt ?? '');
    if (
      Number.isFinite(preliminaryCommandMs) &&
      Date.now() - preliminaryCommandMs < LANE_TTL_MS
    ) return;

    reaping = true;
    let releaseLock = null;
    try {
      try {
        releaseLock = await acquireProfileCommandLock(session, { timeoutMs: 1_000 });
      } catch (error) {
        reapRecord('lane-reap-skipped', {
          ageMs: Number.isFinite(preliminaryCommandMs)
            ? Math.max(0, Date.now() - preliminaryCommandMs)
            : null,
          reason: 'profile-busy',
        });
        return Math.min(REAP_INTERVAL_MS, 5_000);
      }

      // Re-read after acquiring the lock so a command that renewed the lease
      // while this sweep was waiting always wins before the forced close.
      const current = recallLane(lane);
      const reapDecision = laneReapDecision({
        state: current,
        ttlMs: LANE_TTL_MS,
        targetId,
      });
      if (!reapDecision.eligible) {
        reapRecord('lane-reap-skipped', {
          ageMs: reapDecision.ageMs,
          reason: reapDecision.reason,
        });
        return reapDecision.reason === 'not-idle' ? null : REAP_INTERVAL_MS;
      }

      const closeResult = await closeReapTarget();
      if (!closeResult.closed) {
        reapRecord('lane-reap-skipped', {
          ageMs: reapDecision.ageMs,
          reason: closeResult.reason,
          ...(Object.hasOwn(closeResult, 'targetPresent')
            ? { targetPresent: closeResult.targetPresent }
            : {}),
          ...(closeResult.error ? { error: closeResult.error } : {}),
        });
        return Math.min(REAP_INTERVAL_MS, 60_000);
      }
      const daemon = await stopAgentBrowserDaemon(lane);
      if (!daemon.stopped) {
        reapRecord('lane-reap-skipped', {
          ageMs: reapDecision.ageMs,
          reason: 'daemon-cleanup-failed',
          daemonReason: daemon.reason,
        });
        return Math.min(REAP_INTERVAL_MS, 60_000);
      }
      daemonReaped = true;
      forgetLane(lane);
      let serviceWorkers;
      try {
        serviceWorkers = { stopped: await stopClientlessServiceWorkers(port) };
      } catch (error) {
        serviceWorkers = { error: error.message };
      }
      reapRecord('lane-reaped', {
        ageMs: reapDecision.ageMs,
        daemonStopped: daemon.stopped,
        daemonReason: daemon.reason,
        reason: closeResult.reason,
        serviceWorkers,
      });
      stopping = true;
      connection.close();
      resolveClosed();
    } catch (error) {
      reapRecord('lane-reap-skipped', {
        ageMs: Number.isFinite(preliminaryCommandMs)
          ? Math.max(0, Date.now() - preliminaryCommandMs)
          : null,
        reason: 'inspection-unknown',
        error: error.message,
      });
      return REAP_INTERVAL_MS;
    } finally {
      if (releaseLock) releaseLock();
      reaping = false;
    }
  };

  const nextSweepDelay = () => {
    return nextLaneSweepDelay({
      state: recallLane(lane),
      ttlMs: LANE_TTL_MS,
      intervalMs: REAP_INTERVAL_MS,
    });
  };

  const scheduleSweep = (delayMs = nextSweepDelay()) => {
    if (stopping) return;
    reapTimer = setTimeout(() => {
      activeSweep = sweep()
        .then((retryDelay) => {
          scheduleSweep(retryDelay ?? nextSweepDelay());
        })
        .finally(() => {
          activeSweep = null;
        });
    }, delayMs);
  };
  scheduleSweep();

  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearMonitorFiles();
    if (reapTimer) {
      clearTimeout(reapTimer);
      reapTimer = null;
    }
    if (focusTimer) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    stateWatcher?.close();
    record({ type: 'monitor-stopped', targetId });
    connection.close();
    resolveClosed();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  await closed;
  } finally {
    clearMonitorFiles();
    if (activeSweep) {
      try { await activeSweep; } catch {}
    }
    // Chrome is gone, so nothing can reach this lane's daemon again. Without this
    // it survives as a launchd-reparented orphan holding an open CDP listener --
    // one per lane per browser exit, so a long-lived install accumulates them by
    // the hundred, each invisible to the lane bookkeeping that should own it.
    if (exitReason === 'browser-disconnected' && !daemonReaped) {
      try {
        await reapDisconnectedDaemon(
          { lane, session, port, targetId, expectedPid: knownDaemonPid },
          { record }
        );
      } catch (error) {
        record({
          type: 'monitor-error',
          operation: 'daemon-reap-on-disconnect',
          message: error.message,
        });
      }
    }
    clearMonitorFiles();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === THIS_FILE && process.argv[2] === '--worker') {
  try {
    await runWorker(JSON.parse(process.argv[3]));
  } catch (error) {
    try {
      const config = JSON.parse(process.argv[3]);
      appendLaneEvent(config.session, config.lane, {
        type: 'monitor-error',
        message: error.message,
      });
    } catch {}
    process.exitCode = 1;
  }
}
