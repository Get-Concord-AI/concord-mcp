import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { writeFakeCommand } from '../helpers/fake-command.js';

const script = resolve('plugin/cursor/concord-relay/cursor-hook.mjs');

const outputSchema = z.object({
  continue: z.boolean().optional(),
  additional_context: z.string().optional(),
});
type HookOutput = z.infer<typeof outputSchema>;

function fakeConcord(directory: string, receiverActive = false): string {
  const isWindows = process.platform === 'win32';
  const bin = join(directory, 'concord bin');
  mkdirSync(bin, { recursive: true });
  const executable = join(bin, isWindows ? 'concord.cmd' : 'concord');
  const status = JSON.stringify(
    receiverActive
      ? { workspace_id: 'ws_test123', receiver_active: true }
      : { workspace_id: 'ws_test123' },
  );
  if (isWindows) {
    writeFileSync(
      executable,
      `@echo off\r\nif "%1"=="inbox" if "%2"=="status" if "%3"=="--json" echo ${status}\r\nexit /b 0\r\n`,
    );
  } else {
    writeFileSync(
      executable,
      `#!/bin/sh\nif [ "$1" = inbox ] && [ "$2" = status ]; then echo '${status}'; fi\nexit 0\n`,
    );
    chmodSync(executable, 0o755);
  }
  return executable;
}

/** A stand-in `concord` that records calls and answers `inbox status`. */
function recordingConcord(directory: string): { executable: string; log: string } {
  const log = join(directory, 'concord-calls.log');
  const executable = writeFakeCommand(
    directory,
    'record-concord',
    `import { appendFileSync } from 'node:fs';\n` +
      `appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');\n` +
      `process.stdout.write(${JSON.stringify(JSON.stringify({ workspace_id: 'ws_test123' }))});\n`,
  );
  return { executable, log };
}

function brokenConcord(directory: string): string {
  const isWindows = process.platform === 'win32';
  const bin = join(directory, 'concord bin');
  mkdirSync(bin, { recursive: true });
  const executable = join(bin, isWindows ? 'concord.cmd' : 'concord');
  if (isWindows) {
    writeFileSync(executable, '@echo off\r\nexit /b 1\r\n');
  } else {
    writeFileSync(executable, '#!/bin/sh\nexit 1\n');
    chmodSync(executable, 0o755);
  }
  return executable;
}

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'concord-cursor-hook-'));
  mkdirSync(join(root, '.concord'), { recursive: true });
  writeFileSync(join(root, '.concord', 'concord.db'), '');
  return root;
}

function markerPath(root: string, mode: string): string {
  const agentHex = createHash('sha256').update('conv-test-1234').digest('hex').slice(0, 8);
  return join(root, '.concord', 'hook-state', `cursor-${agentHex}-monitor-injected-${mode}.json`);
}

function runHook(
  mode: string,
  root: string,
  executable: string,
  payload: { tool_name?: string },
): HookOutput {
  const stdout = execFileSync('node', [script, mode], {
    input: JSON.stringify({
      conversation_id: 'conv-test-1234',
      session_id: 'conv-test-1234',
      hook_event_name: mode,
      workspace_roots: [root],
      ...payload,
    }),
    env: { ...process.env, CONCORD_EXECUTABLE: executable },
    encoding: 'utf8',
    timeout: 20_000,
  });
  const parsed: unknown = JSON.parse(stdout.trim().split('\n')[0] ?? '{}');
  return outputSchema.parse(parsed);
}

