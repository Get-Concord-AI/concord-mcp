import { recordSessionVersion } from '../../config/session-diagnostics.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { text } from 'node:stream/consumers';

import type { Command } from '@commander-js/extra-typings';

import { claimReminder, hasCloudClaim, hasLocalClaim, REMINDER_FORMATS } from './claim-reminder.js';
import { resolveRepoRoot, workspaceIdForRoot } from '../../config/paths.js';
import { CONCORD_GLOBAL_INSTRUCTIONS } from '../../install/instructions.js';
import type { ClaimOptions, Repositories } from '../../db/index.js';
import { isSqliteBusy } from '../../db/sqlite-errors.js';
import {
  capabilityFor,
  effectiveEndpointCapabilities,
  encodeCapabilities,
  monitorCapabilityFor,
  receiverActive,
  type EndpointCapability,
} from '../../domain/delivery.js';
import { grokMonitorNudge } from '../../domain/grok-monitor.js';
import { harnessConfigFor } from '../../domain/harness-config.js';
import { hookSessionId, resolveSessionId } from '../../domain/identity.js';
import { sessionKey } from '../../domain/receipts.js';
import { toDeliverable, type DeliverableMessage } from '../../domain/pull-inbox.js';
import { ensureAgentRegistered } from '../../tools/register-agent.js';
import type { TelemetryRecorder } from '../../telemetry/events.js';
import { resolveAgentId, resolveInboxOwner } from '../agent-identity.js';
import { monitorInstanceId, resolveLiveAgent } from '../live-identity.js';
import { resolveStore } from '../../workspaces/store.js';
import { launchDetachedConcord } from '../detached-host.js';
import { codexThreadHostable } from '../embedding-host.js';
import { observeInboxHook, payloadPinnedEnv, workspaceExists } from './inbox-hook.js';
import { isSubagentHook, observeHookEvent, parseObservedHook } from './inbox-observe.js';
import {
  DRAIN_FORMATS,
  HOOK_FORMATS,
  reportCloudFailure,
  writeMessages,
  writeMonitorNudge,
} from './inbox-output.js';
import {
  claimWaiter,
  hostsRewake,
  renderRewake,
  REWAKE_EXIT_CODE,
  rewakeWaits,
  standDownWhenSuperseded,
} from './inbox-rewake.js';
import { CONCORD_SERVER_ONLY, startupGuidance } from './session-start-message.js';
import {
  cloudAccess,
  drainFromCloud,
  HOOK_TIMEOUT_MS,
  registerInCloud,
  watchCloud,
  watching,
} from './cloud-inbox.js';

/** How long a registered pull endpoint stays promptable between drains. */
const PULL_ENDPOINT_TTL_MS = 90_000;
/** A receiver that misses this many seconds of polls is no longer advertised. */
const MIN_RECEIVER_TTL_MS = 10_000;

function receiverExpiry(interval: number, now = Date.now()): string {
  return new Date(now + Math.max(MIN_RECEIVER_TTL_MS, interval * 3)).toISOString();
}

export function heartbeatReceiver(
  repos: Repositories,
  agentId: string,
  interval: number,
  owner: string,
): void {
  const endpoint = repos.agentEndpoints.getByAgent(agentId);
  if (endpoint === undefined) throw new Error(`Agent ${agentId} has no registered endpoint.`);
  repos.agentEndpoints.heartbeatReceiver(endpoint.endpointId, receiverExpiry(interval), owner);
}

/**
 * Advertise that `agentId` can receive messages by draining them from inside
 * its own session. Re-registering refreshes the lease, so a session that dies
 * stops looking promptable instead of silently swallowing messages.
 */
export function registerPullEndpoint(
  repos: Repositories,
  agentId: string,
  provider: string,
  now = Date.now(),
  capability: EndpointCapability = capabilityFor(provider),
): void {
  // The endpoint references an agent row. Hook execution order is not
  // guaranteed, so do not assume the presence hook has already run — otherwise
  // whether messaging works depends on which SessionStart hook fired first.
  ensureAgentRegistered(repos, { agentId, kind: provider }, process.cwd());
  const existing = repos.agentEndpoints.getByAgent(agentId);
  const preservePush = existing?.transport === 'local-ipc' && existing.status === 'connected';
  const preserveReceiver = effectiveEndpointCapabilities(existing, now).includes('idle');
  const capabilities =
    preservePush || preserveReceiver
      ? [...new Set([...(existing?.capabilities ?? []), ...encodeCapabilities(capability)])]
      : encodeCapabilities(capability);
  repos.agentEndpoints.upsert({
    endpointId: existing?.endpointId ?? randomUUID(),
    agentId,
    provider,
    transport: preservePush ? existing.transport : capability.transport,
    capabilities,
    address: preservePush ? existing.address : `${capability.transport}:${agentId}`,
    credentialHash: existing?.credentialHash ?? randomBytes(32).toString('hex'),
    status: 'connected',
    expiresAt: new Date(now + PULL_ENDPOINT_TTL_MS).toISOString(),
  });
}

