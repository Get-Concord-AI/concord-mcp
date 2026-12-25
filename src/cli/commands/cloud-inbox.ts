import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { cloudSessionFor } from '../../cloud/session.js';
import {
  agentCachePath,
  asCloudAgent,
  CloudApiError,
  connectPullEndpoint,
  drainCloud,
  MAX_WAIT_SECONDS,
  readAgentState,
  releaseReceiver,
  renewReceiver,
  running,
  takeDrainKey,
  toDeliverables,
  updateAgentState,
  type CloudAgentRef,
  type CloudRuntime,
  type DrainVia,
} from '../../cloud/runtime.js';
import { linkedMachine } from '../../cloud/target.js';
import { resolveCheckoutRoot, resolveRepoRoot } from '../../config/paths.js';
import { recordTurn } from '../../config/session-activity.js';
import { capabilityFor, encodeCapabilities, monitorCapabilityFor } from '../../domain/delivery.js';
import type { DeliverableMessage } from '../../domain/pull-inbox.js';
import type { AncestorProcess } from '../../parent-chain.js';
import { bindingTargetPids, clientAncestors } from '../session-binding.js';

/**
 * The inbox commands, in a repository linked to Concord Cloud: the same output,
 * from the cloud instead of `.concord/concord.db`.
 *
 * None of this records telemetry: these are not local operations, and the
 * cloud records its own usage.
 */

/** Where a command's work lives: locally, in the cloud, or in a link this machine cannot use. */
export type CloudAccess =
  | { readonly kind: 'local' }
  | { readonly kind: 'cloud'; readonly runtime: CloudRuntime }
  | { readonly kind: 'unusable'; readonly reason: string };

/**
 * A hook runs inside the harness's own time limit (Cursor allows 15 s, Grok
 * 5 s), so all its requests, retries included, are over within this.
 */
export const HOOK_TIMEOUT_MS = 4_000;

