import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, expect, it, vi } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { createServer } from '../../src/server.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('asks an Amp agent for a stable agent_id, then works as the one it passes', async () => {
  // Amp gives its MCP servers no thread id: the server knows only its kind.
  vi.stubEnv('CONCORD_AGENT_KIND', 'amp');
  const db = openDatabase(':memory:');
  const repos = createRepositories(db);
  const server = createServer(repos);
  const client = new Client({ name: 'amp', version: 'test' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const anonymous = await client.callTool({
      name: 'start_work',
      arguments: { task_id: 'amp-task', title: 'Amp task', kind: 'amp' },
    });
    expect(anonymous.isError).toBe(true);
    expect(JSON.stringify(anonymous.content)).toContain('amp:<short name>');

    const named = await client.callTool({
      name: 'start_work',
      arguments: { task_id: 'amp-task', title: 'Amp task', kind: 'amp', agent_id: 'amp:alpha' },
    });
    expect(named.isError).not.toBe(true);
    expect(repos.agents.get('amp:alpha')?.kind).toBe('amp');
  } finally {
    await client.close();
    await server.close();
    db.close();
  }
});
