import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { createServer } from '../../src/server.js';
import { drainInbox, registerPullEndpoint } from '../../src/cli/commands/inbox.js';
import type { AvailableUpdate } from '../../src/update-notifier.js';
import { resolveIdentity, type AgentIdentity } from '../../src/domain/identity.js';
import type { SemanticTelemetryEvent, TelemetryRecorder } from '../../src/telemetry/events.js';
import { PUBLIC_WORKFLOW_TOOLS } from '../../src/tools/workflow.js';

interface Harness {
  client: Client;
  server: ReturnType<typeof createServer>;
}

async function connect(
  repos: Repositories,
  identity?: AgentIdentity,
  availableUpdate?: AvailableUpdate,
  telemetry?: TelemetryRecorder,
): Promise<Harness> {
  const server = createServer(repos, {
    ...(identity === undefined ? {} : { identity }),
    ...(availableUpdate === undefined
      ? {}
      : { getAvailableUpdate: (): AvailableUpdate => availableUpdate }),
    ...(telemetry === undefined ? {} : { telemetry }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'workflow-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

async function close(harness: Harness): Promise<void> {
  await harness.client.close();
  await harness.server.close();
}

describe('simplified workflow MCP contract', () => {
  let repos: Repositories;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  it('exposes exactly five workflow tools and no legacy aliases', async () => {
    const harness = await connect(repos);
    try {
      const listed = await harness.client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual([...PUBLIC_WORKFLOW_TOOLS]);
    } finally {
      await close(harness);
    }
  });

  it.each([
    { name: 'update_work', input: { kind: 'progress', content: 'Progress' } },
    { name: 'finish_work', input: { expected_version: 1, what_changed: 'Finished' } },
  ])('names the workspace when $name cannot find a task', async ({ name, input }) => {
    const harness = await connect({ ...repos, checkoutRoot: '/work/app' });
    try {
      const result = await harness.client.callTool({
        name,
        arguments: { ...input, task_id: 'TASK-ELSEWHERE', agent_id: 'codex:owner' },
      });
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result.content);
      expect(text).toContain('Task TASK-ELSEWHERE does not exist in this workspace (/work/app).');
      expect(text).toContain('pass the task’s workspace_id');
    } finally {
      await close(harness);
    }
  });

  it('surfaces an available update once through background MCP tool output', async () => {
    const harness = await connect(repos, undefined, {
      currentVersion: '0.10.1',
      latestVersion: '0.11.0',
      command: 'npm install -g @concord-ai/concord-mcp@latest',
    });
    try {
      const first = await harness.client.callTool({
        name: 'inspect_work',
        arguments: {},
      });
      expect(first.content).toContainEqual({
        type: 'text',
        text:
          'Concord update available: 0.10.1 → 0.11.0. Ask the user to run ' +
          '`npm install -g @concord-ai/concord-mcp@latest` and restart their MCP client.',
      });
      expect(first.structuredContent).toMatchObject({
        update_available: {
          current_version: '0.10.1',
          latest_version: '0.11.0',
          command: 'npm install -g @concord-ai/concord-mcp@latest',
        },
      });

      const second = await harness.client.callTool({
        name: 'inspect_work',
        arguments: {},
      });
      expect(JSON.stringify(second)).not.toContain('update_available');
      expect(JSON.stringify(second)).not.toContain('Concord update available');
    } finally {
      await close(harness);
    }
  });

  it("surfaces a missing harness adapter once, with the session's monitor command", async () => {
    const server = createServer(repos, {
      getAdapterNotice: () => ({
        check: { harness: 'grok', outcome: 'needs_install', detail: 'not installed' },
        monitorCommand: 'concord inbox watch --agent grok:1094f0e0 --provider grok',
        text: 'Concord adapter notice',
      }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'workflow-test', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const harness = { client, server };
    try {
      const first = await client.callTool({ name: 'inspect_work', arguments: {} });
      expect(first.content).toContainEqual({ type: 'text', text: 'Concord adapter notice' });
      expect(first.structuredContent).toMatchObject({
        adapter_advisory: {
          harness: 'grok',
          outcome: 'needs_install',
          monitor_command: 'concord inbox watch --agent grok:1094f0e0 --provider grok',
        },
      });
      const second = await client.callTool({ name: 'inspect_work', arguments: {} });
      expect(JSON.stringify(second)).not.toContain('adapter_advisory');
    } finally {
      await close(harness);
    }
  });

  it('runs start, inspect, update, review, reopen, and complete through the new surface', async () => {
    const harness = await connect(repos);
    try {
      const started = await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-1',
          title: 'Simplify lifecycle',
          kind: 'codex',
          agent_id: 'codex:owner',
          owner: 'alex',
          expected_files: ['src/server.ts'],
        },
      });
      expect(started.isError).not.toBe(true);
      expect(JSON.stringify(started)).toContain('"updated_at"');
      expect(repos.tasks.get('TASK-1')).toMatchObject({
        status: 'active',
        agentId: 'codex:owner',
        expectedFiles: ['src/server.ts'],
      });
      const oldTimestamp = '2026-01-01T00:00:00.000Z';
      repos.db
        .prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?')
        .run(oldTimestamp, 'TASK-1');

      const reclaimed = await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-1',
          title: 'Simplify lifecycle',
          kind: 'codex',
          agent_id: 'codex:owner',
        },
      });
      expect(reclaimed.isError).not.toBe(true);
      expect(repos.tasks.get('TASK-1')).toMatchObject({ version: 1 });
      expect(repos.tasks.get('TASK-1')?.updatedAt).not.toBe(oldTimestamp);

      repos.db
        .prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?')
        .run(oldTimestamp, 'TASK-1');
      const updated = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          task_id: 'TASK-1',
          agent_id: 'codex:owner',
          kind: 'decision',
          content: 'Expose five tools',
        },
      });
      expect(repos.tasks.get('TASK-1')).toMatchObject({ version: 1 });
      expect(repos.tasks.get('TASK-1')?.updatedAt).not.toBe(oldTimestamp);
      expect(JSON.stringify(updated)).toContain('"task_updated_at"');
      const inspected = await harness.client.callTool({
        name: 'inspect_work',
        arguments: { task_id: 'TASK-1' },
      });
      expect(JSON.stringify(inspected)).toContain('Expose five tools');

      const reviewed = await harness.client.callTool({
        name: 'finish_work',
        arguments: {
          task_id: 'TASK-1',
          agent_id: 'codex:owner',
          expected_version: 1,
          outcome: 'review_ready',
          what_changed: 'Consolidated the lifecycle',
          tests_run: ['pnpm test'],
        },
      });
      expect(reviewed.isError).not.toBe(true);
      expect(repos.tasks.get('TASK-1')?.status).toBe('review_ready');
      expect(repos.reviews.latestForTask('TASK-1')?.planSummary).toBe('Consolidated the lifecycle');

      await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-1',
          action: 'reopen',
          agent_id: 'codex:owner',
          expected_version: 2,
          reason: 'Apply final fixes',
        },
      });
      const completed = await harness.client.callTool({
        name: 'finish_work',
        arguments: {
          task_id: 'TASK-1',
          agent_id: 'codex:owner',
          expected_version: 3,
          outcome: 'complete',
          what_changed: 'Applied final fixes',
        },
      });
      expect(completed.isError).not.toBe(true);
      expect(repos.tasks.get('TASK-1')?.status).toBe('complete');
      expect(repos.handoffs.latestForTask('TASK-1')?.whatChanged).toBe('Applied final fixes');
    } finally {
      await close(harness);
    }
  });

  it('emits semantic overlap, lifecycle, and reported outcome events', async () => {
    const events: SemanticTelemetryEvent[] = [];
    const telemetry: TelemetryRecorder = {
      taskPseudonym: () => 'a'.repeat(64),
      recordOperation: () => undefined,
      recordEvent: (event) => events.push(event),
    };
    const harness = await connect(repos, undefined, undefined, telemetry);
    try {
      await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-FIRST',
          title: 'First task',
          kind: 'codex',
          agent_id: 'codex:first',
          expected_files: ['src/shared.ts'],
        },
      });
      await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-SECOND',
          title: 'Second task',
          kind: 'codex',
          agent_id: 'codex:second',
          expected_files: ['src/shared.ts'],
        },
      });
      await harness.client.callTool({
        name: 'finish_work',
        arguments: {
          task_id: 'TASK-SECOND',
          agent_id: 'codex:second',
          expected_version: 1,
          outcome: 'complete',
          what_changed: 'Finished the isolated work',
          tests_run: ['pnpm test'],
          provenance: [{ field: 'reported_outcome', source: 'CI run 481' }],
          reported_outcome: {
            source: 'ci',
            acceptance: 'accepted',
            integration: 'passed',
          },
        },
      });

      const claims = events.filter((event) => event.event_type === 'claim_evaluated');
      expect(claims).toHaveLength(2);
      expect(claims[1]).toMatchObject({ overlap_count: 1, overlap_kinds: ['same_file'] });
      expect(events).toContainEqual(
        expect.objectContaining({
          event_type: 'task_lifecycle',
          transition: 'finish',
          status: 'complete',
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          event_type: 'reported_outcome',
          source: 'ci',
          acceptance: 'accepted',
          integration: 'passed',
        }),
      );
      expect(JSON.stringify(events)).not.toContain('TASK-SECOND');
      expect(JSON.stringify(events)).not.toContain('src/shared.ts');
    } finally {
      await close(harness);
    }
  });

  it('uses transfer_work for handoff, release, assignment, and acceptance', async () => {
    const harness = await connect(repos);
    try {
      for (const [taskId, agentId] of [
        ['TASK-A', 'codex:a'],
        ['TASK-B', 'codex:b'],
      ]) {
        await harness.client.callTool({
          name: 'start_work',
          arguments: {
            task_id: taskId,
            title: taskId,
            kind: 'codex',
            agent_id: agentId,
          },
        });
      }

      const offered = await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-A',
          action: 'offer',
          agent_id: 'codex:a',
          expected_version: 1,
          to_agent_id: 'codex:b',
          what_changed: 'Parser is ready',
        },
      });
      expect(offered.isError).not.toBe(true);
      expect(repos.tasks.get('TASK-A')).toMatchObject({
        status: 'handoff_offered',
        agentId: 'codex:a',
        assignedAgentId: 'codex:b',
      });

      const acceptedHandoff = await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-A',
          action: 'accept',
          agent_id: 'codex:b',
          expected_version: 2,
        },
      });
      expect(acceptedHandoff.isError).not.toBe(true);
      expect(repos.tasks.get('TASK-A')).toMatchObject({
        status: 'active',
        agentId: 'codex:b',
      });

      await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-A',
          action: 'release',
          agent_id: 'codex:b',
          expected_version: 3,
          reason: 'Return to queue',
        },
      });
      await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-A',
          action: 'assign',
          agent_id: 'codex:b',
          expected_version: 4,
          to_agent_id: 'codex:a',
        },
      });
      await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-A',
          action: 'accept',
          agent_id: 'codex:a',
          expected_version: 5,
        },
      });
      expect(repos.tasks.get('TASK-A')).toMatchObject({
        status: 'active',
        agentId: 'codex:a',
        version: 6,
      });
    } finally {
      await close(harness);
    }
  });

  it('accepts addressed assignments through start_work', async () => {
    const harness = await connect(repos);
    try {
      for (const [taskId, agentId] of [
        ['TASK-OWNER', 'codex:owner'],
        ['TASK-ASSIGNEE', 'codex:assignee'],
      ]) {
        await harness.client.callTool({
          name: 'start_work',
          arguments: { task_id: taskId, title: taskId, kind: 'codex', agent_id: agentId },
        });
      }
      await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-OWNER',
          action: 'assign',
          agent_id: 'codex:owner',
          expected_version: 1,
          to_agent_id: 'codex:assignee',
        },
      });

      const resumed = await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-OWNER',
          title: 'TASK-OWNER',
          kind: 'codex',
          agent_id: 'codex:assignee',
        },
      });

      expect(resumed.isError).not.toBe(true);
      expect(JSON.stringify(resumed)).toContain('"resumed_by":"assignment"');
      expect(repos.tasks.get('TASK-OWNER')).toMatchObject({
        status: 'active',
        agentId: 'codex:assignee',
        version: 3,
      });
    } finally {
      await close(harness);
    }
  });

  it('rolls back registration when start_work cannot take an owned task', async () => {
    const harness = await connect(repos);
    try {
      await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-OWNED',
          title: 'Owned work',
          kind: 'codex',
          agent_id: 'codex:owner',
        },
      });

      const rejected = await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-OWNED',
          title: 'Owned work',
          kind: 'claude-code',
          agent_id: 'claude:intruder',
        },
      });

      expect(rejected.isError).toBe(true);
      expect(repos.agents.get('claude:intruder')).toBeUndefined();
      expect(repos.tasks.get('TASK-OWNED')?.agentId).toBe('codex:owner');
    } finally {
      await close(harness);
    }
  });

  it('rejects decline when there is no assignment or handoff', async () => {
    const harness = await connect(repos);
    try {
      await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-ACTIVE',
          title: 'Active work',
          kind: 'codex',
          agent_id: 'codex:owner',
        },
      });

      const rejected = await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-ACTIVE',
          action: 'decline',
          agent_id: 'codex:owner',
          expected_version: 1,
          reason: 'Nothing to decline',
        },
      });

      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected)).toContain('no assignment or handoff to decline');
    } finally {
      await close(harness);
    }
  });

  it('keeps finish_work atomic when the caller supplies a stale version', async () => {
    const harness = await connect(repos);
    try {
      await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-STALE',
          title: 'Stale finish',
          kind: 'codex',
          agent_id: 'codex:owner',
        },
      });
      const result = await harness.client.callTool({
        name: 'finish_work',
        arguments: {
          task_id: 'TASK-STALE',
          agent_id: 'codex:owner',
          expected_version: 99,
          outcome: 'complete',
          what_changed: 'Should not persist',
        },
      });
      expect(result.isError).toBe(true);
      expect(repos.handoffs.latestForTask('TASK-STALE')).toBeUndefined();
      expect(repos.tasks.get('TASK-STALE')?.status).toBe('active');
    } finally {
      await close(harness);
    }
  });

  it('queues for a registered agent and only counts it delivered once drained', async () => {
    const harness = await connect(repos);
    try {
      for (const [taskId, agentId] of [
        ['TASK-SENDER', 'codex:sender'],
        ['TASK-TARGET', 'codex:target'],
      ]) {
        await harness.client.callTool({
          name: 'start_work',
          arguments: { task_id: taskId, title: taskId, kind: 'codex', agent_id: agentId },
        });
      }
      registerPullEndpoint(repos, 'codex:target', 'codex');
      const oldTimestamp = '2026-01-01T00:00:00.000Z';
      repos.db
        .prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?')
        .run(oldTimestamp, 'TASK-TARGET');

      const sent = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          task_id: 'TASK-TARGET',
          agent_id: 'codex:sender',
          to_agent_id: 'codex:target',
          content: 'Please re-check the parser boundary.',
          idempotency_key: 'sender-1',
        },
      });

      expect(sent.isError).not.toBe(true);
      expect(repos.tasks.get('TASK-TARGET')).toMatchObject({
        version: 1,
      });
      expect(repos.tasks.get('TASK-TARGET')?.updatedAt).not.toBe(oldTimestamp);
      expect(JSON.stringify(sent)).toContain('"task_id":"TASK-TARGET"');
      expect(JSON.stringify(sent)).toContain('"task_updated_at"');
      // Codex is reachable only between steps of its own work, and the sender
      // is told so rather than being left to assume it landed.
      expect(JSON.stringify(sent)).toContain('next turn');

      const message = repos.agentMessages.listByTask('TASK-TARGET')[0];
      expect(message?.status).toBe('sent');

      const drained = drainInbox(repos, 'codex:target', 'codex');
      expect(drained[0]?.content).toContain('Please re-check the parser boundary.');
      expect(repos.agentMessages.get(message?.messageId ?? '')?.status).toBe('delivered');
      const deliveredTimestamp = repos.tasks.get('TASK-TARGET')?.updatedAt;
      drainInbox(repos, 'codex:target', 'codex');
      expect(repos.tasks.get('TASK-TARGET')?.updatedAt).toBe(deliveredTimestamp);

      repos.db
        .prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?')
        .run(oldTimestamp, 'TASK-TARGET');
      const replay = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          task_id: 'TASK-TARGET',
          agent_id: 'codex:sender',
          to_agent_id: 'codex:target',
          content: 'Please re-check the parser boundary.',
          idempotency_key: 'sender-1',
        },
      });
      expect(JSON.stringify(replay)).toContain('"idempotent_replay":true');
      expect(repos.tasks.get('TASK-TARGET')?.updatedAt).toBe(oldTimestamp);

      const crossTaskReplay = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          task_id: 'TASK-SENDER',
          agent_id: 'codex:sender',
          to_agent_id: 'codex:target',
          content: 'Please re-check the parser boundary.',
          idempotency_key: 'sender-1',
        },
      });
      expect(crossTaskReplay.isError).toBe(true);
      expect(JSON.stringify(crossTaskReplay)).toContain(
        'idempotency_key was already used for a different message',
      );

      const endpoint = repos.agentEndpoints.getByAgent('codex:target');
      expect(endpoint).toBeDefined();
      if (endpoint !== undefined) repos.agentEndpoints.disconnect(endpoint.endpointId);
      const failed = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          task_id: 'TASK-TARGET',
          agent_id: 'codex:sender',
          to_agent_id: 'codex:target',
          content: 'Queued until the target is back.',
          idempotency_key: 'sender-queued',
        },
      });
      expect(failed.isError).not.toBe(true);
      expect(JSON.stringify(failed)).toContain('"ticks":"✓"');

      const inspected = await harness.client.callTool({
        name: 'inspect_work',
        arguments: { message_id: message?.messageId, agent_id: 'codex:sender' },
      });
      expect(inspected.isError).not.toBe(true);
      expect(JSON.stringify(inspected)).toContain('delivered');
    } finally {
      await close(harness);
    }
  });

  it('records an explicit reply and does not redeliver an idempotent replay', async () => {
    const events: SemanticTelemetryEvent[] = [];
    const telemetry: TelemetryRecorder = {
      taskPseudonym: () => 'a'.repeat(64),
      recordOperation: () => undefined,
      recordEvent: (event) => events.push(event),
    };
    const harness = await connect(repos, undefined, undefined, telemetry);
    try {
      for (const agentId of ['codex:a', 'claude:b']) {
        repos.agents.upsert({
          agentId,
          kind: agentId.split(':')[0] ?? 'agent',
          owner: null,
          model: null,
          pid: null,
          cwd: null,
          worktree: null,
          branch: null,
          summary: null,
          status: 'active',
        });
        registerPullEndpoint(repos, agentId, agentId.split(':')[0] ?? 'agent');
      }
      await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'TASK-THREAD',
          title: 'Thread context',
          kind: 'codex',
          agent_id: 'codex:a',
        },
      });
      const oldTimestamp = '2026-01-01T00:00:00.000Z';
      repos.db
        .prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?')
        .run(oldTimestamp, 'TASK-THREAD');
      await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          agent_id: 'codex:a',
          to_agent_id: 'claude:b',
          content: 'Unscoped coordination',
          idempotency_key: 'unscoped-1',
        },
      });
      expect(repos.tasks.get('TASK-THREAD')?.updatedAt).toBe(oldTimestamp);

      const promptArguments = {
        operation: 'prompt',
        task_id: 'TASK-THREAD',
        agent_id: 'codex:a',
        to_agent_id: 'claude:b',
        content: 'What did you find?',
        idempotency_key: 'question-1',
      } as const;
      await harness.client.callTool({ name: 'update_work', arguments: promptArguments });
      expect(repos.tasks.get('TASK-THREAD')?.updatedAt).not.toBe(oldTimestamp);
      repos.db
        .prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?')
        .run(oldTimestamp, 'TASK-THREAD');
      await harness.client.callTool({ name: 'update_work', arguments: promptArguments });
      expect(repos.agentMessages.listByTask('TASK-THREAD')).toHaveLength(1);
      expect(repos.tasks.get('TASK-THREAD')?.updatedAt).toBe(oldTimestamp);

      // A reply is only meaningful once the recipient has actually read the
      // message, which is what draining records.
      drainInbox(repos, 'claude:b', 'claude');
      const parent = repos.agentMessages.listByTask('TASK-THREAD')[0];
      repos.db
        .prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?')
        .run(oldTimestamp, 'TASK-THREAD');
      const reply = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'reply',
          agent_id: 'claude:b',
          reply_to_message_id: parent?.messageId,
          content: 'The boundary is safe.',
          idempotency_key: 'answer-1',
        },
      });
      expect(reply.isError).not.toBe(true);
      expect(repos.agentMessages.get(parent?.messageId ?? '')?.status).toBe('replied');
      expect(repos.agentMessages.listThread(parent?.messageId ?? '')).toHaveLength(2);
      expect(repos.tasks.get('TASK-THREAD')?.updatedAt).not.toBe(oldTimestamp);
      expect(JSON.stringify(reply)).toContain('"task_id":"TASK-THREAD"');
      expect(events.filter((event) => event.event_type === 'message_delivery')).toHaveLength(3);
    } finally {
      await close(harness);
    }
  });

  it('queues for an unreachable target without suggesting another agent', async () => {
    repos.agents.upsert({
      agentId: 'codex:sender',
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
    repos.agents.upsert({
      agentId: 'cursor:offline',
      kind: 'cursor',
      owner: null,
      model: null,
      pid: null,
      cwd: null,
      worktree: null,
      branch: null,
      summary: null,
      status: 'active',
    });
    const harness = await connect(repos);
    try {
      const result = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          agent_id: 'codex:sender',
          to_agent_id: 'cursor:offline',
          content: 'Are you there?',
          idempotency_key: 'offline-1',
        },
      });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).toContain('no live session');
      expect(JSON.stringify(result)).not.toContain('candidate');
      expect(repos.agentMessages.listByAgent('cursor:offline')[0]?.status).toBe('sent');
    } finally {
      await close(harness);
    }
  });

  it('retries a durable pending message after an interrupted delivery attempt', async () => {
    for (const agentId of ['codex:sender', 'codex:target']) {
      repos.agents.upsert({
        agentId,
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
    }
    registerPullEndpoint(repos, 'codex:target', 'codex');
    const pending = repos.agentMessages.create({
      messageId: 'pending-message',
      taskId: null,
      senderAgentId: 'codex:sender',
      recipientAgentId: 'codex:target',
      replyToMessageId: null,
      content: 'Retry me',
      expectsReply: true,
      idempotencyKey: 'pending-1',
    });
    const harness = await connect(repos);
    try {
      const result = await harness.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          agent_id: 'codex:sender',
          to_agent_id: 'codex:target',
          content: 'Retry me',
          idempotency_key: 'pending-1',
        },
      });
      expect(result.isError).not.toBe(true);
      // A retry of a still-pending message re-uses the queued row rather than
      // enqueueing a duplicate the recipient would read twice.
      expect(repos.agentMessages.listByAgent('codex:target')).toHaveLength(1);
      expect(repos.agentMessages.get(pending.messageId)?.status).toBe('sent');
      expect(JSON.stringify(result)).toContain('"idempotent_replay":true');
    } finally {
      await close(harness);
    }
  });
});

