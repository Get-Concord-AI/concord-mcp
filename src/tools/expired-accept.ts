import type { TaskRecord } from '../db/index.js';
import type { HandoffLifecycleResult } from './handoff-lifecycle.js';
import type { TaskLifecycleResult } from './task-lifecycle.js';

/**
 * An accept found its assignment or handoff expired. The expiry is already
 * committed, so the caller still has a write to publish before it reports this.
 */
export class ExpiredOfferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpiredOfferError';
  }
}

/** An accept that found the offer expired gave the caller nothing, so it must not read as accepted. */
export function acceptedOrThrow<T extends TaskLifecycleResult | HandoffLifecycleResult>(
  before: TaskRecord,
  result: T,
): T {
  const transition = result.ownershipEvent.transition;
  if (transition !== 'expire_assignment' && transition !== 'expire_handoff') return result;
  const offer = transition === 'expire_handoff' ? 'handoff' : 'assignment';
  throw new ExpiredOfferError(
    `The ${offer} of ${before.taskId} expired at ${before.leaseExpiresAt ?? 'an unknown time'}; ` +
      `nothing was accepted. It is ${result.task.status}, owned by ${result.task.agentId ?? 'nobody'}.`,
  );
}
