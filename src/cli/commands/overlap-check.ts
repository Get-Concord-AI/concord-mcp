import type { Repositories } from '../../db/index.js';
import {
  CLAIMED_STATUSES,
  entryCoversFile,
  normalizeClaimEntry,
  pathKey,
  type OverlapPathOptions,
  type OverlapWarning,
} from '../../domain/overlap.js';
import { resolvePathsFromCheckout } from '../../workspaces/overlap-paths.js';

/**
 * Collisions between the given files and OTHER active tasks' claimed paths.
 * This is the client-agnostic primitive behind edit-time enforcement: a
 * PreToolUse hook (Claude Code), a git pre-commit hook, or CI can call it to
 * find out whether the files about to change are already claimed by someone
 * else. `selfTaskId` excludes your own claim so you are not flagged against
 * yourself.
 *
 * Unlike claim-time overlap detection (which also warns on shared
 * directories/modules/domains), this gate fires only for files claimed
 * directly or through a directory claim. Paths compare case-insensitively when
 * `options.platform` is win32 or darwin; callers pass `process.platform`.
 */
export function checkFileOverlaps(
  repos: Repositories,
  files: readonly string[],
  selfTaskId?: string,
  options: Pick<OverlapPathOptions, 'platform'> = {},
): OverlapWarning[] {
  const { platform } = options;
  const claimKey = (entry: string): string => (entry === '.' ? '.' : pathKey(entry, platform));
  const byKey = new Map<string, string>();
  for (const file of files.map(normalizeClaimEntry)) {
    const key = claimKey(file);
    if (file !== '' && !byKey.has(key)) byKey.set(key, file);
  }
  const wanted = [...byKey.values()];
  const checkingRoot = byKey.has('.');
  const otherClaims = repos.tasks
    .list()
    .filter((task) => CLAIMED_STATUSES.has(task.status) && task.taskId !== selfTaskId);
  const pathOptions: OverlapPathOptions = {
    platform,
    pathsFromCheckout: resolvePathsFromCheckout(
      repos.checkoutRoot,
      [wanted, ...otherClaims.map((task) => task.expectedFiles)],
      // When checking `.`, resolve absolute paths inside claimed tasks too.
      checkingRoot ? undefined : wanted,
    ),
  };

  const isCheckoutRoot = (entry: string): boolean =>
    checkingRoot && pathOptions.pathsFromCheckout?.get(entry) === '';

  const warnings: OverlapWarning[] = [];
  for (const task of otherClaims) {
    const claimedEntries = task.expectedFiles
      .map(normalizeClaimEntry)
      .filter((entry) => entry !== '');
    const shared = claimedEntries.filter(
      (entry) => byKey.has(claimKey(entry)) || isCheckoutRoot(entry),
    );
    const sharedKeys = new Set(shared.map(claimKey));
    const covered = wanted.filter(
      (file) =>
        !sharedKeys.has(claimKey(file)) &&
        task.expectedFiles.some((entry) => entryCoversFile(entry, file, pathOptions)),
    );
    const rootCovered = checkingRoot
      ? claimedEntries.filter(
          (entry) => !sharedKeys.has(claimKey(entry)) && entryCoversFile('.', entry, pathOptions),
        )
      : [];
    const reasons: string[] = [];
    if (shared.length > 0) {
      const unique = [...new Set(shared)].sort((a, b) => a.localeCompare(b));
      reasons.push(`same file(s): ${unique.join(', ')}`);
    }
    if (covered.length > 0) {
      reasons.push(
        `inside claimed directory: ${covered.sort((a, b) => a.localeCompare(b)).join(', ')}`,
      );
    }
    if (rootCovered.length > 0) {
      const unique = [...new Set(rootCovered)].sort((a, b) => a.localeCompare(b));
      reasons.push(
        `directory claim covers file(s): ${unique.map((entry) => `. -> ${entry}`).join(', ')}`,
      );
    }
    if (reasons.length > 0) {
      warnings.push({ taskId: task.taskId, title: task.title, reasons, kinds: ['same_file'] });
    }
  }
  return warnings;
}