/**
 * Take every sent message for `agentId` and mark it delivered to the session
 * in `options`. Draining is what records delivery, so a message is only ever
 * counted as delivered once the recipient's session has been handed it. It is
 * never counted as read here: that takes evidence from the session itself.
 */
export function drainInbox(
  repos: Repositories,
  agentId: string,
  provider: string,
  capability: EndpointCapability = capabilityFor(provider),
  options: ClaimOptions = {},
): DeliverableMessage[] {
  registerPullEndpoint(repos, agentId, provider, Date.now(), capability);
  const claimed = repos.agentMessages.claimPendingForRecipient(agentId, provider, options);
  repos.agents.heartbeat(agentId);
  return claimed.map(toDeliverable);
}

/** What a session should be shown before it blocks on its user. */
export interface BeforeUserWait {
  /** Handed to this session by a monitor whose notification the harness is still holding. */
  held: DeliverableMessage[];
  /** Still queued, claimed now for this session. */
  claimed: DeliverableMessage[];
}

/**
 * How long after a deny the next question is let through without draining.
 * Long enough for the model to read the messages and ask again.
 */
export const USER_WAIT_DENY_WINDOW_MS = 2 * 60 * 1000;

const NOTHING_TO_SHOW: BeforeUserWait = { held: [], claimed: [] };

/** Whether a deny recorded at `deniedAt` still covers a question asked at `now`. */
function deniedRecently(deniedAt: string, now: Date): boolean {
  const elapsed = now.getTime() - Date.parse(deniedAt);
  return elapsed >= 0 && elapsed < USER_WAIT_DENY_WINDOW_MS;
}

/**
 * Everything `agentId`'s session has not been shown, just before it blocks on
 * a question. Claude Code holds a monitor notification until the user answers,
 * so a message the monitor already took counts here too: delivered to this
 * session, with no read evidence yet. Run read observation first, so a message
 * the model has already seen is left out.
 *
 * When there is anything to show, the hook denies the call and the user is
 * not asked yet, so the waiting-on-user flag is cleared.
 *
 * At most one deny per question: the question the same session asks right
 * after a deny is let through untouched, so a message the transcript does not
 * show as read yet, or a peer that keeps sending, can never keep the user from
 * being asked. Anything still waiting reaches the model after the answer, as it
 * would without this hook. Another session of the same agent, or a fresh one,
 * never spends that allowance.
 *
 * Runs as one immediate transaction: the monitor, in another process, cannot
 * claim a message between listing what it holds and claiming what is queued,
 * which would leave a message in neither list.
 */
export function drainBeforeUserWait(
  repos: Repositories,
  agentId: string,
  provider: string,
  session: string | null,
  now: Date = new Date(),
): BeforeUserWait {
  const drain = repos.db.transaction((): BeforeUserWait => {
    // Spent either way: one deny earns this session one question let through.
    const grantedAt = repos.agentEndpoints.takeUserWaitAllowance(agentId, session);
    if (grantedAt !== undefined && deniedRecently(grantedAt, now)) return NOTHING_TO_SHOW;
    // Listed before claiming, so a message claimed below is not also counted as held.
    const held = repos.agentMessages.listUnreadForSession(agentId, session).map(toDeliverable);
    const claimed = drainInbox(repos, agentId, provider, capabilityFor(provider), {
      session,
      via: 'hook',
    });
    if (held.length > 0 || claimed.length > 0) {
      repos.agentEndpoints.setAwaitingUser(agentId, null);
      repos.agentEndpoints.grantUserWaitAllowance(
        agentId,
        session,
        now.toISOString(),
        new Date(now.getTime() - USER_WAIT_DENY_WINDOW_MS).toISOString(),
      );
    }
    return { held, claimed };
  });
  return drain.immediate();
}

/** The opaque key of the session this command runs for, when it can tell. */
export function currentSession(provider: string, hookPayload: string | undefined): string | null {
  const raw = resolveSessionId(process.env, {
    kind: provider,
    ...(hookPayload === undefined ? {} : { hookPayload }),
  });
  return raw === undefined ? null : sessionKey(raw);
}

export { isSqliteBusy };
// The hook-side helpers moved to inbox-hook.ts; existing importers keep this path.
export { observeInboxHook, payloadPinnedEnv, workspaceExists };

