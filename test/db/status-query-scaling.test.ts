import { describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';

const baseTask = {
  title: 'Task',
  owner: null,
  agent: 'codex',
  branch: null,
  worktree: null,
  expectedFiles: [],
  modules: [],
  domains: [],
  riskTags: [],
  notes: null,
  parentTaskId: null,
  agentId: null,
};

const baseReview = {
  planSummary: 'plan',
  testsRun: [],
  diffSize: null,
  guardrailsChecked: [],
  assumptions: [],
  openQuestions: [],
  provenance: [],
};

describe('status query scaling repositories', () => {
  it('lists only requested task statuses while preserving task order', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    repos.tasks.create({ ...baseTask, taskId: 'ACTIVE', status: 'active' });
    repos.tasks.create({ ...baseTask, taskId: 'DONE', status: 'complete' });
    repos.tasks.create({ ...baseTask, taskId: 'REVIEW', status: 'review_ready' });

    expect(
      repos.tasks.listByStatuses(['active', 'review_ready']).map((task) => task.taskId),
    ).toEqual(['ACTIVE', 'REVIEW']);
    expect(repos.tasks.listByStatuses([])).toEqual([]);
  });

  it('loads open questions for multiple tasks in one repository call', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    repos.tasks.create({ ...baseTask, taskId: 'A', status: 'review_ready' });
    repos.tasks.create({ ...baseTask, taskId: 'B', status: 'review_ready' });
    const ask = (taskId: string, content: string) =>
      repos.taskUpdates.create({ taskId, kind: 'question', content, agent: null });

    ask('B', 'B first');
    const resolved = ask('A', 'A resolved');
    ask('A', 'A open');
    const answer = repos.taskUpdates.create({
      taskId: 'A',
      kind: 'answer',
      content: 'done',
      agent: null,
      answers: resolved.id,
    });
    repos.taskUpdates.markResolved(resolved.id, answer.id, answer.createdAt);

    expect(
      repos.taskUpdates
        .listOpenQuestionsForTasks(['A', 'B', 'A'])
        .map((question) => [question.taskId, question.content]),
    ).toEqual([
      ['A', 'A open'],
      ['B', 'B first'],
    ]);
    expect(repos.taskUpdates.listOpenQuestionsForTasks([])).toEqual([]);
  });

  it('keeps open questions ordered by task across query chunks', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    const taskIds = Array.from({ length: 501 }, (_, index) => `T${String(index).padStart(3, '0')}`);
    for (const taskId of taskIds) {
      repos.tasks.create({ ...baseTask, taskId, status: 'review_ready' });
    }
    // Ask the last task first, so its row would lead if chunks were only appended.
    for (const taskId of [...taskIds].reverse()) {
      repos.taskUpdates.create({ taskId, kind: 'question', content: taskId, agent: null });
    }

    const ordered = repos.taskUpdates
      .listOpenQuestionsForTasks([...taskIds].reverse())
      .map((question) => question.taskId);
    expect(ordered).toEqual(taskIds);
  });

  it('loads the latest review for multiple tasks in one repository call', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    repos.tasks.create({ ...baseTask, taskId: 'A', status: 'review_ready' });
    repos.tasks.create({ ...baseTask, taskId: 'B', status: 'review_ready' });

    repos.reviews.create({ ...baseReview, taskId: 'A', planSummary: 'A old' });
    repos.reviews.create({ ...baseReview, taskId: 'B', planSummary: 'B latest' });
    repos.reviews.create({ ...baseReview, taskId: 'A', planSummary: 'A latest' });

    const latest = repos.reviews.latestForTasks(['A', 'B']);
    expect(latest.map((review) => [review.taskId, review.planSummary])).toEqual([
      ['A', 'A latest'],
      ['B', 'B latest'],
    ]);
    expect(repos.reviews.latestForTasks([])).toEqual([]);
  });

  it('bounds latest-review query parameters across large worksets', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    repos.tasks.create({ ...baseTask, taskId: 'FIRST', status: 'review_ready' });
    repos.tasks.create({ ...baseTask, taskId: 'LAST', status: 'review_ready' });
    repos.reviews.create({ ...baseReview, taskId: 'FIRST', planSummary: 'first review' });
    repos.reviews.create({ ...baseReview, taskId: 'LAST', planSummary: 'last review' });

    const taskIds = [
      'LAST',
      ...Array.from({ length: 1_200 }, (_, index) => `MISSING-${String(index)}`),
      'FIRST',
      'LAST',
    ];

    expect(repos.reviews.latestForTasks(taskIds).map((review) => review.taskId)).toEqual([
      'FIRST',
      'LAST',
    ]);
  });
});
