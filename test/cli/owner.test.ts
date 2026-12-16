import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from '@commander-js/extra-typings';
import { afterEach, describe, expect, it } from 'vitest';

import {
  registerOwnerCommand,
  runOwnerClose,
  runOwnerList,
  runOwnerRegister,
  runOwnerUnregister,
} from '../../src/cli/commands/owner.js';
import { openContext } from '../../src/cli/context.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleReassignTask } from '../../src/tools/task-lifecycle.js';

const tempDirs: string[] = [];

function repoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'concord-owner-cli-'));
  mkdirSync(join(dir, '.git'));
  const resolved = realpathSync(dir);
  tempDirs.push(resolved);
  return resolved;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('concord owner', () => {
  it('registers the owner subcommands (register, unregister, list, close)', () => {
    const program = new Command();
    registerOwnerCommand(program);

    const ownerCmd = program.commands.find((cmd) => cmd.name() === 'owner');
    expect(ownerCmd).toBeDefined();
    expect(ownerCmd?.commands.map((cmd) => cmd.name())).toEqual([
      'register',
      'unregister',
      'list',
      'close',
    ]);
  });

  it('links, lists, and unregisters a human-owner delegate without bumping presence timestamps', () => {
    const dir = repoDir();
    const past = '2026-01-01T00:00:00.000Z';
    const ctx = openContext(dir);
    ctx.repos.agents.upsert({ agentId: 'codex:delegate', kind: 'codex' }, past);
    ctx.repos.db.close();

    expect(runOwnerList(dir)).toBe('No human-owner delegates registered.');

    const output = runOwnerRegister(dir, 'codex:delegate', 'alex');
    expect(output).toBe('Registered codex:delegate as a delegate for human owner alex.');
    expect(runOwnerList(dir)).toBe('codex:delegate -> alex');

    const after = openContext(dir);
    const agent = after.repos.agents.get('codex:delegate');
    after.repos.db.close();
    expect(agent?.delegatedOwner).toBe('alex');
    expect(agent?.owner).toBeNull();
    expect(agent?.lastSeen).toBe(past);
    expect(agent?.heartbeatAt).toBe(past);

    expect(runOwnerUnregister(dir, 'codex:delegate')).toBe(
      'Unregistered codex:delegate from human owner alex.',
    );
    expect(runOwnerList(dir)).toBe('No human-owner delegates registered.');
    expect(runOwnerUnregister(dir, 'codex:delegate')).toBe(
      'Agent codex:delegate has no human owner registered.',
    );
  });

  it('is idempotent when re-registering the same human owner', () => {
    const dir = repoDir();
    const ctx = openContext(dir);
    ctx.repos.agents.upsert({ agentId: 'codex:delegate', kind: 'codex' });
    ctx.repos.agents.setDelegatedOwner('codex:delegate', 'alex');
    ctx.repos.db.close();

    const output = runOwnerRegister(dir, 'codex:delegate', 'alex');
    expect(output).toBe(
      'Agent codex:delegate is already registered as a delegate for human owner alex.',
    );
  });

  it('rejects unregistered agents, empty inputs, and conflicting human owners', () => {
    const dir = repoDir();
    const ctx = openContext(dir);
    ctx.repos.agents.upsert({ agentId: 'codex:delegate', kind: 'codex' });
    ctx.repos.agents.setDelegatedOwner('codex:delegate', 'alex');
    ctx.repos.db.close();

    expect(() => runOwnerRegister(dir, 'codex:missing', 'alex')).toThrow(
      /not registered in this workspace/u,
    );
    expect(() => runOwnerUnregister(dir, 'codex:missing')).toThrow(
      /not registered in this workspace/u,
    );
    expect(() => runOwnerRegister(dir, '   ', 'alex')).toThrow(/Agent id must be non-empty/u);
    expect(() => runOwnerRegister(dir, 'codex:delegate', '   ')).toThrow(
      /Owner name must be non-empty/u,
    );
    expect(() => runOwnerRegister(dir, 'codex:delegate', 'sam')).toThrow(
      /already registered to human owner alex/u,
    );
  });

  it('enables a delegate to force-reassign a stale owned task after CLI registration', () => {
    const dir = repoDir();
    const staleIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const ctx = openContext(dir);
    handleRegisterAgent(ctx.repos, {
      agent_id: 'claude-code:dead',
      kind: 'claude-code',
      owner: 'alex',
    });
    handleClaimWork(ctx.repos, {
      task_id: 'TASK-OWNED-STALE',
      title: 'Owned stale task',
      owner: 'alex',
      agent_id: 'claude-code:dead',
    });
    ctx.repos.agents.upsert(
      { agentId: 'claude-code:dead', kind: 'claude-code', owner: 'alex' },
      staleIso,
    );
    handleRegisterAgent(ctx.repos, { agent_id: 'codex:helper', kind: 'codex' });
    ctx.repos.db.close();

    runOwnerRegister(dir, 'codex:helper', 'alex');

    const after = openContext(dir);
    const reassigned = handleReassignTask(after.repos, {
      task_id: 'TASK-OWNED-STALE',
      to_agent_id: 'codex:helper',
      agent_id: 'codex:helper',
      expected_version: 1,
      reason: 'Recover stale claim',
      force: true,
    });
    after.repos.db.close();

    expect(reassigned.task.status).toBe('assigned');
    expect(reassigned.task.assignedAgentId).toBe('codex:helper');
    expect(reassigned.ownershipEvent.actorAgentId).toBe('codex:helper');
    expect(reassigned.ownershipEvent.reason).toBe(
      'Recover stale claim (delegated by human owner alex)',
    );
  });

  it('closes a stale owned task through concord owner close', () => {
    const dir = repoDir();
    const staleIso = new Date(Date.now() - 40 * 60 * 1000).toISOString();
    const ctx = openContext(dir);
    handleRegisterAgent(ctx.repos, {
      agent_id: 'claude-code:dead',
      kind: 'claude-code',
      owner: 'alex',
    });
    handleClaimWork(ctx.repos, {
      task_id: 'TASK-CLOSE-CLI',
      title: 'Owned stale task to close',
      owner: 'alex',
      agent_id: 'claude-code:dead',
    });
    ctx.repos.agents.upsert(
      { agentId: 'claude-code:dead', kind: 'claude-code', owner: 'alex' },
      staleIso,
    );
    handleRegisterAgent(ctx.repos, { agent_id: 'codex:helper', kind: 'codex' });
    ctx.repos.db.close();

    runOwnerRegister(dir, 'codex:helper', 'alex');
    const output = runOwnerClose(dir, 'TASK-CLOSE-CLI', 'codex:helper', 1, 'Session crashed');
    expect(output).toBe('Closed TASK-CLOSE-CLI at version 2 via delegate codex:helper.');

    const after = openContext(dir);
    const task = after.repos.tasks.get('TASK-CLOSE-CLI');
    const events = after.repos.ownershipEvents.listByTask('TASK-CLOSE-CLI');
    const concordPath = after.concordPath;
    after.repos.db.close();

    expect(task?.status).toBe('closed');
    expect(events.at(-1)?.reason).toBe('Session crashed (delegated by human owner alex)');
    const workStatePath = join(concordPath, 'WORK_STATE.json');
    expect(existsSync(workStatePath)).toBe(true);
    expect(readFileSync(workStatePath, 'utf8')).toContain('"status": "closed"');
  });

  it('does not treat self-declared agent.owner as a CLI delegate grant', () => {
    const dir = repoDir();
    const ctx = openContext(dir);
    handleRegisterAgent(ctx.repos, {
      agent_id: 'claude-code:holder',
      kind: 'claude-code',
      owner: 'alex',
    });
    handleClaimWork(ctx.repos, {
      task_id: 'TASK-SELF-OWNER',
      title: 'Task owned by alex',
      owner: 'alex',
      agent_id: 'claude-code:holder',
    });
    handleRegisterAgent(ctx.repos, {
      agent_id: 'codex:self-declared',
      kind: 'codex',
      owner: 'alex',
    });
    ctx.repos.db.close();

    expect(runOwnerList(dir)).toBe('No human-owner delegates registered.');

    // Even the holder itself cannot bypass delegate/liveness checks via concord owner close.
    expect(() =>
      runOwnerClose(dir, 'TASK-SELF-OWNER', 'claude-code:holder', 1, 'Bypass attempt'),
    ).toThrow(/registered delegate for human owner alex/u);

    // Self-declared agent cannot force-reassign or close without CLI registration.
    const check = openContext(dir);
    expect(() =>
      handleReassignTask(check.repos, {
        task_id: 'TASK-SELF-OWNER',
        to_agent_id: 'codex:self-declared',
        agent_id: 'codex:self-declared',
        expected_version: 1,
        reason: 'Self-declared owner attempt',
        force: true,
      }),
    ).toThrow(/registered agent for human owner alex/u);
    check.repos.db.close();

    // CLI registration still succeeds cleanly and is not blocked by self-declared owner.
    expect(runOwnerRegister(dir, 'codex:self-declared', 'sam')).toBe(
      'Registered codex:self-declared as a delegate for human owner sam.',
    );
  });
});
