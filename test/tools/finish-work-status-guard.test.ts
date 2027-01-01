import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { createServer } from '../../src/server.js';

interface Harness {
  client: Client;
  server: ReturnType<typeof createServer>;
}

async function connect(repos: Repositories): Promise<Harness> {
  const server = createServer(repos);
  const client = new Client({ name: 'finish-work-status-guard-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

async function close(harness: Harness): Promise<void> {
  await harness.client.close();
  await harness.server.close();
}

describe('finish_work task.status guards', () => {
  let repos: Repositories;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  it.each(['closed', 'complete'] as const)(
    'rejects finish_work on a %s task across all outcomes and points to reopen',
    async (terminalStatus) => {
      const harness = await connect(repos);
      try {
        await harness.client.callTool({
          name: 'start_work',
          arguments: {
            task_id: 'TASK-TERM',
            title: 'Terminal task',
            kind: 'codex',
            agent_id: 'codex:owner',
          },
        });
        await harness.client.callTool({
          name: 'finish_work',
          arguments: {
            task_id: 'TASK-TERM',
            agent_id: 'codex:owner',
            expected_version: 1,
            outcome: terminalStatus,
            what_changed: 'Done',
          },
        });
        const handoffsBefore = repos.handoffs.listByTask('TASK-TERM').length;
        const eventsBefore = repos.ownershipEvents.listByTask('TASK-TERM').length;

        for (const outcome of ['handoff', 'review_ready', 'complete', 'closed'] as const) {
          const rejected = await harness.client.callTool({
            name: 'finish_work',
            arguments: {
              task_id: 'TASK-TERM',
              agent_id: 'codex:owner',
              expected_version: 2,
              outcome,
              what_changed: `Attempt ${outcome}`,
            },
          });
          expect(rejected.isError).toBe(true);
          expect(JSON.stringify(rejected)).toContain("transfer_work (action: 'reopen')");
        }

        expect(repos.tasks.get('TASK-TERM')).toMatchObject({
          status: terminalStatus,
          version: 2,
        });
        expect(repos.handoffs.listByTask('TASK-TERM')).toHaveLength(handoffsBefore);
        expect(repos.reviews.latestForTask('TASK-TERM')).toBeUndefined();
        expect(repos.ownershipEvents.listByTask('TASK-TERM')).toHaveLength(eventsBefore);
      } finally {
        await close(harness);
      }
    },
  );

  it('expires pending handoffs and records an ownership event on finish_work review_ready', async () => {
    const harness = await connect(repos);
    try {
      for (const [taskId, agentId] of [
        ['TASK-HR', 'codex:sender'],
        ['TASK-PEER', 'codex:recipient'],
      ]) {
        await harness.client.callTool({
          name: 'start_work',
          arguments: { task_id: taskId, title: taskId, kind: 'codex', agent_id: agentId },
        });
      }
      await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-HR',
          action: 'offer',
          agent_id: 'codex:sender',
          expected_version: 1,
          to_agent_id: 'codex:recipient',
          what_changed: 'Offering handoff',
          expires_seconds: 600,
        },
      });
      const pending = repos.handoffs.pendingForTask('TASK-HR');
      expect(pending).toBeDefined();

      const finished = await harness.client.callTool({
        name: 'finish_work',
        arguments: {
          task_id: 'TASK-HR',
          agent_id: 'codex:sender',
          expected_version: 2,
          outcome: 'review_ready',
          what_changed: 'Sender wrapped it up for review',
          reason: 'completed before recipient picked up',
        },
      });
      expect(finished.isError).not.toBe(true);
      expect(repos.tasks.get('TASK-HR')).toMatchObject({
        status: 'review_ready',
        assignedAgentId: null,
        leaseExpiresAt: null,
        version: 3,
      });
      expect(repos.handoffs.pendingForTask('TASK-HR')).toBeUndefined();
      expect(repos.handoffs.get(pending?.id ?? -1)).toMatchObject({
        deliveryStatus: 'expired',
        resolutionReason: 'completed before recipient picked up',
      });
      expect(repos.ownershipEvents.listByTask('TASK-HR').at(-1)).toMatchObject({
        transition: 'review_ready',
        actorAgentId: 'codex:sender',
        fromStatus: 'handoff_offered',
        toStatus: 'review_ready',
        fromVersion: 2,
        toVersion: 3,
        reason: 'completed before recipient picked up',
      });

      const accept = await harness.client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'TASK-HR',
          action: 'accept',
          agent_id: 'codex:recipient',
          expected_version: 3,
          handoff_id: pending?.id,
        },
      });
      expect(accept.isError).toBe(true);
    } finally {
      await close(harness);
    }
  });

  it.each(['complete', 'closed'] as const)(
    'expires pending handoffs when finish_work uses outcome %s',
    async (outcome) => {
      const harness = await connect(repos);
      try {
        for (const [taskId, agentId] of [
          ['TASK-HC', 'codex:sender'],
          ['TASK-PEER', 'codex:recipient'],
        ]) {
          await harness.client.callTool({
            name: 'start_work',
            arguments: { task_id: taskId, title: taskId, kind: 'codex', agent_id: agentId },
          });
        }
        await harness.client.callTool({
          name: 'transfer_work',
          arguments: {
            task_id: 'TASK-HC',
            action: 'offer',
            agent_id: 'codex:sender',
            expected_version: 1,
            to_agent_id: 'codex:recipient',
            what_changed: 'Offering handoff',
          },
        });
        const pending = repos.handoffs.pendingForTask('TASK-HC');
        expect(pending).toBeDefined();

        const finished = await harness.client.callTool({
          name: 'finish_work',
          arguments: {
            task_id: 'TASK-HC',
            agent_id: 'codex:sender',
            expected_version: 2,
            outcome,
            what_changed: 'Resolved directly',
          },
        });
        expect(finished.isError).not.toBe(true);
        expect(repos.tasks.get('TASK-HC')).toMatchObject({
          status: outcome,
          assignedAgentId: null,
          leaseExpiresAt: null,
          version: 3,
        });
        expect(repos.handoffs.pendingForTask('TASK-HC')).toBeUndefined();
        expect(repos.handoffs.get(pending?.id ?? -1)?.deliveryStatus).toBe('expired');
      } finally {
        await close(harness);
      }
    },
  );
});
