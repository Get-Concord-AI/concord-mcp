import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import { workspaceIdForRoot } from '../../src/config/paths.js';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { createServer } from '../../src/server.js';

/** A server whose session Concord can see, as in any Claude Code session. */
const SESSION = { agentId: 'test-agent:abcd1234', kind: 'test-agent', origin: 'session' } as const;
import { handleInspectWork } from '../../src/tools/inspect-work.js';
import { renderStatusText } from '../../src/artifacts/work-state-view.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleGetWorkState, WORK_STATE_URI } from '../../src/tools/get-work-state.js';
import { handleReviewReady } from '../../src/tools/review-ready.js';
import { handleUpdateTask } from '../../src/tools/update-task.js';
import { WorkspaceManager } from '../../src/workspaces/manager.js';

function repoDir(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `concord-mcp-${label}-`));
  mkdirSync(join(root, '.git'));
  return realpathSync(root);
}

describe('handleGetWorkState', () => {
  let repos: Repositories;
  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  it('returns an empty view when nothing is claimed', () => {
    const view = handleGetWorkState(repos);
    expect(view.active).toEqual([]);
    expect(view.overlaps).toEqual([]);
    expect(view.reviewReady).toEqual([]);
    expect(view.openQuestions).toEqual([]);
  });

  it('lists only unresolved review questions, with the id to answer them by', () => {
    handleClaimWork(repos, { task_id: 'TASK-1', title: 'Retry', agent: 'codex' });
    handleReviewReady(repos, {
      task_id: 'TASK-1',
      plan_summary: 'Queue retries',
      open_questions: ['Keep the v1 API?', 'Ship behind a flag?'],
    });
    const [answered, pending] = repos.taskUpdates.listOpenQuestions('TASK-1');
    if (answered === undefined || pending === undefined) throw new Error('expected 2 questions');
    handleUpdateTask(repos, {
      task_id: 'TASK-1',
      kind: 'answer',
      content: 'Yes.',
      answers: answered.id,
    });

    const view = handleGetWorkState(repos);
    expect(view.openQuestions).toEqual([
      { taskId: 'TASK-1', questionId: pending.id, question: 'Ship behind a flag?' },
    ]);
    expect(view.reviewReady).toMatchObject([{ taskId: 'TASK-1', openQuestionCount: 1 }]);
    expect(renderStatusText(view)).toContain(
      `TASK-1  #${String(pending.id)}  "Ship behind a flag?"`,
    );
  });

  it('keeps default views bounded while preserving older agent lookup', () => {
    repos.agents.upsert({ agentId: 'present-agent', kind: 'test' });
    const old = new Date(Date.now() - 48 * 3600_000).toISOString();
    for (let i = 0; i < 1000; i++) {
      repos.agents.upsert(
        { agentId: `older-agent-${String(i).padStart(4, '0')}`, kind: 'test' },
        old,
      );
    }
    repos.agentEndpoints.upsert({
      endpointId: 'old-endpoint',
      agentId: 'older-agent-0000',
      provider: 'codex',
      transport: 'local-ipc',
      capabilities: ['local-ipc'],
      address: 'unused',
      credentialHash: 'unused',
    });
    const view = handleGetWorkState(repos);
    expect(view.presence.map((entry) => entry.agentId)).toEqual(['present-agent']);
    expect(view.communications.map((entry) => entry.agentId)).toEqual(['present-agent']);
    expect(view.olderAgentCount).toBe(1000);
    expect(renderStatusText(view)).not.toContain('older-agent-');
    expect(handleInspectWork(repos, {})).toMatchObject({
      scope: 'workspace',
      state: {
        olderAgentCount: 1000,
        presence: [{ agentId: 'present-agent' }],
        communications: [{ agentId: 'present-agent' }],
      },
    });
    const first = handleInspectWork(repos, { agents: 'older', limit: 2 });
    if (first.scope !== 'archived' || first.nextCursor === null)
      throw new Error('Expected older page');
    expect(first.presence.map((entry) => entry.agentId)).toEqual([
      'older-agent-0999',
      'older-agent-0998',
    ]);
    const next = handleInspectWork(repos, { agents: 'older', limit: 2, cursor: first.nextCursor });
    expect(next).toMatchObject({
      scope: 'archived',
      presence: [{ agentId: 'older-agent-0997' }, { agentId: 'older-agent-0996' }],
    });
    expect(handleInspectWork(repos, { agent_id: 'older-agent-0000' })).toMatchObject({
      scope: 'agent',
      communication: { agentId: 'older-agent-0000', promptable: true },
    });
  });

  it('keeps an agent that can still be woken, however long it has been idle', () => {
    const now = Date.now();
    repos.agents.upsert(
      { agentId: 'codex:idle', kind: 'codex' },
      new Date(now - 48 * 3600_000).toISOString(),
    );
    const host = (expiresAt: string) =>
      repos.agentEndpoints.upsert({
        endpointId: 'host',
        agentId: 'codex:idle',
        provider: 'codex',
        transport: 'local-ipc',
        capabilities: ['local-ipc', 'inject', 'idle'],
        address: 'unused',
        credentialHash: 'unused',
        expiresAt,
      });

    host(new Date(now + 60_000).toISOString());
    const awake = handleGetWorkState(repos);
    expect(awake.presence).toMatchObject([{ agentId: 'codex:idle', liveness: 'idle' }]);
    expect(awake.communications).toMatchObject([{ agentId: 'codex:idle', promptable: true }]);
    expect(awake.olderAgentCount).toBe(0);
    expect(handleInspectWork(repos, { agents: 'older' })).toMatchObject({ presence: [] });

    host(new Date(now - 1000).toISOString());
    const gone = handleGetWorkState(repos);
    expect(gone.presence).toEqual([]);
    expect(gone.communications).toEqual([]);
    expect(gone.olderAgentCount).toBe(1);
    expect(handleInspectWork(repos, { agents: 'older' })).toMatchObject({
      presence: [{ agentId: 'codex:idle' }],
    });
  });

  it('reports active claims and overlaps recomputed live (no shelling out needed)', () => {
    handleClaimWork(repos, {
      task_id: 'TASK-1',
      title: 'Frontend',
      domains: ['todo'],
      agent: 'codex',
    });
    handleClaimWork(repos, {
      task_id: 'TASK-2',
      title: 'Backend',
      domains: ['todo'],
      agent: 'claude-code',
    });

    const view = handleGetWorkState(repos);
    expect(view.active.map((a) => a.taskId).sort((x, y) => x.localeCompare(y))).toEqual([
      'TASK-1',
      'TASK-2',
    ]);
    expect(view.active.every((task) => task.updatedAt.length > 0)).toBe(true);
    // TASK-1's claim returned no overlaps at claim time, but the read surface
    // recomputes them, so the TASK-1 <-> TASK-2 conflict is now visible.
    expect(view.overlaps).toHaveLength(1);
    expect(view.overlaps[0]?.reasons.join('; ')).toContain('todo');
  });
});

