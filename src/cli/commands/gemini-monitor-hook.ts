import { receiverActive } from '../../domain/delivery.js';
import { geminiMonitorContext } from '../../domain/gemini-monitor.js';
import { hookSessionId } from '../../domain/identity.js';
import { resolveAgentId } from '../agent-identity.js';
import { cloudAccess, HOOK_TIMEOUT_MS, watching } from './cloud-inbox.js';
import { workspaceExists } from './inbox-hook.js';
import { eventName, isSubagentHook, parseObservedHook } from './inbox-observe.js';

/** Gemini's BeforeAgent hook runs once per prompt and adds tagged hook context.
 * A live receiver lease suppresses reminders; an expired one lets the next
 * prompt recover a dead monitor. No idle wake is possible without that monitor.
 */
export async function runGeminiMonitorHook(
  payload: string,
  cwd = process.cwd(),
  env = process.env,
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
  if (access.kind === 'cloud') {
    return geminiMonitorContext(agentId, watching(access.runtime, agentId));
  }
  const { openContext } = await import('../context.js');
  const endpoint = openContext(cwd, env).repos.agentEndpoints.getByAgent(agentId);
  return geminiMonitorContext(agentId, receiverActive(endpoint));
}
