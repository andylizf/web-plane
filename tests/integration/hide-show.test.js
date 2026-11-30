import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { makeTmpDir, removeTmpDir, REPO_ROOT } from '../helpers/tmpdir.js';
import { runCli } from '../helpers/cli.js';
import { compositorBlindSpot, screenWindows } from '../../lib/window.js';
import { livePageContextIds, livePageContextIdsForPort } from '../../lib/browser-contexts.js';
import { PATCH_MARKERS, RUNTIME_VERSION } from '../../lib/config.js';
import {
  buildProbe,
  buildRuntime,
  cdpClient,
  contentWindow,
  finishLaunchTransition,
  isAlive,
  keepDisplayAwake,
  killQuietly,
  launchClone,
  openInnerProfile,
  probe,
  requireLiveDisplay,
  requireMacGui,
  waitFor,
} from '../helpers/browser.js';

/**
 * The hide/show round trip, judged by the window server rather than by web-plane.
 *
 * This is the test that would have caught the bug that started all of this:
 * `show` restored a hidden window's alpha but never undid the miniaturize, so
 * the window came back opaque, correctly positioned, and still sitting in the
 * Dock's minimized tray — while every check web-plane could make said it was
 * fine. Chrome reported `windowState: normal` because Chrome never saw the
 * minimize; the window server reported alpha 1 at the right bounds because a
 * miniaturized window keeps both.
 *
 * So the assertions here deliberately do not ask web-plane whether it worked.
 * They ask CoreGraphics whether the window is on screen, and the Accessibility
 * API whether it is minimized — the two questions that separate "visible" from
 * "in the Dock".
 */

const SESSION = 'citest';

let home;
let paths;
let probeBin;
let browser;
let releaseDisplay;
/** Reported at the end so the run says out loud what it could not check. */
const uncovered = [];

before(async () => {
  requireMacGui();
  home = makeTmpDir('integration-home');
  releaseDisplay = keepDisplayAwake();
  probeBin = buildProbe(home);
  await requireLiveDisplay(probeBin);
  paths = buildRuntime(home);
  writeFileSync(join(paths.runtime, 'runtime-version'), `${RUNTIME_VERSION}\n`);
  // One file can carry several patches' markers (crPage.js does), so collect
  // them per file instead of letting each write replace the last.
  const markersByFile = Map.groupBy(PATCH_MARKERS, ({ file }) => file);
  for (const [file, entries] of markersByFile) {
    const patched = join(paths.runtime, 'playwright-cli', file);
    mkdirSync(dirname(patched), { recursive: true });
    writeFileSync(patched, entries.map(({ marker }) => `// ${marker}\n`).join(''));
  }
  browser = await launchClone({ paths, session: SESSION });
});

after(() => {
  if (releaseDisplay) releaseDisplay();
  if (browser) killQuietly(browser.pid);
  if (home) removeTmpDir(home);
  // A pass with a check missing is not the same as a pass. Say so on stderr and
  // leave it where CI can copy it into the run summary.
  const note = join(REPO_ROOT, 'tmp', 'uncovered.txt');
  if (uncovered.length) {
    process.stderr.write(`\nNOT COVERED by this run:\n${uncovered.map((u) => `  - ${u}`).join('\n')}\n`);
    mkdirSync(join(REPO_ROOT, 'tmp'), { recursive: true });
    writeFileSync(note, uncovered.join('\n') + '\n');
  } else {
    rmSync(note, { force: true });
  }
});

const look = () => probe(probeBin, browser.pid);
const mainWindow = () => contentWindow(look());

function describeWindows(p) {
  return JSON.stringify(p.windows, null, 2);
}

test('the injected hook keeps the launch window fully transparent', async () => {
  // Zero flash is the product's first promise, and the only proof that the dylib
  // loaded at all: without injection the window is composited immediately and
  // there is nothing stealthy about anything that follows.
  // CDP can become ready while Chrome has only zero-sized placeholder windows.
  // Check the first content window as soon as it exists; never wait for alpha.
  const { last: p } = await waitFor(look, (sample) => Boolean(contentWindow(sample)));
  const w = contentWindow(p);
  assert.ok(w, `Chrome created no content-sized window:\n${describeWindows(p)}`);
  assert.equal(w.alpha, 0, `the launch window drew pixels:\n${JSON.stringify(w)}`);
  assert.ok(w.x > -9000, `the launch hook moved the frame offscreen: ${JSON.stringify(w)}`);
  assert.equal(
    existsSync(browser.suppressFile),
    true,
    `the injected hook did not receive WEB_PLANE_RUN_ID: ${browser.suppressFile} was not created`
  );
});