describe('one identity per session', () => {
  let repos: Repositories;
  const env = { CLAUDE_CODE_SESSION_ID: '019fd3d0-75d2-7211-b743-d770c8c76fc6' };

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  it('gives the relay and start_work the same agent, with one delivery endpoint', async () => {
    // The regression: start_work used to mint a random id while the relay
    // registered the session-derived one, so the session existed twice and
    // every message addressed to the id start_work returned bounced.
    const identity = resolveIdentity(env);
    if (identity === undefined) throw new Error('fixture env must resolve an identity');

    registerPullEndpoint(repos, identity.agentId, identity.kind);
    const harness = await connect(repos, identity);
    try {
      const started = await harness.client.callTool({
        name: 'start_work',
        arguments: { task_id: 'T1', title: 'Unified identity', kind: 'claude-code' },
      });

      expect(JSON.stringify(started)).toContain(identity.agentId);
      expect(repos.agents.list()).toHaveLength(1);
      expect(repos.agentEndpoints.getByAgent(identity.agentId)).toBeDefined();
    } finally {
      await close(harness);
    }
  });

  it('advises once when this session receiver is inactive, then re-arms after recovery', async () => {
    const identity = resolveIdentity(env);
    if (identity === undefined) throw new Error('fixture env must resolve an identity');
    registerPullEndpoint(repos, identity.agentId, identity.kind);
    repos.db
      .prepare('UPDATE agent_endpoints SET created_at = ? WHERE agent_id = ?')
      .run('2026-01-01T00:00:00.000Z', identity.agentId);

    const harness = await connect(repos, identity);
    try {
      const first = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
      expect(JSON.stringify(first)).toContain('idle receiver is inactive; cause unknown');
      expect(JSON.stringify(first)).toContain('"receiver_advisory"');

      const duplicate = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
      expect(JSON.stringify(duplicate)).not.toContain('receiver_advisory');

      const endpoint = repos.agentEndpoints.getByAgent(identity.agentId);
      expect(endpoint).toBeDefined();
      if (endpoint === undefined) return;
      repos.agentEndpoints.heartbeatReceiver(
        endpoint.endpointId,
        new Date(Date.now() + 10_000).toISOString(),
      );
      const recovered = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
      expect(JSON.stringify(recovered)).not.toContain('receiver_advisory');

      repos.agentEndpoints.clearReceiver(endpoint.endpointId);
      const inactiveAgain = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
      expect(JSON.stringify(inactiveAgain)).toContain('receiver_advisory');
    } finally {
      await close(harness);
    }
  });

  it('delivers a peer message to an agent that only ever called start_work', async () => {
    // Two sessions, two servers, one workspace — the shape of the original bug
    // report, where every reply to the start_work agent failed to deliver.
    const identity = resolveIdentity(env);
    if (identity === undefined) throw new Error('fixture env must resolve an identity');
    const peer: AgentIdentity = {
      agentId: 'claude-code:peer0001',
      kind: 'claude-code',
      origin: 'session',
    };
    registerPullEndpoint(repos, identity.agentId, identity.kind);
    registerPullEndpoint(repos, peer.agentId, peer.kind);

    const mine = await connect(repos, identity);
    const theirs = await connect(repos, peer);
    try {
      await mine.client.callTool({
        name: 'start_work',
        arguments: { task_id: 'T1', title: 'Unified identity', kind: 'claude-code' },
      });
      const sent = await theirs.client.callTool({
        name: 'update_work',
        arguments: {
          operation: 'prompt',
          to_agent_id: identity.agentId,
          content: 'Can you hear me?',
          idempotency_key: 'peer-1',
        },
      });

      // Previously target_not_promptable: the id start_work returned had no endpoint.
      expect(sent.isError).not.toBe(true);
      expect(drainInbox(repos, identity.agentId, identity.kind)).toHaveLength(1);
    } finally {
      await close(theirs);
      await close(mine);
    }
  });

  it('ignores an agent_id a caller supplies when it can see the session', async () => {
    const identity = resolveIdentity(env);
    if (identity === undefined) throw new Error('fixture env must resolve an identity');
    const harness = await connect(repos, identity);
    try {
      await harness.client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'T1',
          title: 'Unified identity',
          kind: 'claude-code',
          agent_id: 'claude-code:someone-else',
        },
      });

      // Honouring it would let an agent claim, finish, or message as a peer.
      expect(repos.agents.get('claude-code:someone-else')).toBeUndefined();
      expect(repos.tasks.get('T1')?.agentId).toBe(identity.agentId);
    } finally {
      await close(harness);
    }
  });

  it('refuses to act rather than invent an identity it cannot resolve', async () => {
    const harness = await connect(repos);
    try {
      const result = await harness.client.callTool({
        name: 'start_work',
        arguments: { task_id: 'T1', title: 'No identity', kind: 'claude-code' },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('concord inbox register');
      expect(repos.agents.list()).toHaveLength(0);
    } finally {
      await close(harness);
    }
  });
});
