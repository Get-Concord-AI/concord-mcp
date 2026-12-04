import { describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleAssignTask, handleReleaseTask } from '../../src/tools/task-lifecycle.js';
import { handleStartWork } from '../../src/tools/workflow.js';

describe('start_work with an expired assignment on unowned work', () => {
  it('gives the assignee ownership', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    handleRegisterAgent(repos, { agent_id: 'codex:owner', kind: 'codex', owner: 'alex' });
    handleRegisterAgent(repos, { agent_id: 'codex:target', kind: 'codex', owner: 'sam' });
    handleClaimWork(repos, {
      task_id: 'TASK-1',
      title: 'Lifecycle',
      owner: 'alex',
      agent_id: 'codex:owner',
    });
    // Make the task unowned
    handleReleaseTask(repos, { task_id: 'TASK-1', agent_id: 'codex:owner', expected_version: 1 });
    // Assign it with a lease that expired long ago
    handleAssignTask(
      repos,
      {
        task_id: 'TASK-1',
        to_agent_id: 'codex:target',
        agent_id: 'codex:owner',
        expected_version: 2,
        lease_seconds: 60,
      },
      1_000,
    );

    handleStartWork(repos, {
      task_id: 'TASK-1',
      title: 'Lifecycle',
      owner: 'sam',
      agent_id: 'codex:target',
      kind: 'codex',
    });

    expect(repos.tasks.get('TASK-1')).toMatchObject({ status: 'active', agentId: 'codex:target' });
  });
});
