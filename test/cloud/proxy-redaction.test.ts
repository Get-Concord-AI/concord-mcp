import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createCloudProxyServer, type CloudSession } from '../../src/cloud/proxy.js';
import { writeUserConfig } from '../../src/config/user-config.js';

// Built at run time so no credential-shaped literal sits in the source.
const TOKEN = `ghp_${'a'.repeat(36)}`;

const SESSION: CloudSession = {
  apiUrl: 'https://api.example.test',
  bearer: () => Promise.resolve('token'),
  machineKey: 'machine-1',
  projectKey: 'github.com/acme/app',
  repoRoot: '/repo',
  checkoutRoot: '/repo',
  identity: { agentId: 'claude-code:aaaa1111', kind: 'claude-code', origin: 'session' },
};

/** A cloud whose update_work records what it was sent. */
async function connectRecordingCloud(received: string[]): Promise<Client> {
  const cloud = new McpServer({ name: 'cloud', version: '0.0.0' });
  cloud.registerTool('update_work', { inputSchema: { content: z.string() } }, ({ content }) => {
    received.push(content);
    return { content: [{ type: 'text', text: 'Recorded.' }], structuredContent: { content } };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await cloud.connect(serverSide);
  const client = new Client({ name: 'proxy', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

async function proxyHarness(received: string[], env: NodeJS.ProcessEnv): Promise<Client> {
  const proxy = createCloudProxyServer(SESSION, () => connectRecordingCloud(received), env);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(serverSide);
  const harness = new Client({ name: 'harness', version: '0.0.0' });
  await harness.connect(clientSide);
  return harness;
}

describe('the cloud proxy', () => {
  it('never sends a secret to the cloud, and tells the agent it redacted one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-redaction-home-'));
    const env = { HOME: home, USERPROFILE: home };
    const received: string[] = [];
    const harness = await proxyHarness(received, env);
    const result = await harness.callTool({
      name: 'update_work',
      arguments: { content: `deploy with ${TOKEN}` },
    });
    expect(received).toEqual(['deploy with [REDACTED:github-token]']);
    expect(JSON.stringify(result.content)).toContain(
      'Concord redacted 1 secret value (github-token)',
    );
    await harness.close();
  });

  it('forwards text as written when the user turned redaction off', async () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-redaction-home-'));
    const env = { HOME: home, USERPROFILE: home };
    writeUserConfig(env, { redactSecrets: false });
    const received: string[] = [];
    const harness = await proxyHarness(received, env);
    const result = await harness.callTool({
      name: 'update_work',
      arguments: { content: `deploy with ${TOKEN}` },
    });
    expect(received).toEqual([`deploy with ${TOKEN}`]);
    expect(JSON.stringify(result.content)).not.toContain('redacted');
    await harness.close();
  });
});