test('hide is transparent and preserves browser geometry', async () => {
  await finishLaunchTransition(browser);
  const before = mainWindow();
  assert.ok(before, 'no browser frame existed before hide');

  const r = runCli([`-s=${SESSION}`, 'hide'], { home });
  assert.equal(r.code, 0, `hide failed:\n${r.all}`);
  // "minimized (degraded)" means web-plane could not find its suppression hook
  // and fell back to a Dock icon: still on screen, still stealing focus.
  assert.match(r.stdout, /Window hidden/, `hide degraded instead of cloaking:\n${r.all}`);

  // The frame stays where Chrome put it so native sheets remain attached to the
  // right coordinates. The dylib makes it click-through; window-scope.test.js
  // verifies that AppKit property directly.
  const { ok, last } = await waitFor(
    mainWindow,
    (w) => w && w.alpha === 0 && w.x === before.x && w.y === before.y
  );
  assert.ok(
    ok,
    `hide drew pixels or changed the browser frame: before=${JSON.stringify(before)} ` +
      `after=${JSON.stringify(last)}`
  );
  assert.equal(
    last.inOnScreenList,
    true,
    `hide minimized the browser instead of leaving its transparent frame in place: ` +
      JSON.stringify(last)
  );

  // And specifically NOT by minimizing. A miniaturized window keeps alpha and
  // bounds, so geometry alone cannot distinguish the degraded fallback.
  const ax = look().ax;
  if (ax.available) {
    assert.ok(
      !ax.windows.some((w) => w.minimized === true),
      `hide minimized the window instead of cloaking it — that is the degraded ` +
        `path, which puts it in the Dock and gives up screenshots: ${JSON.stringify(ax)}`
    );
  } else {
    uncovered.push(
      `the hide-did-not-minimize check (AXUIElement said: ${ax.error}; trusted=${ax.trusted})`
    );
  }
});

test('show puts a real window back on the screen', async () => {
  const r = runCli([`-s=${SESSION}`, 'show'], { home });

  // web-plane's own verdict, checked first because "exited 0 and printed
  // success" is precisely the claim that used to be false.
  assert.equal(r.code, 0, `show reported failure:\n${r.all}`);
  assert.match(r.stdout, /Window shown/, `show did not claim success:\n${r.all}`);
  assert.doesNotMatch(r.stderr, /WARNING/, `show warned about its own result:\n${r.stderr}`);

  // The independent half. If the fix in the SIGUSR2 handler is reverted, the
  // window comes back opaque and correctly positioned but still miniaturized,
  // and only these two lines can tell.
  const { ok, last } = await waitFor(mainWindow, (w) => w && w.inOnScreenList && w.alpha > 0);
  assert.ok(
    ok,
    `the window server does not have this window on screen after show — ` +
      `it is most likely still miniaturized in the Dock: ${JSON.stringify(last)}`
  );
  assert.equal(last.isOnscreenFlag, true, `window is not flagged on screen: ${JSON.stringify(last)}`);

  const ax = look().ax;
  if (ax.available) {
    assert.ok(ax.count > 0, 'the Accessibility API sees no window for this browser');
    assert.ok(
      ax.windows.some((w) => w.minimized === false),
      `every window this app owns is minimized according to the Accessibility API: ${JSON.stringify(ax)}`
    );
  } else {
    // Never silently: an unavailable check is a gap in the evidence, and the run
    // has to say so rather than let the pass look complete.
    uncovered.push(
      `Accessibility check of the shown window (AXUIElement said: ${ax.error}; ` +
        `trusted=${ax.trusted}). CoreGraphics on-screen evidence still applied.`
    );
  }
});

test('status distinguishes a visible browser from the foreground application', async () => {
  const second = await launchClone({ paths, session: 'status-other' });
  try {
    await finishLaunchTransition(second);
    const shown = runCli(['-s=status-other', 'show'], { home });
    assert.equal(shown.code, 0, shown.all);
    const otherStatus = runCli(['-s=status-other', 'status'], { home });
    assert.match(otherStatus.stdout, /Frontmost app:\s+yes/, otherStatus.all);
    const firstStatus = runCli([`-s=${SESSION}`, 'status'], { home });
    assert.match(firstStatus.stdout, /Window:\s+visible/, firstStatus.all);
    assert.match(firstStatus.stdout, /Frontmost app:\s+no/, firstStatus.all);
    const raised = runCli([`-s=${SESSION}`, 'show'], { home });
    assert.equal(raised.code, 0, raised.all);
    const raisedStatus = runCli([`-s=${SESSION}`, 'status'], { home });
    assert.match(raisedStatus.stdout, /Frontmost app:\s+yes/, raisedStatus.all);
  } finally {
    killQuietly(second.pid);
  }
});

