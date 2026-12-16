import type { EventRecord } from '../db/index.js';

/** Which required workflow stages are present in the compatible event history. */
export interface TaskAdoption {
  taskId: string;
  startWork: boolean;
  finishWork: boolean;
  reviewReady: boolean;
}

/**
 * Summarize tool adoption per task from the event log. This makes skipped tools
 * visible even on clients where the workflow cannot be enforced.
 *
 * A row naming a tool this build does not know is kept like any other and
 * matches none of the checks below, so a foreign name never reports a stage.
 */
export function buildAdoption(events: readonly EventRecord[]): TaskAdoption[] {
  const byTask = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.taskId === null) {
      continue;
    }
    const tools = byTask.get(event.taskId) ?? new Set<string>();
    tools.add(event.tool);
    byTask.set(event.taskId, tools);
  }

  return [...byTask.entries()].map(([taskId, tools]) => ({
    taskId,
    startWork: tools.has('claim_work'),
    finishWork: tools.has('handoff'),
    reviewReady: tools.has('review_ready'),
  }));
}
