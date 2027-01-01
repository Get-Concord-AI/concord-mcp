import type {
  AgentRecord,
  OwnershipEventRecord,
  Repositories,
  TaskRecord,
  TaskStatus,
  ToolName,
} from '../db/index.js';
import type {
  AcceptTaskInput,
  AssignTaskInput,
  CloseTaskInput,
  ReassignTaskInput,
  ReleaseTaskInput,
  ReopenTaskInput,
} from '../domain/operations.js';
import { CLAIMED_STATUSES } from '../domain/overlap.js';
import { isLeaseExpired, isPresent } from '../domain/presence.js';

export interface TaskLifecycleResult {
  task: TaskRecord;
  ownershipEvent: OwnershipEventRecord;
}

interface TransitionRequest {
  task: TaskRecord;
  transition: string;
  tool: ToolName;
  actorAgentId: string;
  status: TaskStatus;
  agentId: string | null;
  assignedAgentId: string | null;
  leaseExpiresAt: string | null;
  reason: string | null;
  eventToAgentId?: string | null;
  delegatedByOwner?: string | undefined;
}

function registeredAgent(repos: Repositories, agentId: string): AgentRecord {
  const agent = repos.agents.get(agentId);
  if (agent === undefined) {
    throw new Error(`Agent ${agentId} is not registered. Call start_work first.`);
  }
  return agent;
}

function taskAtVersion(repos: Repositories, taskId: string, expectedVersion: number): TaskRecord {
  const task = repos.tasks.get(taskId);
  if (task === undefined) {
    throw new Error(`Task ${taskId} is not claimed.`);
  }
  if (task.version !== expectedVersion) {
    throw new Error(
      `Task ${taskId} version conflict: expected ${String(expectedVersion)}, current ${String(task.version)}.`,
    );
  }
  return task;
}

function isHumanSupervisor(actor: AgentRecord, task: TaskRecord): boolean {
  return (
    actor.delegatedOwner !== null && task.owner !== null && actor.delegatedOwner === task.owner
  );
}

function isAgentPresent(repos: Repositories, agentId: string, now: number): boolean {
  const agent = repos.agents.get(agentId);
  return agent !== undefined && isPresent(agent, now);
}

export function hasPresentHolder(repos: Repositories, task: TaskRecord, now: number): boolean {
  if (task.agentId !== null && isAgentPresent(repos, task.agentId, now)) {
    return true;
  }
  const leaseExpired = isLeaseExpired(task.leaseExpiresAt, now);
  if (
    (task.status === 'assigned' || task.status === 'handoff_offered') &&
    !leaseExpired &&
    task.assignedAgentId !== null &&
    isAgentPresent(repos, task.assignedAgentId, now)
  ) {
    return true;
  }
  return false;
}

function requireOwner(task: TaskRecord, actor: AgentRecord): void {
  if (task.agentId !== actor.agentId) {
    throw new Error(
      `Agent ${actor.agentId} cannot change lifecycle for ${task.taskId}; current owner is ${task.agentId ?? 'unassigned'}.`,
    );
  }
}

function leaseDeadline(leaseSeconds: number | undefined, now: number): string | null {
  return leaseSeconds === undefined ? null : new Date(now + leaseSeconds * 1000).toISOString();
}

function formatOwnershipReason(
  reason: string | null,
  delegatedByOwner: string | undefined,
): string | null {
  if (delegatedByOwner === undefined) {
    return reason;
  }
  const tag = `(delegated by human owner ${delegatedByOwner})`;
  return reason === null || reason.length === 0 ? tag : `${reason} ${tag}`;
}

