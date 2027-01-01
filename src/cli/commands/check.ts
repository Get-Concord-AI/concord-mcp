import { spawnSync } from 'node:child_process';

import type { Command } from '@commander-js/extra-typings';

import { linkedMachine } from '../../cloud/target.js';
import { findRepoRoot, resolveCheckoutRoot, resolveRepoRoot } from '../../config/paths.js';
import type { OverlapWarning } from '../../domain/overlap.js';
import { checkFileOverlaps } from './overlap-check.js';

export { checkFileOverlaps } from './overlap-check.js';

/** Human-readable result for `concord check`. */
export function renderCheck(files: readonly string[], overlaps: readonly OverlapWarning[]): string {
  if (files.length === 0) {
    return 'No files to check. Usage: concord check [--task <id>] <file>...';
  }
  if (overlaps.length === 0) {
    return `OK: none of the ${String(files.length)} file(s) overlap another active task.`;
  }
  const lines = [
    `Overlap: files you are about to edit collide with ${String(overlaps.length)} active task(s):`,
  ];
  for (const overlap of overlaps) {
    lines.push(`  - ${overlap.taskId} (${overlap.title}): ${overlap.reasons.join('; ')}`);
  }
  return lines.join('\n');
}

// A harness may keep pointing at the primary checkout after a cd into a linked
// worktree. Use the current index within that workspace, unless explicitly pinned.
function stagedCheckEnv(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env['CONCORD_REPO_ROOT']?.trim()) return env;
  if (!env['CLAUDE_PROJECT_DIR'] && !env['DEVIN_PROJECT_DIR']) return env;
  if (findRepoRoot(cwd) !== resolveRepoRoot(cwd, env)) return env;
  return { ...env, CLAUDE_PROJECT_DIR: undefined, DEVIN_PROJECT_DIR: undefined };
}

/** Read the selected worktree's index, even when Concord shares its store with the primary checkout. */
function stagedFiles(checkoutRoot: string): string[] | undefined {
  // NUL preserves path boundaries. Disabling rename detection checks both the old and new paths.
  const result = spawnSync(
    'git',
    ['diff', '--cached', '--name-only', '-z', '--no-renames', '--no-relative', '--'],
    {
      cwd: checkoutRoot,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? result.stderr.trim().split('\n').find(Boolean);
    process.stderr.write(`Cannot read staged files: ${reason ?? 'git diff failed'}\n`);
    process.exitCode = 1;
    return undefined;
  }
  return result.stdout.split('\0').filter(Boolean);
}

export function registerCheckCommand(program: Command): void {
  program
    .command('check [files...]')
    .description(
      'Check whether files you are about to edit overlap another active task (for hooks/CI)',
    )
    .option('-t, --task <id>', "your own task id, so its own claim isn't flagged as an overlap")
    .option('--staged', 'check paths staged for commit in the selected Git worktree')
    .action(async (paths, options) => {
      // Never a failure: hooks wrap this as `concord check … || exit 2`, and a
      // linked machine must not have every edit denied. The cloud reports
      // overlaps from start_work instead.
      if (linkedMachine(process.env) !== undefined) {
        process.stderr.write(
          'This machine works through Concord Cloud, which reports overlaps from start_work; ' +
            '`concord check` covers local Concord only.\n',
        );
        return;
      }
      if (options.staged && paths.length > 0) {
        process.stderr.write('Use either --staged or explicit file paths.\n');
        process.exitCode = 1;
        return;
      }
      const cwd = process.cwd();
      const env = options.staged ? stagedCheckEnv(cwd, process.env) : process.env;
      const files = options.staged ? stagedFiles(resolveCheckoutRoot(cwd, env)) : paths;
      if (files === undefined) return;
      if (options.staged && files.length === 0) {
        process.stdout.write('No staged files to check.\n');
        return;
      }
      const { openContext } = await import('../context.js');
      const { repos } = openContext(cwd, env);
      try {
        const overlaps = checkFileOverlaps(repos, files, options.task, {
          platform: process.platform,
        });
        process.stdout.write(`${renderCheck(files, overlaps)}\n`);
        if (overlaps.length > 0) {
          // Non-zero so a hook/CI can block. Claude Code PreToolUse hooks treat
          // exit code 2 as "deny"; wrap as `concord check ... || exit 2` there.
          process.exitCode = 1;
        }
      } finally {
        repos.db.close();
      }
    });
}