describe('work-state MCP surface (end-to-end via in-memory transport)', () => {
  it('exposes inspect_work and concord://work-state as equivalent read surfaces', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    handleClaimWork(repos, {
      task_id: 'TASK-1',
      title: 'Frontend',
      domains: ['todo'],
      agent: 'codex',
    });

    const server = createServer(repos, { identity: SESSION });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain('inspect_work');
      expect(tools.tools.map((t) => t.name)).not.toContain('get_work_state');
      expect(tools.tools.map((t) => t.name)).not.toContain('join_workspace');

      const resources = await client.listResources();
      expect(resources.resources.map((r) => r.uri)).toContain(WORK_STATE_URI);

      const called = await client.callTool({ name: 'inspect_work', arguments: {} });
      expect(JSON.stringify(called)).toContain('TASK-1');
      expect(JSON.stringify(called)).toContain('updatedAt');

      const read = await client.readResource({ uri: WORK_STATE_URI });
      expect(JSON.stringify(read)).toContain('TASK-1');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('pushes a resources/updated notification to subscribers when work-state changes', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    const server = createServer(repos, { identity: SESSION });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      const updated: string[] = [];
      const received = new Promise<void>((resolve) => {
        client.setNotificationHandler(ResourceUpdatedNotificationSchema, (notification) => {
          updated.push(notification.params.uri);
          resolve();
        });
      });

      await client.subscribeResource({ uri: WORK_STATE_URI });
      await client.callTool({
        name: 'start_work',
        arguments: { task_id: 'T1', title: 'X', kind: 'test-agent' },
      });
      await received;

      expect(updated).toContain(WORK_STATE_URI);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('selects already-opened repositories without exposing a join tool', async () => {
    const firstRoot = repoDir('first');
    const secondRoot = repoDir('second');
    const manager = new WorkspaceManager(firstRoot);
    const writtenRoots: string[] = [];
    const server = createServer(manager.current().repos, {
      identity: SESSION,
      workspaceManager: manager,
      onToolWrite: (workspace) => {
        if (workspace !== undefined) {
          writtenRoots.push(workspace.repoRoot);
        }
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).not.toContain('join_workspace');

      manager.join(secondRoot);
      const firstClaim = await client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'FIRST',
          title: 'First task',
          kind: 'test-agent',
          workspace_id: workspaceIdForRoot(firstRoot),
        },
      });
      expect(JSON.stringify(firstClaim)).toContain(workspaceIdForRoot(firstRoot));

      await client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'SECOND',
          title: 'Second task',
          kind: 'test-agent',
          workspace_id: workspaceIdForRoot(secondRoot),
        },
      });

      const firstState = await client.callTool({
        name: 'inspect_work',
        arguments: { workspace_id: workspaceIdForRoot(firstRoot) },
      });
      expect(JSON.stringify(firstState)).toContain('FIRST');
      expect(JSON.stringify(firstState)).not.toContain('SECOND');

      const secondState = await client.callTool({
        name: 'inspect_work',
        arguments: { workspace_id: workspaceIdForRoot(secondRoot) },
      });
      expect(JSON.stringify(secondState)).toContain('SECOND');
      expect(JSON.stringify(secondState)).not.toContain('FIRST');
      expect(writtenRoots).toEqual([firstRoot, secondRoot]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('returns an MCP tool error for an invalid workspace selector', async () => {
    const root = repoDir('invalid-join');
    const manager = new WorkspaceManager(root);
    const server = createServer(manager.current().repos, {
      identity: SESSION,
      workspaceManager: manager,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      const result = await client.callTool({
        name: 'inspect_work',
        arguments: { workspace_id: 'not-a-workspace' },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('Invalid workspace id');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
