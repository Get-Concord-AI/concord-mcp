import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { migrations } from '../../src/db/schema.js';

const NOW = '2026-12-01T10:00:00.000Z';

/** A store file left at schema version 22, before questions had ids. */
function version22Store(): { filename: string; legacy: Database.Database } {
  const filename = join(mkdtempSync(join(tmpdir(), 'concord-022-')), 'concord.db');
  const legacy = new Database(filename);
  migrations.slice(0, 22).forEach((migration, index) => {
    legacy.exec(migration);
    legacy.pragma(`user_version = ${String(index + 1)}`);
  });
  return { filename, legacy };
}

function insertTask(legacy: Database.Database, taskId: string, status: string): void {
  legacy
    .prepare(
      `INSERT INTO tasks (project, task_id, title, status, agent, created_at, updated_at)
       VALUES ('', ?, 'Title', ?, 'claude-code', ?, ?)`,
    )
    .run(taskId, status, NOW, NOW);
}

function insertReview(legacy: Database.Database, taskId: string, questions: string[]): void {
  legacy
    .prepare(
      `INSERT INTO reviews (project, task_id, plan_summary, open_questions, created_at)
       VALUES ('', ?, 'Plan', ?, ?)`,
    )
    .run(taskId, JSON.stringify(questions), NOW);
}

describe('migration 023: resolvable questions', () => {
  it('turns the latest review questions of review-ready tasks into open question records', () => {
    const { filename, legacy } = version22Store();
    insertTask(legacy, 'TASK-1', 'review_ready');
    insertReview(legacy, 'TASK-1', ['Superseded packet question?']);
    insertReview(legacy, 'TASK-1', ['Keep the v1 API?', 'Ship behind a flag?']);
    insertTask(legacy, 'TASK-2', 'complete');
    insertReview(legacy, 'TASK-2', ['Already finished work?']);
    legacy.close();

    const repos = createRepositories(openDatabase(filename));

    const open = repos.taskUpdates.listOpenQuestions('TASK-1');
    expect(open.map((question) => question.content)).toEqual([
      'Keep the v1 API?',
      'Ship behind a flag?',
    ]);
    expect(open.every((question) => question.agent === 'claude-code')).toBe(true);
    expect(open.every((question) => question.createdAt === NOW)).toBe(true);
    expect(repos.taskUpdates.listOpenQuestions('TASK-2')).toEqual([]);
  });

  it('reuses a question already asked and records a repeated wording once', () => {
    const { filename, legacy } = version22Store();
    insertTask(legacy, 'TASK-1', 'review_ready');
    legacy
      .prepare(
        `INSERT INTO task_updates (project, task_id, kind, content, agent, created_at)
         VALUES ('', 'TASK-1', 'question', 'Keep the v1 API?', 'codex', ?)`,
      )
      .run(NOW);
    insertReview(legacy, 'TASK-1', ['Keep the v1 API?', 'Log retries?', 'Log retries?']);
    legacy.close();

    const repos = createRepositories(openDatabase(filename));

    expect(
      repos.taskUpdates.listOpenQuestions('TASK-1').map((question) => question.content),
    ).toEqual(['Keep the v1 API?', 'Log retries?']);
  });

  it('leaves existing updates unlinked and unresolved', () => {
    const { filename, legacy } = version22Store();
    insertTask(legacy, 'TASK-1', 'active');
    legacy
      .prepare(
        `INSERT INTO task_updates (project, task_id, kind, content, agent, created_at)
         VALUES ('', 'TASK-1', 'answer', 'Yes.', 'codex', ?)`,
      )
      .run(NOW);
    legacy.close();

    const [answer] = createRepositories(openDatabase(filename)).taskUpdates.listByTask('TASK-1');
    expect(answer).toMatchObject({
      kind: 'answer',
      answers: null,
      resolvedBy: null,
      reopens: null,
    });
  });
});
