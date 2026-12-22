import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { createServer } from '../../src/server.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleOfferHandoff } from '../../src/tools/handoff-lifecycle.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleAssignTask } from '../../src/tools/task-lifecycle.js';

const OFFERED_AT = Date.parse('2026-01-01T00:00:00Z');

describe('transfer_work accept after the offer expired', () => {
  let repos: Repositories;
  let client: Client;
  let server: ReturnType<typeof createServer>;
  let writes: number;

  beforeEach(async () => {
    repos = createRepositories(openDatabase(':memory:'));
    for (const agentId of ['codex:from', 'codex:to']) {
      handleRegisterAgent(repos, { agent_id: agentId, kind: 'codex' });
    }
    handleClaimWork(repos, { task_id: 'TASK-1', title: 'Transfer work', agent_id: 'codex:from' });
    writes = 0;
    server = createServer(repos, {
      onToolWrite: () => {
        writes += 1;
      },
    });
    client = new Client({ name: 'transfer-accept-expired-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await client.close();
    await server.close();
  });

  const accept = () =>
    client.callTool({
      name: 'transfer_work',
      arguments: { task_id: 'TASK-1', action: 'accept', expected_version: 2, agent_id: 'codex:to' },
    });

  it('reports an expired handoff as an error and leaves the work with its sender', async () => {
    handleOfferHandoff(
      repos,
      {
        task_id: 'TASK-1',
        to_agent_id: 'codex:to',
        agent_id: 'codex:from',
        expected_version: 1,
        what_changed: 'ready briefly',
        expires_seconds: 10,
      },
      OFFERED_AT,
    );
    vi.setSystemTime(OFFERED_AT + 10_000);

    const result = await accept();

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      'The handoff of TASK-1 expired at 2026-01-01T00:00:10.000Z; nothing was accepted.',
    );
    expect(repos.tasks.get('TASK-1')).toMatchObject({ status: 'active', agentId: 'codex:from' });
    expect(writes).toBe(1);
  });

  it('reports an expired assignment as an error and leaves the work with its owner', async () => {
    handleAssignTask(
      repos,
      {
        task_id: 'TASK-1',
        to_agent_id: 'codex:to',
        agent_id: 'codex:from',
        expected_version: 1,
        lease_seconds: 10,
      },
      OFFERED_AT,
    );
    vi.setSystemTime(OFFERED_AT + 10_000);

    const result = await accept();

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      'The assignment of TASK-1 expired at 2026-01-01T00:00:10.000Z; nothing was accepted.',
    );
    expect(repos.tasks.get('TASK-1')).toMatchObject({ status: 'active', agentId: 'codex:from' });
    expect(writes).toBe(1);
  });

  it('still accepts a handoff before it expires', async () => {
    handleOfferHandoff(
      repos,
      {
        task_id: 'TASK-1',
        to_agent_id: 'codex:to',
        agent_id: 'codex:from',
        expected_version: 1,
        what_changed: 'ready briefly',
        expires_seconds: 10,
      },
      OFFERED_AT,
    );
    vi.setSystemTime(OFFERED_AT + 9_999);

    const result = await accept();

    expect(result.isError).not.toBe(true);
    expect(repos.tasks.get('TASK-1')).toMatchObject({ status: 'active', agentId: 'codex:to' });
  });
});
