import type { RecordedTurn } from '../config/session-activity.js';
import type { AgentRecord, TaskRecord } from '../db/index.js';
import { CLAIMED_STATUSES } from './overlap.js';
import { isLeaseExpired } from './presence.js';

/**
 * How long files stay reserved for an agent, judged by whether it is working
 * and never by whether its session is merely open: an idle window, an inbox
 * monitor or an MCP server left running says nothing about the work.
 */

const MINUTE_MS = 60 * 1000;

/** How long an agent that stopped keeps its files, so that a short pause costs it nothing. */
const IDLE_MS = 15 * MINUTE_MS;

/**
 * How long a turn may run without a sign of life and still count as working. A
 * test run, a build or a long think fires no hook until it is over. An
 * interrupted turn fires none either, so this cannot be unlimited.
 */
const SILENT_WORK_MS = 60 * MINUTE_MS;

/**
 * How long an agent's work keeps the files of a task it does not itself touch.
 * Agents leave tasks open and carry on with the next one, so only the task
 * touched last is taken to be what they are doing. The cloud judges alike.
 */
const LAST_TOUCHED_MS = 72 * 60 * MINUTE_MS;
const OTHER_TASKS_MS = 4 * 60 * MINUTE_MS;

/** What is known of an agent's activity; `turn` is absent for a harness without hooks. */
export interface Activity {
  readonly turn: RecordedTurn | undefined;
  /** When it last called Concord itself, in ms since the epoch; 0 for never. */
  readonly calledAt: number;
}

/** A call made after the turn was reported over means that another has begun. */
function midTurn({ turn, calledAt }: Activity): boolean {
  return turn === undefined || turn.state === 'working' || calledAt > turn.at;
}

function lastSign({ turn, calledAt }: Activity): number {
  return Math.max(turn?.at ?? 0, calledAt);
}

/** Whether the agent is working now, so that its reservations should be renewed. */
export function isWorking(activity: Activity, now: number): boolean {
  return midTurn(activity) && now < lastSign(activity) + SILENT_WORK_MS;
}

/** Until when the agent's files are reserved, where nothing renews them (local mode). */
function reservedUntil(activity: Activity): number {
  if (midTurn(activity)) return lastSign(activity) + SILENT_WORK_MS;
  const { turn } = activity;
  return turn?.state === 'idle' ? turn.at + IDLE_MS : 0;
}

/**
 * Whether a local task still reserves its declared scope. Its holder's last
 * sign of work decides, unless the task has a lease someone set on purpose.
 */
export function reservesScope(
  task: TaskRecord,
  holder: AgentRecord | undefined,
  turn: RecordedTurn | undefined,
  /** Whether it is the task its holder touched last, of all it ever held. */
  lastTouched: boolean,
  now: number,
): boolean {
  if (!CLAIMED_STATUSES.has(task.status)) return false;
  if (task.leaseExpiresAt !== null) return !isLeaseExpired(task.leaseExpiresAt, now);
  const keptFor = lastTouched ? LAST_TOUCHED_MS : OTHER_TASKS_MS;
  if (now >= Date.parse(task.updatedAt) + keptFor) return false;
  const calledAt = Math.max(
    Date.parse(task.updatedAt),
    holder?.activityAt == null ? 0 : Date.parse(holder.activityAt),
  );
  return now < reservedUntil({ turn, calledAt });
}

/** Review that has waited longer than this has been merged or dropped, whatever its task says. */
const REVIEW_MS = 14 * 24 * 60 * MINUTE_MS;

/** Whether the task's finished work may still be unmerged, so a change to its files may conflict. */
export function isPendingReview(task: TaskRecord, now: number): boolean {
  return task.status === 'review_ready' && now < Date.parse(task.updatedAt) + REVIEW_MS;
}
