import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { CloudRuntime } from '../../src/cloud/runtime.js';
import {
  handleCloudCrushHook,
  handleLocalCrushHook,
  runCrushHook,
} from '../../src/cli/commands/crush-hooks.js';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { agentIdForSession, type AgentIdentity } from '../../src/domain/identity.js';
import { handleSendAgentMessage } from '../../src/tools/agent-messages.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { fakeCloud, ok } from '../cloud/fake-cloud.js';

/** The Claude Code form Crush folds into a tool result. */
const postToolUseOutput = z.object({
  hookSpecificOutput: z.object({
    hookEventName: z.literal('PostToolUse'),
    additionalContext: z.string(),
  }),
});

function context(output: string): string {
  return postToolUseOutput.parse(JSON.parse(output)).hookSpecificOutput.additionalContext;
}

const CRUSH: AgentIdentity = {
  agentId: agentIdForSession('crush', 'crush-session-1'),
  kind: 'crush',
  origin: 'hook',
};

let markerDir: string;
beforeEach(() => {
  markerDir = mkdtempSync(join(tmpdir(), 'concord-crush-markers-'));
  process.env['CONCORD_HOOK_MARKER_DIR'] = markerDir;
  return () => {
    delete process.env['CONCORD_HOOK_MARKER_DIR'];
  };
});

describe('local Crush hooks', () => {
  let repos: Repositories;
  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  it('briefs the session on its first tool result only, naming the id and peers', () => {
    handleRegisterAgent(repos, { agent_id: 'codex:peer0001', kind: 'codex' });

    const first = context(handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use'));

    expect(first).toContain(`agent_id: "${CRUSH.agentId}"`);
    expect(first).toContain('--provider crush');
    expect(first).toContain('codex:peer0001');
    expect(handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use')).toBe('{}');
  });

  it('shows a waiting message after a failed call but delivers it on the next success', () => {
    handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use');
    handleRegisterAgent(repos, { agent_id: 'codex:peer0001', kind: 'codex' });
    handleSendAgentMessage(repos, {
      operation: 'prompt',
      agentId: 'codex:peer0001',
      toAgentId: CRUSH.agentId,
      content: 'Reply with PINEAPPLE-42.',
      idempotencyKey: 'k-1',
    });

    // Crush may drop a failure's output (a cancelled call), so it consumes nothing.
    const shown = context(
      handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use-failure'),
    );
    expect(shown).toContain('PINEAPPLE-42');
    expect(shown).not.toContain('agent_id');
    expect(repos.agentMessages.listPendingForRecipient(CRUSH.agentId)).toHaveLength(1);

    const delivered = context(handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use'));
    expect(delivered).toContain('PINEAPPLE-42');
    expect(repos.agentMessages.listPendingForRecipient(CRUSH.agentId)).toHaveLength(0);
    expect(handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use')).toBe('{}');
  });

  it('does not show a message after a failed call once it has expired', () => {
    handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use');
    handleRegisterAgent(repos, { agent_id: 'codex:peer0001', kind: 'codex' });
    handleSendAgentMessage(repos, {
      operation: 'prompt',
      agentId: 'codex:peer0001',
      toAgentId: CRUSH.agentId,
      content: 'Reply with PINEAPPLE-42.',
      idempotencyKey: 'k-1',
    });
    const expiresAt = repos.agentMessages.listPendingForRecipient(CRUSH.agentId)[0]?.expiresAt;
    expect(expiresAt).toEqual(expect.any(String));

    vi.useFakeTimers({ now: Date.parse(expiresAt ?? '') + 1 });
    try {
      expect(handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use-failure')).toBe('{}');
    } finally {
      vi.useRealTimers();
    }
  });

  it('briefs on a failed first call without marking the session briefed', () => {
    const failed = context(
      handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use-failure'),
    );
    expect(failed).toContain(`agent_id: "${CRUSH.agentId}"`);

    const first = context(handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use'));
    expect(first).toContain(`agent_id: "${CRUSH.agentId}"`);
    expect(handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use')).toBe('{}');
    expect(handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-post-tool-use-failure')).toBe('{}');
  });

  it('registers at session start and disconnects at session end', () => {
    handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-session-start');
    expect(repos.agentEndpoints.getByAgent(CRUSH.agentId)?.status).toBe('connected');
    expect(handleLocalCrushHook(repos, CRUSH, '/repo', 'crush-session-end')).toBe('{}');
    expect(repos.agentEndpoints.getByAgent(CRUSH.agentId)?.status).not.toBe('connected');
  });
});

it('briefs the first cloud tool result, then only drains', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'concord-crush-cloud-'));
  const cloud = fakeCloud([
    ['POST /v1/machines', () => ok({ machine: { id: 'm-uuid' } })],
    ['POST /v1/agents', () => ok({ agent: { id: 'a-uuid' } })],
    ['PUT /v1/agents/a-uuid/endpoint', () => ok({ endpoint: {} })],
    ['GET /v1/agents', () => ok({ agents: [] })],
    ['POST /v1/messages/drain', () => ok({ messages: [] })],
  ]);
  const runtime: CloudRuntime = {
    apiUrl: 'https://api.example.test',
    bearer: () => Promise.resolve('token'),
    machineKey: 'machine-1',
    projectKey: 'github.com/acme/app',
    repoRoot,
    checkoutRoot: repoRoot,
    fetch: cloud.fetch,
  };

  const failed = await handleCloudCrushHook(
    runtime,
    CRUSH,
    repoRoot,
    'crush-post-tool-use-failure',
  );
  expect(context(failed)).toContain(`agent_id: "${CRUSH.agentId}"`);
  // A failed call claims nothing from the cloud inbox.
  expect(cloud.requests.some((request) => request.path === '/v1/messages/drain')).toBe(false);

  const first = await handleCloudCrushHook(runtime, CRUSH, repoRoot, 'crush-post-tool-use');
  expect(context(first)).toContain(`agent_id: "${CRUSH.agentId}"`);
  expect(await handleCloudCrushHook(runtime, CRUSH, repoRoot, 'crush-post-tool-use')).toBe('{}');
  expect(await handleCloudCrushHook(runtime, CRUSH, repoRoot, 'crush-post-tool-use-failure')).toBe(
    '{}',
  );
});

it('derives the agent from the Crush payload and pins the repo to CRUSH_PROJECT_DIR', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'concord-crush-project-'));
  const inherited = mkdtempSync(join(tmpdir(), 'concord-crush-inherited-'));
  const output = await runCrushHook(
    'crush-post-tool-use',
    JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 'crush-session-1' }),
    {
      HOME: process.env['HOME'],
      CLAUDE_CODE_SESSION_ID: 'claude-session',
      CONCORD_REPO_ROOT: inherited,
      CRUSH_PROJECT_DIR: repoRoot,
      CONCORD_HOOK_MARKER_DIR: markerDir,
    },
  );

  expect(context(output)).toContain(CRUSH.agentId);
  expect(existsSync(join(repoRoot, '.concord'))).toBe(true);
  expect(existsSync(join(inherited, '.concord'))).toBe(false);
});
