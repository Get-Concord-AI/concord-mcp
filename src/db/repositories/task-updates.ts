import { z } from 'zod';

import type { ConcordDatabase } from '../connection.js';
import { LOCAL_PROJECT } from '../project-scope-migration.js';
import { parseTaskUpdateRow, type TaskUpdateKind, type TaskUpdateRecord } from '../rows.js';

export interface NewTaskUpdate {
  taskId: string;
  kind: TaskUpdateKind;
  content: string;
  agent: string | null;
  /** For an answer: the question it answers. */
  answers?: number | undefined;
  /** For a follow-up question: the resolved question it reopens. */
  reopens?: number | undefined;
}

export interface TaskUpdateRepository {
  create(update: NewTaskUpdate): TaskUpdateRecord;
  get(id: number): TaskUpdateRecord | undefined;
  listByTask(taskId: string): TaskUpdateRecord[];
  /** Replaces an active decision. Throws if it was already replaced, so no link is overwritten. */
  markSuperseded(id: number, supersededBy: number, reason: string | null, at: string): void;
  /** Resolves an open question. Throws if it was already resolved, so no link is overwritten. */
  markResolved(id: number, resolvedBy: number, at: string): void;
  /** Questions on a task that no answer has resolved yet, oldest first. */
  listOpenQuestions(taskId: string): TaskUpdateRecord[];
  /** Open questions across several tasks in one call, ordered by task then age. */
  listOpenQuestionsForTasks(taskIds: readonly string[]): TaskUpdateRecord[];
  /** The follow-up question that reopened a question, if one did. */
  findReopening(questionId: number): TaskUpdateRecord | undefined;
}

const rawListSchema = z.array(z.unknown());
const OPEN_QUESTION_QUERY_CHUNK_SIZE = 500;

export function createTaskUpdateRepository(
  db: ConcordDatabase,
  project: string = LOCAL_PROJECT,
): TaskUpdateRepository {
  const insertStmt = db.prepare(`
    INSERT INTO task_updates (project, task_id, kind, content, agent, answers, reopens, created_at)
    VALUES (@project, @task_id, @kind, @content, @agent, @answers, @reopens, @created_at)
  `);
  const getByIdStmt = db.prepare('SELECT * FROM task_updates WHERE id = ?');
  const getForProjectStmt = db.prepare('SELECT * FROM task_updates WHERE project = ? AND id = ?');
  const listByTaskStmt = db.prepare(
    'SELECT * FROM task_updates WHERE project = ? AND task_id = ? ORDER BY created_at ASC, id ASC',
  );
  const markSupersededStmt = db.prepare(`
    UPDATE task_updates
    SET superseded_by = @superseded_by, supersede_reason = @reason, superseded_at = @at
    WHERE project = @project AND id = @id AND superseded_by IS NULL
  `);
  const findReopeningStmt = db.prepare(
    'SELECT * FROM task_updates WHERE project = ? AND reopens = ? ORDER BY id ASC LIMIT 1',
  );
  const markResolvedStmt = db.prepare(`
    UPDATE task_updates
    SET resolved_by = @resolved_by, resolved_at = @at
    WHERE project = @project AND id = @id AND kind = 'question' AND resolved_by IS NULL
  `);
  const listOpenQuestionsStmt = db.prepare(`
    SELECT * FROM task_updates
    WHERE project = ? AND task_id = ? AND kind = 'question' AND resolved_by IS NULL
    ORDER BY created_at ASC, id ASC
  `);

  return {
    create(update) {
      const info = insertStmt.run({
        project,
        task_id: update.taskId,
        kind: update.kind,
        content: update.content,
        agent: update.agent,
        answers: update.answers ?? null,
        reopens: update.reopens ?? null,
        created_at: new Date().toISOString(),
      });
      const raw: unknown = getByIdStmt.get(info.lastInsertRowid);
      if (raw === undefined) {
        throw new Error(`Task update ${String(info.lastInsertRowid)} could not be read back`);
      }
      return parseTaskUpdateRow(raw);
    },
    get(id) {
      const raw: unknown = getForProjectStmt.get(project, id);
      return raw === undefined ? undefined : parseTaskUpdateRow(raw);
    },
    listByTask(taskId) {
      const raw: unknown = listByTaskStmt.all(project, taskId);
      return rawListSchema.parse(raw).map(parseTaskUpdateRow);
    },
    markSuperseded(id, supersededBy, reason, at) {
      const info = markSupersededStmt.run({
        project,
        id,
        superseded_by: supersededBy,
        reason,
        at,
      });
      if (info.changes !== 1) {
        throw new Error(`Decision ${String(id)} was already superseded; nothing was recorded.`);
      }
    },
    markResolved(id, resolvedBy, at) {
      const info = markResolvedStmt.run({ project, id, resolved_by: resolvedBy, at });
      if (info.changes !== 1) {
        throw new Error(`Question ${String(id)} was already resolved; nothing was recorded.`);
      }
    },
    listOpenQuestions(taskId) {
      const raw: unknown = listOpenQuestionsStmt.all(project, taskId);
      return rawListSchema.parse(raw).map(parseTaskUpdateRow);
    },
    listOpenQuestionsForTasks(taskIds) {
      const uniqueTaskIds = [...new Set(taskIds)];
      const questions: TaskUpdateRecord[] = [];
      for (
        let offset = 0;
        offset < uniqueTaskIds.length;
        offset += OPEN_QUESTION_QUERY_CHUNK_SIZE
      ) {
        const chunk = uniqueTaskIds.slice(offset, offset + OPEN_QUESTION_QUERY_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const raw: unknown = db
          .prepare(
            `SELECT * FROM task_updates
             WHERE project = ? AND task_id IN (${placeholders})
               AND kind = 'question' AND resolved_by IS NULL
             ORDER BY task_id ASC, created_at ASC, id ASC`,
          )
          .all(project, ...chunk);
        questions.push(...rawListSchema.parse(raw).map(parseTaskUpdateRow));
      }
      // Each chunk is sorted on its own; sort the whole list so the order holds
      // across chunk boundaries.
      return questions.sort(
        (a, b) =>
          a.taskId.localeCompare(b.taskId) || a.createdAt.localeCompare(b.createdAt) || a.id - b.id,
      );
    },
    findReopening(questionId) {
      const raw: unknown = findReopeningStmt.get(project, questionId);
      return raw === undefined ? undefined : parseTaskUpdateRow(raw);
    },
  };
}
