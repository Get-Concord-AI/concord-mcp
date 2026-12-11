import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { listCloudTasks, readAgentState, type CloudRuntime } from '../../cloud/runtime.js';
import { repoRelative } from '../../cloud/session.js';
import { findRepoRoot, resolveCheckoutRoot, resolveRepoRoot } from '../../config/paths.js';
import type { Repositories } from '../../db/index.js';
import { CLAIMED_STATUSES } from '../../domain/overlap.js';
import { userConcordDir } from '../../config/user-config.js';
import {
  eventName,
  isSubagentHook,
  parseObservedHook,
  type ObservedHook,
} from './inbox-observe.js';

export const REMINDER_FORMATS: readonly string[] = ['post-tool-use', 'gemini-after-tool', 'vibe'];

export function hasLocalClaim(repos: Repositories, agentId: string): boolean {
  return repos.tasks.listByStatuses([...CLAIMED_STATUSES]).some((task) => task.agentId === agentId);
}

/**
 * A missing identity cannot prove an agent has no claim. The listing is one
 * page, most recently updated first, so it holds any claim still being worked.
 */
export async function hasCloudClaim(runtime: CloudRuntime, agentKey: string): Promise<boolean> {
  const holder = readAgentState(runtime, agentKey)?.agentId;
  if (holder === undefined) return true;
  const tasks = await listCloudTasks(runtime);
  return tasks.some(
    (task) =>
      task.agentId === holder && [...CLAIMED_STATUSES].some((status) => status === task.status),
  );
}

export const CLAIM_REMINDER =
  'Concord: you edited files without a work claim. Call start_work with your task and expected files (load the tool first if needed).';

const MARKER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Drops the markers of sessions too old to still be editing. */
function pruneMarkers(dir: string): void {
  try {
    const cutoff = Date.now() - MARKER_RETENTION_MS;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
    }
  } catch {
    // Another hook may be pruning too; a leftover marker is harmless.
  }
}

/**
 * Whether the hook names an edited file outside this project, such as a scratch
 * file. An edit that names none counts as inside, as does one in another
 * worktree of the same repository.
 */
function editsElsewhere(hook: ObservedHook, cwd: string, env: NodeJS.ProcessEnv): boolean {
  const file = hook.tool_input?.file_path ?? hook.tool_input?.notebook_path;
  if (file === undefined || !isAbsolute(file)) return false;
  const repoRoot = resolveRepoRoot(cwd, env);
  const checkoutRoot = resolveCheckoutRoot(cwd, env);
  return (
    isAbsolute(repoRelative({ repoRoot, checkoutRoot }, file)) &&
    findRepoRoot(dirname(file)) !== repoRoot
  );
}

/** Fail open, including concurrent post-tool invocations. Only explicit file
 * editing tools count; arbitrary shell commands are not reliable edit evidence.
 */
export async function claimReminder(
  payload: string | undefined,
  session: string | null,
  provider: string,
  hasClaim: () => boolean | Promise<boolean>,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<string | undefined> {
  try {
    // Grok presents hook output as user messages, not trusted hook context.
    if (!['claude-code', 'codex', 'vibe', 'gemini'].includes(provider)) return undefined;
    if (payload === undefined || session === null) return undefined;
    const hook = parseObservedHook(payload);
    if (
      hook === undefined ||
      isSubagentHook(hook) ||
      !['PostToolUse', 'AfterTool'].includes(eventName(hook) ?? '')
    )
      return undefined;
    if (
      ![
        'Edit',
        'Write',
        'MultiEdit',
        'NotebookEdit',
        'apply_patch',
        'write_file',
        'edit_file',
        'replace',
        'search_replace',
      ].includes(hook.tool_name ?? '')
    )
      return undefined;
    // It must not use up the one reminder the project's own edits get.
    if (editsElsewhere(hook, cwd, env)) return undefined;
    const dir = join(userConcordDir(env), 'claim-reminders');
    const key = createHash('sha256')
      .update(provider + ':' + session)
      .digest('hex');
    const marker = join(dir, key);
    if (existsSync(marker)) return undefined;
    const claimed = await hasClaim();
    // Settled either way by the first edit: a claimed session would otherwise
    // look its claim up again, over the network, on every edit it makes.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(marker, '', { flag: 'wx', mode: 0o600 });
    pruneMarkers(dir);
    return claimed ? undefined : CLAIM_REMINDER;
  } catch {
    return undefined;
  }
}
