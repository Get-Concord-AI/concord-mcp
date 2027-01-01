import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  claimReminder,
  CLAIM_REMINDER,
  hasCloudClaim,
  hasLocalClaim,
} from '../../src/cli/commands/claim-reminder.js';
import { registerInCloud } from '../../src/cli/commands/cloud-inbox.js';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { fakeCloud, ok } from '../cloud/fake-cloud.js';
import { registeredLine } from '../../src/cli/commands/inbox.js';
import { writeMessages } from '../../src/cli/commands/inbox-output.js';
import {
  antigravitySessionStartMessage,
  clineSessionStartMessage,
  hermesSessionStartMessage,
  kiroSessionStartMessage,
  sessionStartMessage,
  CLAIM_GUIDANCE,
  DEVIN_SESSION_IDENTITY,
  JUNIE_SESSION_IDENTITY,
  VIBE_SESSION_IDENTITY,
} from '../../src/cli/commands/session-start-message.js';

describe('session startup guidance', () => {
  const claim = CLAIM_GUIDANCE;
  it('asks every hook-based harness to claim work and avoids promising idle delivery', () => {
    const messages = [
      registeredLine('claude-code:example', 'claude-code'),
      registeredLine('codex:example', 'codex'),
      sessionStartMessage('example', []),
      ...[DEVIN_SESSION_IDENTITY, JUNIE_SESSION_IDENTITY, VIBE_SESSION_IDENTITY].map((identity) =>
        sessionStartMessage('example', [], identity),
      ),
      hermesSessionStartMessage('example', undefined, []),
      kiroSessionStartMessage('example', []),
      clineSessionStartMessage('example', undefined, []),
    ];
    for (const message of messages) {
      expect(message).toContain(claim);
      expect(message).not.toContain('can receive live messages');
    }
  });

  it('says not to poll only where Concord does the delivering', () => {
    for (const message of [
      registeredLine('claude-code:example', 'claude-code'),
      registeredLine('codex:example', 'codex'),
      sessionStartMessage('example', []),
    ]) {
      expect(message).toContain("don't poll for them");
      // A running monitor can be what keeps an idle session open.
      expect(message).not.toContain('monitor');
    }
    for (const message of [
      sessionStartMessage('example', [], DEVIN_SESSION_IDENTITY),
      hermesSessionStartMessage('example', undefined, []),
      kiroSessionStartMessage('example', []),
      clineSessionStartMessage('example', undefined, []),
    ]) {
      expect(message).toContain('concord inbox drain');
      expect(message).not.toContain("don't poll for them");
    }
  });

  it('preserves monitor commands for harnesses that need them', () => {
    for (const provider of ['grok', 'cursor', 'gemini']) {
      const message = registeredLine('example', provider);
      expect(message).toContain(claim);
      expect(message).toContain('--provider ' + provider);
      expect(message).not.toContain("don't poll for them");
    }
    const message = antigravitySessionStartMessage('example', []);
    expect(message).toContain(claim);
    expect(message).toContain('--provider antigravity');
    expect(message).not.toContain("don't poll for them");
    for (const path of [
      'plugin/cursor/concord-relay/cursor-hook.mjs',
      'plugin/gemini/concord-relay/hooks/session-register.mjs',
    ]) {
      expect(readFileSync(path, 'utf8')).toContain(claim);
    }
  });
});

