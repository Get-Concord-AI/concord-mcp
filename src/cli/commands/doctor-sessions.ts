import { resolveIdentity } from '../../domain/identity.js';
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
  env: NodeJS.ProcessEnv,
  sessions: readonly SessionHealth[],
  now: number,
): string[] {
  const identity = resolveIdentity(env);
  if (identity !== undefined) {
    const session = sessions.find((entry) => entry.agentId === identity.agentId);
    const lastSeen = session?.lastSeen;
    return [
      'This session',
      lastSeen === undefined
        ? `  registered   no     ${NO_REGISTRATION}`
        : `  registered   yes    ${identity.agentId}, seen ${String(Math.max(0, Math.floor((now - Date.parse(lastSeen)) / 1000)))}s ago`,
      session !== undefined && session.claims === undefined
        ? '  claimed      unknown; retry doctor when connected'
        : session?.claims?.length
          ? `  claimed      yes    ${session.claims.join(', ')}`
          : `  claimed      no     ${NO_CLAIM}`,
      session?.wakeable ? '  wakeable     yes' : `  wakeable     no     ${NO_WAKE}`,
      `  version      ${versionLine(identity.agentId, env)}`,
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

export function localSessionLines(
  repos: Repositories | undefined,
  env: NodeJS.ProcessEnv,
  now = Date.now(),
): string[] {
  const identity = resolveIdentity(env);
  const tasks = repos?.tasks.list() ?? [];
  const sessions = (repos?.agents.list() ?? [])
    .filter((agent) => identity?.agentId === agent.agentId || isPresent(agent, now))
    .map((agent) => ({
      agentId: agent.agentId,
      lastSeen: agent.lastSeen,
      claims: tasks
        .filter((task) => task.agentId === agent.agentId && CLAIMED_STATUSES.has(task.status))
        .map((task) => task.taskId),
      wakeable:
        receiverActive(repos?.agentEndpoints.getByAgent(agent.agentId), now) ||
        waiterActive(agent.agentId, defaultWaiterDir(env), now),
    }));
  return sessionLines(env, sessions, now);
}