function executeTransition(repos: Repositories, request: TransitionRequest): TaskLifecycleResult {
  const updated = repos.tasks.transition({
    taskId: request.task.taskId,
    expectedVersion: request.task.version,
    status: request.status,
    agentId: request.agentId,
    assignedAgentId: request.assignedAgentId,
    leaseExpiresAt: request.leaseExpiresAt,
  });
  if (updated === undefined) {
    const current = repos.tasks.get(request.task.taskId);
    throw new Error(
      `Task ${request.task.taskId} version conflict: expected ${String(request.task.version)}, current ${String(current?.version ?? 'missing')}.`,
    );
  }
  const displacedHandoff =
    request.status === 'handoff_offered'
      ? undefined
      : repos.handoffs.pendingForTask(request.task.taskId);
  if (displacedHandoff !== undefined) {
    repos.handoffs.resolve(
      displacedHandoff.id,
      'expired',
      request.reason ?? `superseded by ${request.transition}`,
    );
  }
  const ownershipEvent = repos.ownershipEvents.record({
    taskId: request.task.taskId,
    transition: request.transition,
    actorAgentId: request.actorAgentId,
    fromAgentId: request.task.agentId,
    toAgentId:
      request.eventToAgentId === undefined
        ? (updated.agentId ?? updated.assignedAgentId)
        : request.eventToAgentId,
    fromStatus: request.task.status,
    toStatus: updated.status,
    fromVersion: request.task.version,
    toVersion: updated.version,
    reason: formatOwnershipReason(request.reason, request.delegatedByOwner),
  });
  const versionDetail = `${String(request.task.version)} -> ${String(updated.version)}`;
  repos.events.record({
    taskId: request.task.taskId,
    tool: request.tool,
    status: 'success',
    detail:
      request.delegatedByOwner === undefined
        ? versionDetail
        : `${versionDetail} (delegated by human owner ${request.delegatedByOwner})`,
  });
  repos.agents.recordActivity(request.actorAgentId);
  return { task: updated, ownershipEvent };
}

function applyTransition(repos: Repositories, request: TransitionRequest): TaskLifecycleResult {
  const transact = repos.db.transaction(() => executeTransition(repos, request));
  return transact.immediate();
}

export function handleAssignTask(
  repos: Repositories,
  input: AssignTaskInput,
  now: number = Date.now(),
): TaskLifecycleResult {
  const actor = registeredAgent(repos, input.agent_id);
  registeredAgent(repos, input.to_agent_id);
  const task = taskAtVersion(repos, input.task_id, input.expected_version);
  if (task.status === 'closed' || task.status === 'complete') {
    throw new Error(`Task ${task.taskId} is ${task.status}; reopen it before assignment.`);
  }
  if (task.agentId !== null) {
    requireOwner(task, actor);
  }
  return applyTransition(repos, {
    task,
    transition: 'assign',
    tool: 'assign_task',
    actorAgentId: actor.agentId,
    status: 'assigned',
    agentId: task.agentId,
    assignedAgentId: input.to_agent_id,
    leaseExpiresAt: leaseDeadline(input.lease_seconds, now),
    reason: input.reason ?? null,
    eventToAgentId: input.to_agent_id,
  });
}

export function handleAcceptTask(
  repos: Repositories,
  input: AcceptTaskInput,
  now: number = Date.now(),
): TaskLifecycleResult {
  const actor = registeredAgent(repos, input.agent_id);
  const task = taskAtVersion(repos, input.task_id, input.expected_version);
  if (task.status !== 'assigned' || task.assignedAgentId !== actor.agentId) {
    throw new Error(`Task ${task.taskId} is not assigned to ${actor.agentId}.`);
  }
  if (task.leaseExpiresAt !== null && isLeaseExpired(task.leaseExpiresAt, now)) {
    return applyTransition(repos, {
      task,
      transition: 'expire_assignment',
      tool: 'expire_assignment',
      actorAgentId: actor.agentId,
      status: task.agentId === null ? 'proposed' : 'active',
      agentId: task.agentId,
      assignedAgentId: null,
      leaseExpiresAt: null,
      reason: `assignment expired at ${task.leaseExpiresAt}`,
    });
  }
  return applyTransition(repos, {
    task,
    transition: 'accept',
    tool: 'accept_task',
    actorAgentId: actor.agentId,
    status: 'active',
    agentId: actor.agentId,
    assignedAgentId: null,
    leaseExpiresAt: null,
    reason: null,
  });
}

