import type { Repositories, TaskUpdateRecord } from '../db/index.js';
import type { UpdateTaskInput } from '../domain/operations.js';

/**
 * An answer can name one question on the same task. The first answer to name
 * it resolves it; later answers are linked to it and leave the resolution as
 * recorded, so a question is never resolved twice.
 */
export function findAnsweredQuestion(
  repos: Repositories,
  input: UpdateTaskInput,
): TaskUpdateRecord | undefined {
  if (input.answers === undefined) return undefined;
  if (input.kind !== 'answer') {
    throw new Error(`answers applies only to answer updates, not ${input.kind}.`);
  }
  const target = repos.taskUpdates.get(input.answers);
  if (target?.taskId !== input.task_id) {
    throw new Error(`Question ${String(input.answers)} is not recorded on ${input.task_id}.`);
  }
  if (target.kind !== 'question') {
    throw new Error(`Update ${String(input.answers)} has kind '${target.kind}', not 'question'.`);
  }
  return target;
}

/**
 * A follow-up question can reopen a resolved question on the same task. The
 * resolved question keeps its answer; the follow-up is the one left open, and
 * a question is reopened at most once, so later follow-ups reopen the latest.
 */
export function findReopenedQuestion(
  repos: Repositories,
  input: UpdateTaskInput,
): TaskUpdateRecord | undefined {
  if (input.reopens === undefined) return undefined;
  if (input.kind !== 'question') {
    throw new Error(`reopens applies only to question updates, not ${input.kind}.`);
  }
  const target = repos.taskUpdates.get(input.reopens);
  if (target?.taskId !== input.task_id) {
    throw new Error(`Question ${String(input.reopens)} is not recorded on ${input.task_id}.`);
  }
  if (target.kind !== 'question') {
    throw new Error(`Update ${String(input.reopens)} has kind '${target.kind}', not 'question'.`);
  }
  if (target.resolvedBy === null) {
    throw new Error(`Question ${String(input.reopens)} is still open; answer it instead.`);
  }
  const reopening = repos.taskUpdates.findReopening(target.id);
  if (reopening !== undefined) {
    throw new Error(
      `Question ${String(input.reopens)} is already reopened by ${String(reopening.id)}.`,
    );
  }
  return target;
}
