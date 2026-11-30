import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleAssignTask, handleReleaseTask } from '../../src/tools/task-lifecycle.js';
import { handleStartWork } from '../../src/tools/workflow.js';

describe('start_work on an assignment whose lease ran out', () => {
  let repos: Repositories;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
    handleStartWork(repos, {
      task_id: 'TASK-1',
      title: 'Lease',
      kind: 'codex',
      agent_id: 'codex:owner',
    });
    handleRegisterAgent(repos, { agent_id: 'codex:target', kind: 'codex' });
  });

  function assignWithExpiredLease(expectedVersion: number): void {
    handleAssignTask(
      repos,
      {
        task_id: 'TASK-1',
        to_agent_id: 'codex:target',
        agent_id: 'codex:owner',
        expected_version: expectedVersion,
        lease_seconds: 60,
      },
      Date.now() - 61_000,
    );
  }

  it('takes the work when nobody owned it', () => {
    handleReleaseTask(repos, {
      task_id: 'TASK-1',
      agent_id: 'codex:owner',
      expected_version: 1,
    });
    assignWithExpiredLease(2);

    const resumed = handleStartWork(repos, {
      task_id: 'TASK-1',
      title: 'Lease',
      kind: 'codex',
      agent_id: 'codex:target',
    });

    expect(resumed.resumedBy).toBe('assignment');
    expect(repos.tasks.get('TASK-1')).toMatchObject({
      status: 'active',
      agentId: 'codex:target',
      assignedAgentId: null,
    });
    expect(repos.ownershipEvents.listByTask('TASK-1').map((event) => event.transition)).toEqual([
      'release',
      'assign',
      'expire_assignment',
      'assign',
      'accept',
    ]);
  });

  it('leaves owned work with its owner and rolls the expiry back', () => {
    assignWithExpiredLease(1);

    expect(() =>
      handleStartWork(repos, {
        task_id: 'TASK-1',
        title: 'Lease',
        kind: 'codex',
        agent_id: 'codex:target',
      }),
    ).toThrow('Task TASK-1 is owned by codex:owner');
    expect(repos.tasks.get('TASK-1')).toMatchObject({
      status: 'assigned',
      agentId: 'codex:owner',
      assignedAgentId: 'codex:target',
    });
    expect(repos.ownershipEvents.listByTask('TASK-1').map((event) => event.transition)).toEqual([
      'assign',
    ]);
  });
});
