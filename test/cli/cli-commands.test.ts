import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/db/connection.js';
import { createRepositories } from '../../src/db/index.js';
import { runDoctor, runDoctorCommand } from '../../src/cli/commands/doctor.js';
import { runExportMarkdown } from '../../src/cli/commands/export.js';
import { runHandoffPacket } from '../../src/cli/commands/handoff.js';
import { runReviewPacket } from '../../src/cli/commands/review-packet.js';
import { buildAdoption } from '../../src/domain/adoption.js';
import { openRepositories } from '../../src/db/index.js';
import { packagedPath } from '../../src/install/adapters/links.js';
import { claudeSkillsPluginPath } from '../../src/install/claude-plugin.js';
import { CONCORD_INSTRUCTION_VERSION } from '../../src/install/instructions.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';
import { handleHandoff } from '../../src/tools/handoff.js';
import { handleReviewReady } from '../../src/tools/review-ready.js';

function seededRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'concord-cli2-'));
  mkdirSync(join(dir, '.git'));
  const repos = openRepositories(join(dir, '.concord', 'concord.db'));
  handleClaimWork(repos, { task_id: 'TASK-12', title: 'Add retry', agent: 'claude-code' });
  handleHandoff(repos, { task_id: 'TASK-12', status: 'done', what_changed: 'Queued retries' });
  handleReviewReady(repos, {
    task_id: 'TASK-12',
    plan_summary: 'Queue retries',
    open_questions: ['Sync or queued?'],
  });
  return dir;
}

describe('buildAdoption', () => {
  it('reports which tools were called per task', () => {
    const repos = createRepositories(openDatabase(':memory:'));
    handleClaimWork(repos, { task_id: 'TASK-1', title: 'A' });
    handleClaimWork(repos, { task_id: 'TASK-2', title: 'B' });
    handleHandoff(repos, { task_id: 'TASK-1', status: 'done', what_changed: 'x' });

    const adoption = buildAdoption(repos.events.list());
    const one = adoption.find((a) => a.taskId === 'TASK-1');
    const two = adoption.find((a) => a.taskId === 'TASK-2');
    expect(one).toEqual({
      taskId: 'TASK-1',
      startWork: true,
      finishWork: true,
      reviewReady: false,
    });
    expect(two).toEqual({
      taskId: 'TASK-2',
      startWork: true,
      finishWork: false,
      reviewReady: false,
    });
  });

  it('does not count a failed call as adoption', () => {
    // Failure events exist now — a refused call leaves a trace like any other.
    // Adoption means the stage happened, not that it was attempted and refused.
    const repos = createRepositories(openDatabase(':memory:'));
    repos.events.record({
      taskId: 'TASK-1',
      tool: 'claim_work',
      status: 'error',
      detail: 'the claim was refused',
    });
    repos.events.record({ taskId: 'TASK-1', tool: 'update_task', status: 'success', detail: null });
    handleClaimWork(repos, { task_id: 'TASK-2', title: 'B' });

    const adoption = buildAdoption(repos.events.list());
    const one = adoption.find((a) => a.taskId === 'TASK-1');
    const two = adoption.find((a) => a.taskId === 'TASK-2');
    expect(one).toEqual({
      taskId: 'TASK-1',
      startWork: false,
      finishWork: false,
      reviewReady: false,
    });
    expect(two?.startWork).toBe(true);
  });
});

