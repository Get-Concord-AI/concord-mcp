import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleOfferHandoff } from '../../src/tools/handoff-lifecycle.js';
import { handleHandoff } from '../../src/tools/handoff.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleCloseTask } from '../../src/tools/task-lifecycle.js';

describe('handleHandoff', () => {
  let repos: Repositories;
  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
  });

  it('records evidence without transferring ownership or changing task status', () => {
    handleClaimWork(repos, { task_id: 'TASK-12', title: 'Retry', modules: ['billing'] });
    const oldTimestamp = '2026-01-01T00:00:00.000Z';
    repos.db
      .prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?')
      .run(oldTimestamp, 'TASK-12');
    const result = handleHandoff(repos, {
      task_id: 'TASK-12',
      status: 'done',
      what_changed: 'Queued retries instead of synchronous',
      changed_files: ['src/billing/retry.ts'],
      tests_run: ['pnpm test billing'],
      needs_review_from: ['payments-team'],
    });

    expect(result.handoff.whatChanged).toBe('Queued retries instead of synchronous');
    expect(repos.tasks.get('TASK-12')).toMatchObject({ status: 'active', version: 1 });
    expect(repos.tasks.get('TASK-12')?.updatedAt).not.toBe(oldTimestamp);
    expect(repos.handoffs.latestForTask('TASK-12')?.status).toBe('done');
    expect(repos.events.listByTask('TASK-12').map((e) => e.tool)).toEqual([
      'claim_work',
      'handoff',
    ]);
  });

  it('rejects evidence for an unclaimed task', () => {
    expect(() =>
      handleHandoff(repos, {
        task_id: 'TASK-99',
        status: 'blocked',
        what_changed: 'Started but blocked on API keys',
      }),
    ).toThrow(/not claimed/u);
  });

  it('records needs-review recipients', () => {
    handleClaimWork(repos, { task_id: 'TASK-1', title: 'Review recipients' });
    const result = handleHandoff(repos, {
      task_id: 'TASK-1',
      status: 'done',
      what_changed: 'x',
      needs_review_from: ['alex', 'sam'],
    });
    expect(result.handoff.needsReviewFrom).toEqual(['alex', 'sam']);
  });

  it('persists a provenance-backed reported outcome', () => {
    handleClaimWork(repos, { task_id: 'TASK-OUTCOME', title: 'Outcome evidence' });
    const result = handleHandoff(repos, {
      task_id: 'TASK-OUTCOME',
      status: 'done',
      what_changed: 'Implemented and verified the change',
      reported_outcome: {
        source: 'ci',
        acceptance: 'accepted',
        integration: 'passed',
        human_intervention_ms: 1200,
        rework_ms: 300,
      },
      provenance: [{ field: 'reported_outcome', source: 'CI run 481' }],
    });

    expect(result.handoff.reportedOutcome).toEqual({
      source: 'ci',
      acceptance: 'accepted',
      integration: 'passed',
      human_intervention_ms: 1200,
      rework_ms: 300,
    });
    expect(repos.handoffs.latestForTask('TASK-OUTCOME')?.reportedOutcome).toEqual(
      result.handoff.reportedOutcome,
    );
  });

  it('rejects an outcome without provenance', () => {
    handleClaimWork(repos, { task_id: 'TASK-NO-SOURCE', title: 'No source' });
    expect(() =>
      handleHandoff(repos, {
        task_id: 'TASK-NO-SOURCE',
        status: 'done',
        what_changed: 'x',
        reported_outcome: {
          source: 'agent',
          acceptance: 'accepted',
          integration: 'not_checked',
        },
      }),
    ).toThrow(/provenance is required/u);
  });

  it('rejects an outcome with provenance for another field', () => {
    handleClaimWork(repos, { task_id: 'TASK-WRONG-SOURCE', title: 'Wrong source' });
    expect(() =>
      handleHandoff(repos, {
        task_id: 'TASK-WRONG-SOURCE',
        status: 'done',
        what_changed: 'x',
        reported_outcome: {
          source: 'agent',
          acceptance: 'accepted',
          integration: 'not_checked',
        },
        provenance: [{ field: 'tests_run', source: 'pnpm test' }],
      }),
    ).toThrow(/got fields \[tests_run\]/u);
  });

  it.each(['source', 'acceptance', 'integration', 'human_intervention_ms', 'rework_ms'])(
    'accepts reported_outcome.%s provenance on its own',
    (key) => {
      const taskId = `TASK-SUB-${key}`;
      handleClaimWork(repos, { task_id: taskId, title: 'Per-value source' });
      const result = handleHandoff(repos, {
        task_id: taskId,
        status: 'done',
        what_changed: 'x',
        reported_outcome: { source: 'review', acceptance: 'accepted', integration: 'passed' },
        provenance: [{ field: `reported_outcome.${key}`, source: 'PR approved' }],
      });
      expect(result.handoff.reportedOutcome?.acceptance).toBe('accepted');
    },
  );

  it.each(['acceptance', 'reported_outcome.typo', 'reported_outcome.'])(
    'rejects %s as reported_outcome provenance',
    (field) => {
      const taskId = `TASK-BAD-${field}`;
      handleClaimWork(repos, { task_id: taskId, title: 'Bad source' });
      expect(() =>
        handleHandoff(repos, {
          task_id: taskId,
          status: 'done',
          what_changed: 'x',
          reported_outcome: { source: 'review', acceptance: 'accepted', integration: 'passed' },
          provenance: [{ field, source: 'PR approved' }],
        }),
      ).toThrow(new RegExp(`got fields \\[${field.replace('.', '\\.')}\\]`, 'u'));
    },
  );

  it('produces a review packet when ready_for_review is set (folded review_ready)', () => {
    handleClaimWork(repos, { task_id: 'TASK-12', title: 'Retry', modules: ['billing'] });
    const result = handleHandoff(repos, {
      task_id: 'TASK-12',
      status: 'done',
      what_changed: 'Queued retries',
      ready_for_review: true,
      tests_run: ['pnpm test'],
      open_questions: ['Sync or queued?'],
      diff_size: '+40 / -5',
    });

    expect(result.reviewReady).toBe(true);
    // Task is review-ready, and a review record was written from the handoff.
    expect(repos.tasks.get('TASK-12')?.status).toBe('review_ready');
    const review = repos.reviews.latestForTask('TASK-12');
    expect(review?.planSummary).toBe('Queued retries');
    expect(review?.openQuestions).toEqual(['Sync or queued?']);
    expect(review?.diffSize).toBe('+40 / -5');
    // Both handoff and review_ready adoption are recorded.
    expect(repos.events.listByTask('TASK-12').map((e) => e.tool)).toEqual([
      'claim_work',
      'handoff',
      'review_ready',
    ]);
  });

  it('does not produce a review packet on a plain handoff', () => {
    handleClaimWork(repos, { task_id: 'TASK-12', title: 'Retry' });
    const result = handleHandoff(repos, { task_id: 'TASK-12', status: 'done', what_changed: 'x' });
    expect(result.reviewReady).toBe(false);
    expect(repos.tasks.get('TASK-12')?.status).toBe('active');
    expect(repos.reviews.latestForTask('TASK-12')).toBeUndefined();
  });

  it('prevents an unrelated agent from recording owner evidence', () => {
    handleRegisterAgent(repos, { agent_id: 'codex:owner', kind: 'codex' });
    handleRegisterAgent(repos, { agent_id: 'codex:other', kind: 'codex' });
    handleClaimWork(repos, {
      task_id: 'TASK-OWNED',
      title: 'Owned',
      agent_id: 'codex:owner',
    });
    expect(() =>
      handleHandoff(repos, {
        task_id: 'TASK-OWNED',
        status: 'done',
        what_changed: 'not mine',
        agent_id: 'codex:other',
      }),
    ).toThrow(/current owner/u);
  });

  it('requires the current version for an owned review-ready transition', () => {
    handleRegisterAgent(repos, { agent_id: 'codex:owner', kind: 'codex' });
    handleClaimWork(repos, {
      task_id: 'TASK-REVIEW',
      title: 'Review',
      agent_id: 'codex:owner',
    });
    expect(() =>
      handleHandoff(repos, {
        task_id: 'TASK-REVIEW',
        status: 'done',
        what_changed: 'ready',
        agent_id: 'codex:owner',
        ready_for_review: true,
      }),
    ).toThrow(/expected_version is required/u);
    expect(repos.handoffs.latestForTask('TASK-REVIEW')).toBeUndefined();

    const result = handleHandoff(repos, {
      task_id: 'TASK-REVIEW',
      status: 'done',
      what_changed: 'ready',
      agent_id: 'codex:owner',
      expected_version: 1,
      ready_for_review: true,
    });
    expect(result.reviewReady).toBe(true);
    expect(repos.tasks.get('TASK-REVIEW')?.version).toBe(2);
  });

  it.each(['closed', 'complete'] as const)(
    'rejects handoff evidence on a %s task and points to reopen',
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

      for (const readyForReview of [false, true]) {
        expect(() =>
          handleHandoff(repos, {
            task_id: `TASK-${terminalStatus}`,
            status: readyForReview ? 'review_ready' : 'handoff',
            what_changed: 'too late',
            agent_id: 'codex:owner',
            expected_version: closed.task.version,
            ready_for_review: readyForReview,
          }),
        ).toThrow(/transfer_work \(action: 'reopen'\)/u);
      }

      expect(repos.tasks.get(`TASK-${terminalStatus}`)).toMatchObject({
        status: terminalStatus,
        version: closed.task.version,
      });
      expect(repos.handoffs.listByTask(`TASK-${terminalStatus}`)).toHaveLength(0);
      expect(repos.reviews.latestForTask(`TASK-${terminalStatus}`)).toBeUndefined();
    },
  );

  it('expires a pending handoff offer when ready_for_review is set', () => {
    handleRegisterAgent(repos, { agent_id: 'codex:owner', kind: 'codex' });
    handleRegisterAgent(repos, { agent_id: 'codex:target', kind: 'codex' });
    handleClaimWork(repos, {
      task_id: 'TASK-OFFERED',
      title: 'Offered',
      agent_id: 'codex:owner',
    });
    const offered = handleOfferHandoff(repos, {
      task_id: 'TASK-OFFERED',
      agent_id: 'codex:owner',
      to_agent_id: 'codex:target',
      expected_version: 1,
      what_changed: 'initial offer',
      expires_seconds: 600,
    });

    const result = handleHandoff(repos, {
      task_id: 'TASK-OFFERED',
      status: 'review_ready',
      what_changed: 'owner finished directly',
      agent_id: 'codex:owner',
      expected_version: offered.task.version,
      ready_for_review: true,
    });

    expect(result.task).toMatchObject({
      status: 'review_ready',
      assignedAgentId: null,
      leaseExpiresAt: null,
      version: offered.task.version + 1,
    });
    expect(repos.handoffs.pendingForTask('TASK-OFFERED')).toBeUndefined();
    expect(repos.handoffs.get(offered.handoff.id)).toMatchObject({
      deliveryStatus: 'expired',
      resolutionReason: 'superseded by review_ready',
    });
    expect(repos.handoffs.latestForTask('TASK-OFFERED')).toMatchObject({
      deliveryStatus: 'recorded',
      whatChanged: 'owner finished directly',
    });
    expect(repos.ownershipEvents.listByTask('TASK-OFFERED').at(-1)).toMatchObject({
      transition: 'review_ready',
      actorAgentId: 'codex:owner',
      fromAgentId: 'codex:owner',
      toAgentId: 'codex:owner',
      fromStatus: 'handoff_offered',
      toStatus: 'review_ready',
      fromVersion: offered.task.version,
      toVersion: result.task.version,
      reason: 'superseded by review_ready',
    });
  });

  it('keeps a pending handoff offer intact when recording plain evidence', () => {
    handleRegisterAgent(repos, { agent_id: 'codex:owner', kind: 'codex' });
    handleRegisterAgent(repos, { agent_id: 'codex:target', kind: 'codex' });
    handleClaimWork(repos, {
      task_id: 'TASK-PLAIN-OFFERED',
      title: 'Offered',
      agent_id: 'codex:owner',
    });
    const offered = handleOfferHandoff(repos, {
      task_id: 'TASK-PLAIN-OFFERED',
      agent_id: 'codex:owner',
      to_agent_id: 'codex:target',
      expected_version: 1,
      what_changed: 'initial offer',
    });

    const result = handleHandoff(repos, {
      task_id: 'TASK-PLAIN-OFFERED',
      status: 'handoff',
      what_changed: 'added extra notes',
      agent_id: 'codex:owner',
      expected_version: offered.task.version,
    });

    expect(result.task.status).toBe('handoff_offered');
    expect(result.task.assignedAgentId).toBe('codex:target');
    expect(repos.handoffs.pendingForTask('TASK-PLAIN-OFFERED')?.id).toBe(offered.handoff.id);
  });
});
