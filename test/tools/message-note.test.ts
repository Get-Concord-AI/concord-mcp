import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerPullEndpoint } from '../../src/cli/commands/inbox.js';
import { monitorCapabilityFor } from '../../src/domain/delivery.js';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import type { AgentIdentity } from '../../src/domain/identity.js';
import { createServer } from '../../src/server.js';
import { MESSAGE_NOTE_LIMIT, MESSAGE_NOTE_MAX_CHARS } from '../../src/tools/message-note.js';

const ME: AgentIdentity = { agentId: 'goose:me', kind: 'goose', origin: 'session' };
const PEER = 'codex:peer';

interface Harness {
  client: Client;
  close: () => Promise<void>;
}

async function connect(repos: Repositories, identity?: AgentIdentity): Promise<Harness> {
  const server = createServer(repos, identity === undefined ? {} : { identity });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'message-note-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    close: async (): Promise<void> => {
      await client.close();
      await server.close();
    },
  };
}

let sequence = 0;
function send(repos: Repositories, content: string, recipient = ME.agentId): string {
  sequence += 1;
  for (const agentId of [PEER, recipient]) {
    if (repos.agents.get(agentId) === undefined) {
      repos.agents.upsert({ agentId, kind: agentId.split(':')[0] ?? 'test' });
    }
  }
  const messageId = `msg-${String(sequence).padStart(4, '0')}`;
  repos.agentMessages.create({
    messageId,
    taskId: null,
    senderAgentId: PEER,
    recipientAgentId: recipient,
    replyToMessageId: null,
    content,
    expectsReply: true,
    idempotencyKey: messageId,
  });
  return messageId;
}

function status(repos: Repositories, messageId: string): string | undefined {
  return repos.agentMessages.get(messageId)?.status;
}