describe('post-tool work claim reminder', () => {
  let home: string | undefined;
  function env(): NodeJS.ProcessEnv {
    home = mkdtempSync(join(tmpdir(), 'claim-reminder-'));
    return { HOME: home, USERPROFILE: home };
  }
  afterEach(() => {
    if (home !== undefined) rmSync(home, { recursive: true, force: true });
    home = undefined;
    vi.restoreAllMocks();
  });
  const edit = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Edit' });

  it('emits exactly once across concurrent hooks and only for that session', async () => {
    const settings = env();
    const run = (session: string) =>
      claimReminder(edit, session, 'claude-code', () => false, settings);
    const results = await Promise.all([run('one'), run('one')]);
    expect(results.filter(Boolean)).toEqual([CLAIM_REMINDER]);
    expect(await run('one')).toBeUndefined();
    expect(await run('two')).toBe(CLAIM_REMINDER);
  });

  it('ignores scratch files, keeping the reminder for the project itself', async () => {
    const settings = env();
    const root = settings['HOME'] ?? '';
    const repo = join(root, 'repo');
    const worktree = join(root, 'worktree');
    const scratch = join(root, 'scratch');
    const gitDir = join(repo, '.git', 'worktrees', 'worktree');
    for (const dir of [gitDir, worktree, scratch, join(repo, 'src')]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    writeFileSync(join(gitDir, 'commondir'), '../..\n');
    const run = (session: string, tool: string, input: Record<string, unknown>) =>
      claimReminder(
        JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input }),
        session,
        'claude-code',
        () => false,
        settings,
        repo,
      );
    const inside = join(repo, 'src', 'index.ts');
    const outside = join(scratch, 'notes.md');

    expect(await run('one', 'Write', { file_path: outside })).toBeUndefined();
    expect(await run('one', 'NotebookEdit', { notebook_path: outside })).toBeUndefined();
    expect(await run('one', 'Edit', { file_path: inside })).toBe(CLAIM_REMINDER);
    expect(await run('one', 'Edit', { file_path: inside })).toBeUndefined();
    expect(await run('two', 'Edit', { file_path: 'src/index.ts' })).toBe(CLAIM_REMINDER);
    expect(await run('three', 'Edit', { file_path: join(worktree, 'index.ts') })).toBe(
      CLAIM_REMINDER,
    );
    // A payload shaped unlike Claude Code's still counts as an edit.
    expect(await run('four', 'Edit', { file_path: ['a'] })).toBe(CLAIM_REMINDER);
  });

  it('drops the markers of long-gone sessions', async () => {
    const settings = env();
    const dir = join(settings['HOME'] ?? '', '.concord', 'claim-reminders');
    await claimReminder(edit, 'old', 'codex', () => false, settings);
    const [old] = readdirSync(dir);
    const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, old ?? ''), longAgo, longAgo);
    await claimReminder(edit, 'new', 'codex', () => false, settings);
    expect(readdirSync(dir)).toHaveLength(1);
    expect(readdirSync(dir)).not.toContain(old);
  });

  it('skips claimed work, subagents, non-edits, and unsafe hook channels', async () => {
    const settings = env();
    const run = (payload: string, claimed: boolean, provider = 'claude-code') =>
      claimReminder(payload, 'one', provider, () => claimed, settings);
    expect(
      await run(JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read' }), false),
    ).toBeUndefined();
    expect(
      await run(
        JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Edit', agent_id: 'child' }),
        false,
      ),
    ).toBeUndefined();
    expect(await run(edit, false, 'grok')).toBeUndefined();
    expect(await run(edit, false)).toBe(CLAIM_REMINDER);
  });

  it('looks a claim up only once per session', async () => {
    const settings = env();
    const claimed = vi.fn(() => true);
    for (let edits = 0; edits < 3; edits += 1) {
      expect(await claimReminder(edit, 'one', 'codex', claimed, settings)).toBeUndefined();
    }
    expect(claimed).toHaveBeenCalledTimes(1);
  });

  it('checks local claims for the actual owner, not just any task', () => {
    const db = openDatabase(':memory:');
    try {
      const repos = createRepositories(db);
      repos.agents.upsert({
        agentId: 'owner',
        kind: 'codex',
        owner: null,
        model: null,
        pid: null,
        cwd: null,
        worktree: null,
        branch: null,
        summary: null,
        status: 'active',
      });
      repos.tasks.create({
        taskId: 'one',
        title: 'Example',
        owner: null,
        agent: null,
        branch: null,
        worktree: null,
        expectedFiles: ['file.ts'],
        modules: [],
        domains: [],
        riskTags: [],
        notes: null,
        parentTaskId: null,
        agentId: 'owner',
      });
      expect(hasLocalClaim(repos, 'owner')).toBe(true);
      expect(hasLocalClaim(repos, 'other')).toBe(false);
      repos.tasks.transition({
        taskId: 'one',
        expectedVersion: 1,
        status: 'review_ready',
        agentId: 'owner',
        assignedAgentId: null,
        leaseExpiresAt: null,
      });
      expect(hasLocalClaim(repos, 'owner')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('checks linked claims using the registered agent id, not its display key', async () => {
    const settings = env();
    const repoRoot = settings['HOME'] ?? '';
    let status = 'active';
    const cloud = fakeCloud([
      ['POST /v1/machines', () => ok({ machine: { id: 'machine-id' } })],
      ['POST /v1/agents', () => ok({ agent: { id: 'agent-id' } })],
      ['PUT /v1/agents/agent-id/endpoint', () => ok({ endpoint: {} })],
      [
        'GET /v1/tasks',
        () =>
          ok({
            tasks: [
              {
                taskKey: 'task',
                title: 'Example',
                status,
                version: 1,
                agentId: 'agent-id',
                assignedAgentId: null,
                updatedAt: '2026-01-01',
              },
            ],
          }),
      ],
    ]);
    const runtime = {
      apiUrl: 'https://api.example.test',
      bearer: () => Promise.resolve('token'),
      machineKey: 'machine',
      projectKey: 'github.com/example/project',
      repoRoot,
      checkoutRoot: repoRoot,
      fetch: cloud.fetch,
    };
    await registerInCloud(runtime, 'agent-key', 'codex', repoRoot);
    expect(await hasCloudClaim(runtime, 'agent-key')).toBe(true);
    status = 'review_ready';
    expect(await hasCloudClaim(runtime, 'agent-key')).toBe(false);
  });

  it('uses only post-tool context for Gemini and Vibe', async () => {
    const settings = env();
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const gemini = await claimReminder(
      JSON.stringify({ hook_event_name: 'AfterTool', tool_name: 'replace' }),
      'one',
      'gemini',
      () => false,
      settings,
    );
    const vibe = await claimReminder(
      JSON.stringify({ hook_event_name: 'post_tool', tool_name: 'write_file' }),
      'two',
      'vibe',
      () => false,
      settings,
    );
    expect(gemini).toBe(CLAIM_REMINDER);
    expect(vibe).toBe(CLAIM_REMINDER);
    writeMessages('gemini-after-tool', [], gemini);
    writeMessages('vibe', [], vibe);
    expect(write).toHaveBeenCalledWith(
      JSON.stringify({
        hookSpecificOutput: { additionalContext: CLAIM_REMINDER },
        suppressOutput: true,
      }),
    );
    expect(write).toHaveBeenCalledWith(
      JSON.stringify({ hook_specific_output: { additional_context: CLAIM_REMINDER } }),
    );
  });

  it('fails open and uses non-blocking hook context', async () => {
    expect(
      await claimReminder(
        edit,
        'one',
        'codex',
        () => {
          throw new Error('unavailable');
        },
        env(),
      ),
    ).toBeUndefined();
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    writeMessages('post-tool-use', [], CLAIM_REMINDER);
    expect(write).toHaveBeenCalledWith(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: CLAIM_REMINDER },
      }),
    );
    writeMessages(
      'post-tool-use',
      [
        {
          messageId: 'message',
          senderAgentId: 'peer',
          taskId: null,
          content: 'Hello',
          messageKind: 'prompt',
          deliveryLatencyMs: 0,
          expectsReply: true,
        },
      ],
      CLAIM_REMINDER,
    );
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining('Hello'));
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining(CLAIM_REMINDER));
  });
});
