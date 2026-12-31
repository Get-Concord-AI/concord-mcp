import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { drainInbox, registerPullEndpoint } from '../../src/cli/commands/inbox.js';
import { listMessages, renderMessageLines } from '../../src/cli/commands/messages.js';
import { openContext } from '../../src/cli/context.js';
import { handleSendAgentMessage } from '../../src/tools/agent-messages.js';
import { ensureAgentRegistered } from '../../src/tools/register-agent.js';

describe('concord messages', () => {
  it('shows every message with its receipt, and never changes one', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'concord-messages-'));
    const { repos } = openContext(repo);
    ensureAgentRegistered(repos, { agentId: 'alpha', kind: 'claude-code' }, repo);
    registerPullEndpoint(repos, 'beta', 'claude-code');
    const sent = handleSendAgentMessage(repos, {
      operation: 'prompt',
      agentId: 'alpha',
      toAgentId: 'beta',
      content: 'please review',
      idempotencyKey: 'k1',
    }).message.messageId;
    drainInbox(repos, 'beta', 'claude-code');

    const lines = renderMessageLines(await listMessages(repo)).join('\n');
    expect(lines).toContain('alpha → beta');
    expect(lines).toContain('✓✓ delivered');
    expect(lines).toContain('please review');
    expect(await listMessages(repo, { agent: 'gamma' })).toEqual([]);
    expect(await listMessages(repo, { thread: sent })).toHaveLength(1);
    expect(repos.agentMessages.get(sent)?.status).toBe('delivered');
  });

  it('applies --limit to the newest messages of a branched thread', async () => {
    vi.useFakeTimers();
    try {
      const repo = mkdtempSync(join(tmpdir(), 'concord-messages-thread-'));
      const { repos } = openContext(repo);
      ensureAgentRegistered(repos, { agentId: 'alpha', kind: 'claude-code' }, repo);
      registerPullEndpoint(repos, 'beta', 'claude-code');
      const send = (at: string, input: Parameters<typeof handleSendAgentMessage>[1]): string => {
        vi.setSystemTime(new Date(at));
        return handleSendAgentMessage(repos, input).message.messageId;
      };
      const root = send('2026-12-19T00:00:00Z', {
        operation: 'prompt',
        agentId: 'alpha',
        toAgentId: 'beta',
        content: 'root',
        idempotencyKey: 'root',
      });
      const firstReply = send('2026-12-19T00:01:00Z', {
        operation: 'reply',
        agentId: 'beta',
        replyToMessageId: root,
        content: 'first reply',
        idempotencyKey: 'first-reply',
      });
      // A deeper reply that is older than the shallow reply sent after it:
      // depth order puts it last, chronological order does not.
      const deepReply = send('2026-12-19T00:02:00Z', {
        operation: 'reply',
        agentId: 'alpha',
        replyToMessageId: firstReply,
        content: 'deep reply',
        idempotencyKey: 'deep-reply',
      });
      const newestReply = send('2026-12-19T00:03:00Z', {
        operation: 'reply',
        agentId: 'beta',
        replyToMessageId: root,
        content: 'newest reply',
        idempotencyKey: 'newest-reply',
      });

      const limited = await listMessages(repo, { thread: root, limit: 2 });
      expect(limited.map((message) => message.messageId)).toEqual([deepReply, newestReply]);
      const newestOnly = await listMessages(repo, { thread: root, limit: 1 });
      expect(newestOnly.map((message) => message.messageId)).toEqual([newestReply]);
    } finally {
      vi.useRealTimers();
    }
  });
});
