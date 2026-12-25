import { setTimeout as setTimeoutAsync } from 'node:timers/promises';

import type { AgentIdentity } from '../domain/identity.js';
import { isWorking } from '../domain/reservation.js';
import { leaveNotice, readTurn, recordTurn } from '../config/session-activity.js';
import { FILE_RESERVATIONS, fetchMeta } from './client.js';
import {
  asCloudAgent,
  readAgentState,
  releaseReservations,
  renewReservations,
  type CloudRuntime,
  type Renewal,
} from './runtime.js';

/**
 * Keeps the files of the agents this MCP server serves reserved in Concord
 * Cloud while they work, so that no model has to remember to.
 *
 * The server process runs for as long as the window is open, so its running
 * proves nothing: every renewal first asks whether the agent is working (see
 * `domain/reservation.ts`). An idle session renews nothing and its files expire;
 * so do those of a laptop that slept, since time is read from the clock.
 */

/** How often to look; a turn starting after a pause is renewed within this. */
const LOOK_EVERY_MS = 15_000;
/** Pause after a failed renewal. A reservation outlives several of them. */
const RETRY_MS = 30_000;
/** An API that could not expire reservations may have been updated since. */
const UPDATED_API_MS = 60 * 60_000;
/** The client is closing and will not wait long, so neither does the release. */
const RELEASE_TIMEOUT_MS = 2_000;
/** Of which this much for a renewal under way, which would undo the release. */
const LAST_RENEWAL_MS = 1_000;

/** Calls that reserve files, and so are followed by a renewal at once. */
const RESERVING_TOOLS = new Set(['start_work', 'transfer_work']);

type Agent = Pick<AgentIdentity, 'agentId' | 'kind'>;

interface Kept extends Agent {
  calledAt: number;
  /** When to renew next; undefined while there is nothing to keep. */
  dueAt: number | undefined;
  /** The renewal under way. */
  renewing: Promise<void> | undefined;
  /** How often it started work; a renewal under way may be too early to see the last. */
  starts: number;
  /** Whether this process ever kept the agent's files, and so may free them. */
  served: boolean;
  /** Losses already told, by file and holder. */
  readonly told: Set<string>;
}

export interface ReservationKeeper {
  /** The agent called a Concord tool, which is itself a sign of work. */
  called(agent: Agent, tool: string): void;
  /** Renews whatever is due. Runs on a timer; tests call it themselves. */
  look(): Promise<void>;
  /** The session is over: frees the files of every agent served. */
  close(): Promise<void>;
}

function lostNotice(lost: Renewal['lost']): string {
  const files = lost.map(
    ({ file, heldByTaskKey, heldByAgentKey }) =>
      `${file} (now ${heldByTaskKey}, ${heldByAgentKey ?? 'unassigned'})`,
  );
  return (
    `Concord: your reservation expired while you were not working, and other work has since ` +
    `reserved ${files.join(', ')}. Your task is unchanged. Do not edit these files until you ` +
    `have agreed it with their holder; Concord gives them back to you once they are free.`
  );
}

