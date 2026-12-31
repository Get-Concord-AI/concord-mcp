import type { CloudRuntime } from '../../cloud/runtime.js';
import type { Repositories } from '../../db/index.js';
import type { AgentIdentity } from '../../domain/identity.js';
import { createHarnessHooks } from './harness-hooks.js';
import { CRUSH_SESSION_IDENTITY } from './session-start-message.js';

/**
 * Crush hooks (`crush.json`). Crush gives hooks its session id but not MCP
 * servers, and drops SessionStart context: the session registers there, and
 * its first successful tool result carries the identity briefing and drains
 * the inbox, as every later one does. A failed tool result shows the briefing
 * and waiting messages too (so a `start_work` without an id gets the id back)
 * but consumes neither: Crush drops that output when a call is cancelled.
 */

export const CRUSH_HOOK_EVENTS = [
  'crush-session-start',
  'crush-post-tool-use',
  'crush-post-tool-use-failure',
  'crush-session-end',
] as const;
export type CrushHookEvent = (typeof CRUSH_HOOK_EVENTS)[number];

const hooks = createHarnessHooks({
  kind: 'crush',
  sessionIdentity: CRUSH_SESSION_IDENTITY,
  repoRoot: (env) => env['CRUSH_PROJECT_DIR'] ?? process.cwd(),
  briefOn: 'first-tool-use',
  // An inherited CONCORD_REPO_ROOT must not pick another workspace.
  pinRepoRoot: true,
  busyTurnEvents: true,
  toolFailureEvent: true,
});

export function isCrushHookEvent(event: string): event is CrushHookEvent {
  return CRUSH_HOOK_EVENTS.some((known) => known === event);
}

export function handleLocalCrushHook(
  repos: Repositories,
  identity: AgentIdentity,
  repoRoot: string,
  event: CrushHookEvent,
  env: NodeJS.ProcessEnv = process.env,
  sessionId?: string,
): string {
  return hooks.handleLocalHook(repos, identity, repoRoot, event, env, sessionId);
}

export function handleCloudCrushHook(
  runtime: CloudRuntime,
  identity: AgentIdentity,
  cwd: string,
  event: CrushHookEvent,
  env: NodeJS.ProcessEnv = process.env,
  sessionId?: string,
): Promise<string> {
  return hooks.handleCloudHook(runtime, identity, cwd, event, env, sessionId);
}

export function runCrushHook(
  event: CrushHookEvent,
  rawJson: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return hooks.run(event, rawJson, env);
}
