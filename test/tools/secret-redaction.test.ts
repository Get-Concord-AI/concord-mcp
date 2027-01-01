import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { writeUserConfig } from '../../src/config/user-config.js';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import type { UpdateWorkInput } from '../../src/domain/schemas.js';
import { createServer } from '../../src/server.js';

// Built at run time so no credential-shaped literal sits in the source.
const TOKEN = `ghp_${'a'.repeat(36)}`;
const AWS = `AKIA${'Q'.repeat(16)}`;
const AGENT = 'codex:owner';

interface Harness {
  client: Client;
  close: () => Promise<void>;
}

async function connect(repos: Repositories): Promise<Harness> {
  const server = createServer(repos, {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'secret-redaction-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Everything the store holds, as one string to search for a leaked value. */
function storeDump(repos: Repositories): string {
  const tables = ['tasks', 'task_updates', 'handoffs', 'reviews', 'agents', 'agent_messages'];
  return tables
    .map((table) => JSON.stringify(repos.db.prepare(`SELECT * FROM ${table}`).all()))
    .join('\n');
}

describe('secret redaction in the workflow tools', () => {
  let repos: Repositories;
  let harness: Harness;

  beforeEach(async () => {
    repos = createRepositories(openDatabase(':memory:'));
    harness = await connect(repos);
  });

  afterEach(async () => {
    await harness.close();
    writeUserConfig(process.env, { redactSecrets: true });
  });

  const start = () =>
    harness.client.callTool({
      name: 'start_work',
      arguments: {
        task_id: 'TASK-1',
        title: 'Wire the deploy',
        kind: 'codex',
        agent_id: AGENT,
        notes: `CI uses GITHUB_TOKEN=${TOKEN}`,
        expected_files: ['deploy.sh'],
      },
    });

  it('stores start_work notes and update_work content without the secret, and says so', async () => {
    const started = await start();
    expect(started.isError).not.toBe(true);
    expect(JSON.stringify(started.content)).toContain(
      'Concord redacted 1 secret value (github-token)',
    );

    const updated = await harness.client.callTool({
      name: 'update_work',
      arguments: {
        task_id: 'TASK-1',
        agent_id: AGENT,
        kind: 'finding',
        content: `The old key ${AWS} still works`,
      },
    });
    expect(updated.isError).not.toBe(true);
    expect(updated.structuredContent).toMatchObject({
      content: 'The old key [REDACTED:aws-access-key] still works',
      secrets_redacted: ['aws-access-key'],
    });

    const dump = storeDump(repos);
    expect(dump).not.toContain(TOKEN);
    expect(dump).not.toContain(AWS);
    expect(dump).toContain('[REDACTED:github-token]');
  });

  it('redacts finish_work evidence before the review packet is recorded', async () => {
    await start();
    const finished = await harness.client.callTool({
      name: 'finish_work',
      arguments: {
        task_id: 'TASK-1',
        agent_id: AGENT,
        expected_version: 1,
        outcome: 'review_ready',
        what_changed: `Rotated ${TOKEN}`,
        tests_run: [`curl -H "Authorization: Bearer ${TOKEN}" /health`],
        known_risks: ['None'],
      },
    });
    expect(finished.isError).not.toBe(true);
    expect(finished.structuredContent).toMatchObject({ secrets_redacted: ['github-token'] });
    expect(repos.handoffs.latestForTask('TASK-1')?.whatChanged).toBe(
      'Rotated [REDACTED:github-token]',
    );
    expect(repos.reviews.latestForTask('TASK-1')?.testsRun).toEqual([
      'curl -H "Authorization: Bearer [REDACTED:github-token]" /health',
    ]);
    expect(storeDump(repos)).not.toContain(TOKEN);
  });

  it('redacts the reason a decision supersedes another', async () => {
    await start();
    const record = (
      content: string,
      extra: Partial<Pick<UpdateWorkInput, 'supersedes' | 'supersede_reason'>> = {},
    ) =>
      harness.client.callTool({
        name: 'update_work',
        arguments: { task_id: 'TASK-1', agent_id: AGENT, kind: 'decision', content, ...extra },
      });
    const first = await record('Use the old key');
    const updateId = z.object({ update_id: z.number() }).parse(first.structuredContent).update_id;
    await record('Use the new key', {
      supersedes: updateId,
      supersede_reason: `Rotated ${AWS}`,
    });
    expect(storeDump(repos)).not.toContain(AWS);
  });

  it('redacts a transfer_work reason', async () => {
    await start();
    const released = await harness.client.callTool({
      name: 'transfer_work',
      arguments: {
        task_id: 'TASK-1',
        agent_id: AGENT,
        action: 'release',
        expected_version: 1,
        reason: `Blocked: ${AWS} lacks permissions`,
      },
    });
    expect(released.isError).not.toBe(true);
    expect(released.structuredContent).toMatchObject({ secrets_redacted: ['aws-access-key'] });
    expect(storeDump(repos)).not.toContain(AWS);
  });

  it('adds no notice when nothing was redacted', async () => {
    const started = await harness.client.callTool({
      name: 'start_work',
      arguments: { task_id: 'TASK-2', title: 'Plain work', kind: 'codex', agent_id: AGENT },
    });
    expect(JSON.stringify(started.content)).not.toContain('redacted');
    expect(started.structuredContent).not.toHaveProperty('secrets_redacted');
  });

  it('stores text as written when the user turned redaction off', async () => {
    writeUserConfig(process.env, { redactSecrets: false });
    const started = await start();
    expect(JSON.stringify(started.content)).not.toContain('redacted');
    expect(storeDump(repos)).toContain(TOKEN);
  });
});
