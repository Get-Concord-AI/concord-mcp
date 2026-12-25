import { readTurn } from '../config/session-activity.js';
import type { Repositories, TaskRecord } from '../db/index.js';
import { reservesScope } from '../domain/reservation.js';

const holderOf = (task: TaskRecord): string | null => task.agentId ?? task.assignedAgentId;

/**
 * Those of `tasks` whose agent is still there to need their files. Work an
 * agent abandoned stays its task, but stops warning or blocking anyone else.
 */
export function tasksReservingScope(
  repos: Repositories,
  tasks: readonly TaskRecord[],
  now: number = Date.now(),
): TaskRecord[] {
  const lastTouched = new Map<string, TaskRecord>();
  for (const task of repos.tasks.list()) {
    const holder = holderOf(task);
    if (holder === null) continue;
    const latest = lastTouched.get(holder);
    if (latest === undefined || task.updatedAt > latest.updatedAt) lastTouched.set(holder, task);
  }

  return tasks.filter((task) => {
    const holder = holderOf(task);
    if (holder === null) return reservesScope(task, undefined, undefined, true, now);
    const isLast = lastTouched.get(holder)?.taskId === task.taskId;
    return reservesScope(task, repos.agents.get(holder), readTurn(holder), isLast, now);
  });
}
