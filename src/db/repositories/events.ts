import { z } from 'zod';

import type { ConcordDatabase } from '../connection.js';
import { LOCAL_PROJECT } from '../project-scope-migration.js';
import { parseEventRow, type EventRecord, type EventStatus, type ToolName } from '../rows.js';

/** Input for recording a tool-invocation event (adoption + provenance log). */
export interface NewEvent {
  taskId: string | null;
  tool: ToolName;
  status: EventStatus;
  detail: string | null;
}

export interface EventRepository {
  record(event: NewEvent): EventRecord;
  list(): EventRecord[];
  /** The newest `limit` events, newest first. */
  listRecent(limit: number): EventRecord[];
  listByTask(taskId: string): EventRecord[];
}

const rawListSchema = z.array(z.unknown());

export function createEventRepository(
  db: ConcordDatabase,
  project: string = LOCAL_PROJECT,
): EventRepository {
  const insertStmt = db.prepare(`
    INSERT INTO events (project, task_id, tool, status, detail, created_at)
    VALUES (@project, @task_id, @tool, @status, @detail, @created_at)
  `);
  const getByIdStmt = db.prepare('SELECT * FROM events WHERE id = ?');
  const listStmt = db.prepare(
    'SELECT * FROM events WHERE project = ? ORDER BY created_at ASC, id ASC',
  );
  const listByTaskStmt = db.prepare(
    'SELECT * FROM events WHERE project = ? AND task_id = ? ORDER BY created_at ASC, id ASC',
  );
  const listRecentStmt = db.prepare(
    'SELECT * FROM events WHERE project = ? ORDER BY created_at DESC, id DESC LIMIT ?',
  );

  return {
    record(event) {
      const info = insertStmt.run({
        project,
        task_id: event.taskId,
        tool: event.tool,
        status: event.status,
        detail: event.detail,
        created_at: new Date().toISOString(),
      });
      const raw: unknown = getByIdStmt.get(info.lastInsertRowid);
      if (raw === undefined) {
        throw new Error(`Event ${String(info.lastInsertRowid)} could not be read back`);
      }
      return parseEventRow(raw);
    },
    list() {
      const raw: unknown = listStmt.all(project);
      return rawListSchema.parse(raw).map(parseEventRow);
    },
    listRecent(limit) {
      const raw: unknown = listRecentStmt.all(project, limit);
      return rawListSchema.parse(raw).map(parseEventRow);
    },
    listByTask(taskId) {
      const raw: unknown = listByTaskStmt.all(project, taskId);
      return rawListSchema.parse(raw).map(parseEventRow);
    },
  };
}
