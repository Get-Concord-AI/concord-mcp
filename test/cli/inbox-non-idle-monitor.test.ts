import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { drainInbox, registerPullEndpoint } from '../../src/cli/commands/inbox.js';
import { monitorCapabilityFor, nonIdleMonitorProviders } from '../../src/domain/delivery.js';
import { handleSendAgentMessage } from '../../src/tools/agent-messages.js';

function registerAgent(repos: Repositories, agentId: string, kind: string): void {
  repos.agents.upsert({
    agentId,
    kind,
    owner: null,
    model: null,
    pid: null,
    cwd: null,
    worktree: null,
    branch: null,
    summary: null,
    status: 'active',
  });
}

function send(repos: Repositories, content: string, key: string, to: string): string {
  return handleSendAgentMessage(repos, {
    operation: 'prompt',
    agentId: 'alpha',
    toAgentId: to,
    content,
    idempotencyKey: key,
  }).message.messageId;
}

function status(repos: Repositories, messageId: string): string | undefined {
  return repos.agentMessages.get(messageId)?.status;
}

describe('non-idle monitor deliveries', () => {
  let repos: Repositories;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'), undefined, nonIdleMonitorProviders());
    registerAgent(repos, 'alpha', 'claude-code');
  });

  it('requeues a monitor delivery stranded on a non-idle harness so hooks deliver it', () => {
    registerAgent(repos, 'devin:1', 'devin');
    registerPullEndpoint(repos, 'devin:1', 'devin');
    const messageId = send(repos, 'stranded by monitor', 'devin-k1', 'devin:1');
    drainInbox(repos, 'devin:1', 'devin', monitorCapabilityFor('devin'), {
      session: null,
      via: 'monitor',
    });
    expect(repos.agentMessages.get(messageId)?.deliveredVia).toBe('monitor');

    // Even with a live endpoint lease, Devin hooks renew expires_at before
    // sweepStale() runs, so the stranded monitor delivery must requeue now.
    expect(repos.agentMessages.sweepStale().map((message) => message.messageId)).toEqual([
      messageId,
    ]);
    expect(status(repos, messageId)).toBe('sent');
    expect(repos.agentMessages.listEvents(messageId).at(-1)).toMatchObject({
      event: 'requeued',
      detail: 'unreachable',
    });

    const delivered = drainInbox(repos, 'devin:1', 'devin', undefined, { via: 'hook' });
    expect(delivered.map((message) => message.messageId)).toEqual([messageId]);
    expect(repos.agentMessages.get(messageId)?.deliveredVia).toBe('hook');
    expect(repos.agentMessages.sweepStale()).toEqual([]);
  });

  it('keeps an antigravity --once monitor delivery delivered after finish() downgrades to busyPull', () => {
    registerAgent(repos, 'antigravity:1', 'antigravity');
    registerPullEndpoint(
      repos,
      'antigravity:1',
      'antigravity',
      Date.now(),
      monitorCapabilityFor('antigravity'),
    );
    const messageId = send(repos, 'woke antigravity', 'ag-k1', 'antigravity:1');
    drainInbox(repos, 'antigravity:1', 'antigravity', monitorCapabilityFor('antigravity'), {
      session: null,
      via: 'monitor',
    });
    // Mirrors watchInbox() finish() after --once exits: endpoint reverts to busyPull.
    registerPullEndpoint(repos, 'antigravity:1', 'antigravity');

    expect(repos.agentMessages.sweepStale()).toEqual([]);
    expect(status(repos, messageId)).toBe('delivered');
  });
});
