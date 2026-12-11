import { receiverActive } from '../../domain/delivery.js';
import { geminiMonitorContext } from '../../domain/gemini-monitor.js';
import { hookSessionId } from '../../domain/identity.js';
import { resolveAgentId } from '../agent-identity.js';
import { cloudAccess, HOOK_TIMEOUT_MS, watching } from './cloud-inbox.js';
import { workspaceExists } from './inbox-hook.js';
import { eventName, isSubagentHook, parseObservedHook } from './inbox-observe.js';
import { takeListenerNudge } from './listener-nudge-cooldown.js';

/** Gemini's BeforeAgent hook runs once per prompt and adds tagged hook context.
 * A live receiver lease suppresses reminders; an expired one lets a later
 * prompt recover a dead monitor, at most once per cooldown. No idle wake is possible without that monitor.
 */
export async function runGeminiMonitorHook(
  payload: string,
  cwd = process.cwd(),
  env = process.env,
  now = Date.now(),
): Promise<string> {
  const hook = parseObservedHook(payload);
  if (
    hook === undefined ||
    eventName(hook) !== 'BeforeAgent' ||
    isSubagentHook(hook) ||
    hookSessionId(payload) === undefined
  ) {
    return '{}';
  }
  const access = cloudAccess(cwd, { timeoutMs: HOOK_TIMEOUT_MS }, env);
  if (access.kind === 'unusable') return '{}';
  if (access.kind === 'local' && !workspaceExists(cwd, env)) return '{}';
  const agentId = resolveAgentId(undefined, env, { kind: 'gemini', hookPayload: payload });
  const receiverIsActive =
    access.kind === 'cloud'
      ? watching(access.runtime, agentId)
      : await localReceiverActive(cwd, env, agentId);
  if (receiverIsActive || !takeListenerNudge(agentId, env, now)) return '{}';
  return geminiMonitorContext(agentId, false);
}

async function localReceiverActive(
  cwd: string,
  env: NodeJS.ProcessEnv,
  agentId: string,
): Promise<boolean> {
  const { openContext } = await import('../context.js');
  return receiverActive(openContext(cwd, env).repos.agentEndpoints.getByAgent(agentId));
}
