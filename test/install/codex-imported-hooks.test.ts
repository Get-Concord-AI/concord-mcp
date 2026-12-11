import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { removeImportedCursorHooks } from '../../src/install/codex-imported-hooks.js';

it('removes only imported Concord Cursor commands from mixed Codex hook groups', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-hooks-'));
  try {
    const path = join(home, 'hooks.json');
    const cursor = {
      type: 'command',
      command:
        'node "$HOME/.cursor/extensions/get-concord-ai.concord-relay/cursor-hook.mjs" session-start',
    };
    const other = { type: 'command', command: 'other-hook', timeout: 20 };
    const config = {
      hooks: {
        SessionStart: [{ matcher: '', hooks: [cursor, other] }, { hooks: [cursor] }],
        Stop: [{ hooks: [other] }],
      },
      other: true,
    };
    writeFileSync(path, JSON.stringify(config));
    expect(removeImportedCursorHooks({ CODEX_HOME: home })).toBe(path);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      ...config,
      hooks: { ...config.hooks, SessionStart: [{ matcher: '', hooks: [other] }] },
    });
    expect(removeImportedCursorHooks({ CODEX_HOME: home })).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('ignores the Codex session-start payload before invoking Concord', () => {
  const hook = join(process.cwd(), 'plugin/cursor/concord-relay/cursor-hook.mjs');
  const root = mkdtempSync(join(tmpdir(), 'cursor-hook-'));
  try {
    mkdirSync(join(root, '.concord'));
    writeFileSync(join(root, '.concord', 'concord.db'), '');
    const result = spawnSync(process.execPath, [hook, 'session-start'], {
      cwd: root,
      input: JSON.stringify({
        session_id: 'test-1',
        hook_event_name: 'SessionStart',
        source: 'startup',
      }),
      env: { ...process.env, CONCORD_EXECUTABLE: 'missing-concord-executable' },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('{}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