export function keepReservations(
  runtime: CloudRuntime,
  /** The session's own agent, when the harness says who it is before any call. */
  session: Agent | undefined,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
): ReservationKeeper {
  const agents = new Map<string, Kept>();
  let supported: Promise<boolean> | undefined;
  const closing = new AbortController();

  /** An API from before reservations expired needs no renewals, and would refuse them. */
  const isSupported = (): Promise<boolean> => {
    supported ??= fetchMeta(runtime.apiUrl, runtime.fetch).then((meta) =>
      meta.capabilities.includes(FILE_RESERVATIONS),
    );
    const asked = supported;
    asked.then(
      (yes) => {
        if (!yes) supported = undefined;
      },
      () => {
        supported = undefined;
      },
    );
    return asked;
  };

  const track = ({ agentId, kind }: Agent): Kept => {
    const known = agents.get(agentId);
    if (known !== undefined) return known;
    const kept: Kept = {
      agentId,
      kind,
      calledAt: 0,
      dueAt: 0,
      renewing: undefined,
      starts: 0,
      served: false,
      told: new Set(),
    };
    agents.set(agentId, kept);
    return kept;
  };

  const tellLost = (kept: Kept, lost: Renewal['lost']): void => {
    const current = new Map(lost.map((entry) => [`${entry.file}\n${entry.heldByTaskKey}`, entry]));
    const news = [...current].filter(([key]) => !kept.told.has(key)).map(([, entry]) => entry);
    // A file given back and lost again is news again.
    kept.told.clear();
    for (const key of current.keys()) kept.told.add(key);
    if (news.length > 0) leaveNotice(kept.agentId, lostNotice(news), env);
  };

  const renewOnce = async (kept: Kept): Promise<void> => {
    const { starts } = kept;
    try {
      if (!(await isSupported())) {
        kept.dueAt = now() + UPDATED_API_MS;
        return;
      }
      if (closing.signal.aborted) return;
      kept.served = true;
      const { files, lost, renewAfterSeconds } = await asCloudAgent(
        runtime,
        { agentKey: kept.agentId, kind: kept.kind },
        (agent) => renewReservations(runtime, agent),
      );
      tellLost(kept, lost);
      kept.dueAt = files + lost.length > 0 ? now() + renewAfterSeconds * 1000 : undefined;
      if (kept.starts !== starts) kept.dueAt = 0;
      // The session's hook freed the files meanwhile, and this took them back.
      if (hasEnded(kept)) await release(runtime, kept.agentId);
    } catch {
      kept.dueAt = now() + RETRY_MS;
    }
  };

  const hasEnded = ({ agentId, calledAt }: Kept): boolean => {
    const turn = readTurn(agentId, env);
    return turn?.state === 'ended' && turn.at >= calledAt;
  };

  const renew = async (kept: Kept): Promise<void> => {
    kept.renewing ??= renewOnce(kept).finally(() => {
      kept.renewing = undefined;
    });
    await kept.renewing;
  };

  /**
   * An id the operator chose may be shared by several windows. This one closing
   * must not free what another is working on; idle files expire by themselves.
   */
  const sharedAndWorking = (agentId: string): boolean =>
    agentId === env['CONCORD_AGENT_ID']?.trim() &&
    isWorking({ turn: readTurn(agentId, env), calledAt: 0 }, now());

  const look = async (): Promise<void> => {
    if (closing.signal.aborted) return;
    await Promise.all(
      [...agents.values()]
        .filter(
          (kept) =>
            kept.dueAt !== undefined &&
            kept.dueAt <= now() &&
            isWorking({ turn: readTurn(kept.agentId, env), calledAt: kept.calledAt }, now()),
        )
        .map(renew),
    );
  };

  // A server restarted mid-session has no calls to go by, only the session's turn.
  if (session !== undefined) track(session);
  const timer = setInterval(() => void look(), LOOK_EVERY_MS);
  timer.unref();

  return {
    called(agent, tool) {
      const kept = track(agent);
      kept.calledAt = now();
      kept.served = true;
      if (RESERVING_TOOLS.has(tool)) {
        kept.dueAt ??= 0;
        kept.starts += 1;
      }
      void look();
    },
    look,
    async close() {
      clearInterval(timer);
      closing.abort();
      const inTime = { ...runtime, deadline: Date.now() + RELEASE_TIMEOUT_MS };
      await Promise.race([
        Promise.all([...agents.values()].flatMap(({ renewing }) => renewing ?? [])),
        setTimeoutAsync(LAST_RENEWAL_MS, undefined, { ref: false }),
      ]);
      await Promise.all(
        [...agents.values()]
          .filter((kept) => kept.served && !sharedAndWorking(kept.agentId))
          .map((kept) => release(inTime, kept.agentId)),
      );
    },
  };
}

/** Best effort: files it fails to free expire on their own. */
async function release(runtime: CloudRuntime, agentKey: string): Promise<void> {
  const agent = readAgentState(runtime, agentKey);
  if (agent === undefined) return;
  await releaseReservations(runtime, agent).catch(() => undefined);
}

/** The session's own end, as its hook reports it. */
export async function endCloudSession(
  runtime: CloudRuntime,
  agentKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  recordTurn(agentKey, 'ended', env);
  await release(runtime, agentKey);
}