export function handleReleaseTask(
  repos: Repositories,
  input: ReleaseTaskInput,
): TaskLifecycleResult {
  const actor = registeredAgent(repos, input.agent_id);
  const task = taskAtVersion(repos, input.task_id, input.expected_version);
  const decliningAssignment = task.status === 'assigned' && task.assignedAgentId === actor.agentId;
  if (!decliningAssignment) {
    requireOwner(task, actor);
  }
  return applyTransition(repos, {
    task,
    transition: 'release',
    tool: 'release_task',
    actorAgentId: actor.agentId,
    status: decliningAssignment && task.agentId !== null ? 'active' : 'proposed',
    agentId: decliningAssignment ? task.agentId : null,
    assignedAgentId: null,
    leaseExpiresAt: null,
    reason: input.reason ?? null,
  });
}

export function handleReassignTask(
  repos: Repositories,
  input: ReassignTaskInput,
  now?: number,
): TaskLifecycleResult {
  const transact = repos.db.transaction(() => {
    // Run validation, liveness checks, and the ownership update in one IMMEDIATE
    // write transaction so the holder cannot record progress (which does not bump
    // task.version) between the liveness check and the reassignment.
    const checkNow = now ?? Date.now();
    const actor = registeredAgent(repos, input.agent_id);
    registeredAgent(repos, input.to_agent_id);
    const task = taskAtVersion(repos, input.task_id, input.expected_version);
    if (task.status === 'closed' || task.status === 'complete') {
      throw new Error(`Task ${task.taskId} is ${task.status}; reopen it before reassignment.`);
    }
    let delegatedByOwner: string | undefined;
    if (task.agentId !== actor.agentId) {
      const unfinishedClaimed = CLAIMED_STATUSES.has(task.status);
      const staleUnowned =
        task.owner === null && unfinishedClaimed && !hasPresentHolder(repos, task, checkNow);
      const delegated = isHumanSupervisor(actor, task);
      const canForce = delegated || staleUnowned;
      if (delegated && actor.delegatedOwner !== null) {
        delegatedByOwner = actor.delegatedOwner;
      }
      if (input.force !== true || !canForce) {
        if (task.owner === null && task.status === 'proposed') {
          throw new Error(
            `Task ${task.taskId} is proposed and has no owner; use start_work or transfer_work with action: 'assign' instead.`,
          );
        }
        if (task.owner === null && !unfinishedClaimed) {
          throw new Error(
            `Task ${task.taskId} is ${task.status}; only unfinished claimed work can be force-reassigned without a human owner.`,
          );
        }
        if (task.owner === null && unfinishedClaimed && !staleUnowned) {
          if (task.agentId !== null && isAgentPresent(repos, task.agentId, checkNow)) {
            throw new Error(
              `Only the current owner (${task.agentId}) can reassign ${task.taskId} while its session is still active.`,
            );
          }
          const pendingKind = task.status === 'handoff_offered' ? 'handoff' : 'assignment';
          const recipient = task.assignedAgentId ?? 'the pending recipient';
          throw new Error(
            `Task ${task.taskId} has a pending ${pendingKind} for active agent ${recipient}; ${recipient} must accept it with transfer_work (action: 'accept', expected_version: ${String(task.version)}) while its session is still active.`,
          );
        }
        const hint =
          input.force === true ? '' : " Use transfer_work with action: 'reassign' and force: true.";
        const authority =
          task.owner === null
            ? 'a registered agent once the current owner is inactive'
            : `a registered agent for human owner ${task.owner}`;
        throw new Error(
          `Only the current owner or ${authority} can force-reassign ${task.taskId}.${hint}`,
        );
      }
    }
    return executeTransition(repos, {
      task,
      transition: input.force === true ? 'force_reassign' : 'reassign',
      tool: 'reassign_task',
      actorAgentId: actor.agentId,
      status: 'assigned',
      agentId: task.agentId,
      assignedAgentId: input.to_agent_id,
      leaseExpiresAt: leaseDeadline(input.lease_seconds, checkNow),
      reason: input.reason,
      eventToAgentId: input.to_agent_id,
      delegatedByOwner,
    });
  });
  return transact.immediate();
}

