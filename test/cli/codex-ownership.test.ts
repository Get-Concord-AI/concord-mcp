import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { codexThreadHostable, startsCodexThread } from '../../src/cli/embedding-host.js';

it('hosts only a fresh terminal rollout with no conflicting current originator', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-ownership-'));
  const thread = 'test-thread';
  const env = { CODEX_HOME: home };
  try {
    expect(codexThreadHostable(env, thread, true)).toBe(false);
    const date = join(home, 'sessions', '2026', '01', '01');
    mkdirSync(date, { recursive: true });
    const path = join(date, `rollout-2026-01-01T00-00-00-${thread}.jsonl`);
    for (const originator of [
      'codex-tui',
      'codex_exec',
      'codex_cli_rs',
      'another-app',
      undefined,
    ]) {
      writeFileSync(
        path,
        JSON.stringify({ type: 'session_meta', payload: { id: thread, originator } }) + '\n',
      );
      expect(codexThreadHostable(env, thread, true)).toBe(originator === 'codex-tui');
    }
    writeFileSync(
      path,
      JSON.stringify({ type: 'session_meta', payload: { id: thread, originator: 'codex-tui' } }) +
        '\n',
    );
    expect(codexThreadHostable(env, thread, true)).toBe(true);
    expect(codexThreadHostable(env, thread)).toBe(false);
    expect(
      codexThreadHostable(
        { ...env, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'another-app' },
        thread,
        true,
      ),
    ).toBe(false);
    expect(codexThreadHostable(env, thread, false)).toBe(false);

    expect(codexThreadHostable(env, 'different-thread', true)).toBe(false);
    writeFileSync(path, '{bad');
    expect(codexThreadHostable(env, thread, true)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('treats a new or cleared session as a fresh thread, and a resumed one as not', () => {
  const start = (source: string) => startsCodexThread({ hook_event_name: 'SessionStart', source });
  expect(['startup', 'clear'].map(start)).toEqual([true, true]);
  expect(['resume', 'compact'].map(start)).toEqual([false, false]);
  expect(startsCodexThread({ hook_event_name: 'Stop', source: 'startup' })).toBe(false);
  expect(startsCodexThread(undefined)).toBe(false);
});

it('keeps explicit managed Codex launches hostable without a rollout yet', () => {
  expect(
    codexThreadHostable({ CONCORD_CODEX_APP_SERVER_URL: 'ws://127.0.0.1:43210' }, 'thread', false),
  ).toBe(true);
});