test('the show signal recovers an independently miniaturized window', async () => {
  // Normal hiding no longer miniaturizes. The signal still has to recover a
  // window Chrome or macOS put in the Dock independently. Tested at the signal
  // rather than through `web-plane show`, because on macOS 26 / Chrome 150 the CDP half of
  // show ("windowState: normal") deminiaturizes the window by itself, which
  // masks the handler entirely: the round trip above passes even with the
  // deminiaturize removed. That masking is Chrome's behaviour and it can change
  // — the comments in setBoundsVerified describe a desynced window silently
  // ignoring every bounds command, which is exactly when the signal is all
  // there is left.
  const cdp = await cdpClient(browser.port);
  const list = await (await fetch(`http://127.0.0.1:${browser.port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: page.id });
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });

  const parked = await waitFor(mainWindow, (w) => w && !w.inOnScreenList, { timeoutMs: 5000 });
  assert.ok(parked.ok, `could not get the window into the Dock: ${JSON.stringify(parked.last)}`);

  process.kill(browser.pid, 'SIGUSR1');
  await waitFor(mainWindow, (w) => w && w.alpha === 0, { timeoutMs: 3000 });

  // Clear the standing-hidden flag before signalling, exactly as `show` does
  // first. Skipping it is what made this test intermittent: while that file
  // exists the dylib's 16ms enforcement timer re-cloaks every window, so the
  // handler's work is undone a few frames after it lands. Traced with
  // tests/tools/trace-minimize.mjs — deminiaturize takes effect at +200ms
  // (ax.minimized true -> false, window on screen) and the timer has cloaked it
  // again by +600ms. Whether an assertion saw the good state was down to where
  // its 200ms sampling happened to fall, which is why the same code went green
  // on CI on 07-31 and red on 08-05.
  rmSync(browser.hiddenFlag, { force: true });
  process.kill(browser.pid, 'SIGUSR2');

  // Asserted on the Accessibility minimized flag rather than on whether the
  // window is composited, because that flag is what `deminiaturize:` actually
  // controls and nothing else moves it. Whether a window is *on screen* also
  // depends on occlusion, which Space it is on, Chrome's own relayout, and — as
  // this suite found the hard way — whether Screen Time is suppressing the app
  // at the window server, where no in-process code can override it. Every one of
  // those makes an on-screen assertion here flaky for reasons that have nothing
  // to do with the handler under test.
  //
  // The mutation harness still works: with `deminiaturize:` removed the flag
  // stays true, so `show-signal-forgets-deminiaturize` goes red exactly here.
  // The assertion is "no window is minimized any more", not "a window is on
  // screen". Two separate reasons, both measured:
  //
  // On-screen is not decidable here. kCGWindowListOptionOnScreenOnly covers the
  // *active Space* only, so with a fullscreen app on another Space every window
  // of every application reads as off-screen. Screen Time suppression produces
  // the same signature from a different cause. Neither has anything to do with
  // this handler.
  //
  // An empty AX window list is a pass, not a gap. AppKit's AXWindows enumerates
  // visible windows: a miniaturized window IS listed (with minimized true),
  // while a window that has been ordered out is absent entirely. So "nothing is
  // minimized" is exactly the post-condition, whether the window is listed as
  // minimized=false or no longer listed at all. Traced: [true] before the
  // signal, [] after.
  //
  // Mutation safety: with the restore removed from the handler the window stays
  // in the Dock and AX keeps reporting minimized=true, so
  // `show-signal-forgets-deminiaturize` still goes red here.
  const { ok, last } = await waitFor(
    () => look().ax,
    (ax) => ax?.available && !(ax.windows ?? []).some((w) => w.minimized === true),
    { timeoutMs: 6000 }
  );
  cdp.close();

  if (last && !last.available) {
    uncovered.push(
      `the SIGUSR2 un-miniaturize check (AXUIElement said: ${last.error}; trusted=${last.trusted})`
    );
  } else {
    assert.ok(
      ok,
      `SIGUSR2 left a window minimized — it restored the alpha and not the ` +
        `miniaturize, so the window is still in the Dock's tray: ${JSON.stringify(last)}`
    );
  }

  const ax = look().ax;
  if (ax.available) {
    // Same reading as above: an empty list is the restored state, not a failure.
    // AXWindows enumerates visible windows, so a window that was ordered out
    // drops off it entirely while a miniaturized one stays on it with
    // minimized=true. Requiring a minimized=false entry demanded the window
    // still be listed, which is only true on the narrower of the two ways this
    // can legitimately end.
    assert.ok(
      !ax.windows.some((w) => w.minimized === true),
      `the Accessibility API still reports a minimized window: ${JSON.stringify(ax)}`
    );
  }
});

