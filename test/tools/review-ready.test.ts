import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleOfferHandoff } from '../../src/tools/handoff-lifecycle.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleReviewReady } from '../../src/tools/review-ready.js';
import {
  handleAssignTask,
  handleCloseTask,
  handleReleaseTask,
} from '../../src/tools/task-lifecycle.js';

describe('handleReviewReady', () => {
  let repos: Repositories;
  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  it('records a review packet and marks the task review-ready', () => {
    handleClaimWork(repos, { task_id: 'TASK-12', title: 'Retry', modules: ['billing'] });
    const result = handleReviewReady(repos, {
      task_id: 'TASK-12',
      plan_summary: 'Queue retries instead of blocking checkout',
      tests_run: ['pnpm test billing', 'pnpm test stripe'],
      diff_size: '+120 / -30',
      guardrails_checked: ['stripe payment test'],
      open_questions: ['notify owner immediately or after final retry?'],
      provenance: [
        { field: 'tests', source: 'command output' },
        { field: 'plan', source: 'agent reported' },
      ],
    });

    expect(result.review.testsRun).toHaveLength(2);
    expect(result.review.provenance).toEqual([
      { field: 'tests', source: 'command output' },
      { field: 'plan', source: 'agent reported' },
    ]);
    expect(repos.tasks.get('TASK-12')?.status).toBe('review_ready');
    expect(repos.reviews.latestForTask('TASK-12')?.diffSize).toBe('+120 / -30');
    expect(repos.events.listByTask('TASK-12').map((e) => e.tool)).toEqual([
      'claim_work',
      'review_ready',
    ]);
  });

  it('rejects review evidence for an unclaimed task', () => {
    expect(() =>
      handleReviewReady(repos, { task_id: 'TASK-77', plan_summary: 'Small fix' }),
    ).toThrow(/not claimed/u);
  });

  it('defaults array and diff fields when omitted', () => {
    handleClaimWork(repos, { task_id: 'TASK-1', title: 'Defaults' });
    const result = handleReviewReady(repos, { task_id: 'TASK-1', plan_summary: 'x' });
    expect(result.review.testsRun).toEqual([]);
    expect(result.review.provenance).toEqual([]);
    expect(result.review.diffSize).toBeNull();
  });

  it.each(['closed', 'complete'] as const)(
    'rejects review evidence on a %s task and points to reopen',
    (terminalStatus) => {
      handleRegisterAgent(repos, { agent_id: 'codex:owner', kind: 'codex' });
      handleClaimWork(repos, {
        task_id: `TASK-${terminalStatus}`,
        title: 'Terminal',
        agent_id: 'codex:owner',
      });
      const closed = handleCloseTask(repos, {
        task_id: `TASK-${terminalStatus}`,
        agent_id: 'codex:owner',
        expected_version: 1,
        reason: 'done',
        outcome: terminalStatus,
      });

      expect(() =>
        handleReviewReady(repos, {
          task_id: `TASK-${terminalStatus}`,
          plan_summary: 'should fail',
          expected_version: closed.task.version,
        }),
      ).toThrow(/transfer_work \(action: 'reopen'\)/u);
      expect(repos.tasks.get(`TASK-${terminalStatus}`)?.status).toBe(terminalStatus);
      expect(repos.reviews.latestForTask(`TASK-${terminalStatus}`)).toBeUndefined();
    },
  );

  it.each([true, false])(
    'expires a pending handoff and clears assignment when marking handoff_offered review_ready (with expected_version=%s)',
    (withExpectedVersion) => {
      handleRegisterAgent(repos, { agent_id: 'codex:owner', kind: 'codex' });
      handleRegisterAgent(repos, { agent_id: 'codex:target', kind: 'codex' });
      handleClaimWork(repos, {
        task_id: 'TASK-OFFERED-RR',
        title: 'Offered review ready',
        agent_id: 'codex:owner',
      });
      const offered = handleOfferHandoff(repos, {
        task_id: 'TASK-OFFERED-RR',
        agent_id: 'codex:owner',
        to_agent_id: 'codex:target',
        expected_version: 1,
        what_changed: 'in flight',
        expires_seconds: 300,
      });

      handleReviewReady(repos, {
        task_id: 'TASK-OFFERED-RR',
        plan_summary: 'ready directly',
        ...(withExpectedVersion ? { expected_version: offered.task.version } : {}),
      });

      const task = repos.tasks.get('TASK-OFFERED-RR');
      expect(task).toMatchObject({
        status: 'review_ready',
        assignedAgentId: null,
        leaseExpiresAt: null,
        version: offered.task.version + 1,
      });
      expect(repos.handoffs.pendingForTask('TASK-OFFERED-RR')).toBeUndefined();
      expect(repos.handoffs.get(offered.handoff.id)).toMatchObject({
        deliveryStatus: 'expired',
        resolutionReason: 'superseded by review_ready',
      });
      expect(repos.ownershipEvents.listByTask('TASK-OFFERED-RR').at(-1)).toMatchObject({
        transition: 'review_ready',
        actorAgentId: 'codex:owner',
        fromStatus: 'handoff_offered',
        toStatus: 'review_ready',
        fromVersion: offered.task.version,
        toVersion: offered.task.version + 1,
      });
    },
  );

  it('clears assignment, bumps version, and records ownership event on unowned assigned review_ready without expected_version', () => {
    handleRegisterAgent(repos, { agent_id: 'codex:owner', kind: 'codex' });
    handleRegisterAgent(repos, { agent_id: 'codex:target', kind: 'codex' });
    handleClaimWork(repos, {
      task_id: 'TASK-UNOWNED-ASSIGNED',
      title: 'Unowned assigned',
      agent_id: 'codex:owner',
    });
    const released = handleReleaseTask(repos, {
      task_id: 'TASK-UNOWNED-ASSIGNED',
      agent_id: 'codex:owner',
      expected_version: 1,
      reason: 'hand off to queue',
    });
    const assigned = handleAssignTask(repos, {
      task_id: 'TASK-UNOWNED-ASSIGNED',
      agent_id: 'codex:owner',
      to_agent_id: 'codex:target',
      expected_version: released.task.version,
      lease_seconds: 300,
    });
    expect(assigned.task).toMatchObject({
      status: 'assigned',
      agentId: null,
      assignedAgentId: 'codex:target',
    });

    handleReviewReady(repos, {
      task_id: 'TASK-UNOWNED-ASSIGNED',
      plan_summary: 'ready from queue',
      agent_id: 'codex:owner',
    });

    expect(repos.tasks.get('TASK-UNOWNED-ASSIGNED')).toMatchObject({
      status: 'review_ready',
      agentId: null,
      assignedAgentId: null,
      leaseExpiresAt: null,
      version: assigned.task.version + 1,
    });
    expect(repos.ownershipEvents.listByTask('TASK-UNOWNED-ASSIGNED').at(-1)).toMatchObject({
      transition: 'review_ready',
      actorAgentId: 'codex:owner',
      fromAgentId: null,
      toAgentId: null,
      fromStatus: 'assigned',
      toStatus: 'review_ready',
      fromVersion: assigned.task.version,
      toVersion: assigned.task.version + 1,
      reason: null,
    });
  });
});
