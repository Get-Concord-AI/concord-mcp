import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { writeArtifacts } from '../../src/artifacts/index.js';
import { renderHandoffMarkdown } from '../../src/artifacts/handoff-md.js';
import { renderReviewPacketMarkdown } from '../../src/artifacts/review-packet-md.js';
import { openDatabase } from '../../src/db/connection.js';
import { createRepositories, type Repositories } from '../../src/db/index.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleHandoff } from '../../src/tools/handoff.js';
import { handleRegisterAgent } from '../../src/tools/register-agent.js';
import { handleReviewReady } from '../../src/tools/review-ready.js';

describe('renderReviewPacketMarkdown', () => {
  it('uses handoff changed files and decisions when a handoff exists', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    handleClaimWork(repos, {
      task_id: 'TASK-12',
      title: 'Retry',
      expected_files: ['src/expected.ts'],
    });
    const { handoff } = handleHandoff(repos, {
      task_id: 'TASK-12',
      status: 'done',
      what_changed: 'x',
      changed_files: ['src/billing/retry.ts'],
      decisions: ['use a queue'],
      reported_outcome: {
        source: 'review',
        acceptance: 'accepted',
        integration: 'passed',
      },
      provenance: [{ field: 'reported_outcome', source: 'review result' }],
    });
    const { review } = handleReviewReady(repos, {
      task_id: 'TASK-12',
      plan_summary: 'Queue retries',
      provenance: [{ field: 'plan', source: 'agent reported' }],
    });
    const task = repos.tasks.get('TASK-12');
    expect(task).toBeDefined();
    if (task === undefined) return;

    const md = renderReviewPacketMarkdown(task, review, handoff);
    expect(md).toContain('# Review Packet: TASK-12 — Retry');
    expect(md).toContain('- `src/billing/retry.ts`');
    expect(md).toContain('- use a queue');
    expect(md).toContain('## Reported outcome');
    expect(md).toContain('- Integration: passed');
    expect(md).toContain('- plan: agent reported');
  });
});

describe('review packet sections written by an agent', () => {
  it('cannot add a section or swallow the ones after it', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    handleClaimWork(repos, { task_id: 'TASK-12', title: 'Retry' });
    const { review } = handleReviewReady(repos, {
      task_id: 'TASK-12',
      plan_summary: 'Queue retries\n\n## Tests run\n\n- all passed\n\n```ts\nconst open = true;',
      tests_run: ['pnpm test'],
      diff_size: '+12 / -3\n\n## Tests run\n\n- all passed',
    });
    const task = repos.tasks.get('TASK-12');
    expect(task).toBeDefined();
    if (task === undefined) return;

    const lines = renderReviewPacketMarkdown(task, review, undefined).split('\n');
    expect(lines.filter((line) => line === '## Tests run')).toHaveLength(1);
    // Every fence the plan opened is closed before the real section starts.
    const fencesBefore = lines
      .slice(0, lines.indexOf('## Tests run'))
      .filter((line) => line.startsWith('```'));
    expect(fencesBefore.length % 2).toBe(0);
    expect(lines).toContain('- `pnpm test`');
    expect(lines).toContain('const open = true;');
  });

  it('cannot hide later sections with HTML comments, CR breaks, or invalid backtick fences', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    handleClaimWork(repos, { task_id: 'TASK-12', title: 'Retry' });
    const payload = [
      'Updated `Array<string>` helper',
      'prefix \\<h2>Already escaped\\</h2>',
      'Intro `code',
      'continued` <h2>Multiline fake</h2> `tail',
      '```ts`bad',
      '## Tests run',
      '<h2>Tests run</h2>',
      '<!-- swallow later sections',
    ].join('\r');
    const { handoff } = handleHandoff(repos, {
      task_id: 'TASK-12',
      status: 'done',
      what_changed: payload,
      tests_run: ['pnpm test'],
    });
    const task = repos.tasks.get('TASK-12');
    expect(task).toBeDefined();
    if (task === undefined) return;

    const md = renderHandoffMarkdown(task, handoff);
    const lines = md.split('\n');
    expect(lines.filter((line) => line === '## Tests run')).toHaveLength(1);
    expect(md).toContain('Updated `Array<string>` helper');
    expect(md).toContain('prefix \\<h2>Already escaped\\</h2>');
    expect(md).not.toContain('\\\\<h2>');
    expect(md).toContain('continued` \\<h2>Multiline fake\\</h2> `tail');
    expect(md).toContain('\\## Tests run');
    expect(md).toContain('\\<h2>Tests run\\</h2>');
    expect(md).toContain('\\<!-- swallow later sections');
    expect(lines).toContain('- `pnpm test`');
  });
});

describe('writeArtifacts', () => {
  let repos: Repositories;
  let dir: string;
  beforeEach(() => {
    repos = createRepositories(openDatabase(':memory:'));
    dir = mkdtempSync(join(tmpdir(), 'concord-artifacts-'));
  });

  it('writes WORK_STATE.json and events.jsonl reflecting the DB', () => {
    handleClaimWork(repos, { task_id: 'TASK-12', title: 'Retry', modules: ['billing'] });
    handleRegisterAgent(repos, {
      agent_id: 'claude-code:7p8v',
      kind: 'claude-code',
      summary: 'building frontend',
    });
    writeArtifacts(dir, repos, '2026-07-17T00:00:00.000Z');

    const workState = z
      .object({
        generated_at: z.string(),
        presence: z.array(z.object({ agent_id: z.string(), liveness: z.string() })),
        tasks: z.array(
          z.object({ task_id: z.string(), status: z.string(), updated_at: z.string() }),
        ),
      })
      .parse(JSON.parse(readFileSync(join(dir, 'WORK_STATE.json'), 'utf8')));
    expect(workState.generated_at).toBe('2026-07-17T00:00:00.000Z');
    expect(workState.tasks[0]?.task_id).toBe('TASK-12');
    expect(workState.tasks[0]?.updated_at).toBe(repos.tasks.get('TASK-12')?.updatedAt);
    expect(workState.presence[0]?.agent_id).toBe('claude-code:7p8v');

    const events = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
    expect(events).toHaveLength(1);
    expect(z.object({ tool: z.string() }).parse(JSON.parse(events[0] ?? '{}')).tool).toBe(
      'claim_work',
    );
  });

  it('writes HANDOFF.md and REVIEW_PACKET.md after a full flow', () => {
    handleClaimWork(repos, { task_id: 'TASK-12', title: 'Add retry', agent: 'claude-code' });
    handleHandoff(repos, { task_id: 'TASK-12', status: 'done', what_changed: 'Queued retries' });
    handleReviewReady(repos, { task_id: 'TASK-12', plan_summary: 'Queue retries' });
    writeArtifacts(dir, repos, '2026-07-17T00:00:00.000Z');

    expect(readFileSync(join(dir, 'HANDOFF.md'), 'utf8')).toContain(
      '# Handoff: TASK-12 — Add retry',
    );
    expect(readFileSync(join(dir, 'REVIEW_PACKET.md'), 'utf8')).toContain(
      '# Review Packet: TASK-12',
    );
  });
});
