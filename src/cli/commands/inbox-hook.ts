import { existsSync } from 'node:fs';

import { endCloudSession } from '../../cloud/reservations.js';
import { recordTurn } from '../../config/session-activity.js';
import { recordHookFailure } from '../../config/session-diagnostics.js';
import { resolveRepoRoot } from '../../config/paths.js';
import { resolveStore } from '../../workspaces/store.js';
import { resolveAgentId } from '../agent-identity.js';
import { cloudAccess, HOOK_TIMEOUT_MS } from './cloud-inbox.js';
import { turnFromHook } from './hook-turn.js';
import { isSubagentHook, observeHookEvent, parseObservedHook } from './inbox-observe.js';
import { defaultWaiterDir, supersedeWaiter } from './inbox-rewake.js';

/**
 * Env pinned to the hook payload's project dir, for the providers whose
 * generic hook path needs it. Vibe inherits its launcher's environment, which
 * can carry a stale `CLAUDE_PROJECT_DIR` or `CONCORD_REPO_ROOT` pointing at
 * another checkout; the payload's `cwd` is the session's real project, so it
 * wins for repo-root resolution. Other providers must not be pinned here —
 * a Claude Code session that `cd`s into another checkout still belongs to the
 * workspace it registered in, and pinning would drain and acknowledge the
 * wrong inbox. Kiro and Hermes pin inside their own hook handlers instead.
 */
export function payloadPinnedEnv(
  hookPayload: string | undefined,
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (provider !== 'vibe') return env;
  if (hookPayload === undefined) return env;
  const cwd = parseObservedHook(hookPayload)?.cwd;
  if (cwd === undefined || cwd.trim() === '') return env;
  return { ...env, CONCORD_REPO_ROOT: cwd };
}

/**
 * Whether hooks here have a workspace to serve. A repository's own store must
 * already exist; the machine-wide store counts as soon as global mode chooses
 * it, since a session's first hook can run before its MCP server creates it.
 */
export function workspaceExists(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const store = resolveStore(resolveRepoRoot(cwd, env), env);
    return store.kind === 'global' || existsSync(store.databasePath);
  } catch {
    return false;
  }
}

/**
 * What `inbox observe` does with the hook payload already read — apart from
 * stdin so tests can drive it. The plugin runs this on SessionStart,
 * UserPromptSubmit, PreToolUse, Notification and SessionEnd in every
 * repository once installed, so nothing here may ever fail the hook: an
 * identity that does not resolve or a store that cannot open is logged at
 * most, never thrown.
 */
export async function observeInboxHook(
  payload: string,
  options: { readonly agent?: string | undefined; readonly provider: string },
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<void> {
  // The waiter claim is plain local state, so SessionEnd cleanup runs for
  // cloud sessions too — before the access check below would return. An
  // ended cloud session's waiter would otherwise keep renewing its lease
  // and drain batches into stderr nothing reads. Only the session's own end
  // counts: a subagent's says nothing about the session's waiter.
  const earlyHook = parseObservedHook(payload);
  const turn =
    earlyHook === undefined || isSubagentHook(earlyHook) ? undefined : turnFromHook(earlyHook);
  if (turn !== undefined) {
    try {
      const agentId = resolveAgentId(options.agent, env, {
        kind: options.provider,
        hookPayload: payload,
      });
      recordTurn(agentId, turn, env);
      if (turn === 'ended') supersedeWaiter(agentId, defaultWaiterDir(env));
    } catch {
      // Never fail the hook: a waiter left armed expires with its lease.
    }
  }
  try {
    // Vibe's payload names its real project; repo-root resolution follows it.
    const pinnedEnv = payloadPinnedEnv(payload, options.provider, env);
    const access = cloudAccess(cwd, { timeoutMs: HOOK_TIMEOUT_MS }, pinnedEnv);
    if (access.kind === 'unusable') return;
    if (access.kind === 'cloud' ? turn !== 'ended' : !workspaceExists(cwd, pinnedEnv)) return;
    const agentId = resolveAgentId(options.agent, env, {
      kind: options.provider,
      hookPayload: payload,
    });
    if (access.kind === 'cloud') {
      await endCloudSession(access.runtime, agentId, env);
      return;
    }
    const context = await import('../context.js');
    observeHookEvent(context.openContext(cwd, pinnedEnv).repos, agentId, payload, options.provider);
  } catch (error) {
    recordHookFailure(error instanceof Error ? error.message : String(error), env);
    // Never fail the hook: a missed observation only leaves a message unseen.
    process.stderr.write(
      `Concord: could not record hook event: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}
