import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { agentIdForSession, resolveRequestIdentity } from '../../src/domain/identity.js';
import { createServer } from '../../src/server.js';

const firstThread = '01a2aa02-9f80-7230-ba1d-76e7371132e6';
const secondThread = '01a2aa02-9f80-7230-ba1d-76e7371132e7';

const decoys = {
  windowId: `${firstThread}:0`,
  turn_id: '01a2aa02-9fb4-7163-8239-5520f4ee99db',
  sessionId: firstThread,
  progressToken: 1,
};

describe('Codex request identity', () => {
  it('registers two threads as two codex agents and drops a spoofed agent_id', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    const server = createServer(repos, {
      requestIdentity: (meta) => resolveRequestIdentity(meta, undefined),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'codex-identity-test', version: '0.180.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      const firstId = agentIdForSession('codex', firstThread);
      const secondId = agentIdForSession('codex', secondThread);
      const first = await client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'CODEX-THREAD-1',
          title: 'First Codex thread',
          kind: 'opencode',
          agent_id: 'codex:spoofed01',
        },
        _meta: { ...decoys, threadId: firstThread },
      });
      const second = await client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'CODEX-THREAD-2',
          title: 'Second Codex thread',
          kind: 'opencode',
          agent_id: 'codex:spoofed02',
        },
        _meta: { ...decoys, threadId: secondThread },
      });

      expect(first.isError, JSON.stringify(first)).not.toBe(true);
      expect(second.isError, JSON.stringify(second)).not.toBe(true);
      expect(first.structuredContent).toMatchObject({ agent_id: firstId });
      expect(second.structuredContent).toMatchObject({ agent_id: secondId });
      expect(firstId).not.toBe(secondId);
      expect(repos.agents.get(firstId)?.kind).toBe('codex');
      expect(repos.agents.get(secondId)?.kind).toBe('codex');
      expect(repos.agents.get('codex:spoofed01')).toBeUndefined();
      expect(JSON.stringify(first)).not.toContain(firstThread);
      expect(JSON.stringify(second)).not.toContain(secondThread);
    } finally {
      await client.close();
      await server.close();
      repos.db.close();
    }
  });

  it('keeps the supplied agent id when threadId is missing', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    const server = createServer(repos, {
      requestIdentity: (meta) => resolveRequestIdentity(meta, undefined),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'codex-fallback-test', version: '0.180.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      const result = await client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'CODEX-NO-THREAD',
          title: 'Fallback without a thread id',
          kind: 'codex',
          agent_id: 'codex:1a2b3c4d',
        },
        _meta: decoys,
      });

      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ agent_id: 'codex:1a2b3c4d' });
      expect(repos.agents.get('codex:1a2b3c4d')?.kind).toBe('codex');
    } finally {
      await client.close();
      await server.close();
      repos.db.close();
    }
  });
});
