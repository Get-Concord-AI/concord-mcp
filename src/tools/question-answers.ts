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
