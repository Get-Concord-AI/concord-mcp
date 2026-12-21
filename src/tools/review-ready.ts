import type { ProvenanceEntry, Repositories, ReviewRecord } from '../db/index.js';
import type { ReviewReadyInput } from '../domain/operations.js';
import { expirePendingHandoff, requireNotTerminal } from './task-lifecycle.js';

export interface ReviewReadyResult {
  review: ReviewRecord;
}

function toProvenance(entries: ReviewReadyInput['provenance']): ProvenanceEntry[] {
  return (entries ?? []).map((entry) => ({ field: entry.field, source: entry.source }));
}

/**
 * Record a review packet for a task and mark the task review-ready. Invoked by
 * `handoff` when `ready_for_review` is set (review_ready is no longer a separate
 * tool). Authorization is checked by the owning handoff operation.
 */
export function handleReviewReady(repos: Repositories, input: ReviewReadyInput): ReviewReadyResult {
  const existing = repos.tasks.get(input.task_id);
  if (existing === undefined) {
    throw new Error(`Task ${input.task_id} is not claimed. Call start_work first.`);
  }

  if (input.expected_version !== undefined && input.expected_version !== existing.version) {
    throw new Error(
      `Task ${input.task_id} version conflict: expected ${String(input.expected_version)}, current ${String(existing.version)}.`,
    );
  }
  requireNotTerminal(existing, "reopen it with transfer_work (action: 'reopen') first.");
  const transact = repos.db.transaction(() => {
    const review = repos.reviews.create({
      taskId: input.task_id,
      planSummary: input.plan_summary,
      testsRun: input.tests_run ?? [],
      diffSize: input.diff_size ?? null,
      guardrailsChecked: input.guardrails_checked ?? [],
      assumptions: input.assumptions ?? [],
      openQuestions: input.open_questions ?? [],
      provenance: toProvenance(input.provenance),
    });
    const clearsAssignment = existing.assignedAgentId !== null || existing.leaseExpiresAt !== null;
    const hasPendingHandoff = repos.handoffs.pendingForTask(input.task_id) !== undefined;
    const updated =
      input.expected_version === undefined && !hasPendingHandoff && !clearsAssignment
        ? repos.tasks.updateStatus(input.task_id, 'review_ready')
        : repos.tasks.transition({
            taskId: input.task_id,
            expectedVersion: input.expected_version ?? existing.version,
            status: 'review_ready',
            agentId: existing.agentId,
            assignedAgentId: null,
            leaseExpiresAt: null,
          });
    if (updated === undefined) {
      throw new Error(`Task ${input.task_id} changed while review evidence was recorded.`);
    }
    const expiredHandoff = expirePendingHandoff(
      repos,
      input.task_id,
      input.reason ?? 'superseded by review_ready',
    );
    const actorAgentId = input.agent_id ?? existing.agentId;
    if ((expiredHandoff !== undefined || clearsAssignment) && actorAgentId !== null) {
      repos.ownershipEvents.record({
        taskId: input.task_id,
        transition: 'review_ready',
        actorAgentId,
        fromAgentId: existing.agentId,
        toAgentId: updated.agentId,
        fromStatus: existing.status,
        toStatus: updated.status,
        fromVersion: existing.version,
        toVersion: updated.version,
        reason:
          input.reason ?? (expiredHandoff !== undefined ? 'superseded by review_ready' : null),
      });
    }
    repos.events.record({
      taskId: input.task_id,
      tool: 'review_ready',
      status: 'success',
      detail: `${String(review.openQuestions.length)} open question(s)`,
    });
    return { review };
  });
  return transact.immediate();
}
