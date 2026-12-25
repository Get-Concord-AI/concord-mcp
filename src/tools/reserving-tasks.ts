import { readTurn } from '../config/session-activity.js';
import type { Repositories, TaskRecord } from '../db/index.js';
import { reservesScope } from '../domain/reservation.js';

/**
 * Those of `tasks` whose agent is still there to need their files. Work an
 * agent abandoned stays its task, but stops warning or blocking anyone else.
 */
export function tasksReservingScope(
  repos: Repositories,
  tasks: readonly TaskRecord[],
  now: number = Date.now(),
): TaskRecord[] {
  return tasks.filter((task) => {
    const holder = task.agentId ?? task.assignedAgentId;
    return holder === null
      ? reservesScope(task, undefined, undefined, now)
      : reservesScope(task, repos.agents.get(holder), readTurn(holder), now);
  });
}