export function cloudAccess(
  cwd: string,
  options: { readonly timeoutMs?: number } = {},
  env: NodeJS.ProcessEnv = process.env,
): CloudAccess {
  if (linkedMachine(env) === undefined) return { kind: 'local' };
  try {
    // The checkout this command runs in, which in a linked worktree is not the
    // primary one holding the link: paths are made relative to it.
    const session = cloudSessionFor(
      resolveRepoRoot(cwd, env),
      env,
      undefined,
      resolveCheckoutRoot(cwd, env),
    );
    if (session === undefined) {
      return {
        kind: 'unusable',
        reason: 'No Concord Cloud workspace could be resolved for this repository.',
      };
    }
    const deadline =
      options.timeoutMs === undefined ? {} : { deadline: Date.now() + options.timeoutMs };
    return { kind: 'cloud', runtime: { ...session, fetch, ...deadline } };
  } catch (error) {
    // Linked, but with a login this machine cannot use: say so, never fall
    // back to a local inbox no other agent would see.
    return { kind: 'unusable', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** How long the receiver lease lasts; renewed well within it each round. */
const RECEIVER_TTL_SECONDS = 90;
/** Pause after a failed round, so an outage is not met with a request storm. */
const RETRY_DELAY_MS = 5_000;
/** How often a paused receiver rechecks whether it may drain again. */
const PAUSED_ROUND_MS = 1_000;
/**
 * How long a fallback waiter holds off its first drain. It is armed by the same
 * Stop whose own drain hands messages over before the turn ends; racing that
 * drain could claim one just as the app closes the session, where nothing is
 * left to read it.
 */
export const FALLBACK_HEAD_START_MS = 2_000;
/** How often a fallback waiter checks that the session which armed it is still there. */
const ORPHAN_CHECK_MS = 1_000;

/**
 * A check for whether the client that started this process has ended. Found past
 * any shell it was started through, which can outlive a client that crashed. A
 * process with no parent to find, as in a container, is never an orphan.
 */
export function clientGone(
  ancestors: readonly AncestorProcess[] = clientAncestors(),
): () => boolean {
  const client = bindingTargetPids(ancestors).at(-1);
  return () => client !== undefined && !running(client);
}

/** Whether a running `inbox watch` on this machine holds the agent's receiver. */
export function watching(runtime: CloudRuntime, agentKey: string): boolean {
  return (readAgentState(runtime, agentKey)?.watchingUntil ?? 0) > Date.now();
}

/**
 * Advertises the session as able to drain its messages. A running monitor's
 * idle reach is kept: advertising less would make the agent look unreachable
 * while it waits, and re-registering clears the cloud's receiver lease, so the
 * lease is taken again on the monitor's behalf.
 */
async function advertise(
  runtime: CloudRuntime,
  agent: CloudAgentRef,
  agentKey: string,
  provider: string,
  asMonitor: boolean,
): Promise<void> {
  const monitor = asMonitor || watching(runtime, agentKey);
  const capability = monitor ? monitorCapabilityFor(provider) : capabilityFor(provider);
  await connectPullEndpoint(runtime, agent, agentKey, provider, encodeCapabilities(capability));
  if (monitor && !asMonitor) await renewReceiver(runtime, agent, RECEIVER_TTL_SECONDS);
}

/**
 * Registers the session (from the cached ids when known) and advertises its
 * endpoint. A fresh registration advertises before its ids are kept, so one
 * that could not be advertised is registered again next time.
 */
export function registerInCloud(
  runtime: CloudRuntime,
  agentKey: string,
  provider: string,
  cwd: string,
  asMonitor = false,
): Promise<CloudAgentRef> {
  let advertised = false;
  const advertiseOnce = async (agent: CloudAgentRef): Promise<void> => {
    await advertise(runtime, agent, agentKey, provider, asMonitor);
    advertised = true;
  };
  return asCloudAgent(
    runtime,
    { agentKey, kind: provider, cwd },
    async (agent) => {
      if (!advertised) await advertiseOnce(agent);
      return agent;
    },
    advertiseOnce,
  );
}

/** A failure worth repeating: the network, a timeout, or the cloud briefly unwell. */
function transient(error: Error): boolean {
  if (error instanceof CloudApiError) return error.status === 429 || error.status >= 500;
  return error instanceof TypeError || error.name === 'TimeoutError';
}

/** What one drain key yielded. */
interface TicketDrain {
  readonly messages: DeliverableMessage[];
  /** The key was left by a process that ended, so its answer may long predate this call. */
  readonly replayed: boolean;
}

/**
 * Drains until a key has something to show or was asked for the first time.
 *
 * A killed process — an app closing its session mid-wait — leaves its key
 * behind, and the cloud answers a key it has seen with exactly the batch it
 * gave then, which for a wait that found nothing is empty for good. Taking
 * that for an empty inbox hides whatever has been sent since, so only a fresh
 * key's answer counts as one. Each key is finished as it is answered, so this
 * ends once the ones left behind are gone.
 */
async function drainPastReplays(
  drainTicket: () => Promise<TicketDrain>,
): Promise<DeliverableMessage[]> {
  for (;;) {
    const { messages, replayed } = await drainTicket();
    if (messages.length > 0 || !replayed) return messages;
  }
}

/**
 * Drains once, under a key held until the answer arrives: a drain whose answer
 * was lost — to the network, a timeout, or the process ending — is retried
 * with its key, now or by a later drain, and the cloud replays its batch.
 */
async function drainTicket(
  runtime: CloudRuntime,
  agent: CloudAgentRef,
  agentKey: string,
  via: DrainVia,
  waitSeconds: number,
  signal?: AbortSignal,
): Promise<TicketDrain> {
  const ticket = takeDrainKey(runtime, agentKey);
  let messages: Awaited<ReturnType<typeof drainCloud>>;
  try {
    // A replayed key answers at once, so it never waits.
    messages = await drainCloud(
      runtime,
      agent,
      ticket.key,
      via,
      ticket.replay ? 0 : waitSeconds,
      signal,
    );
  } catch (error) {
    if (signal?.aborted === true || !(error instanceof Error) || !transient(error)) throw error;
    messages = await drainCloud(runtime, agent, ticket.key, via, 0, signal);
  }
  ticket.finish();
  const batch = toDeliverables(messages);
  // A capped drain can leave its batch half-rendered under this same key:
  // deliver only what it had not shown, then release the marker with it.
  const markerPath = shownIdsPath(runtime, agentKey, ticket.key);
  const shown = readShownIds(markerPath);
  if (shown === undefined) return { messages: batch, replayed: ticket.replay };
  rmSync(markerPath, { force: true });
  return {
    messages: batch.filter((message) => !shown.has(message.messageId)),
    replayed: ticket.replay,
  };
}

/** Takes the messages waiting, waiting up to `waitSeconds` for one when none are. */
function drainOnce(
  runtime: CloudRuntime,
  agent: CloudAgentRef,
  agentKey: string,
  via: DrainVia,
  waitSeconds = 0,
  signal?: AbortSignal,
): Promise<DeliverableMessage[]> {
  return drainPastReplays(() => drainTicket(runtime, agent, agentKey, via, waitSeconds, signal));
}

/**
 * Takes every message waiting for the session, as a hook does after a tool
 * call. `ending` is for a hook that runs as the turn ends: the agent is idle
 * from here on, unless a message it is handed keeps the turn going.
 */
export async function drainFromCloud(
  runtime: CloudRuntime,
  agentKey: string,
  provider: string,
  ending = false,
): Promise<DeliverableMessage[]> {
  recordTurn(agentKey, ending ? 'idle' : 'working');
  const messages = await asCloudAgent(
    runtime,
    { agentKey, kind: provider },
    (agent) => drainOnce(runtime, agent, agentKey, 'hook'),
    // Registered here because session start could not: advertise it too, as
    // every local drain does.
    (agent) => advertise(runtime, agent, agentKey, provider, false),
  );
  if (ending && messages.length > 0) recordTurn(agentKey, 'working');
  return messages;
}

/**
 * The ids a capped drain already rendered for this batch: the batch replays
 * under its key until every message in it has been shown, so the record is
 * what keeps already-seen messages from rendering twice. The marker is one
 * file per drain key, and a drain only ever reads or removes its own key's
 * file: two drains in flight never share one key, so with a shared marker a
 * finishing drain — even one whose batch came back empty — could delete
 * another key's in-progress record and its messages would render twice. The
 * file must live outside the `.drains` ticket directory — everything in
 * there is scanned as a drain ticket, and a stray name would be adopted as
 * one, replaying the batch under a garbage key. `undefined` means no marker
 * belongs to this drain.
 */
function shownIdsPath(runtime: CloudRuntime, agentKey: string, drainKey: string): string {
  return agentCachePath(runtime.repoRoot, agentKey).replace(/\.json$/, `.shown-${drainKey}`);
}

function readShownIds(path: string): ReadonlySet<string> | undefined {
  try {
    const lines = readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '');
    return new Set(lines);
  } catch {
    return undefined;
  }
}

/**
 * Drains like `drainFromCloud` but claims only what fits in `capBytes` of
 * rendered output per call — Cline truncates hook context at 50,000
 * characters, so a bigger batch would lose its tail: acknowledged, never
 * shown. The rest stays in the batch, which the drain key replays on the next
 * call; already-rendered ids are filtered out, and the key is only finished —
 * releasing the batch — once everything in it was rendered. If the cloud does
 * not replay a consumed batch the overflow behaves as before this change, so
 * the worst case is the status quo, never a new loss.
 */
export function drainFromCloudCapped(
  runtime: CloudRuntime,
  agentKey: string,
  provider: string,
  capBytes: number,
  measure: (message: DeliverableMessage) => number,
): Promise<DeliverableMessage[]> {
  recordTurn(agentKey, 'working');
  return asCloudAgent(
    runtime,
    { agentKey, kind: provider },
    (agent) =>
      drainPastReplays(async () => {
        const ticket = takeDrainKey(runtime, agentKey);
        let raw: Awaited<ReturnType<typeof drainCloud>>;
        try {
          raw = await drainCloud(runtime, agent, ticket.key, 'hook');
        } catch (error) {
          if (!(error instanceof Error) || !transient(error)) throw error;
          raw = await drainCloud(runtime, agent, ticket.key, 'hook');
        }
        const batch = toDeliverables(raw);
        const markerPath = shownIdsPath(runtime, agentKey, ticket.key);
        const shown = readShownIds(markerPath) ?? new Set<string>();
        const unshown = batch.filter((message) => !shown.has(message.messageId));
        const fitted: DeliverableMessage[] = [];
        let size = 0;
        for (const message of unshown) {
          const next = size + (fitted.length === 0 ? 0 : 2) + measure(message);
          if (next > capBytes && fitted.length > 0) break;
          fitted.push(message);
          size = next;
        }
        if (fitted.length < unshown.length) {
          // Overflow survives: record what rendered and leave the key unfinished,
          // so the batch replays and the next drain picks up where this one ran
          // out of budget.
          const ids = [...shown, ...fitted.map((message) => message.messageId)];
          try {
            writeFileSync(markerPath, ids.join('\n'));
          } catch {
            // A lost marker only means the next prompt re-renders a message.
          }
        } else {
          ticket.finish();
          rmSync(markerPath, { force: true });
        }
        return { messages: fitted, replayed: ticket.replay };
      }),
    (agent) => advertise(runtime, agent, agentKey, provider, false),
  );
}

/**
 * The session's live receiver: long-polls the cloud, so a message arrives
 * within moments rather than on the next two-second poll. Each round renews
 * the receiver lease and waits on one drain. Stops on SIGINT, SIGTERM or
 * SIGHUP, after the first batch with `once`, or on a failure retrying cannot
 * fix (a lapsed login); releases the lease either way.
 */
export async function watchCloud(
  runtime: CloudRuntime,
  agentKey: string,
  provider: string,
  once: boolean,
  /** Awaited before the next round, so a slow handoff never overlaps the next batch. */
  emit: (messages: readonly DeliverableMessage[], stop: AbortSignal) => Promise<void> | void,
  options: {
    /**
     * Whether a newer receiver for this agent has replaced this one. A replaced
     * receiver leaves the lease alone on the way out: it is the newer one's now.
     */
    replaced?: () => boolean;
    /**
     * Whether this receiver is the agent's monitor. A fallback waiter — the
     * rewake hook's cloud stand-in — still drains, but must not advertise the
     * monitor capability or heartbeat `watchingUntil`: the next Stop would
     * read that as a live receiver, stand down, and leave the agent with none
     * once this waiter is superseded.
     */
    monitor?: boolean;
    /** Pause before the first round; defaults to the Stop drain's head start for a fallback. */
    headStartMs?: number;
    /**
     * Whether the session a fallback waiter would wake is gone. A crashed or
     * force-quit app leaves its hooks running: the waiter would go on showing
     * the agent as present, and take its messages with nobody to show them to.
     */
    orphaned?: () => boolean;
    /** External abort: when set, this watcher stops with it. */
    signal?: AbortSignal;
    /**
     * Checked before each drain round: while it holds the receiver neither
     * drains nor renews the lease but keeps watching. A rewake fallback uses
     * it to stay dormant beside a healthy monitor — and to take over the
     * moment the monitor's lease actually lapses.
     */
    pauseWhile?: () => boolean;
  } = {},
): Promise<void> {
  const replaced = options.replaced ?? (() => false);
  const monitor = options.monitor ?? true;
  const headStartMs = options.headStartMs ?? (monitor ? 0 : FALLBACK_HEAD_START_MS);
  const signal = options.signal;
  const stop = new AbortController();
  const stopped = (): boolean => stop.signal.aborted;
  const stopWatching = (): void => {
    stop.abort();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const name of signals) process.once(name, stopWatching);
  // Only a fallback is started by the session it serves: a monitor may run
  // under a wrapper that has every right to exit first.
  const orphaned = monitor ? undefined : (options.orphaned ?? clientGone());
  const orphanCheck = setInterval(() => {
    if (orphaned?.() === true) stopWatching();
  }, ORPHAN_CHECK_MS);
  orphanCheck.unref();
  signal?.addEventListener('abort', stopWatching, { once: true });
  if (signal?.aborted === true) stopWatching();
  const receiverOwner = randomUUID();
  let agent: CloudAgentRef | undefined;
  try {
    if (headStartMs > 0) {
      await delay(headStartMs, undefined, { signal: stop.signal }).catch(() => undefined);
    }
    while (!stopped()) {
      if (options.pauseWhile?.() === true) {
        await delay(PAUSED_ROUND_MS, undefined, { signal: stop.signal }).catch(() => undefined);
        continue;
      }
      try {
        agent ??= await registerInCloud(runtime, agentKey, provider, process.cwd(), monitor);
        // Ownership is recorded before the lease is taken, not after: a
        // teardown that reads the state then already sees the lease as
        // someone else's, instead of releasing it just as the new owner
        // renews. A round that fails before this point simply writes again
        // next time.
        updateAgentState(runtime, agentKey, { receiverOwner });
        await renewReceiver(runtime, agent, RECEIVER_TTL_SECONDS);
        if (monitor) {
          updateAgentState(runtime, agentKey, {
            watchingOwner: receiverOwner,
            watchingUntil: Date.now() + RECEIVER_TTL_SECONDS * 1000,
          });
        }
        const messages = await drainOnce(
          runtime,
          agent,
          agentKey,
          'monitor',
          MAX_WAIT_SECONDS,
          stop.signal,
        );
        if (messages.length > 0) await emit(messages, stop.signal);
        if (once && messages.length > 0) return;
      } catch (error) {
        if (stopped()) return;
        if (!(error instanceof Error) || !transient(error)) throw error;
        await delay(RETRY_DELAY_MS, undefined, { signal: stop.signal }).catch(() => undefined);
      }
    }
  } finally {
    clearInterval(orphanCheck);
    signal?.removeEventListener('abort', stopWatching);
    for (const name of signals) process.off(name, stopWatching);
    if (!replaced()) {
      // The lease may have been taken over by another receiver since — the
      // session's real monitor starting while this fallback was draining,
      // for one. The server-side lease has no owner, so a DELETE cannot be
      // made conditional: while a live monitor is being served the lease is
      // left to expire on its own rather than risking a DELETE that lands
      // after the monitor's renewal, and the replacement's state is never
      // this receiver's to clear.
      const state = readAgentState(runtime, agentKey);
      const leaseIsOurs = state?.receiverOwner === receiverOwner;
      const overlap = !monitor && watching(runtime, agentKey);
      if (leaseIsOurs && agent !== undefined && !overlap) {
        await releaseReceiver(runtime, agent).catch(() => undefined);
      }
      // Re-read after the DELETE round-trip: ownership changing hands while
      // it was in flight must not cost the replacement its recorded owner or
      // watching state.
      const after = readAgentState(runtime, agentKey);
      if (after?.receiverOwner === receiverOwner) {
        updateAgentState(runtime, agentKey, { receiverOwner: undefined });
      }
      // The watching state is the monitor's own: a fallback sharing the lease
      // never writes it, and the monitor clears it whenever it still owns it —
      // even after the lease itself moved on — so a stale watchingUntil cannot
      // make the next Stop stand down into a delivery gap.
      if (monitor && after?.watchingOwner === receiverOwner) {
        updateAgentState(runtime, agentKey, {
          watchingOwner: undefined,
          watchingUntil: undefined,
        });
      }
    }
  }
}