test("web-plane's own window-server query notices a window in the Dock", async () => {
  // The other half of the same fix. `show` asks this query whether anything is
  // on screen; asked with kCGWindowListOptionAll it answers yes for a window in
  // the Dock — alpha and bounds survive miniaturization untouched — and `show`
  // then reports success over an invisible window. Only the on-screen-only
  // query can tell the difference.
  const cdp = await cdpClient(browser.port);
  const list = await (await fetch(`http://127.0.0.1:${browser.port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: page.id });
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  const parked = await waitFor(mainWindow, (w) => w && !w.inOnScreenList, { timeoutMs: 5000 });
  cdp.close();
  assert.ok(parked.ok, `could not get the window into the Dock: ${JSON.stringify(parked.last)}`);

  const seen = await waitFor(
    () => screenWindows(browser.pid),
    (s) => s !== null && s.windows.every((w) => !w.onScreen),
    { timeoutMs: 4000 }
  );
  try {
    assert.ok(seen.last, 'web-plane could not query the window server at all');
    // Checked first, because it is the reason this assertion can lie: while the
    // display sleeps or the screen is locked, NOTHING is on screen for any
    // application, so "no window of ours is on screen" is true no matter what the
    // browser is doing and the test would pass while proving nothing.
    assert.equal(
      compositorBlindSpot(seen.last),
      null,
      `the compositor is not drawing, so this assertion cannot mean anything: ` +
        `${compositorBlindSpot(seen.last)}`
    );
    assert.ok(
      seen.ok,
      `web-plane's window-server query still reports ` +
        `${seen.last.windows.filter((w) => w.onScreen).length} on-screen window(s) for a browser ` +
        `whose window is in the Dock, so 'show' cannot tell a miniaturized window from a ` +
        `visible one: ${JSON.stringify(seen.last)}`
    );
  } finally {
    // Put the window back even when this fails, so the next test starts from the
    // state it expects rather than inheriting a minimized browser.
    runCli([`-s=${SESSION}`, 'show'], { home });
  }
});

test('a window opened while hidden never reaches the screen', async () => {
  // The standing-hidden flag exists for exactly this: a popup born while the
  // session is hidden orders itself front through a path that bypasses the
  // high-level methods, so without the hook on the ordering primitive it appears
  // on screen in front of the user.
  assert.equal(runCli([`-s=${SESSION}`, 'hide'], { home }).code, 0);

  const cdp = await cdpClient(browser.port);
  const created = await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
  cdp.close();
  assert.ok(created?.targetId, `could not open a second window: ${JSON.stringify(created)}`);

  const contentWindows = (p) => p.windows.filter((w) => w.w >= 400 && w.h >= 300);
  // Without this the test would pass on a browser that never opened the second
  // window at all — proving nothing about the hook that has to catch it.
  const born = await waitFor(look, (p) => contentWindows(p).length >= 2, { timeoutMs: 6000 });
  assert.ok(born.ok, `no second window was created:\n${describeWindows(born.last)}`);

  // Whatever windows exist now, none of them may be drawing anything.
  const { ok, last } = await waitFor(
    look,
    (p) => contentWindows(p).every((w) => w.alpha === 0 || !w.inOnScreenList),
    { timeoutMs: 4000 }
  );
  assert.ok(ok, `a window became visible while the session was hidden:\n${describeWindows(last)}`);
});

