import { resolveIdentity } from '../../domain/identity.js';
import { resolveLiveAgent } from '../live-identity.js';
import { receiverActive } from '../../domain/delivery.js';
import { isPresent } from '../../domain/presence.js';
import { CLAIMED_STATUSES } from '../../domain/overlap.js';
import { sessionVersion } from '../../config/session-diagnostics.js';
import { VERSION } from '../../version.js';
import type { Repositories } from '../../db/index.js';
import { defaultWaiterDir, waiterActive } from './inbox-rewake.js';

interface SessionHealth {
  agentId: string;
  lastSeen: string | undefined;
  claims: string[] | undefined;
  wakeable: boolean;
}

const NO_CLAIM = 'no task; call start_work before editing';
const NO_WAKE =
  'no listener running; messages wait for the next turn. Restart the session or start its supported monitor';
const NO_REGISTRATION = 'run a session-start hook or call start_work';

function versionLine(agentId: string, env: NodeJS.ProcessEnv): string {
  const server = sessionVersion(agentId, env);
  const hook = sessionVersion(agentId, env, 'hook');
  const version = server ?? hook;
  if (version === undefined)
    return `unknown (CLI ${VERSION}; restart the session to report its version)`;
  const source = server === undefined ? ' (hook; server version unknown)' : '';
  const mismatch = version !== VERSION || (hook !== undefined && hook !== VERSION);
  const hookDetail =
    server !== undefined && hook !== undefined && server !== hook ? `; hook ${hook}` : '';
  return `${version}${source}${mismatch ? ` (mismatch: CLI ${VERSION}${hookDetail}; restart the session)` : ''}`;
}

export function sessionLines(
  currentAgentId: string | undefined,
  env: NodeJS.ProcessEnv,
  sessions: readonly SessionHealth[],
  now: number,
): string[] {
  if (currentAgentId !== undefined) {
    const session = sessions.find((entry) => entry.agentId === currentAgentId);
    const lastSeen = session?.lastSeen;
    return [
      'This session',
      lastSeen === undefined
        ? `  registered   no     ${NO_REGISTRATION}`
        : `  registered   yes    ${currentAgentId}, seen ${String(Math.max(0, Math.floor((now - Date.parse(lastSeen)) / 1000)))}s ago`,
      session !== undefined && session.claims === undefined
        ? '  claimed      unknown; retry doctor when connected'
        : session?.claims?.length
          ? `  claimed      yes    ${session.claims.join(', ')}`
          : `  claimed      no     ${NO_CLAIM}`,
      session?.wakeable ? '  wakeable     yes' : `  wakeable     no     ${NO_WAKE}`,
      `  version      ${versionLine(currentAgentId, env)}`,
    ];
  }
  return [
    'Sessions',
    ...(sessions.length === 0
      ? ['  none present']
      : sessions.map(
          (session) =>
            `  ${session.agentId}   registered   ${session.claims === undefined ? 'claimed unknown (retry doctor when connected)' : session.claims.join(', ') || `claimed no (${NO_CLAIM})`}   ${session.wakeable ? 'wakeable' : `wakeable no (${NO_WAKE})`}   version ${versionLine(session.agentId, env)}`,
        )),
  ];
}

/** The session running doctor, following a `/resume` or `/clear` the environment predates. */
function currentAgent(
  repos: Repositories | undefined,
  env: NodeJS.ProcessEnv,
  repoRoot: string | undefined,
): string | undefined {
  const own = resolveIdentity(env)?.agentId;
  if (own === undefined || repos === undefined || repoRoot === undefined) return own;
  return resolveLiveAgent(repos, undefined, env, repoRoot).agentId;
}

export function localSessionLines(
  repos: Repositories | undefined,
  env: NodeJS.ProcessEnv,
  now = Date.now(),
  repoRoot?: string,
): string[] {
  const current = currentAgent(repos, env, repoRoot);
  const tasks = repos?.tasks.list() ?? [];
  const sessions = (repos?.agents.list() ?? [])
    .map((agent) => ({
      agent,
      wakeable:
        receiverActive(repos?.agentEndpoints.getByAgent(agent.agentId), now) ||
        waiterActive(agent.agentId, defaultWaiterDir(env), now),
    }))
    // A session something can still wake is here, however long it has been idle.
    .filter(({ agent, wakeable }) => current === agent.agentId || wakeable || isPresent(agent, now))
    .map(({ agent, wakeable }) => ({
      agentId: agent.agentId,
      lastSeen: agent.lastSeen,
      claims: tasks
        .filter((task) => task.agentId === agent.agentId && CLAIMED_STATUSES.has(task.status))
        .map((task) => task.taskId),
      wakeable,
    }));
  return sessionLines(current, env, sessions, now);
}
