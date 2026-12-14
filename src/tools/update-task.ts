import { CLAIMED_STATUSES } from '../domain/overlap.js';
import { deriveLiveness, isLeaseExpired } from '../domain/presence.js';
import type { Repositories, TaskRecord, TaskUpdateRecord } from '../db/index.js';
import type { UpdateTaskInput } from '../domain/operations.js';
import { findAnsweredQuestion, findReopenedQuestion } from './question-answers.js';
import { hasPresentHolder } from './task-lifecycle.js';

export interface UpdateTaskResult {
  update: TaskUpdateRecord;
  task: TaskRecord;
}

function recoveryGuidance(
  repos: Repositories,
  task: TaskRecord,
  actorAgentId: string,
  now: number,
): string {
  if (task.agentId === null) return '';
  const owner = repos.agents.get(task.agentId);
  const liveness = owner === undefined ? 'unregistered' : deriveLiveness(owner.lastSeen, now);
  const ownerInactive =
    liveness === 'away' || liveness === 'archived' || liveness === 'unregistered';

  const leaseExpired = isLeaseExpired(task.leaseExpiresAt, now);
  const pendingKind =
    task.status === 'handoff_offered'
      ? 'handoff'
      : task.status === 'assigned'
        ? 'assignment'
        : undefined;
  if (pendingKind !== undefined && !leaseExpired && task.assignedAgentId !== null) {
    if (task.assignedAgentId === actorAgentId) {
      return ` Task ${task.taskId} has a pending ${pendingKind} for ${actorAgentId}; call transfer_work with action: 'accept', task_id: '${task.taskId}', agent_id: '${actorAgentId}', and expected_version: ${String(task.version)} first.`;
    }
    if (hasPresentHolder(repos, task, now)) {
      return ownerInactive
        ? ` Owner ${task.agentId} is ${liveness}, and ${task.taskId} has a pending ${pendingKind} for active agent ${task.assignedAgentId} (accept with transfer_work action: 'accept', expected_version: ${String(task.version)}).`
        : '';
    }
  }

  if (!ownerInactive || task.status === 'closed' || task.status === 'complete') return '';
  if (task.owner === null && !CLAIMED_STATUSES.has(task.status)) return '';
  const authority =
    task.owner === null ? 'A registered agent' : `A registered agent for human owner ${task.owner}`;
  return ` Owner ${task.agentId} is ${liveness}. ${authority} can call transfer_work with action: 'reassign', task_id: '${task.taskId}', agent_id: '${actorAgentId}', expected_version: ${String(task.version)}, to_agent_id: '${actorAgentId}', force: true, and reason: 'Previous owner inactive', then accept the assignment.`;
}

/** Append one durable, task-scoped memory entry for other agents and sessions. */
export function handleUpdateTask(repos: Repositories, input: UpdateTaskInput): UpdateTaskResult {
  const task = repos.tasks.get(input.task_id);
  if (task === undefined) {
    throw new Error(`Task ${input.task_id} is not claimed. Call start_work first.`);
  }
  if (input.agent_id !== undefined && repos.agents.get(input.agent_id) === undefined) {
    throw new Error(`Agent ${input.agent_id} is not registered. Call start_work first.`);
  }
  if (task.agentId !== null) {
    if (input.agent_id === undefined) {
      throw new Error(`Task ${input.task_id} is owned by ${task.agentId}; agent_id is required.`);
    }
    // Anyone registered may raise a question or a finding, and answer a named
    // question: the reviewer asking is usually not the task's owner.
    const collaborative =
      input.kind === 'question' ||
      input.kind === 'finding' ||
      (input.kind === 'answer' && input.answers !== undefined);
    if (!collaborative && input.agent_id !== task.agentId) {
      const recovery = recoveryGuidance(repos, task, input.agent_id, Date.now());
      throw new Error(
        `Agent ${input.agent_id} cannot record ${input.kind} for ${input.task_id}; current owner is ${task.agentId}.${recovery}`,
      );
    }
  }

  const transact = repos.db.transaction(() => {
    // Checked inside the transaction: .immediate() takes the write lock first,
    // so no other writer can replace this decision between the check and the write.
    const superseded = findSupersededDecision(repos, input);
    const question = findAnsweredQuestion(repos, input);
    const reopened = findReopenedQuestion(repos, input);
    const update = repos.taskUpdates.create({
      taskId: input.task_id,
      kind: input.kind,
      content: input.content,
      agent: input.agent ?? input.agent_id ?? task.agent,
      answers: question?.id,
      reopens: reopened?.id,
    });
    if (question?.resolvedBy === null) {
      repos.taskUpdates.markResolved(question.id, update.id, update.createdAt);
    }
    if (superseded !== undefined) {
      repos.taskUpdates.markSuperseded(
        superseded.id,
        update.id,
        input.supersede_reason ?? null,
        update.createdAt,
      );
    }
    const updatedTask = repos.tasks.touchActivity(input.task_id);
    if (updatedTask === undefined) {
      throw new Error(`Task ${input.task_id} disappeared while its update was recorded.`);
    }
    repos.events.record({
      taskId: input.task_id,
      tool: 'update_task',
      status: 'success',
      detail: input.kind,
    });
    if (input.agent_id !== undefined) {
      repos.agents.recordActivity(input.agent_id);
    }
    return { update, task: updatedTask };
  });
  return transact.immediate();
}

/**
 * A decision can replace one earlier decision on the same task. Only a live,
 * not-yet-replaced decision can be replaced, and the reason needs a replacement.
 */
function findSupersededDecision(
  repos: Repositories,
  input: UpdateTaskInput,
): TaskUpdateRecord | undefined {
  if (input.supersedes === undefined) {
    if (input.supersede_reason !== undefined) {
      throw new Error('supersede_reason requires supersedes.');
    }
    return undefined;
  }
  if (input.kind !== 'decision') {
    throw new Error(`supersedes applies only to decision updates, not ${input.kind}.`);
  }
  const target = repos.taskUpdates.get(input.supersedes);
  if (target?.taskId !== input.task_id) {
    throw new Error(`Decision ${String(input.supersedes)} is not recorded on ${input.task_id}.`);
  }
  if (target.kind !== 'decision') {
    throw new Error(
      `Update ${String(input.supersedes)} has kind '${target.kind}', not 'decision'.`,
    );
  }
  if (target.supersededBy !== null) {
    throw new Error(
      `Decision ${String(input.supersedes)} is already superseded by ${String(target.supersededBy)}.`,
    );
  }
  return target;
}
