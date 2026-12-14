import type { ProvenanceEntry, Repositories, ReviewRecord } from '../db/index.js';
import type { ReviewReadyInput } from '../domain/operations.js';

export interface ReviewReadyResult {
  review: ReviewRecord;
}

function toProvenance(entries: ReviewReadyInput['provenance']): ProvenanceEntry[] {
  return (entries ?? []).map((entry) => ({ field: entry.field, source: entry.source }));
}

/**
 * Each review question becomes a question record, so a reviewer or the owner
 * can answer it by id with update_work. A question already open on the task
 * with the same wording is not asked twice when a packet is recorded again.
 */
function recordOpenQuestions(
  repos: Repositories,
  taskId: string,
  agent: string | null,
  questions: readonly string[],
): void {
  const open = new Set(
    repos.taskUpdates.listOpenQuestions(taskId).map((openQuestion) => openQuestion.content),
  );
  for (const question of questions) {
    if (open.has(question)) continue;
    open.add(question);
    repos.taskUpdates.create({ taskId, kind: 'question', content: question, agent });
  }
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
    recordOpenQuestions(repos, existing.taskId, existing.agent, review.openQuestions);
    const updated =
      input.expected_version === undefined
        ? repos.tasks.updateStatus(input.task_id, 'review_ready')
        : repos.tasks.transition({
            taskId: input.task_id,
            expectedVersion: input.expected_version,
            status: 'review_ready',
            agentId: existing.agentId,
            assignedAgentId: null,
            leaseExpiresAt: null,
          });
    if (updated === undefined) {
      throw new Error(`Task ${input.task_id} changed while review evidence was recorded.`);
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
