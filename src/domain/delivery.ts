/**
 * How a message reaches an agent, and what an agent can be reached *during*.
 *
 * A Concord `agent_id` is the standard identity; `agent_endpoints` is the
 * routing table that says how to get to it. Everything harness-specific lives
 * behind these two closed unions, so adding a client means adding a case the
 * compiler forces you to handle — not a new branch in the send path.
 */

import {
  configuredMonitorCapabilityFor,
  defaultCapabilityFor,
  deliveryCapabilities,
  harnessNames,
  reaches,
  transports,
  type DeliveryCapability,
  type EndpointCapability,
  type Reach,
  type Transport,
} from './harness-config.js';
import type { AgentEndpointRecord } from '../db/rows.js';

export {
  deliveryCapabilities,
  reaches,
  transports,
  type DeliveryCapability,
  type EndpointCapability,
  type Reach,
  type Transport,
};

/**
 * Whether a registered endpoint can still take a message. An expired lease
 * means the session is gone; queueing a message for it would strand the message.
 */
export function endpointPromptable(
  endpoint: AgentEndpointRecord | undefined,
  now = Date.now(),
): boolean {
  return (
    endpoint?.status === 'connected' &&
    transports.some((transport) => endpoint.capabilities.includes(transport)) &&
    (endpoint.expiresAt === null || Date.parse(endpoint.expiresAt) > now)
  );
}

/**
 * Which states an agent can be reached in.
 *
 * `busy` — a turn is running, so a tool-result hook will be hit.
 * `idle`  — sitting at the prompt with nothing scheduled; only a background
 *           watcher or an external push gets in.
 *
 * Codex hooks are `busy` only: an idle Codex session runs no hook and does not
 * see a queued message until its next turn. Telling the sender that is the
 * difference between "queued" and "silently ignored for an hour".
 */
/** What a given client can do. Unknown clients get the conservative answer. */
export function capabilityFor(provider: string): EndpointCapability {
  return defaultCapabilityFor(provider);
}

/** Capability advertised by a live harness-owned inbox monitor. */
export function monitorCapabilityFor(provider: string): EndpointCapability {
  return configuredMonitorCapabilityFor(provider);
}

/** Whether a harness monitor can wake an idle session instead of swallowing messages. */
export function supportsMonitorDelivery(provider: string): boolean {
  return monitorCapabilityFor(provider).reach.includes('idle');
}

/** Known harnesses whose monitor mode cannot wake an idle session. */
export function nonIdleMonitorProviders(): readonly string[] {
  return harnessNames.filter((name) => !supportsMonitorDelivery(name));
}

/** Serialize a capability for the endpoint row's `capabilities` column. */
export function encodeCapabilities(capability: EndpointCapability): string[] {
  return [...new Set([capability.transport, ...capability.operations, ...capability.reach])];
}

/** Read reach back off a stored endpoint. */
function decodeReach(capabilities: readonly string[]): Reach[] {
  return reaches.filter((reach) => capabilities.includes(reach));
}

/**
 * What to tell the sender about a message that has been accepted but not yet
 * seen. An agent that cannot be reached while idle may sit on it indefinitely,
 * and a sender that believes otherwise will wait on a reply that never comes.
 */
export function deliveryOutlook(capabilities: readonly string[]): string {
  if (capabilities.includes('inject') && capabilities.includes('steer')) {
    // Queued, not pushed: a receiver in that session pulls it within seconds.
    return (
      "It is queued, and that agent's live receiver picks it up within seconds whether it is " +
      'working or idle: a busy turn is steered and an idle session starts a turn.'
    );
  }
  return decodeReach(capabilities).includes('idle')
    ? 'It will arrive on its own, whether that agent is working or idle.'
    : 'That agent only checks between steps of its own work, so an idle session ' +
        'will not see this until its next turn.';
}

/**
 * Added to a sender's outlook when the recipient's session last reported
 * stopping for its user. Hedged on purpose: dismissing a prompt reports
 * nothing, so the flag can outlive the wait it describes.
 */
export function awaitingUserOutlook(since: string): string {
  return (
    `That agent stopped to wait on its user at ${since} (a question or permission prompt); ` +
    'if it is still waiting, it will not see this until they respond.'
  );
}

/** Whether the endpoint should be contacted instead of waiting for a pull. */
export function supportsImmediateDelivery(capabilities: readonly string[]): boolean {
  return capabilities.includes('inject') || capabilities.includes('steer');
}

/** The small part of an endpoint needed to derive honest receive capability. */
export interface ReceiverEndpoint {
  transport: string;
  capabilities: readonly string[];
  status: string;
  expiresAt: string | null;
  receiverExpiresAt: string | null;
}

/** Whether something is presently able to wake this endpoint while it is idle. */
export function receiverActive(endpoint: ReceiverEndpoint | undefined, now = Date.now()): boolean {
  if (
    endpoint?.status !== 'connected' ||
    (!endpoint.capabilities.includes('idle') && !endpoint.capabilities.includes('inject'))
  ) {
    return false;
  }
  if (endpoint.transport !== 'pull') {
    return endpoint.expiresAt === null || Date.parse(endpoint.expiresAt) > now;
  }
  return endpoint.receiverExpiresAt !== null && Date.parse(endpoint.receiverExpiresAt) > now;
}

/** The agents something can wake right now, however long ago they last did anything. */
export function reachableAgents(
  endpoints: readonly (ReceiverEndpoint & { readonly agentId: string })[],
  now = Date.now(),
): ReadonlySet<string> {
  return new Set(
    endpoints
      .filter((endpoint) => receiverActive(endpoint, now))
      .map((endpoint) => endpoint.agentId),
  );
}

/** Strip idle-only promises when the process that fulfils them is not alive. */
export function effectiveEndpointCapabilities(
  endpoint: ReceiverEndpoint | undefined,
  now = Date.now(),
): string[] {
  if (endpoint === undefined) return [];
  if (receiverActive(endpoint, now)) return [...endpoint.capabilities];
  return endpoint.capabilities.filter(
    (capability) => capability !== 'idle' && capability !== 'inject',
  );
}
