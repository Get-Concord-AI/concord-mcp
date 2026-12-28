import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { runSetup } from '../../src/cli/commands/setup.js';
import { runDoctorCommand } from '../../src/cli/commands/doctor.js';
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

it('cleans imported hooks during setup and only during doctor --fix', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-hook-repair-'));
  const home = join(root, 'home');
  const codex = join(home, '.codex');
  const repo = join(root, 'repo');
  mkdirSync(codex, { recursive: true });
  mkdirSync(join(repo, '.git'), { recursive: true });
  const env = { HOME: home, CODEX_HOME: codex, CONCORD_REPO_ROOT: repo, PATH: '' };
  const path = join(codex, 'hooks.json');
  const config = JSON.stringify({
    hooks: {
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command:
                'node "$HOME/.cursor/extensions/get-concord-ai.concord-relay/cursor-hook.mjs" stop',
            },
            {
              type: 'command',
              command: 'concord inbox drain --from-hook --provider codex --format stop',
            },
          ],
        },
      ],
    },
  });
  writeFileSync(path, config);
  await runSetup(repo, { env, adapters: false });
  expect(readFileSync(path, 'utf8')).not.toContain('cursor-hook.mjs');
  expect(readFileSync(path, 'utf8')).toContain('concord inbox drain');
  writeFileSync(path, config);
  await runDoctorCommand(repo, env);
  expect(readFileSync(path, 'utf8')).toBe(config);
  await runDoctorCommand(repo, env, { fix: true });
  expect(readFileSync(path, 'utf8')).not.toContain('cursor-hook.mjs');
  expect(readFileSync(path, 'utf8')).toContain('concord inbox drain');
  const damaged = '{not-json';
  writeFileSync(path, damaged);
  await runSetup(repo, { env, adapters: false });
  expect(readFileSync(path, 'utf8')).toBe(damaged);
  const doctor = await runDoctorCommand(repo, env, { fix: true });
  expect(doctor.output).toBeTruthy();
  expect(readFileSync(path, 'utf8')).toBe(damaged);
  // Not removed: Windows cannot delete the database doctor still holds open.
});

it('cleans imported hooks from a file saved with a byte order mark', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-hooks-bom-'));
  try {
    const path = join(home, 'hooks.json');
    const cursor = {
      type: 'command',
      command:
        'node "$HOME/.cursor/extensions/get-concord-ai.concord-relay/cursor-hook.mjs" session-start',
    };
    const other = { type: 'command', command: 'other-hook' };
    const config = { hooks: { SessionStart: [{ hooks: [cursor, other] }] } };
    writeFileSync(path, `\uFEFF${JSON.stringify(config)}`);

    expect(removeImportedCursorHooks({ CODEX_HOME: home })).toBe(path);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      hooks: { SessionStart: [{ hooks: [other] }] },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
