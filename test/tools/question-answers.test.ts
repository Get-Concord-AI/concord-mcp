import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleUpdateTask } from '../../src/tools/update-task.js';
import { handleUpdateWork } from '../../src/tools/workflow.js';
import type { AgentMessageDispatcher } from '../../src/tools/agent-messages.js';

const OWNER = 'agent:owner';
const REVIEWER = 'agent:reviewer';

describe('answering a question by id', () => {
  let repos: Repositories;
  let question: number;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
    handleRegisterAgent(repos, { agent_id: OWNER, kind: 'codex' });
    handleRegisterAgent(repos, { agent_id: REVIEWER, kind: 'claude-code' });
    handleClaimWork(repos, { task_id: 'TASK-1', title: 'Retry payments', agent_id: OWNER });
    question = handleUpdateTask(repos, {
      task_id: 'TASK-1',
      kind: 'question',
      content: 'Should retries be capped?',
      agent_id: REVIEWER,
    }).update.id;
  });

  function answer(content: string, answers: number | undefined, agentId = OWNER): number {
    return handleUpdateTask(repos, {
      task_id: 'TASK-1',
      kind: 'answer',
      content,
      agent_id: agentId,
      answers,
    }).update.id;
  }

  it('links the answer and resolves the question', () => {
    const answerId = answer('Yes, three attempts.', question);

    expect(repos.taskUpdates.get(answerId)?.answers).toBe(question);
    const resolved = repos.taskUpdates.get(question);
    expect(resolved?.resolvedBy).toBe(answerId);
    expect(resolved?.resolvedAt).not.toBeNull();
    expect(repos.taskUpdates.listOpenQuestions('TASK-1')).toEqual([]);
  });

  it('keeps a question open after an answer that does not name it', () => {
    answer('Probably, will confirm.', undefined);

    expect(repos.taskUpdates.listOpenQuestions('TASK-1').map((open) => open.id)).toEqual([
      question,
    ]);
  });

  it('lets a registered agent other than the owner answer a named question', () => {
    const answerId = answer('Capped at three.', question, REVIEWER);

    expect(repos.taskUpdates.get(question)?.resolvedBy).toBe(answerId);
  });

  it('still keeps unnamed answers to the owner', () => {
    expect(() => answer('Capped at three.', undefined, REVIEWER)).toThrow(
      `Agent ${REVIEWER} cannot record answer for TASK-1`,
    );
  });

  it('links later answers to a resolved question without changing who resolved it', () => {
    const first = answer('Yes, three attempts.', question);
    const second = answer('Three, with backoff.', question, REVIEWER);

    expect(repos.taskUpdates.get(second)?.answers).toBe(question);
    expect(repos.taskUpdates.get(question)?.resolvedBy).toBe(first);
    expect(
      repos.taskUpdates
        .listByTask('TASK-1')
        .filter((update) => update.answers === question)
        .map((update) => update.id),
    ).toEqual([first, second]);
  });

  it('rejects answers on a kind other than answer', () => {
    expect(() =>
      handleUpdateTask(repos, {
        task_id: 'TASK-1',
        kind: 'decision',
        content: 'Cap at three',
        agent_id: OWNER,
        answers: question,
      }),
    ).toThrow('answers applies only to answer updates, not decision.');
  });

  it('rejects a missing question, one on another task, or an update that is not a question', () => {
    expect(() => answer('Nothing to answer.', 9999)).toThrow(
      'Question 9999 is not recorded on TASK-1.',
    );

    handleClaimWork(repos, { task_id: 'TASK-2', title: 'Invoices', agent_id: OWNER });
    const elsewhere = handleUpdateTask(repos, {
      task_id: 'TASK-2',
      kind: 'question',
      content: 'Round per line?',
      agent_id: OWNER,
    }).update.id;
    expect(() => answer('Other task.', elsewhere)).toThrow(
      `Question ${String(elsewhere)} is not recorded on TASK-1.`,
    );

    const decision = handleUpdateTask(repos, {
      task_id: 'TASK-1',
      kind: 'decision',
      content: 'Use a queue',
      agent_id: OWNER,
    }).update.id;
    expect(() => answer('Not a question.', decision)).toThrow(
      `Update ${String(decision)} has kind 'decision', not 'question'.`,
    );
  });

  it('accepts answers through update_work record and refuses it on prompts', async () => {
    const dispatcher: AgentMessageDispatcher = {
      deliver: () => Promise.reject(new Error('no live delivery in this test')),
    };
    const result = await handleUpdateWork(
      repos,
      {
        task_id: 'TASK-1',
        kind: 'answer',
        content: 'Three attempts.',
        agent_id: OWNER,
        answers: question,
      },
      dispatcher,
    );
    if (!('update' in result)) throw new Error('expected a recorded update');
    expect(result.update.answers).toBe(question);

    expect(() =>
      handleUpdateWork(
        repos,
        {
          operation: 'prompt',
          content: 'Ping',
          agent_id: OWNER,
          to_agent_id: REVIEWER,
          idempotency_key: 'k-1',
          answers: question,
        },
        dispatcher,
      ),
    ).toThrow('supersedes, supersede_reason, answers and reopens work only with operation record');
  });
});