export function handleCloseTask(repos: Repositories, input: CloseTaskInput): TaskLifecycleResult {
  const actor = registeredAgent(repos, input.agent_id);
  const task = taskAtVersion(repos, input.task_id, input.expected_version);
  requireOwner(task, actor);
  return applyTransition(repos, {
    task,
    transition: 'close',
    tool: 'close_task',
    actorAgentId: actor.agentId,
    status: input.outcome ?? 'closed',
    agentId: task.agentId,
    assignedAgentId: null,
    leaseExpiresAt: null,
    reason: input.reason,
  });
}

/**
 * Admin recovery path: let a registered human-owner delegate close a stale
 * claimed task whose current holder is no longer present. Keeps ordinary
 * `finish_work` (`handleCloseTask`) strictly holder-only.
 */
export function handleCloseStaleTask(
  repos: Repositories,
  input: CloseTaskInput,
  now?: number,
): TaskLifecycleResult {
  const transact = repos.db.transaction(() => {
    const checkNow = now ?? Date.now();
    const actor = registeredAgent(repos, input.agent_id);
    const task = taskAtVersion(repos, input.task_id, input.expected_version);
    if (!CLAIMED_STATUSES.has(task.status)) {
      throw new Error(
        `Task ${task.taskId} is ${task.status}; only unfinished claimed work can be closed via stale recovery.`,
      );
    }
    const delegatedOwner = actor.delegatedOwner;
    if (delegatedOwner === null || (task.owner !== null && delegatedOwner !== task.owner)) {
      const authority =
        task.owner === null
          ? 'a registered human-owner delegate'
          : `a registered delegate for human owner ${task.owner}`;
      throw new Error(`Only ${authority} can close stale task ${task.taskId}.`);
    }
    if (hasPresentHolder(repos, task, checkNow)) {
      throw new Error(
        `Agent ${actor.agentId} cannot close ${task.taskId} while its current owner (${task.agentId ?? 'unassigned'}) is still active.`,
      );
    }
    return executeTransition(repos, {
      task,
      transition: 'close',
      tool: 'close_task',
      actorAgentId: actor.agentId,
      status: 'closed',
      agentId: task.agentId,
      assignedAgentId: null,
      leaseExpiresAt: null,
      reason: input.reason,
      delegatedByOwner: delegatedOwner,
    });
  });
  return transact.immediate();
}

export function handleReopenTask(repos: Repositories, input: ReopenTaskInput): TaskLifecycleResult {
  const actor = registeredAgent(repos, input.agent_id);
  const task = taskAtVersion(repos, input.task_id, input.expected_version);
  if (!['closed', 'complete', 'handed_off', 'review_ready'].includes(task.status)) {
    throw new Error(`Task ${task.taskId} is ${task.status}, not a terminal/review state.`);
  }
  if (task.agentId !== null && task.agentId !== actor.agentId && !isHumanSupervisor(actor, task)) {
    throw new Error(`Agent ${actor.agentId} cannot reopen ${task.taskId}.`);
  }
  return applyTransition(repos, {
    task,
    transition: 'reopen',
    tool: 'reopen_task',
    actorAgentId: actor.agentId,
    status: 'active',
    agentId: actor.agentId,
    assignedAgentId: null,
    leaseExpiresAt: null,
    reason: input.reason,
  });
}
