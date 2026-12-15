import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { userConcordDir } from '../../config/user-config.js';
import { renderMonitorLines, type DeliverableMessage } from '../../domain/pull-inbox.js';

/**
 * Idle wakeup for Claude Code sessions an embedding app drives through the
 * Claude Agent SDK (Conductor, for one).
 *
 * The relay plugin's native monitor wakes an idle interactive session, but the
 * SDK never starts plugin monitors, so an SDK-hosted session would sit on a
 * message until its user typed. Claude Code's `asyncRewake` hooks run in the
 * background and, on exit code 2, wake the model with their stderr even when
 * the session is idle. The plugin arms one at every Stop: it waits for this
 * agent's next message, prints it, and exits 2. Not at SessionStart: an SDK
 * session does not finish starting until its SessionStart hooks exit, async or
 * not, so a waiter there would hold it forever. An SDK host always opens a
 * session with a prompt, so the first Stop follows at once.
 *
 * Each Stop starts a new waiter while the last one may still be waiting, so a
 * waiter records itself as the session's newest and stands down (exit 0,
 * which wakes nothing) as soon as a newer one takes its place.
 */

/** Exit code that makes an `asyncRewake` hook wake the model. */
export const REWAKE_EXIT_CODE = 2;
/** How often a waiter checks whether a newer one has replaced it. */
const SUPERSEDED_CHECK_MS = 1_000;
const WAITER_LEASE_MS = 5_000;

/**
 * One file per agent, holding the beating waiter's token: a waiter killed
 * before it can clean up leaves a file the next one reuses.
 */
function signalPath(path: string): string {
  return `${path}.live`;
}

/** A fresh waiter signal, distinct from the native monitor heartbeat. */
export function waiterActive(
  agentId: string,
  dir: string = defaultWaiterDir(process.env),
  now = Date.now(),
): boolean {
  const path = claimPath(agentId, dir);
  const token = readClaim(path);
  if (token === undefined) return false;
  try {
    const signal = signalPath(path);
    return readClaim(signal) === token && now - statSync(signal).mtimeMs < WAITER_LEASE_MS;
  } catch {
    return false;
  }
}

/**
 * Whether this Claude Code process is hosted by the Agent SDK, where plugin
 * monitors never run. Interactive sessions (`cli`) keep their native monitor,
 * and a second receiver would only race it; `-p` runs (`sdk-cli`) are
 * one-shot, and Claude Code kills their async hooks at teardown.
 */
export function hostsRewake(env: NodeJS.ProcessEnv): boolean {
  const entrypoint = env['CLAUDE_CODE_ENTRYPOINT']?.trim();
  return entrypoint === 'sdk-ts' || entrypoint === 'sdk-py';
}

/**
 * Whether an `inbox rewake` invocation should keep waiting for a message once
 * it has proven it runs inside a real hook. SDK hosts have no plugin monitor,
 * so they always wait; interactive sessions wait only when no receiver is
 * beating — the monitor that should do it failed to (re)arm, the gap #180
 * tracks after a `/resume`. `-p` one-shot runs never wait: Claude Code kills
 * their async hooks at teardown, and `receiverAlive` is only consulted for
 * interactive sessions, so callers pass `undefined` for SDK hosts.
 */
export function rewakeWaits(env: NodeJS.ProcessEnv, receiverAlive: boolean | undefined): boolean {
  if (env['CLAUDE_CODE_ENTRYPOINT']?.trim() === 'sdk-cli') return false;
  if (hostsRewake(env)) return true;
  return receiverAlive !== true;
}

/**
 * Claude Code shows a rewake as "Stop hook blocking error from command …", so
 * the first line says what actually happened before the framed messages.
 */
export const REWAKE_HEADER =
  'Not an error: Concord delivered a message from another agent while this session was idle.';

