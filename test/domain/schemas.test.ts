import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { startWorkInputShape, transferWorkInputShape } from '../../src/domain/schemas.js';
import { createServer } from '../../src/server.js';

const startWorkInputSchema = z.object(startWorkInputShape);
const transferWorkInputSchema = z.object(transferWorkInputShape);

describe('start_work input schema', () => {
  it('rejects serialized tool parameters embedded in claim metadata', () => {
    const result = startWorkInputSchema.safeParse({
      task_id: 'DEV-810',
      title: 'Fix edge regeneration',
      kind: 'claude-code',
      summary:
        'Implement the fix.</summary>\n<parameter name="notes">Keep parity.</notes>\n' +
        '<parameter name="expected_files">["src/edge.ts"]',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some(
          (issue) =>
            issue.path.join('.') === 'summary' && issue.message.includes('pass expected_files'),
        ),
      ).toBe(true);
    }
  });

  it('preserves expected_files when metadata is sent in separate fields', () => {
    const result = startWorkInputSchema.parse({
      task_id: 'DEV-810',
      title: 'Fix edge regeneration',
      kind: 'claude-code',
      summary: 'Implement the fix.',
      notes: 'Keep parity.',
      expected_files: ['src/edge.ts', 'test/edge.test.ts'],
    });

    expect(result).toMatchObject({
      summary: 'Implement the fix.',
      notes: 'Keep parity.',
      expected_files: ['src/edge.ts', 'test/edge.test.ts'],
    });
  });

  it('rejects the malformed call atomically at the MCP boundary', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    const server = createServer(repos, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'schema-test', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      const result = await client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'DEV-810',
          title: 'Fix edge regeneration',
          kind: 'claude-code',
          agent_id: 'claude-code:dev-810',
          summary:
            'Implement the fix.</summary>\n' + '<parameter name="expected_files">["src/edge.ts"]',
        },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('pass expected_files');
      expect(repos.agents.get('claude-code:dev-810')).toBeUndefined();
      expect(repos.tasks.get('DEV-810')).toBeUndefined();

      const retry = await client.callTool({
        name: 'start_work',
        arguments: {
          task_id: 'DEV-810',
          title: 'Fix edge regeneration',
          kind: 'claude-code',
          agent_id: 'claude-code:dev-810',
          summary: 'Implement the fix.',
          expected_files: ['src/edge.ts'],
        },
      });

      expect(retry.isError).not.toBe(true);
      expect(repos.tasks.get('DEV-810')?.expectedFiles).toEqual(['src/edge.ts']);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('transfer_work input schema', () => {
  const ONE_YEAR_SECONDS = 31_536_000;
  const transfer = {
    task_id: 'T-1',
    action: 'assign',
    to_agent_id: 'codex:b',
    expected_version: 1,
  };

  it.each(['lease_seconds', 'expires_seconds'])('accepts %s up to one year', (field) => {
    expect(
      transferWorkInputSchema.safeParse({ ...transfer, [field]: ONE_YEAR_SECONDS }).success,
    ).toBe(true);
  });

  it.each(
    ['lease_seconds', 'expires_seconds'].flatMap((field) =>
      [ONE_YEAR_SECONDS + 1, 9_000_000_000_000].map((seconds) => ({ field, seconds })),
    ),
  )('rejects $field of $seconds, naming the field', ({ field, seconds }) => {
    const result = transferWorkInputSchema.safeParse({ ...transfer, [field]: seconds });

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual([field]);
  });

  it('rejects a lease too long to date before touching the task', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    const server = createServer(repos, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'schema-test', version: '0.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      for (const [taskId, agentId] of [
        ['T-1', 'claude-code:a'],
        ['T-2', 'codex:b'],
      ] as const) {
        await client.callTool({
          name: 'start_work',
          arguments: { task_id: taskId, title: taskId, kind: 'claude-code', agent_id: agentId },
        });
      }

      const result = await client.callTool({
        name: 'transfer_work',
        arguments: {
          task_id: 'T-1',
          action: 'assign',
          agent_id: 'claude-code:a',
          to_agent_id: 'codex:b',
          expected_version: 1,
          lease_seconds: 9_000_000_000_000,
        },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('lease_seconds');
      expect(JSON.stringify(result)).not.toContain('Invalid time value');
      expect(repos.tasks.get('T-1')).toMatchObject({ status: 'active', version: 1 });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
