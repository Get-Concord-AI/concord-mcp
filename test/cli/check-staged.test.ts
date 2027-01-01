import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from '@commander-js/extra-typings';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerCheckCommand } from '../../src/cli/commands/check.js';
import { openContext } from '../../src/cli/context.js';
import { ensureMachineKey, writeCredentials } from '../../src/cloud/settings.js';
import { handleClaimWork } from '../../src/tools/claim-work.js';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe', timeout: 10_000 });
}

function addWorktree(repo: string, linked: string): void {
  git(
    repo,
    '-c',
    'user.email=test@example.test',
    '-c',
    'user.name=Test',
    'commit',
    '--allow-empty',
    '-qm',
    'init',
  );
  git(repo, 'worktree', 'add', '-q', linked);
}

async function check(...args: string[]): Promise<string> {
  const program = new Command();
  registerCheckCommand(program);
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync(['check', '--staged', ...args], { from: 'user' });
    return [...stdout.mock.calls, ...stderr.mock.calls]
      .map(([message]) => String(message))
      .join('');
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe('concord check --staged', () => {
  let root: string;
  let repo: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'concord-staged-'));
    repo = join(root, 'main');
    mkdirSync(repo);
    vi.stubEnv('CONCORD_REPO_ROOT', repo);
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    git(repo, 'init', '-q');
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('checks only staged paths before the first commit and skips an empty index', async () => {
    writeFileSync(join(repo, 'untracked.ts'), 'new');
    expect(await check()).toContain('No staged files');
    expect(existsSync(join(repo, '.concord'))).toBe(false);
    git(repo, 'add', 'untracked.ts');
    expect(await check()).toContain('OK: none of the 1 file(s)');
    expect(process.exitCode).not.toBe(1);
  });

  it('checks both sides of a staged rename against shared claims in a linked worktree', async () => {
    const linked = join(root, 'linked');
    writeFileSync(join(repo, 'old name.ts'), 'original');
    writeFileSync(join(repo, 'other.ts'), 'original');
    git(repo, 'add', '.');
    addWorktree(repo, linked);
    git(linked, 'mv', 'old name.ts', 'new name.ts');
    writeFileSync(join(linked, 'other.ts'), 'unstaged');

    const { repos } = openContext(repo);
    try {
      handleClaimWork(repos, {
        task_id: 'T1',
        title: 'Rename',
        expected_files: ['old name.ts', 'new name.ts', 'other.ts'],
      });
    } finally {
      repos.db.close();
    }
    vi.stubEnv('CONCORD_REPO_ROOT', linked);
    expect(await check('--task', 'T1')).toContain('OK: none of the 2 file(s)');
    expect(process.exitCode).not.toBe(1);
    const output = await check();
    expect(output).toContain('same file(s): new name.ts, old name.ts');
    expect(output).not.toContain('other.ts');
    expect(process.exitCode).toBe(1);
  });

  it.each(['CLAUDE_PROJECT_DIR', 'DEVIN_PROJECT_DIR'])(
    'checks the current worktree when %s points to its primary checkout',
    async (variable) => {
      const linked = join(root, 'linked');
      addWorktree(repo, linked);
      const src = join(linked, 'src');
      mkdirSync(src);
      writeFileSync(join(src, 'page.ts'), 'changed');
      git(linked, 'add', 'src/page.ts');
      const { repos } = openContext(repo);
      try {
        handleClaimWork(repos, { task_id: 'T1', title: 'Page', expected_files: ['src/page.ts'] });
      } finally {
        repos.db.close();
      }

      vi.spyOn(process, 'cwd').mockReturnValue(src);
      vi.stubEnv('CLAUDE_PROJECT_DIR', undefined);
      vi.stubEnv('DEVIN_PROJECT_DIR', undefined);
      vi.stubEnv(variable, repo);
      // --repo and --workspace both set CONCORD_REPO_ROOT.
      expect(await check()).toContain('No staged files');
      vi.stubEnv('CONCORD_REPO_ROOT', undefined);
      expect(await check()).toContain('same file(s): src/page.ts');
      expect(process.exitCode).toBe(1);
    },
  );

  it('keeps a project selection from outside its repository', async () => {
    writeFileSync(join(repo, 'page.ts'), 'new');
    git(repo, 'add', 'page.ts');
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('CONCORD_REPO_ROOT', undefined);
    vi.stubEnv('DEVIN_PROJECT_DIR', undefined);
    vi.stubEnv('CLAUDE_PROJECT_DIR', repo);
    expect(await check()).toContain('OK: none of the 1 file(s)');
  });

  it('rejects explicit paths with --staged', async () => {
    expect(await check('file.ts')).toContain('Use either --staged or explicit file paths');
    expect(process.exitCode).toBe(1);
  });

  it('fails without creating a store outside Git', async () => {
    vi.stubEnv('CONCORD_REPO_ROOT', root);
    expect(await check()).toContain('Cannot read staged files');
    expect(process.exitCode).toBe(1);
    expect(existsSync(join(root, '.concord'))).toBe(false);
  });

  it('skips Git and local state on linked machines', async () => {
    vi.stubEnv('CONCORD_REPO_ROOT', root);
    writeCredentials(process.env, { apiUrl: 'https://api.concord.test', apiKey: 'test-only' });
    ensureMachineKey(process.env, () => 'test-machine');
    expect(await check()).toContain('covers local Concord only');
    expect(process.exitCode).not.toBe(1);
  });
});