describe('waiting messages on Concord tool results', () => {
  let repos: Repositories;
  let harness: Harness | undefined;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('hands a session with no hook its messages once, and records them read', async () => {
    const messageId = send(repos, 'Can you check the auth tests?');
    harness = await connect(repos, ME);

    const started = await harness.client.callTool({
      name: 'start_work',
      arguments: { task_id: 'T1', title: 'Work', kind: 'goose' },
    });
    const text = JSON.stringify(started.content);
    expect(text).toContain(`[concord from ${PEER} id=${messageId}]`);
    expect(text).toContain('Can you check the auth tests?');
    expect(started.structuredContent).toMatchObject({
      task_id: 'T1',
      new_messages: {
        shown: [{ message_id: messageId, sender_agent_id: PEER, expects_reply: true }],
        waiting: 0,
      },
    });
    expect(status(repos, messageId)).toBe('read');

    const again = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
    expect(JSON.stringify(again)).not.toContain('new_messages');
  });

  it('leaves messages to installed hooks that deliver them mid-turn', async () => {
    const me: AgentIdentity = { agentId: 'claude-code:me', kind: 'claude-code', origin: 'session' };
    registerPullEndpoint(repos, me.agentId, 'claude-code');
    const messageId = send(repos, 'hello', me.agentId);
    harness = await connect(repos, me);

    const result = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
    expect(JSON.stringify(result)).not.toContain('new_messages');
    expect(status(repos, messageId)).toBe('sent');
  });

  it('leaves a mid-turn harness to its hooks even with no endpoint registered', async () => {
    // A Claude Code subagent's MCP calls act as its parent: taking the
    // parent's messages here would hand them to the subagent (#216).
    const me: AgentIdentity = { agentId: 'claude-code:me', kind: 'claude-code', origin: 'session' };
    const messageId = send(repos, 'for the parent', me.agentId);
    harness = await connect(repos, me);

    const result = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
    expect(JSON.stringify(result)).not.toContain('new_messages');
    expect(status(repos, messageId)).toBe('sent');
  });

  it('carries waiting messages on a thrown tool error', async () => {
    const messageId = send(repos, 'still here');
    harness = await connect(repos, ME);

    const result = await harness.client.callTool({
      name: 'finish_work',
      arguments: { task_id: 'NOPE', expected_version: 1, what_changed: 'x' },
    });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain('NOPE');
    expect(text).toContain(`id=${messageId}`);
    expect(status(repos, messageId)).toBe('read');
  });

  it('delivers to a harness whose hooks only run between turns', async () => {
    registerPullEndpoint(repos, ME.agentId, 'goose');
    const messageId = send(repos, 'hello');
    harness = await connect(repos, ME);

    const result = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
    expect(JSON.stringify(result.content)).toContain(`id=${messageId}`);
    expect(status(repos, messageId)).toBe('read');
  });

  it('leaves messages to a live receiver', async () => {
    const me: AgentIdentity = { agentId: 'cursor:me', kind: 'cursor', origin: 'session' };
    registerPullEndpoint(repos, me.agentId, 'cursor', Date.now(), monitorCapabilityFor('cursor'));
    const endpoint = repos.agentEndpoints.getByAgent(me.agentId);
    if (endpoint === undefined) throw new Error('endpoint not registered');
    repos.agentEndpoints.heartbeatReceiver(
      endpoint.endpointId,
      new Date(Date.now() + 60_000).toISOString(),
    );
    const messageId = send(repos, 'hello', me.agentId);
    harness = await connect(repos, me);

    const result = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
    expect(JSON.stringify(result)).not.toContain('new_messages');
    expect(status(repos, messageId)).toBe('sent');

    // Once the receiver lapses, nothing else delivers to Cursor mid-turn.
    repos.agentEndpoints.clearReceiver(endpoint.endpointId);
    const lapsed = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
    expect(JSON.stringify(lapsed.content)).toContain(`id=${messageId}`);
  });

  it('tells a caller that only names an agent_id how many wait, never what they say', async () => {
    const messageId = send(repos, 'secret plan');
    harness = await connect(repos);

    const started = await harness.client.callTool({
      name: 'start_work',
      arguments: { task_id: 'T1', title: 'Work', kind: 'goose', agent_id: ME.agentId },
    });
    const text = JSON.stringify(started.content);
    expect(text).toContain(`1 Concord message(s) waiting for ${ME.agentId}`);
    expect(text).toContain(`inspect_work agent_id=\\"${ME.agentId}\\"`);
    expect(JSON.stringify(started)).not.toContain('secret plan');
    expect(started.structuredContent).toMatchObject({ new_messages: { shown: [], waiting: 1 } });
    expect(status(repos, messageId)).toBe('sent');
  });

  it('adds no count to an unverified inbox read, which already lists the messages', async () => {
    send(repos, 'hello');
    harness = await connect(repos);

    const inbox = await harness.client.callTool({
      name: 'inspect_work',
      arguments: { agent_id: ME.agentId },
    });
    expect(JSON.stringify(inbox)).not.toContain('new_messages');
  });

  it('caps how many messages ride on one result and counts the rest', async () => {
    const ids = Array.from({ length: MESSAGE_NOTE_LIMIT + 2 }, (_, index) =>
      send(repos, `message ${String(index)}`),
    );
    harness = await connect(repos, ME);

    const first = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
    expect(first.structuredContent).toMatchObject({ new_messages: { waiting: 2 } });
    expect(JSON.stringify(first.content)).toContain('2 more waiting');
    expect(ids.map((id) => status(repos, id))).toEqual([
      ...Array<string>(MESSAGE_NOTE_LIMIT).fill('read'),
      'sent',
      'sent',
    ]);

    const second = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
    expect(second.structuredContent).toMatchObject({ new_messages: { waiting: 0 } });
    expect(ids.every((id) => status(repos, id) === 'read')).toBe(true);
  });

  it('always shows the oldest message, then stops at the character budget', async () => {
    const big = 'x'.repeat(MESSAGE_NOTE_MAX_CHARS + 10);
    const first = send(repos, big);
    const second = send(repos, 'small');
    harness = await connect(repos, ME);

    const result = await harness.client.callTool({ name: 'inspect_work', arguments: {} });
    expect(result.structuredContent).toMatchObject({
      new_messages: { shown: [{ message_id: first }], waiting: 1 },
    });
    expect(status(repos, second)).toBe('sent');
  });
});
