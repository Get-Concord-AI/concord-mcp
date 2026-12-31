import type { TaskRecord } from '../db/index.js';
import type { HandoffLifecycleResult } from './handoff-lifecycle.js';
import type { TaskLifecycleResult } from './task-lifecycle.js';

export function taskFields(task: TaskRecord): Record<string, unknown> {
  return {
    task_id: task.taskId,
    status: task.status,
    version: task.version,
    updated_at: task.updatedAt,
    agent_id: task.agentId,
    assigned_agent_id: task.assignedAgentId,
    lease_expires_at: task.leaseExpiresAt,
  };
}

export function transferFields(
  result: TaskLifecycleResult | HandoffLifecycleResult,
): Record<string, unknown> {
  return 'handoff' in result
    ? {
        ...taskFields(result.task),
        ownership_event_id: result.ownershipEvent.id,
        handoff_id: result.handoff.id,
        delivery_status: result.handoff.deliveryStatus,
        from_agent_id: result.handoff.fromAgentId,
        to_agent_id: result.handoff.toAgentId,
      }
    : {
        ...taskFields(result.task),
        ownership_event_id: result.ownershipEvent.id,
      };
}
