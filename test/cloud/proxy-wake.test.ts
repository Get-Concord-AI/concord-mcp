import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createCloudProxyServer, type CloudSession } from '../../src/cloud/proxy.js';
import type { SentMessage, WakeDeps } from '../../src/cloud/wake.js';

const SESSION: CloudSession = {
  apiUrl: 'https://api.example.test',
  bearer: () => Promise.resolve('token'),
  machineKey: 'machine-1',
  projectKey: 'github.com/acme/app',
  repoRoot: '/repo',
  checkoutRoot: '/repo',
  identity: { agentId: 'claude-code:aaaa1111', kind: 'claude-code', origin: 'session' },
};

const PROMPTED = {
  operation: 'prompt',
  status: 'sent',
  message_id: 'm-1',
  sender_agent_id: 'claude-code:aaaa1111',
  recipient_agent_id: 'claude-code:bbbb2222',
};

/** The cloud's two tools a wake needs, answering as it does. */
async function connectFakeCloud(): Promise<Client> {
  const cloud = new McpServer({ name: 'cloud', version: '0.0.0' });
  cloud.registerTool(
    'update_work',
    { inputSchema: { operation: z.string() } },
    ({ operation }) => ({
      content: [],
      structuredContent: operation === 'prompt' ? PROMPTED : { operation },
    }),
  );
  cloud.registerTool('inspect_work', { inputSchema: { message_id: z.string() } }, (args) => ({
    content: [],
    structuredContent: { thread: [{ messageId: args.message_id, status: 'sent' }] },
  }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await cloud.connect(serverSide);
  const client = new Client({ name: 'proxy', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

async function harnessFor(
  wake: (sent: SentMessage, deps: WakeDeps) => Promise<'woken'>,
): Promise<Client> {
  const proxy = createCloudProxyServer(SESSION, connectFakeCloud, {}, wake);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(serverSide);
  const harness = new Client({ name: 'harness', version: '0.0.0' });
  await harness.connect(clientSide);
  return harness;
}

describe('waking the recipient of a message sent through the proxy', () => {
  it('is tried for a message, knowing whether it is still waiting, and for nothing else', async () => {
    const woken: { recipient: string; waiting: Promise<boolean> }[] = [];
    const harness = await harnessFor((sent, deps) => {
      woken.push({ recipient: sent.recipient_agent_id, waiting: deps.waiting(sent.message_id) });
      return Promise.resolve('woken');
    });

    await harness.callTool({ name: 'update_work', arguments: { operation: 'record' } });
    await harness.callTool({ name: 'inspect_work', arguments: { message_id: 'm-1' } });
    expect(woken).toEqual([]);

    await harness.callTool({ name: 'update_work', arguments: { operation: 'prompt' } });
    expect(woken.map((entry) => entry.recipient)).toEqual([PROMPTED.recipient_agent_id]);
    expect(await woken[0]?.waiting).toBe(true);
    await harness.close();
  });

  it('neither delays nor fails the message', async () => {
    const harness = await harnessFor(() => Promise.reject(new Error('T3 is not running')));
    const sent = await harness.callTool({
      name: 'update_work',
      arguments: { operation: 'prompt' },
    });
    expect(sent.structuredContent).toEqual(PROMPTED);
    await harness.close();
  });
});