export interface WatchOptions {
  /** Hook payload naming the session, when the watcher runs as a hook. */
  hookPayload?: string;
  /** Whether a newer watcher for this agent has replaced this one. */
  replaced?: () => boolean;
  /**
   * Re-resolve who this watcher serves on every poll. A monitor that survives
   * a `/resume` keeps its spawn-time session id while the session's live
   * binding moves; resolving per poll lets the watcher follow it (#180).
   */
  resolveTarget?: () => { agentId: string; session: string | null };
  /**
   * Whether polls mark the receiver heartbeat. A waiter that only covers a
   * missing monitor must not beat one: its own heartbeat would make the next
   * Stop see a live receiver and stand down into a delivery gap.
   */
  receiverHeartbeat?: boolean;
  /**
   * Checked before each poll round: while it holds, the watcher neither
   * drains nor heartbeats but keeps polling. A rewake fallback armed beside
   * a live monitor uses it to stay dormant until the monitor's lease
   * actually expires — a crash right before Stop leaves a fresh lease
   * behind, and without the recheck nothing would ever take over.
   */
  pauseWhile?: () => boolean;
}

/**
 * Poll until a monitor receives a message or the owning harness stops it.
 * Signal listeners are removed on every completion path: leaving them attached
 * keeps Node's event loop alive after `--once`, which prevents harnesses such
 * as Gemini from observing the background command completion.
 */
export async function watchInbox(
  repos: Repositories,
  agentId: string,
  provider: string,
  interval: number,
  once: boolean,
  emit: (messages: readonly DeliverableMessage[]) => void,
  options: WatchOptions = {},
): Promise<void> {
  const monitorCapability = monitorCapabilityFor(provider);
  const session = currentSession(provider, options.hookPayload);
  const replaced = options.replaced ?? (() => false);
  // The lease owner: only this watcher may clear what it heartbeats, so a
  // stale watcher's teardown cannot drop a replacement monitor's receiver.
  const receiverOwner = monitorInstanceId(process.env);
  // The agent and session stamped on each delivery follow resolveTarget when
  // present; finish() unwinds the endpoint of whoever was served last.
  let servedAgentId = agentId;
  let servedSession = session;
  await new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    let finished = false;
    const finish = (error?: unknown): void => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      process.off('SIGINT', stopWatching);
      process.off('SIGTERM', stopWatching);
      try {
        registerPullEndpoint(repos, servedAgentId, provider);
        const endpoint = repos.agentEndpoints.getByAgent(servedAgentId);
        // A replaced watcher leaves the receiver to the one that replaced it;
        // an owner-token check keeps a stale teardown from clearing a lease
        // this process never held.
        if (endpoint !== undefined && !replaced()) {
          repos.agentEndpoints.clearReceiver(endpoint.endpointId, receiverOwner);
        }
      } catch (registrationError) {
        if (error === undefined) error = registrationError;
      }
      if (error === undefined) resolve();
      else reject(error instanceof Error ? error : new Error('Inbox monitor failed.'));
    };
    const poll = (): void => {
      if (options.pauseWhile?.() === true) {
        timer = setTimeout(poll, interval);
        return;
      }
      let messages: DeliverableMessage[];
      try {
        const target = options.resolveTarget?.() ?? {
          agentId: servedAgentId,
          session: servedSession,
        };
        servedAgentId = target.agentId;
        servedSession = target.session;
        messages = drainInbox(repos, target.agentId, provider, monitorCapability, {
          session: target.session,
          via: 'monitor',
        });
        if (options.receiverHeartbeat !== false) {
          heartbeatReceiver(repos, target.agentId, interval, receiverOwner);
        }
      } catch (error) {
        // A monitor is the session's live receive endpoint. Transient SQLite
        // contention must delay a poll, never tear that endpoint down.
        if (isSqliteBusy(error)) {
          timer = setTimeout(poll, interval);
          return;
        }
        finish(error);
        return;
      }
      if (messages.length > 0) emit(messages);
      if (once && messages.length > 0) {
        finish();
        return;
      }
      timer = setTimeout(poll, interval);
    };
    function stopWatching(): void {
      finish();
    }
    process.once('SIGINT', stopWatching);
    process.once('SIGTERM', stopWatching);
    poll();
  });
}

/**
 * Whether this repository already uses Concord.
 *
 * The relay plugin is installed once and then loads in every session, including
 * repositories that have nothing to do with Concord. Opening a workspace
 * creates it, so these commands must check first and stay quiet otherwise —
 * merely having the plugin installed should never litter unrelated projects
 * with `.concord/` state.
 */
/**
 * Read a hook payload piped on stdin. Only ever called behind `--from-hook`:
 * a plugin monitor's stdin may stay open for the life of the session, and
 * blocking on it there would silently wedge message delivery.
 */
export async function readHookPayload(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  try {
    // A synchronous read can fail with EAGAIN between chunks of a piped tool result.
    return await text(process.stdin);
  } catch {
    return undefined;
  }
}