test('show refuses a second live browser context and leaves every window hidden', async () => {
  // Keep this test independently runnable with --test-name-pattern. In the full
  // file an earlier test already finished the launch transition and hid Chrome.
  if (existsSync(browser.suppressFile)) await finishLaunchTransition(browser);
  const hidden = runCli([`-s=${SESSION}`, 'hide'], { home });
  assert.equal(hidden.code, 0, `could not establish hidden state:\n${hidden.all}`);

  // Several windows in one context are ordinary popups and were exercised just
  // above. A second regular Chrome profile is different: Chrome exposes its
  // page through the same debugging endpoint under another BrowserContext.
  const originalContextIds = await livePageContextIdsForPort(browser.port);
  assert.equal(originalContextIds.length, 1, 'the test did not start with one browser context');
  await openInnerProfile({ paths, session: SESSION, profileDirectory: 'Profile 1' });

  const setup = await cdpClient(browser.port);
  let targetInfos = [];
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    ({ targetInfos = [] } = await setup.send('Target.getTargets', {}));
    if (livePageContextIds(targetInfos).length === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  setup.close();
  const contextIds = livePageContextIds(targetInfos);
  assert.equal(
    contextIds.length,
    2,
    `Chrome did not expose Profile 1 as another live context: ${JSON.stringify(contextIds)}`
  );
  const addedContextIds = contextIds.filter((id) => !originalContextIds.includes(id));
  assert.equal(addedContextIds.length, 1, 'the added profile context was not distinguishable');

  try {
    const shown = runCli([`-s=${SESSION}`, 'show'], { home });
    assert.equal(shown.code, 1, `show accepted an ambiguous profile split:\n${shown.all}`);
    assert.match(shown.stderr, /Chrome has 2 live browser contexts/);
    assert.match(shown.stderr, /refusing to show/);
    assert.equal(
      existsSync(browser.hiddenFlag),
      true,
      'show removed the standing-hidden flag before refusing the split'
    );

    const contentWindows = (p) => p.windows.filter((w) => w.w >= 400 && w.h >= 300);
    const { ok, last } = await waitFor(
      look,
      (p) => contentWindows(p).length >= 2 &&
        contentWindows(p).every((w) => w.alpha === 0 || !w.inOnScreenList),
      { timeoutMs: 4000 }
    );
    assert.ok(ok, `show exposed a window before it refused:\n${describeWindows(last)}`);

    const exposed = runCli([`-s=${SESSION}`, 'cdp'], { home });
    assert.equal(exposed.code, 1, `cdp exposed an ambiguous browser endpoint:\n${exposed.all}`);
    assert.match(exposed.stderr, /refusing to attach to/);
    assert.match(exposed.stderr, /Chrome has 2 live browser contexts/);
    assert.doesNotMatch(exposed.stdout, /CDP port:/);
  } finally {
    const cleanup = await cdpClient(browser.port);
    const latest = await cleanup.send('Target.getTargets', {});
    for (const target of latest.targetInfos ?? []) {
      if (target.type === 'page' && addedContextIds.includes(target.browserContextId)) {
        await cleanup.send('Target.closeTarget', { targetId: target.targetId });
      }
    }
    cleanup.close();
  }

  // Refusal is conditional, not a poisoned session. Once the extra context is
  // gone the same hidden browser must be showable and hideable again.
  const recovered = runCli([`-s=${SESSION}`, 'show'], { home });
  assert.equal(recovered.code, 0, `show did not recover after the split closed:\n${recovered.all}`);
  assert.match(recovered.stdout, /Window shown|Show requested .*visibility unknown/);
  const visible = await waitFor(look,
    (p) => p.windows.some((w) => w.w >= 400 && w.h >= 300 && w.alpha > 0 && w.inOnScreenList),
    { timeoutMs: 4000 });
  assert.ok(visible.ok, `no recovered content window was visible:\n${describeWindows(visible.last)}`);
  assert.equal(runCli([`-s=${SESSION}`, 'hide'], { home }).code, 0);
});

test("close stops the browser and removes this run's hidden flag", async () => {
  const pid = browser.pid;
  const hiddenFlag = browser.hiddenFlag;

  const r = runCli([`-s=${SESSION}`, 'close'], { home });
  assert.equal(r.code, 0, `close failed:\n${r.all}`);
  assert.match(r.stdout, new RegExp(`Closed session '${SESSION}'`));

  const { ok } = await waitFor(() => isAlive(pid), (alive) => !alive, { timeoutMs: 8000 });
  assert.ok(ok, `pid ${pid} is still running after close`);
  // This is housekeeping now: a stale run id cannot name a later browser.
  assert.equal(existsSync(hiddenFlag), false, `${hiddenFlag} outlived the process it named`);
});