describe('reopening a resolved question', () => {
  let repos: Repositories;
  let question: number;

  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
    handleRegisterAgent(repos, { agent_id: OWNER, kind: 'codex' });
    handleRegisterAgent(repos, { agent_id: REVIEWER, kind: 'claude-code' });
    handleClaimWork(repos, { task_id: 'TASK-1', title: 'Retry payments', agent_id: OWNER });
    question = handleUpdateTask(repos, {
      task_id: 'TASK-1',
      kind: 'question',
      content: 'Should retries be capped?',
      agent_id: REVIEWER,
    }).update.id;
  });

  function record(kind: 'question' | 'answer' | 'decision', content: string, extra: object) {
    return handleUpdateTask(repos, {
      task_id: 'TASK-1',
      kind,
      content,
      agent_id: REVIEWER,
      ...extra,
    }).update;
  }

  function resolve(id: number): number {
    return record('answer', 'Yes, three attempts.', { answers: id }).id;
  }

  it('opens a follow-up linked to the resolved question, which keeps its answer', () => {
    const answerId = resolve(question);

    const followUp = record('question', 'Three still floods the queue; cap at two?', {
      reopens: question,
    });

    expect(followUp.reopens).toBe(question);
    expect(repos.taskUpdates.get(question)?.resolvedBy).toBe(answerId);
    expect(repos.taskUpdates.listOpenQuestions('TASK-1').map((open) => open.id)).toEqual([
      followUp.id,
    ]);
  });

  it('lets the follow-up be answered and reopened in turn', () => {
    resolve(question);
    const followUp = record('question', 'Cap at two?', { reopens: question }).id;
    resolve(followUp);

    const again = record('question', 'Two breaks checkout; back to three?', {
      reopens: followUp,
    }).id;

    expect(repos.taskUpdates.listOpenQuestions('TASK-1').map((open) => open.id)).toEqual([again]);
  });

  it('refuses to reopen a question that is still open, or one already reopened', () => {
    expect(() => record('question', 'Again?', { reopens: question })).toThrow(
      `Question ${String(question)} is still open; answer it instead.`,
    );

    resolve(question);
    const followUp = record('question', 'Cap at two?', { reopens: question }).id;
    expect(() => record('question', 'Cap at one?', { reopens: question })).toThrow(
      `Question ${String(question)} is already reopened by ${String(followUp)}.`,
    );
  });

  it('rejects reopens on a kind other than question, or on a missing question', () => {
    resolve(question);
    expect(() => record('decision', 'Cap at two', { reopens: question, agent_id: OWNER })).toThrow(
      'reopens applies only to question updates, not decision.',
    );
    expect(() => record('question', 'Nothing here?', { reopens: 9999 })).toThrow(
      'Question 9999 is not recorded on TASK-1.',
    );
  });
});