export function registeredLine(agentId: string, provider: string): string {
  // A harness monitor may not inherit the session's environment (Grok's does
  // not), so hand the agent the exact command with its id already filled in.
  const monitor = harnessConfigFor(provider)?.monitor.command?.replace('<agent-id>', agentId);
  return (
    `Concord: this session is agent \`${agentId}\`.` +
    ` If a Concord tool asks for agent_id, use "${agentId}"; do not invent a ` +
    `different id. ${CONCORD_SERVER_ONLY}` +
    ' ' +
    startupGuidance(
      monitor === undefined ? undefined : `Start its inbox monitor with: \`${monitor}\`.`,
    ) +
    '\n'
  );
}

export interface WorkspaceStatus {
  workspace_id: string;
  store: string;
  project?: string;
  instructions?: string;
  receiver_active?: boolean;
}

/** Whether `agentId` has a live receiver in the local workspace. */
async function localReceiverActive(
  cwd: string,
  env: NodeJS.ProcessEnv,
  agentId: string,
): Promise<boolean> {
  try {
    const { openContext } = await import('../context.js');
    const context = openContext(cwd, env);
    try {
      return receiverActive(context.repos.agentEndpoints.getByAgent(agentId));
    } finally {
      context.repos.db.close();
    }
  } catch {
    return false;
  }
}

/**
 * What a hook needs to point its session at this workspace: the id to pass to
 * Concord's tools, and, for a repository in the machine-wide store, the
 * instructions it has no file of its own for.
 */
export function workspaceStatus(cwd: string, env: NodeJS.ProcessEnv): WorkspaceStatus {
  const repoRoot = resolveRepoRoot(cwd, env);
  const store = resolveStore(repoRoot, env);
  return {
    workspace_id: workspaceIdForRoot(repoRoot),
    store: store.kind,
    ...(store.kind === 'global'
      ? { project: store.project, instructions: CONCORD_GLOBAL_INSTRUCTIONS }
      : {}),
  };
}

/** `workspaceStatus` plus whether `agentId` already has an active receiver. */
export async function workspaceStatusForAgent(
  cwd: string,
  env: NodeJS.ProcessEnv,
  agentId: string,
): Promise<WorkspaceStatus> {
  return {
    ...workspaceStatus(cwd, env),
    receiver_active: await localReceiverActive(cwd, env, agentId),
  };
}

function launchCodexAdapterHost(repoRoot: string, agentId: string, threadId: string): void {
  launchDetachedConcord(repoRoot, [
    'adapters',
    'host-codex',
    '--agent',
    agentId,
    '--thread',
    threadId,
  ]);
}

function recordDeliveredMessages(
  telemetry: TelemetryRecorder | undefined,
  messages: readonly DeliverableMessage[],
): void {
  for (const message of messages) {
    telemetry?.recordEvent({
      event_type: 'message_delivery',
      task_flow_id: message.taskId === null ? null : telemetry.taskPseudonym(message.taskId),
      message_kind: message.messageKind,
      stage: 'receive',
      result: 'delivered',
      delivery_mode: 'pull',
      error_code: null,
      latency_ms: message.deliveryLatencyMs,
    });
  }
}