describe('cursor relay before-submit/post-tool-use injection', () => {
  it('before-submit returns continue true plus monitor instruction with correct agent id', () => {
    const root = workspace();
    const out = runHook('before-submit', root, fakeConcord(root), {});
    expect(out.continue).toBe(true);
    expect(out.additional_context).toContain('concord inbox watch --agent cursor:');
    expect(out.additional_context).toContain('--provider cursor --once');
    expect(out.additional_context).toContain('ws_test123');
    expect(out.additional_context?.length).toBeLessThan(600);
    // agent id must be deterministic from the session id
    const match = /agent (cursor:[a-f0-9]{8})/.exec(out.additional_context ?? '');
    expect(match?.[1]).toBeDefined();
  });

  it('second invocation in the same session dedupes (no repeated context)', () => {
    const root = workspace();
    const exe = fakeConcord(root);
    const first = runHook('before-submit', root, exe, {});
    expect(first.additional_context).toBeDefined();
    const second = runHook('before-submit', root, exe, {});
    expect(second.additional_context).toBeUndefined();
    expect(second.continue).toBe(true);
  });

  it('post-tool-use injects on first opportunity then dedupes', () => {
    const root = workspace();
    const exe = fakeConcord(root);
    const first = runHook('post-tool-use', root, exe, { tool_name: 'Grep' });
    expect(first.additional_context).toContain('concord inbox watch');
    const second = runHook('post-tool-use', root, exe, { tool_name: 'Grep' });
    expect(second.additional_context).toBeUndefined();
  });

  it('post-tool-use still injects after before-submit (layers dedupe independently)', () => {
    // beforeSubmitPrompt additional_context is undocumented and may be dropped by
    // the host; it must never suppress the documented postToolUse fallback.
    const root = workspace();
    const exe = fakeConcord(root);
    runHook('before-submit', root, exe, {});
    const post = runHook('post-tool-use', root, exe, { tool_name: 'Grep' });
    expect(post.additional_context).toContain('concord inbox watch');
    // but each layer dedupes its own repeats
    const post2 = runHook('post-tool-use', root, exe, { tool_name: 'Grep' });
    expect(post2.additional_context).toBeUndefined();
  });

  it('workspace without Concord returns empty object behavior', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-cursor-hook-empty-'));
    // no .concord dir; inbox status fake still exits 0, so force failure with broken concord
    const out = runHook('before-submit', root, brokenConcord(root), {});
    expect(out.additional_context).toBeUndefined();
  });

  it('cli failure is fail-open: exit 0 with continue true, no context, no throw', () => {
    // Catastrophic failure: nonexistent executable must never break the hook.
    const root2 = mkdtempSync(join(tmpdir(), 'concord-cursor-hook-fail-'));
    const out = runHook('before-submit', root2, join(root2, 'nope', 'concord'), {});
    expect(out.additional_context).toBeUndefined();
    expect(out.continue).not.toBe(false);
  });

  it('re-injects after the recovery window when the marker is expired', () => {
    const root = workspace();
    const exe = fakeConcord(root);
    const first = runHook('before-submit', root, exe, {});
    expect(first.additional_context).toBeDefined();
    // age the marker past REINJECT_AFTER_MS (15 minutes)
    const agentHex = createHash('sha256').update('conv-test-1234').digest('hex').slice(0, 8);
    const marker = join(
      root,
      '.concord',
      'hook-state',
      `cursor-${agentHex}-monitor-injected-before-submit.json`,
    );
    expect(existsSync(marker)).toBe(true);
    writeFileSync(marker, JSON.stringify({ injectedAt: Date.now() - 16 * 60 * 1000 }), 'utf8');
    const second = runHook('before-submit', root, exe, {});
    expect(second.additional_context).toBeDefined();
    // and the fresh marker suppresses the next call again
    const third = runHook('before-submit', root, exe, {});
    expect(third.additional_context).toBeUndefined();
  });

  it('does not create .concord in a workspace that lacks it', () => {
    const root = mkdtempSync(join(tmpdir(), 'concord-cursor-hook-nolocal-'));
    const out = runHook('before-submit', root, fakeConcord(root), {});
    expect(out.additional_context).toBeDefined();
    expect(existsSync(join(root, '.concord'))).toBe(false);
  });

  it('checks the marker before starting the CLI in a global-mode repository', () => {
    // No .concord/concord.db: before fixing this, the workspace check spawned
    // `concord inbox status` on every tool call before reading the marker.
    const root = mkdtempSync(join(tmpdir(), 'concord-cursor-hook-global-'));
    const first = runHook('post-tool-use', root, fakeConcord(root), { tool_name: 'Grep' });
    expect(first.additional_context).toContain('concord inbox watch');

    const recorder = recordingConcord(root);
    const second = runHook('post-tool-use', root, recorder.executable, { tool_name: 'Grep' });
    expect(second.additional_context).toBeUndefined();
    expect(existsSync(recorder.log)).toBe(false);
  });

  it.each(['before-submit', 'post-tool-use'] as const)(
    'skips the monitor instruction while the receiver is active after the marker expires (%s)',
    (mode) => {
      const root = workspace();
      const payload = mode === 'post-tool-use' ? { tool_name: 'Grep' } : {};
      const first = runHook(mode, root, fakeConcord(root), payload);
      expect(first.additional_context).toContain('concord inbox watch');

      const marker = markerPath(root, mode);
      writeFileSync(marker, JSON.stringify({ injectedAt: Date.now() - 16 * 60 * 1000 }), 'utf8');
      const again = runHook(mode, root, fakeConcord(root, true), payload);

      expect(again.additional_context).toBeUndefined();
      if (mode === 'before-submit') expect(again.continue).toBe(true);
      // The skipped refill still refreshes the marker, so later tool calls
      // stay local-only until the next recovery window rechecks the lease.
      const refreshed = z
        .object({ injectedAt: z.number() })
        .parse(JSON.parse(readFileSync(marker, 'utf8')));
      expect(refreshed.injectedAt).toBeGreaterThan(Date.now() - 60_000);
    },
  );

  it('simulated race: before-submit fired immediately after session-start still injects', () => {
    const root = workspace();
    const exe = fakeConcord(root);
    // session-start first (its merge would complete late in real Cursor)
    runHook('session-start', root, exe, {});
    // immediate before-submit, as in Agents Window
    const out = runHook('before-submit', root, exe, {});
    expect(out.continue).toBe(true);
    expect(out.additional_context).toContain('concord inbox watch');
  });

  it('session-start and before-submit derive the same agent id', () => {
    const root = workspace();
    const exe = fakeConcord(root);
    const start = runHook('session-start', root, exe, {});
    const submit = runHook('before-submit', root, exe, {});
    const startCtx = z.object({ additional_context: z.string() }).parse(start).additional_context;
    const agentInStart = /agent (cursor:[a-f0-9]{8})/.exec(startCtx)?.[1];
    const agentInSubmit = /agent (cursor:[a-f0-9]{8})/.exec(submit.additional_context ?? '')?.[1];
    expect(agentInStart).toBeDefined();
    expect(agentInSubmit).toBe(agentInStart);
  });
});

describe('cursor hook installer registrations', () => {
  it('installer source registers beforeSubmitPrompt and postToolUse idempotently', () => {
    const installer = readFileSync(resolve('src/install/cursor-hooks.ts'), 'utf8');
    expect(installer).toContain('before-submit');
    expect(installer).toContain('post-tool-use');
    expect(installer).toContain('beforeSubmitPrompt');
    expect(installer).toContain('postToolUse');
  });
});
