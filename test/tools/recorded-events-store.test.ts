import { describe, expect, it } from 'vitest';

import { renderEventsJsonl } from '../../src/artifacts/events-jsonl.js';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { toolNameValues, type ToolName } from '../../src/db/rows.js';
import { buildAdoption } from '../../src/domain/adoption.js';
import { withRecordedEvents } from '../../src/tools/recorded-events.js';

/**
 * The tool names a 0.28.0 reader accepts: `toolNameValues` before this PR.
 *
 * That version re-reads every event row against exactly this list, so a store
 * holding a name outside it makes each read throw `invalid_value` - which is
 * what @alexechoi reproduced in #463: one `finish_work` failure, then every
 * later write of an older session failed until it restarted.
 */
const V0_28_TOOL_NAMES: readonly string[] = [
  'claim_work',
  'update_task',
  'handoff',
  'review_ready',
  'assign_task',
  'accept_task',
  'release_task',
  'expire_assignment',
  'reassign_task',
  'offer_handoff',
  'accept_handoff',
  'decline_handoff',
  'expire_handoff',
  'close_task',
  'reopen_task',
];

/**
 * The names this PR records failures under, all outside what 0.28.0 reads: a
 * row this PR writes is a row an older reader does not recognise. Every name
 * that enters `toolNameValues` later must appear here too, so widening the
 * vocabulary stays a deliberate, reviewed choice.
 */
const RECORDED_OUTSIDE_V0_28: readonly ToolName[] = [
  'start_work',
  'inspect_work',
  'update_work',
  'transfer_work',
  'finish_work',
];

/**
 * Fail one call under `tool` through the real recorder and assert the caller's
 * error comes back untouched.
 */
async function recordFailure(repos: Repositories, tool: ToolName): Promise<void> {
  const boom = new Error(`recorded as ${tool}`);
  const wrapped = withRecordedEvents(
    () => ({ events: repos.events, taskId: 'TASK-1' }),
    () => ({ events: repos.events, taskId: 'TASK-1' }),
  )(tool, () => {
    throw boom;
  });

  let thrown: Error | undefined;
  try {
    await wrapped({});
  } catch (error) {
    thrown = error instanceof Error ? error : undefined;
  }
  expect(thrown).toBe(boom);
}

describe('a row an older reader does not recognise', () => {
  it('reads back every failure this PR records, through every store read', async () => {
    const repos = createRepositories(openDatabase(':memory:'));
    for (const tool of RECORDED_OUTSIDE_V0_28) {
      await recordFailure(repos, tool);
    }
    // One row 0.28.0 accepts, one stage that failed, next to the five it
    // rejects: the failed stage must not count as adoption even though its
    // name is one every reader knows.
    repos.events.record({
      taskId: 'TASK-1',
      tool: 'review_ready',
      status: 'error',
      detail: 'refused',
    });
    repos.events.record({
      taskId: 'TASK-1',
      tool: 'claim_work',
      status: 'success',
      detail: null,
    });

    const all = repos.events.list();
    expect(all.map((event) => event.tool)).toEqual([
      ...RECORDED_OUTSIDE_V0_28,
      'review_ready',
      'claim_work',
    ]);
    expect(repos.events.listByTask('TASK-1').map((event) => event.tool)).toEqual([
      ...RECORDED_OUTSIDE_V0_28,
      'review_ready',
      'claim_work',
    ]);

    // The artifact older readers re-parse keeps every name verbatim.
    const rendered = renderEventsJsonl(repos.events.list());
    for (const tool of RECORDED_OUTSIDE_V0_28) {
      expect(rendered).toContain(`"tool":"${tool}"`);
    }

    // Adoption reads the same rows and still reports only the real stage:
    // the failed review_ready must not mark the stage reached, and none of
    // the recorded names matches a stage - reverting the status filter in
    // adoption.ts turns this assertion red.
    expect(buildAdoption(repos.events.list())).toEqual([
      { taskId: 'TASK-1', startWork: true, finishWork: false, reviewReady: false },
    ]);
  });

  it('keeps the set of names older readers reject pinned', () => {
    expect(V0_28_TOOL_NAMES).toHaveLength(15);

    for (const tool of RECORDED_OUTSIDE_V0_28) {
      expect(V0_28_TOOL_NAMES).not.toContain(tool);
      expect(toolNameValues).toContain(tool);
    }

    // Every name this build records was readable by 0.28.0 unless it sits
    // outside that vocabulary on purpose - a new name must be acknowledged
    // here, where the cross-version consequence is spelled out.
    for (const tool of toolNameValues) {
      if (RECORDED_OUTSIDE_V0_28.includes(tool)) {
        continue;
      }
      expect(V0_28_TOOL_NAMES).toContain(tool);
    }

    // And the other direction: this build never drops a name an older reader
    // knew, so a row 0.28.0 accepted stays readable here too.
    for (const name of V0_28_TOOL_NAMES) {
      expect(toolNameValues).toContain(name);
    }
  });
});
