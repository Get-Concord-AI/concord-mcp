/**
 * The pieces of `concord inbox` that other commands and hooks share: keeping a
 * pull endpoint registered, draining messages into a session, and reading a
 * hook's payload. Kept apart from `inbox.ts` so a module that `inbox.ts` loads
 * lazily, such as the pre-question drain, can use them without importing it back.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { ClaimOptions, Repositories } from '../../db/index.js';
import {
  capabilityFor,
  effectiveEndpointCapabilities,
  encodeCapabilities,
  type EndpointCapability,
} from '../../domain/delivery.js';
import { resolveSessionId } from '../../domain/identity.js';
import { toDeliverable, type DeliverableMessage } from '../../domain/pull-inbox.js';
import { sessionKey } from '../../domain/receipts.js';
import type { TelemetryRecorder } from '../../telemetry/events.js';
import { ensureAgentRegistered } from '../../tools/register-agent.js';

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

/** The opaque key of the session this command runs for, when it can tell. */
export function currentSession(provider: string, hookPayload: string | undefined): string | null {
  const raw = resolveSessionId(process.env, {
    kind: provider,
    ...(hookPayload === undefined ? {} : { hookPayload }),
  });
  return raw === undefined ? null : sessionKey(raw);
}

/**
 * Read a hook payload piped on stdin. Only ever called behind `--from-hook`:
 * a plugin monitor's stdin may stay open for the life of the session, and
 * blocking on it there would silently wedge message delivery.
 */
export function readHookPayload(): string | undefined {
  if (process.stdin.isTTY) return undefined;
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return undefined;
  }
}

export function recordDeliveredMessages(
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
