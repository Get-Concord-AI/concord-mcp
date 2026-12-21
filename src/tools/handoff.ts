import type { HandoffRecord, Repositories, TaskRecord } from '../db/index.js';
import type { HandoffInput } from '../domain/operations.js';
import { handleReviewReady } from './review-ready.js';
import { requireNotTerminal } from './task-lifecycle.js';

export interface HandoffResult {
  handoff: HandoffRecord;
  /** True when `ready_for_review` was set, so a review packet was also produced. */
  reviewReady: boolean;
  task: TaskRecord;
}

const REPORTED_OUTCOME_FIELD = 'reported_outcome';
const REPORTED_OUTCOME_KEYS = [
  'source',
  'acceptance',
  'integration',
  'human_intervention_ms',
  'rework_ms',
];

function citesReportedOutcome(field: string): boolean {
  return (
    field === REPORTED_OUTCOME_FIELD ||
    REPORTED_OUTCOME_KEYS.some((key) => field === `${REPORTED_OUTCOME_FIELD}.${key}`)
  );
}

/**
 * Record completion/review evidence for an existing task. Ownership transfer
 * is handled separately by transfer_work.
 */
export function handleHandoff(repos: Repositories, input: HandoffInput): HandoffResult {
  const existing = repos.tasks.get(input.task_id);
  if (existing === undefined) {
    throw new Error(`Task ${input.task_id} is not claimed. Call start_work first.`);
  }
  if (input.agent_id !== undefined && repos.agents.get(input.agent_id) === undefined) {
    throw new Error(`Agent ${input.agent_id} is not registered. Call start_work first.`);
  }
  if (existing.agentId !== null && input.agent_id !== existing.agentId) {
    throw new Error(
      `Agent ${input.agent_id ?? '(missing)'} cannot record handoff evidence for ${input.task_id}; current owner is ${existing.agentId}.`,
    );
  }
  if (input.expected_version !== undefined && input.expected_version !== existing.version) {
    throw new Error(
      `Task ${input.task_id} version conflict: expected ${String(input.expected_version)}, current ${String(existing.version)}.`,
    );
  }
  requireNotTerminal(existing, "reopen it with transfer_work (action: 'reopen') first.");
  if (
    input.ready_for_review === true &&
    existing.agentId !== null &&
    input.expected_version === undefined
  ) {
    throw new Error(
      `expected_version is required to mark owned task ${input.task_id} review-ready.`,
    );
  }
  if (input.reported_outcome !== undefined) {
    const fields = input.provenance?.map((entry) => entry.field) ?? [];
    if (!fields.some(citesReportedOutcome)) {
      throw new Error(
        'reported_outcome provenance is required when reported_outcome is supplied: add ' +
          '{ "field": "reported_outcome", "source": "<CI run, PR, or reviewer>" } to provenance ' +
          '(or a "reported_outcome.<key>" entry per measured value); ' +
          `got fields [${fields.join(', ')}].`,
      );
    }
  }

  const reviewReady = input.ready_for_review === true;
  const transact = repos.db.transaction(() => {
    const handoff = repos.handoffs.create({
      taskId: input.task_id,
      status: input.status,
      changedFiles: input.changed_files ?? [],
      whatChanged: input.what_changed,
      testsRun: input.tests_run ?? [],
      knownRisks: input.known_risks ?? [],
      assumptions: input.assumptions ?? [],
      decisions: input.decisions ?? [],
      guardrailsChecked: input.guardrails_checked ?? [],
      needsReviewFrom: input.needs_review_from ?? [],
      nextSteps: input.next_steps ?? [],
      reportedOutcome: input.reported_outcome ?? null,
    });
    repos.events.record({
      taskId: input.task_id,
      tool: 'handoff',
      status: 'success',
      detail: input.status,
    });
    const activityTask = repos.tasks.touchActivity(input.task_id);
    if (activityTask === undefined) {
      throw new Error(`Task ${input.task_id} disappeared while evidence was recorded.`);
    }
    if (input.agent_id !== undefined) {
      repos.agents.recordActivity(input.agent_id);
    }
    if (reviewReady) {
      handleReviewReady(repos, {
        task_id: input.task_id,
        plan_summary: input.what_changed,
        tests_run: input.tests_run,
        diff_size: input.diff_size,
        guardrails_checked: input.guardrails_checked,
        assumptions: input.assumptions,
        open_questions: input.open_questions,
        provenance: input.provenance,
        expected_version: input.expected_version,
        agent_id: input.agent_id,
        reason: input.reason,
      });
    }
    const task = reviewReady ? repos.tasks.get(input.task_id) : activityTask;
    if (task === undefined) {
      throw new Error(`Task ${input.task_id} disappeared while evidence was recorded.`);
    }
    return { handoff, reviewReady, task };
  });
  return transact.immediate();
}