describe('CLI read/export commands', () => {
  let dir: string;
  beforeEach(() => {
    dir = seededRepo();
  });

  // Deliberately minimal: nothing from process.env leaks into the report.
  // No harness on PATH, so doctor skips every executable probe: the report
  // stays fast and identical on machines with many agent CLIs installed.
  function doctorEnv(home = join(dir, 'home')): NodeJS.ProcessEnv {
    return { HOME: home, USERPROFILE: home, PATH: join(home, 'bin') };
  }

  it('prints a handoff packet for a task', () => {
    expect(runHandoffPacket(dir, 'TASK-12')).toContain('# Handoff: TASK-12 — Add retry');
  });

  it('explains when a handoff is missing', () => {
    expect(runHandoffPacket(dir, 'TASK-NONE')).toContain('No task TASK-NONE');
  });

  it('explains how to record a handoff for an existing task', () => {
    const repos = openRepositories(join(dir, '.concord', 'concord.db'));
    handleClaimWork(repos, { task_id: 'TASK-EMPTY', title: 'Await handoff' });

    expect(runHandoffPacket(dir, 'TASK-EMPTY')).toBe(
      'No handoff recorded for TASK-EMPTY. Ask the agent to call finish_work with outcome: "handoff".',
    );
  });

  it('prints a review packet for a task', () => {
    const out = runReviewPacket(dir, 'TASK-12');
    expect(out).toContain('# Review Packet: TASK-12');
    expect(out).toContain('Sync or queued?');
  });

  it('explains how to create a review packet for an existing task', () => {
    const repos = openRepositories(join(dir, '.concord', 'concord.db'));
    handleClaimWork(repos, { task_id: 'TASK-EMPTY', title: 'Await review' });

    expect(runReviewPacket(dir, 'TASK-EMPTY')).toBe(
      'No review packet for TASK-EMPTY. Ask the agent to call finish_work with outcome: "review_ready".',
    );
  });

  it('exports all artifacts to disk', () => {
    const written = runExportMarkdown(dir);
    expect(written).toContain('REVIEW_PACKET.md');
    expect(existsSync(join(dir, '.concord', 'REVIEW_PACKET.md'))).toBe(true);
  });

  it('doctor reports schema version and adoption', async () => {
    const report = await runDoctor(dir, doctorEnv());
    expect(report).toContain('schema v21, expected v21');
    expect(report).toContain('TASK-12');
    expect(report).toContain('start_work: yes');
    // The resolved workspace path is surfaced so agents don't have to hunt for it.
    expect(report).toContain('repo root');
    expect(report).toContain(join(dir, '.concord'));
  });

  it('doctor reports stale generated Concord instructions', async () => {
    writeFileSync(
      join(dir, 'AGENTS.md'),
      '<!-- concord:start -->\n## Concord\nOld tool instructions\n<!-- concord:end -->\n',
    );

    expect(await runDoctor(dir, doctorEnv())).toContain('instructions stale -> AGENTS.md');
  });

  it('doctor ignores generic headings and reports invalid instruction paths', async () => {
    writeFileSync(join(dir, 'AGENTS.md'), '## Concord\nHuman-authored project notes\n');
    mkdirSync(join(dir, 'CLAUDE.md'));

    const report = await runDoctor(dir, doctorEnv());
    expect(report).not.toContain('stale -> AGENTS.md');
    expect(report).toContain('instructions unreadable -> CLAUDE.md');
  });

  it('doctor requires the workflow marker inside the generated block', async () => {
    writeFileSync(
      join(dir, 'AGENTS.md'),
      `<!-- concord:workflow-version=${CONCORD_INSTRUCTION_VERSION} -->\n` +
        '<!-- concord:start -->\n## Concord\nOld generated instructions\n<!-- concord:end -->\n',
    );

    expect(await runDoctor(dir, doctorEnv())).toContain('instructions stale -> AGENTS.md');
  });

  it('doctor fails on a dangling Claude plugin link and --fix re-points it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-doctor-home-'));
    // No harness on PATH, so only the link decides whether doctor passes.
    const env = { ...doctorEnv(home), CLAUDE_CONFIG_DIR: join(home, '.claude') };
    const link = claudeSkillsPluginPath(env);
    // Independent of where this checkout lives, including under /tmp.
    const lasting = (): boolean => false;
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
    symlinkSync(
      join(home, 'deleted-scratchpad'),
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const before = await runDoctorCommand(dir, env, {
      moduleUrl: import.meta.url,
      isEphemeral: lasting,
    });
    expect(before.healthy).toBe(false);
    expect(before.output).toContain(`link:     ${link} -> ${join(home, 'deleted-scratchpad')}`);

    const fixed = await runDoctorCommand(dir, env, {
      fix: true,
      moduleUrl: import.meta.url,
      isEphemeral: lasting,
    });
    expect(fixed.output).toContain(`Repaired claude-code: ${link}`);
    expect(readlinkSync(link)).toBe(packagedPath(import.meta.url, ['plugin', 'concord-relay']));
    expect(fixed.healthy).toBe(true);
  });
});