/** What a waking turn shows the model: a header, then one framed line per message. */
export function renderRewake(messages: readonly DeliverableMessage[]): string {
  return `${[REWAKE_HEADER, ...renderMonitorLines(messages)].join('\n')}\n`;
}

function claimPath(agentId: string, dir: string): string {
  const key = createHash('sha256').update(agentId).digest('hex').slice(0, 16);
  return join(dir, `${key}.waiter`);
}

/**
 * Where waiter claims live. Under the user Concord dir rather than the shared
 * temp dir: the file name is a predictable hash of the agent id, and a shared
 * directory would let another local account plant a symlink there.
 */
export function defaultWaiterDir(env: NodeJS.ProcessEnv): string {
  return join(userConcordDir(env), 'concord-rewake');
}

function readClaim(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return undefined;
  }
}

export interface WaiterClaim {
  /** Whether a newer waiter has taken this agent's place since this one began. */
  readonly superseded: () => boolean;
  readonly beat: () => void;
  readonly clearSignal: () => void;
  /** No-op kept for callers: claims are replaced by newer claims, never unlinked. */
  readonly release: () => void;
}

/**
 * Records this waiter as `agentId`'s newest. A token rather than a pid, so a
 * recycled pid can never be mistaken for a live waiter, and no waiter ever
 * signals a process it did not start.
 */
export function claimWaiter(
  agentId: string,
  token: string,
  dir: string = defaultWaiterDir(process.env),
): WaiterClaim {
  mkdirSync(dir, { recursive: true });
  const path = claimPath(agentId, dir);
  try {
    // Never write through a planted symlink: drop the link itself and claim
    // the name fresh.
    if (lstatSync(path).isSymbolicLink()) rmSync(path);
  } catch {
    // Absent or unreadable: writeFileSync below reports the real failure.
  }
  // One synchronous small write, so a concurrent reader only ever sees the
  // previous token or a partially-written newer one — and a write in flight
  // is always a newer claim, so either way exactly the waiter whose token
  // the file holds keeps watching. No lock is needed because nothing ever
  // deletes the claim: deletion is the one interleaving that could move a
  // newer claim aside, so release below is deliberately a no-op.
  writeFileSync(path, token);
  const signal = signalPath(path);
  return {
    beat: () => {
      try {
        writeFileSync(signal, token);
      } catch {
        // Diagnostics must not interrupt delivery.
      }
    },
    clearSignal: () => {
      try {
        if (readClaim(signal) === token) rmSync(signal, { force: true });
      } catch {
        // An abandoned signal expires.
      }
    },
    superseded: () => readClaim(path) !== token,
    release: () => {
      // Claims are only ever replaced, never removed: a leftover claim with
      // a dead token is harmless (the next claim overwrites it, and
      // superseded() compares tokens), while any unlink — however carefully
      // serialized — can delete a newer claim when the releasing process is
      // paused inside its critical section (sleep, SIGSTOP, load).
    },
  };
}

/**
 * Stands down the waiter `agentId` has armed, if there is one: a fresh claim
 * the waiter does not hold supersedes it, and it stops within a second. A
 * no-op when nothing is armed — a SessionEnd hook fires in every repository
 * once the plugin is installed, and one that has nothing to do with Concord
 * must not have the waiter directory created for it.
 */
export function supersedeWaiter(
  agentId: string,
  dir: string = defaultWaiterDir(process.env),
): void {
  if (!existsSync(claimPath(agentId, dir))) return;
  claimWaiter(agentId, randomUUID(), dir);
}

/**
 * Stops the watch, through the same signal path a harness uses, once a newer
 * waiter has claimed the agent. Returns the timer's cancel.
 */
export function standDownWhenSuperseded(claim: WaiterClaim, stop: () => void): () => void {
  claim.beat();
  const timer = setInterval(() => {
    if (claim.superseded()) {
      claim.clearSignal();
      stop();
    } else claim.beat();
  }, SUPERSEDED_CHECK_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    claim.clearSignal();
  };
}
