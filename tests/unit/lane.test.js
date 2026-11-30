import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MIN_AGENT_BROWSER } from '../../lib/config.js';
import {
  activeTargetId,
  driverVerdict,
  isCdpVersionPayload,
} from '../../lib/cdp.js';
import { runCli } from '../helpers/cli.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmpdir.js';

let root;
before(() => (root = makeTmpDir('lane')));
after(() => root && removeTmpDir(root));

test('reads only the active stable target id from agent-browser JSON', () => {
  const listing = JSON.stringify({
    success: true,
    data: {
      tabs: [
        { active: false, tabId: 't1', targetId: 'TARGET-A' },
        { active: true, tabId: 't2', targetId: 'TARGET-B' },
      ],
    },
  });
  assert.equal(activeTargetId(listing), 'TARGET-B');
  assert.equal(activeTargetId('{not-json'), null);
  assert.equal(activeTargetId(JSON.stringify({ success: true, data: { tabs: [] } })), null);
});

test('CDP health rejects an HTTP success carrying HTML or unrelated JSON', () => {
  assert.equal(isCdpVersionPayload('<!DOCTYPE html>'), false);
  assert.equal(isCdpVersionPayload({ status: 'ok' }), false);
  assert.equal(isCdpVersionPayload({ webSocketDebuggerUrl: 'https://example.test' }), false);
  assert.equal(
    isCdpVersionPayload({ webSocketDebuggerUrl: 'ws://127.0.0.1:49152/devtools/browser/id' }),
    true
  );
});

test("lane console and errors run only when agent-browser's policy lets the action run", () => {
  const ran = driverVerdict({ status: 0, stdout: '{"success":true,"data":{"messages":[]}}' });
  assert.deepEqual(ran, { ran: true, status: 0 });
  const denied = driverVerdict({
    status: 1,
    stdout: JSON.stringify({ success: false, data: null, error: "Action 'console' denied by policy" }),
  });
  assert.equal(denied.ran, false);
  assert.equal(denied.status, 1);
  assert.match(denied.message, /denied by policy/);
  const confirm = driverVerdict({
    status: 0,
    stdout: JSON.stringify({ success: true, data: { confirmation_required: true, confirmation_id: 'r1', action: 'errors' } }),
  });
  assert.equal(confirm.ran, false);
  assert.match(confirm.message, /requires confirmation \(id r1\)/);
  assert.equal(driverVerdict({ status: 1, stdout: '' }).ran, false);
});

test('a lane without a web-plane mapping cannot launch an unrelated browser', () => {
  const home = join(root, 'unmapped-home');
  mkdirSync(home, { recursive: true });
  const result = runCli(['lane', 'unmapped', 'snapshot'], { home });

  assert.equal(result.code, 1);
  assert.match(result.stderr, /has no web-plane session mapping/);
  assert.match(result.stderr, /attach --as unmapped/);
});

test(`attach rejects agent-browser below ${MIN_AGENT_BROWSER} before launching Chrome`, () => {
  const home = join(root, 'old-version-home');
  const bin = join(root, 'old-version-bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const fake = join(bin, 'agent-browser');
  writeFileSync(fake, '#!/bin/sh\nprintf "agent-browser 0.33.2\\n"\n');
  chmodSync(fake, 0o755);

  const result = runCli(
    ['-s=profile', 'attach', '--as', 'old-lane', 'https://example.com'],
    { home, env: { WEB_PLANE_TEST_AGENT_BROWSER_BIN: fake } }
  );

  assert.equal(result.code, 1);
  assert.match(result.stderr, new RegExp(`below the required ${MIN_AGENT_BROWSER.replace(/\./g, '\\.')}`));
  assert.match(result.stderr, /strict session-to-tab binding/);
  assert.doesNotMatch(result.all, /Failed to start hidden session/);
});