export function registerInboxCommand(program: Command, telemetry?: TelemetryRecorder): void {
  const inbox = program
    .command('inbox')
    .description('Receive live messages other agents addressed to this session');

  inbox
    .command('status')
    .description('Exit 0 when this directory is a Concord workspace, 1 otherwise')
    .option('--cloud', 'Exit 0 only when the repository is linked to Concord Cloud')
    .option('--json', 'Print the workspace id and the store it uses, for hooks')
    .option('--agent <id>', 'With --json, also report whether this agent has an active receiver')
    .action(async (options) => {
      // Lets the relay monitor bail out of a project that does not use Concord
      // instead of polling for the life of the session.
      const access = cloudAccess(process.cwd());
      if (access.kind === 'unusable') {
        // Nothing here can receive messages until the machine logs in again.
        process.stderr.write(`Concord Cloud: ${access.reason}\n`);
        process.exitCode = 1;
        return;
      }
      if (access.kind === 'cloud') {
        const status = {
          store: 'cloud',
          ...(options.agent === undefined
            ? {}
            : { receiver_active: watching(access.runtime, options.agent) }),
        };
        process.stdout.write(
          options.json === true
            ? `${JSON.stringify(status)}\n`
            : 'Concord Cloud workspace linked.\n',
        );
        return;
      }
      if (options.cloud === true || !workspaceExists(process.cwd())) {
        process.exitCode = 1;
        return;
      }
      const status =
        options.agent === undefined
          ? workspaceStatus(process.cwd(), process.env)
          : await workspaceStatusForAgent(process.cwd(), process.env, options.agent);
      process.stdout.write(
        options.json === true ? `${JSON.stringify(status)}\n` : 'Concord workspace present.\n',
      );
    });

  inbox
    .command('register')
    .description('Advertise this session as able to receive messages by draining them')
    .option('--agent <id>', 'Agent id; defaults to CONCORD_AGENT_ID, then to the current session')
    .option('--provider <name>', 'Client the agent runs in', 'claude-code')
    .option('--from-hook', 'Read the session id from a hook payload on stdin (Codex)')
    .action(async (options) => {
      const access = cloudAccess(process.cwd(), { timeoutMs: HOOK_TIMEOUT_MS });
      if (access.kind === 'local' && !workspaceExists(process.cwd())) return;
      if (access.kind === 'unusable') {
        reportCloudFailure(access.reason);
        return;
      }
      const hookPayload = options.fromHook === true ? ((await readHookPayload()) ?? '') : undefined;
      const agentId = resolveAgentId(options.agent, process.env, {
        kind: options.provider,
        ...(hookPayload === undefined ? {} : { hookPayload }),
      });
      if (access.kind === 'cloud') {
        try {
          await registerInCloud(access.runtime, agentId, options.provider, process.cwd());
          recordSessionVersion(agentId, process.env, 'hook');
        } catch (error) {
          reportCloudFailure(error instanceof Error ? error.message : String(error));
          return;
        }
        // Codex is delivered to live by a host on this machine; start one
        // unless one already holds this session's receiver.
        const threadId = hookPayload === undefined ? undefined : hookSessionId(hookPayload);
        if (
          options.provider === 'codex' &&
          threadId !== undefined &&
          codexThreadHostable(process.env) &&
          !watching(access.runtime, agentId)
        ) {
          launchCodexAdapterHost(access.runtime.repoRoot, agentId, threadId);
        }
        process.stdout.write(registeredLine(agentId, options.provider));
        return;
      }
      const context = await import('../context.js').then((module) =>
        module.openContext(process.cwd()),
      );
      const existing =
        options.provider === 'codex' ? context.repos.agentEndpoints.getByAgent(agentId) : undefined;
      registerPullEndpoint(context.repos, agentId, options.provider);
      recordSessionVersion(agentId, process.env, 'hook');
      // A SessionStart payload says whether this is a fresh session, which
      // takes back what an earlier session was handed but never read.
      if (hookPayload !== undefined) {
        observeHookEvent(context.repos, agentId, hookPayload, options.provider);
      }
      const alreadyHosted =
        existing?.transport === 'local-ipc' &&
        existing.status === 'connected' &&
        (existing.expiresAt === null || Date.parse(existing.expiresAt) > Date.now());
      const threadId = hookPayload === undefined ? undefined : hookSessionId(hookPayload);
      if (
        options.provider === 'codex' &&
        threadId !== undefined &&
        codexThreadHostable(process.env) &&
        !alreadyHosted
      ) {
        launchCodexAdapterHost(context.repoRoot, agentId, threadId);
      }
      // Name the id. Clients whose session Concord can read resolve it on every
      // tool call; clients that scrub their environment (Codex) cannot, and for
      // those this line is the only place the agent learns who it is.
      process.stdout.write(registeredLine(agentId, options.provider));
    });

  inbox
    .command('drain')
    .description('Print and acknowledge every message waiting for this agent')
    .option('--agent <id>', 'Agent id; defaults to CONCORD_AGENT_ID, then to the current session')
    .option('--provider <name>', 'Client the agent runs in', 'claude-code')
    .option('--from-hook', 'Read the session id from a hook payload on stdin (Codex)')
    .option(
      '--payload-stdin',
      'Read a hook payload on stdin for read receipts only; identity still comes from --agent',
    )
    .option(
      '--format <format>',
      'post-tool-use, stop and pre-tool-use emit hook JSON; monitor emits one line per message; json emits raw records',
      'json',
    )
    .action(async (options) => {
      const grokStop = options.provider === 'grok' && options.format === 'stop';
      const wantsHookPayload =
        options.fromHook === true ||
        options.payloadStdin === true ||
        HOOK_FORMATS.includes(options.format);
      // Vibe pins repo-root resolution to the payload's cwd, so only it needs
      // the payload before access is resolved. Read stdin later, once a path
      // below can use it: drains that return early must not block on a stdin
      // that never ends.
      const vibePayload =
        options.provider === 'vibe' && wantsHookPayload
          ? ((await readHookPayload()) ?? '')
          : undefined;
      const accessEnv = payloadPinnedEnv(vibePayload, options.provider);
      const access = cloudAccess(process.cwd(), { timeoutMs: HOOK_TIMEOUT_MS }, accessEnv);
      if (access.kind === 'local' && !workspaceExists(process.cwd(), accessEnv)) return;
      // Checked before anything is taken: a format typo must not cost a batch.
      if (!DRAIN_FORMATS.includes(options.format)) {
        throw new Error(`Unknown --format: ${options.format}`);
      }
      // The pre-question drain is local-only for now (#208): on a linked
      // machine it could only see still-queued messages, could not keep its
      // one-deny allowance, and would cost every question a remote round trip.
      // Messages arrive after the user answers, as they did before the drain.
      if (access.kind !== 'local' && options.format === 'pre-tool-use') return;
      if (access.kind === 'unusable') {
        reportCloudFailure(access.reason);
        return;
      }
      // Hook formats only ever run as hooks, whose stdin always ends, so the
      // payload (read evidence, subagent marker) is safe to read even without
      // --from-hook. Identity still comes from it only with --from-hook.
      const hookPayload =
        vibePayload ?? (wantsHookPayload ? ((await readHookPayload()) ?? '') : undefined);
      const pinnedEnv = payloadPinnedEnv(hookPayload, options.provider);
      const identityOptions = {
        kind: options.provider,
        ...(options.fromHook === true ? { hookPayload } : {}),
      };
      // A subagent shares its parent's session id, so its hooks resolve the
      // parent's agent. Draining there would hand the parent's messages to
      // whichever subagent ran a tool, and its activity proves nothing about
      // what the parent's model saw (#216). The cloud drain registers and
      // advertises the agent it is given, so the check must precede it too.
      if (hookPayload !== undefined && isSubagentHook(parseObservedHook(hookPayload))) return;
      // The receiver lookup runs only on a Grok Stop, never on the per-tool-call hook path.
      const monitorNudge = (agent: string, receiverIsActive: () => boolean): string | undefined =>
        grokStop && hookPayload !== undefined
          ? grokMonitorNudge(hookPayload, agent, receiverIsActive())
          : undefined;
      if (access.kind === 'cloud') {
        // Cloud identity stays environment-based: session bindings are local.
        const agentId = resolveInboxOwner(options.agent, process.env, identityOptions);
        let messages: DeliverableMessage[];
        try {
          messages = await drainFromCloud(access.runtime, agentId, options.provider);
        } catch (error) {
          reportCloudFailure(error instanceof Error ? error.message : String(error));
          return;
        }
        const reminder = REMINDER_FORMATS.includes(options.format)
          ? await claimReminder(
              hookPayload,
              currentSession(options.provider, hookPayload),
              options.provider,
              () => hasCloudClaim(access.runtime, agentId),
            )
          : undefined;
        if (messages.length > 0 || reminder !== undefined) {
          writeMessages(options.format, messages, reminder);
        } else {
          const nudge = monitorNudge(agentId, () => watching(access.runtime, agentId));
          if (nudge !== undefined) writeMonitorNudge(nudge);
        }
        return;
      }
      const context = await import('../context.js').then((module) =>
        module.openContext(process.cwd(), pinnedEnv),
      );
      const isMonitor = options.format === 'monitor';
      let agentId: string;
      let drifted = false;
      if (hookPayload !== undefined) {
        // A hook invocation already knows its live session — from the payload
        // with --from-hook, or from the fresh environment otherwise.
        agentId = resolveInboxOwner(options.agent, process.env, identityOptions);
        // Read evidence first, so this invocation never marks read a message it
        // is itself about to deliver.
        observeHookEvent(context.repos, agentId, hookPayload, options.provider);
      } else {
        // Payload-less drains — the plugin monitor's per-poll spawn and manual
        // drains — carry the session id frozen at spawn. The binding the
        // session's hooks recorded for this client corrects it after a
        // /resume (#180). On drift the monitor cannot know the new session id
        // (it is keyed by it), so receipts are recorded under no session
        // rather than the abandoned one.
        const live = resolveLiveAgent(
          context.repos,
          options.agent,
          process.env,
          context.repoRoot,
          identityOptions,
        );
        agentId = live.agentId;
        drifted = live.drifted;
      }
      // Runs just before the session blocks on its user's question.
      if (options.format === 'pre-tool-use') {
        const { held, claimed } = drainBeforeUserWait(
          context.repos,
          agentId,
          options.provider,
          currentSession(options.provider, hookPayload),
        );
        // Held messages were counted when the monitor took them.
        recordDeliveredMessages(telemetry, claimed);
        if (held.length > 0 || claimed.length > 0) {
          writeMessages(options.format, [...held, ...claimed]);
        }
        return;
      }
      const messages = drainInbox(
        context.repos,
        agentId,
        options.provider,
        isMonitor ? monitorCapabilityFor(options.provider) : capabilityFor(options.provider),
        {
          session: drifted ? null : currentSession(options.provider, hookPayload),
          via: isMonitor ? 'monitor' : 'hook',
        },
      );
      if (isMonitor)
        heartbeatReceiver(context.repos, agentId, 2_000, monitorInstanceId(process.env));
      // Silence matters: a hook that prints on an empty inbox would inject
      // noise into the session on every single tool call.
      const reminder = REMINDER_FORMATS.includes(options.format)
        ? await claimReminder(
            hookPayload,
            currentSession(options.provider, hookPayload),
            options.provider,
            () => hasLocalClaim(context.repos, agentId),
          )
        : undefined;
      if (messages.length === 0 && reminder === undefined) {
        const nudge = monitorNudge(agentId, () =>
          receiverActive(context.repos.agentEndpoints.getByAgent(agentId)),
        );
        if (nudge !== undefined) writeMonitorNudge(nudge);
        return;
      }
      recordDeliveredMessages(telemetry, messages);
      writeMessages(options.format, messages, reminder);
    });

  inbox
    .command('observe')
    .description('Record what a session hook saw: messages shown to the agent, or a fresh start')
    .option('--agent <id>', 'Agent id; defaults to CONCORD_AGENT_ID, then to the hook payload')
    .option('--provider <name>', 'Client the agent runs in', 'claude-code')
    .action(async (options) => {
      // Seen-tracking lives in the local store; Concord Cloud keeps its own
      // delivery record. Prints nothing: UserPromptSubmit output becomes context.
      await observeInboxHook((await readHookPayload()) ?? '', options);
    });

  inbox
    .command('rewake')
    .description(
      'Wait in an asyncRewake hook for the next message, then wake an idle Claude session',
    )
    .action(async () => {
      const entrypoint = process.env['CLAUDE_CODE_ENTRYPOINT']?.trim();
      // `-p` runs are one-shot and Claude Code kills their async hooks at
      // teardown; there is no idle session to wake, and stdin may never close.
      if (entrypoint === 'sdk-cli') return;
      const sdkHost = hostsRewake(process.env);
      const access = cloudAccess(process.cwd());
      if (access.kind === 'local' && !workspaceExists(process.cwd())) return;
      if (access.kind === 'unusable') return;
      const hookPayload = (await readHookPayload()) ?? '';
      const parsedHook = parseObservedHook(hookPayload);
      if (parsedHook !== undefined && isSubagentHook(parsedHook)) return;
      // A waiter only makes sense inside a real hook invocation: a manual run
      // has no session to wake.
      if (!sdkHost && hookPayload.trim() === '') return;
      const agentId = resolveInboxOwner(undefined, process.env, {
        kind: 'claude-code',
        hookPayload,
      });
      // The context opens lazily: SDK hosts skip the receiver check — they
      // have no monitor — and only pay for it when the watch itself starts.
      let context: import('../context.js').CliContext | undefined;
      const localContext = async (): Promise<import('../context.js').CliContext> => {
        if (context !== undefined) return context;
        const opened = await import('../context.js').then((module) =>
          module.openContext(process.cwd()),
        );
        context = opened;
        return opened;
      };
      // Interactive sessions are reached by their plugin monitor, which beats
      // the receiver heartbeat every poll; the fallback covers the moments
      // that beat is missing — the gap #180 tracks. Arm at every Stop, even
      // while a receiver lease is fresh: a monitor crashing just before this
      // Stop leaves an unexpired lease behind, and if the waiter never armed,
      // nothing would recheck once it expired. The waiter stays dormant
      // instead — pauseWhile skips its drain rounds for as long as a receiver
      // is actually beating — so a healthy monitor is never raced, and the
      // fallback takes over the moment the lease lapses. SDK hosts have no
      // monitor ever; nothing pauses there.
      const dormant = (): boolean => {
        if (sdkHost) return false;
        try {
          return access.kind === 'cloud'
            ? watching(access.runtime, agentId)
            : receiverActive(context?.repos.agentEndpoints.getByAgent(agentId));
        } catch {
          return false;
        }
      };
      // Claim first, then decide: a fresh claim supersedes any older fallback
      // waiter still polling, so a Stop that must not wait still takes its
      // place down with it.
      const claim = claimWaiter(agentId, randomUUID());
      if (!rewakeWaits(process.env, undefined)) {
        claim.release();
        return;
      }
      const cancel = standDownWhenSuperseded(claim, () => {
        process.emit('SIGTERM', 'SIGTERM');
      });
      const wake = (messages: readonly DeliverableMessage[]): void => {
        if (messages.length === 0) return;
        // asyncRewake shows the model stderr, falling back to stdout.
        process.stderr.write(renderRewake(messages));
        process.exitCode = REWAKE_EXIT_CODE;
      };
      try {
        if (access.kind === 'cloud') {
          // The fallback drains like a monitor but is not one: advertising
          // watchingUntil would make the next Stop stand down into a gap once
          // this waiter is superseded, matching receiverHeartbeat: sdkHost.
          await watchCloud(access.runtime, agentId, 'claude-code', true, wake, {
            replaced: claim.superseded,
            monitor: false,
            pauseWhile: dormant,
          });
          return;
        }
        await watchInbox(
          (await localContext()).repos,
          agentId,
          'claude-code',
          1000,
          true,
          (messages) => {
            recordDeliveredMessages(telemetry, messages);
            wake(messages);
          },
          {
            hookPayload,
            replaced: claim.superseded,
            // An SDK waiter is the session's only receiver and keeps beating;
            // an interactive fallback must not, or the next Stop would see a
            // live receiver and stand down into a delivery gap.
            receiverHeartbeat: sdkHost,
            pauseWhile: dormant,
          },
        );
      } finally {
        cancel();
        claim.release();
      }
    });

  inbox
    .command('watch')
    .description('Wait for messages and emit one line per message for a harness monitor')
    .option('--agent <id>', 'Agent id; defaults to the current harness session')
    .option('--provider <name>', 'Client the agent runs in', 'grok')
    .option('--interval <ms>', 'Polling interval in milliseconds', '1000')
    .option('--once', 'Exit after emitting the first non-empty batch')
    .option('--from-hook', 'Read the native session id from a hook payload on stdin')
    .option('--format <format>', 'Output format: monitor or stop', 'monitor')
    .action(async (options) => {
      const access = cloudAccess(process.cwd());
      if (access.kind === 'local' && !workspaceExists(process.cwd())) return;
      if (access.kind === 'unusable') throw new Error(`Concord Cloud: ${access.reason}`);
      const hookPayload = options.fromHook === true ? ((await readHookPayload()) ?? '') : undefined;
      const identityOptions = {
        kind: options.provider,
        ...(hookPayload === undefined ? {} : { hookPayload }),
      };
      if (options.format !== 'monitor' && options.format !== 'stop') {
        throw new Error(`Unknown --format: ${options.format}`);
      }
      const format = options.format;
      if (access.kind === 'cloud') {
        // Cloud keeps environment identity: session bindings are local.
        const agentId = resolveInboxOwner(options.agent, process.env, identityOptions);
        // Long-polls the cloud, so --interval does not apply.
        await watchCloud(
          access.runtime,
          agentId,
          options.provider,
          options.once === true,
          (messages) => {
            writeMessages(format, messages);
          },
        );
        return;
      }
      const context = await import('../context.js').then((module) =>
        module.openContext(process.cwd()),
      );
      const parsedInterval = Number.parseInt(options.interval, 10);
      if (!Number.isFinite(parsedInterval) || parsedInterval < 250) {
        throw new Error('--interval must be at least 250 milliseconds.');
      }
      // A watcher that outlives a `/resume` keeps its spawn-time session id;
      // resolving the live binding on every poll lets it follow the session
      // the hooks now report (#180). With a hook payload the session is
      // already named, so identity stays static.
      const resolveTarget = (): { agentId: string; session: string | null } => {
        if (hookPayload !== undefined) {
          return {
            agentId: resolveInboxOwner(options.agent, process.env, identityOptions),
            session: currentSession(options.provider, hookPayload),
          };
        }
        const live = resolveLiveAgent(
          context.repos,
          options.agent,
          process.env,
          context.repoRoot,
          identityOptions,
        );
        return {
          agentId: live.agentId,
          session: live.drifted ? null : currentSession(options.provider, hookPayload),
        };
      };
      const first = resolveTarget();
      await watchInbox(
        context.repos,
        first.agentId,
        options.provider,
        parsedInterval,
        options.once === true,
        (messages) => {
          recordDeliveredMessages(telemetry, messages);
          writeMessages(format, messages);
        },
        {
          ...(hookPayload === undefined ? {} : { hookPayload }),
          resolveTarget,
        },
      );
    });

  inbox
    .command('release')
    .description("Drop this session's idle receiver lease, so hooks stop seeing a live monitor")
    .option('--agent <id>', 'Agent id; defaults to CONCORD_AGENT_ID, then to the current session')
    .option('--provider <name>', 'Client the agent runs in', 'claude-code')
    .action(async (options) => {
      const access = cloudAccess(process.cwd(), { timeoutMs: HOOK_TIMEOUT_MS });
      if (access.kind === 'local' && !workspaceExists(process.cwd())) return;
      if (access.kind === 'unusable') return;
      // Cloud receivers release themselves when their watch exits.
      if (access.kind === 'cloud') return;
      const context = await import('../context.js').then((module) =>
        module.openContext(process.cwd()),
      );
      // The lease lives on the agent the monitor serves now — after a /resume
      // drift that is the live binding's agent, not the spawn-time env's.
      const live = resolveLiveAgent(context.repos, options.agent, process.env, context.repoRoot, {
        kind: options.provider,
      });
      const endpoint = context.repos.agentEndpoints.getByAgent(live.agentId);
      if (endpoint !== undefined) {
        // Only the monitor instance that holds the lease may drop it: after a
        // /resume swap this process can resolve to an agent a replacement
        // monitor now serves, and clearing blindly would strand its receiver.
        context.repos.agentEndpoints.clearReceiver(
          endpoint.endpointId,
          monitorInstanceId(process.env),
        );
      }
    });
}
