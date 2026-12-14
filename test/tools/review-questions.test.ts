import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleReviewReady } from '../../src/tools/review-ready.js';
import { handleUpdateTask } from '../../src/tools/update-task.js';

describe('review packet questions', () => {
  let repos: Repositories;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
    handleClaimWork(repos, { task_id: 'TASK-1', title: 'Retry payments', agent: 'codex' });
  });

  function openQuestions(): string[] {
    return repos.taskUpdates.listOpenQuestions('TASK-1').map((question) => question.content);
  }

  it('records each open question as a question update with an id', () => {
    handleReviewReady(repos, {
      task_id: 'TASK-1',
      plan_summary: 'Queue retries',
      open_questions: ['Keep the v1 API?', 'Ship behind a flag?'],
    });

    const questions = repos.taskUpdates.listOpenQuestions('TASK-1');
    expect(questions.map((question) => question.content)).toEqual([
      'Keep the v1 API?',
      'Ship behind a flag?',
    ]);
    expect(questions.every((question) => question.kind === 'question')).toBe(true);
    expect(questions.every((question) => question.agent === 'codex')).toBe(true);
  });

  it('does not ask an open question twice when a packet is recorded again', () => {
    handleReviewReady(repos, {
      task_id: 'TASK-1',
      plan_summary: 'Queue retries',
      open_questions: ['Keep the v1 API?', 'Keep the v1 API?'],
    });
    handleReviewReady(repos, {
      task_id: 'TASK-1',
      plan_summary: 'Queue retries, second pass',
      open_questions: ['Keep the v1 API?', 'Log every retry?'],
    });

    expect(openQuestions()).toEqual(['Keep the v1 API?', 'Log every retry?']);
  });

  it('keeps the packet text as recorded while answers resolve the records', () => {
    const { review } = handleReviewReady(repos, {
      task_id: 'TASK-1',
      plan_summary: 'Queue retries',
      open_questions: ['Keep the v1 API?'],
    });
    const [question] = repos.taskUpdates.listOpenQuestions('TASK-1');
    if (question === undefined) throw new Error('expected one open question');

    handleUpdateTask(repos, {
      task_id: 'TASK-1',
      kind: 'answer',
      content: 'Yes, until 2.0.',
      answers: question.id,
    });

    expect(openQuestions()).toEqual([]);
    expect(repos.reviews.latestForTask('TASK-1')?.openQuestions).toEqual(review.openQuestions);
  });
});
