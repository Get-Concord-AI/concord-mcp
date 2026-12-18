import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleUpdateWork } from '../../src/tools/workflow.js';

const dispatcher = { deliver: () => Promise.reject(new Error('should not deliver')) };

describe('update_work record refuses message-only fields', () => {
  let repos: Repositories;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
    repos.agents.upsert({
      agentId: 'codex:bob',
      kind: 'codex',
      owner: null,
      model: null,
      pid: null,
      cwd: null,
      worktree: null,
      branch: null,
      summary: null,
      status: 'active',
    });
    handleClaimWork(repos, { task_id: 'T-1', title: 'Restyle home page', agent: 'codex:bob' });
  });

  it('refuses to_agent_id when operation is left out', () => {
    expect(() =>
      handleUpdateWork(
        repos,
        {
          agent_id: 'codex:bob',
          task_id: 'T-1',
          kind: 'question',
          content: 'Can I take globals.css instead?',
          to_agent_id: 'claude:alice',
        },
        dispatcher,
      ),
    ).toThrow(/to_agent_id applies only to prompt and reply/u);
    expect(repos.taskUpdates.listByTask('T-1')).toHaveLength(0);
  });

  it('refuses reply_to_message_id and delivery_mode on a record', () => {
    const record = {
      operation: 'record',
      agent_id: 'codex:bob',
      task_id: 'T-1',
      kind: 'answer',
      content: 'Yes',
    } as const;
    expect(() =>
      handleUpdateWork(repos, { ...record, reply_to_message_id: 'm-1' }, dispatcher),
    ).toThrow(/reply_to_message_id applies only to prompt and reply/u);
    expect(() =>
      handleUpdateWork(repos, { ...record, delivery_mode: 'steer' }, dispatcher),
    ).toThrow(/delivery_mode applies only to prompt and reply/u);
  });

  it('still records a plain update', async () => {
    await handleUpdateWork(
      repos,
      { agent_id: 'codex:bob', task_id: 'T-1', kind: 'progress', content: 'Started' },
      dispatcher,
    );
    expect(repos.taskUpdates.listByTask('T-1')).toHaveLength(1);
  });
});
