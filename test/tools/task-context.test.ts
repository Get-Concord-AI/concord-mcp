import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories, type TaskStatus } from '../../src/db/index.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleGetTaskContext } from '../../src/tools/get-task-context.js';
import { handleHandoff } from '../../src/tools/handoff.js';
import { handleInspectWork } from '../../src/tools/inspect-work.js';
import { handleUpdateTask } from '../../src/tools/update-task.js';

describe('task-scoped memory', () => {
  let repos: Repositories;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
    handleClaimWork(repos, {
      task_id: 'TASK-12',
      title: 'Retry payments',
      agent: 'claude-code',
      modules: ['billing'],
      expected_files: ['src/billing/retry.ts'],
    });
  });

  it('appends ordered typed updates and defaults to the claiming agent', () => {
    handleUpdateTask(repos, {
      task_id: 'TASK-12',
      kind: 'intent',
      content: 'Do not block checkout',
    });
    handleUpdateTask(repos, {
      task_id: 'TASK-12',
      kind: 'decision',
      content: 'Use a queued retry',
      agent: 'codex',
    });

    const context = handleGetTaskContext(repos, { task_id: 'TASK-12' });
    expect(context.updates.map((update) => update.kind)).toEqual(['intent', 'decision']);
    expect(context.updates.map((update) => update.agent)).toEqual(['claude-code', 'codex']);
    expect(repos.events.listByTask('TASK-12').map((event) => event.tool)).toEqual([
      'claim_work',
      'update_task',
      'update_task',
    ]);
  });

  it('returns live overlaps and the latest handoff and review evidence', () => {
    handleClaimWork(repos, {
      task_id: 'TASK-14',
      title: 'Invoice totals',
      modules: ['billing'],
    });
    expect(handleGetTaskContext(repos, { task_id: 'TASK-12' }).overlaps[0]?.taskId).toBe('TASK-14');

    handleHandoff(repos, {
      task_id: 'TASK-12',
      status: 'done',
      what_changed: 'Queued retries',
      tests_run: ['pnpm test'],
      ready_for_review: true,
    });
    const context = handleGetTaskContext(repos, { task_id: 'TASK-12' });
    expect(context.latestHandoff?.whatChanged).toBe('Queued retries');
    expect(context.latestReview?.planSummary).toBe('Queued retries');
    expect(context.task.status).toBe('review_ready');
    expect(context.overlaps).toEqual([]);
  });

  it('requires an existing claimed task', () => {
    expect(() =>
      handleUpdateTask(repos, {
        task_id: 'MISSING',
        kind: 'progress',
        content: 'Started',
      }),
    ).toThrow(/start_work/);
    expect(() => handleGetTaskContext(repos, { task_id: 'MISSING' })).toThrow(/start_work/);
  });

  function setStatus(taskId: string, status: TaskStatus): void {
    const task = repos.tasks.get(taskId);
    expect(task).toBeDefined();
    if (task === undefined) return;
    const updated = repos.tasks.transition({
      taskId,
      expectedVersion: task.version,
      status,
      agentId: task.agentId,
      assignedAgentId: task.assignedAgentId,
      leaseExpiresAt: task.leaseExpiresAt,
    });
    expect(updated?.status).toBe(status);
  }

  it.each(['assigned', 'blocked', 'handoff_offered'] as const)(
    'reports overlaps with a %s task in both directions',
    (status) => {
      handleClaimWork(repos, {
        task_id: 'TASK-14',
        title: 'Invoice totals',
        expected_files: ['src/billing/retry.ts'],
      });
      setStatus('TASK-14', status);

      const fromActive = handleGetTaskContext(repos, { task_id: 'TASK-12' });
      expect(fromActive.overlaps.map((overlap) => overlap.taskId)).toEqual(['TASK-14']);
      expect(fromActive.overlaps[0]?.kinds).toContain('same_file');

      const fromOther = handleInspectWork(repos, { task_id: 'TASK-14' });
      expect(fromOther.scope).toBe('task');
      if (fromOther.scope !== 'task') return;
      expect(fromOther.context.overlaps.map((overlap) => overlap.taskId)).toEqual(['TASK-12']);
      expect(fromOther.context.overlaps[0]?.kinds).toContain('same_file');
    },
  );

  it('reports overlaps between two non-active claimed tasks', () => {
    handleClaimWork(repos, {
      task_id: 'TASK-14',
      title: 'Invoice totals',
      expected_files: ['src/billing/retry.ts'],
    });
    setStatus('TASK-12', 'assigned');
    setStatus('TASK-14', 'handoff_offered');

    expect(
      handleGetTaskContext(repos, { task_id: 'TASK-12' }).overlaps.map((o) => o.taskId),
    ).toEqual(['TASK-14']);
    expect(
      handleGetTaskContext(repos, { task_id: 'TASK-14' }).overlaps.map((o) => o.taskId),
    ).toEqual(['TASK-12']);
  });

  it.each(['proposed', 'review_ready', 'handed_off', 'complete', 'closed'] as const)(
    'ignores %s tasks when computing overlaps in either direction',
    (status) => {
      handleClaimWork(repos, {
        task_id: 'TASK-14',
        title: 'Invoice totals',
        expected_files: ['src/billing/retry.ts'],
      });
      setStatus('TASK-14', status);

      expect(handleGetTaskContext(repos, { task_id: 'TASK-12' }).overlaps).toEqual([]);
      expect(handleGetTaskContext(repos, { task_id: 'TASK-14' }).overlaps).toEqual([]);
    },
  );
});
