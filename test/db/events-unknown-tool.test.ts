import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase, type ConcordDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { parseEventRow, toolNameValues } from '../../src/db/rows.js';
import { buildAdoption } from '../../src/domain/adoption.js';

/**
 * `finish_work` is not in `toolNameValues` - it is exactly the kind of name a
 * server from another version writes into a store this build then reads.
 */
const FOREIGN_TOOL = 'finish_work';
/** Likewise a status outside `eventStatusValues`. */
const FOREIGN_STATUS = 'skipped';

let repos: Repositories | undefined;

afterEach(() => {
  repos?.db.close();
  repos = undefined;
});

/** A row no repository of this build can write: only its SQL can produce it. */
function insertForeignEvent(
  db: ConcordDatabase,
  taskId: string | null,
  createdAt: string,
  status = 'error',
): void {
  db.prepare(
    `INSERT INTO events (project, task_id, tool, status, detail, created_at)
     VALUES ('', ?, ?, ?, 'recorded by another version', ?)`,
  ).run(taskId, FOREIGN_TOOL, status, createdAt);
}

describe('reading an event this build could not have written', () => {
  it('returns the row through list, listByTask, and listRecent', () => {
    repos = createRepositories(openDatabase(':memory:'));
    // An explicit old timestamp keeps the ordering below independent of the
    // clock: the recorded row is always the newest.
    insertForeignEvent(repos.db, 'TASK-1', '2026-01-01T00:00:00.000Z');
    repos.events.record({
      taskId: 'TASK-1',
      tool: 'claim_work',
      status: 'success',
      detail: null,
    });

    expect(repos.events.list().map((event) => event.tool)).toEqual([FOREIGN_TOOL, 'claim_work']);
    expect(repos.events.listByTask('TASK-1').map((event) => event.tool)).toEqual([
      FOREIGN_TOOL,
      'claim_work',
    ]);
    expect(repos.events.listRecent(10).map((event) => event.tool)).toEqual([
      'claim_work',
      FOREIGN_TOOL,
    ]);
  });

  it('keeps a status outside eventStatusValues', () => {
    repos = createRepositories(openDatabase(':memory:'));
    insertForeignEvent(repos.db, 'TASK-1', '2026-01-01T00:00:00.000Z', FOREIGN_STATUS);

    expect(repos.events.list().map((event) => event.status)).toEqual([FOREIGN_STATUS]);
  });

  it('leaves adoption for the rest of the store reporting real stages', () => {
    repos = createRepositories(openDatabase(':memory:'));
    insertForeignEvent(repos.db, 'TASK-1', '2026-01-01T00:00:00.000Z');
    insertForeignEvent(repos.db, 'TASK-2', '2026-01-01T00:00:01.000Z');
    repos.events.record({
      taskId: 'TASK-1',
      tool: 'claim_work',
      status: 'success',
      detail: null,
    });

    const adoption = buildAdoption(repos.events.list());

    // The known row still reports its stage; the foreign rows contribute none.
    expect(adoption).toEqual([
      { taskId: 'TASK-1', startWork: true, finishWork: false, reviewReady: false },
      { taskId: 'TASK-2', startWork: false, finishWork: false, reviewReady: false },
    ]);
  });
});

describe('parseEventRow', () => {
  const base = {
    id: 1,
    task_id: null,
    tool: 'claim_work',
    status: 'success',
    detail: null,
    created_at: '2026-12-14T00:00:00.000Z',
  };

  it('accepts a tool name outside toolNameValues', () => {
    expect(parseEventRow({ ...base, tool: FOREIGN_TOOL }).tool).toBe(FOREIGN_TOOL);
  });

  it('accepts a status outside eventStatusValues', () => {
    expect(parseEventRow({ ...base, status: FOREIGN_STATUS }).status).toBe(FOREIGN_STATUS);
  });

  it('still accepts every name this build records', () => {
    for (const name of toolNameValues) {
      expect(parseEventRow({ ...base, tool: name }).tool).toBe(name);
    }
  });

  it('reports an empty tool name as stored instead of failing the read', () => {
    expect(parseEventRow({ ...base, tool: '' }).tool).toBe('');
  });

  it('still rejects a tool column that is not a string', () => {
    expect(() => parseEventRow({ ...base, tool: 42 })).toThrow();
  });

  it('still rejects a status that is not a string', () => {
    expect(() => parseEventRow({ ...base, status: 42 })).toThrow();
  });
});
