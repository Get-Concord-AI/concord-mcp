import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod';

import { readUserConfig } from '../config/user-config.js';
import { t3Thread } from './t3-thread.js';
import { readWakeAddress, type WakeAddress } from './wake-address.js';
import { claimWake } from './wake-limit.js';

/**
 * Waking a session its app has closed, when another agent messages it. The
 * sender's server does it, for a recipient on the same machine: nothing of the
 * recipient's is running.
 */

/**
 * What a woken session is told. Fixed, and never the message itself: an app
 * hands this over as it would its user's words, and another agent's must only
 * ever arrive framed as another agent's.
 */
export const WAKE_TEXT =
  'Automatic notice from Concord, not from your user: another agent sent this session a message ' +
  'while it was closed. Call inspect_work to read it.';

/**
 * When to look at a message again, after the last look. A running session has
 * one within moments; one that is busy may not for minutes, and may be closed
 * before it does.
 */
const CHECKS_MS = [8_000, 60_000, 300_000];

/** A message as `update_work` reports having sent it. */
const sentMessage = z.object({
  operation: z.enum(['prompt', 'reply']),
  status: z.literal('sent'),
  message_id: z.string(),
  sender_agent_id: z.string(),
  recipient_agent_id: z.string(),
  unrequested_reply: z.boolean().default(false),
});
export type SentMessage = z.infer<typeof sentMessage>;

/** The sent message worth waking for in a tool's result, if it is one. */
export function messageToWakeFor(structuredContent: unknown): SentMessage | undefined {
  const { data: sent } = sentMessage.safeParse(structuredContent);
  // A reply nobody asked for is a thank-you; it can wait.
  if (sent === undefined || sent.unrequested_reply) return undefined;
  return sent.recipient_agent_id === sent.sender_agent_id ? undefined : sent;
}

const messageThread = z.object({
  thread: z.array(z.object({ messageId: z.string(), status: z.string() })),
});

/** Whether a message is still waiting, from `inspect_work`'s answer about it; throws without one. */
export function stillWaiting(structuredContent: unknown, messageId: string): boolean {
  const { thread } = messageThread.parse(structuredContent);
  return thread.some((m) => m.messageId === messageId && m.status === 'sent');
}

export type WakeOutcome = 'woken' | 'not needed' | 'cannot' | 'off' | 'gave up';

export interface WakeDeps {
  readonly env: NodeJS.ProcessEnv;
  /** Whether the message is still undelivered. */
  readonly waiting: (messageId: string) => Promise<boolean>;
  readonly thread?: typeof t3Thread;
  readonly wait?: (ms: number) => Promise<void>;
}

/** How to wake an agent, or why not to. */
function wakeable(env: NodeJS.ProcessEnv, agentId: string): WakeAddress | 'cannot' | 'off' {
  if (readUserConfig(env).wakeSessions === false) return 'off';
  return readWakeAddress(env, agentId) ?? 'cannot';
}

/** One look at a message, waking its recipient if the time is right. */
async function look(sent: SentMessage, deps: WakeDeps): Promise<WakeOutcome | 'not yet'> {
  if (!(await deps.waiting(sent.message_id))) return 'not needed';
  // Read now: by the last look, what was true of it is minutes old.
  const address = wakeable(deps.env, sent.recipient_agent_id);
  if (typeof address === 'string') return address;
  const thread = (deps.thread ?? t3Thread)(address, deps.env);
  const state = await thread.state();
  if (state === 'dismissed') return 'cannot';
  if (state === 'busy') return 'not yet';
  // Asking T3 took a moment, in which its user may have started a turn.
  if (!(await deps.waiting(sent.message_id))) return 'not needed';
  // Claimed before sending, so a wake that fails is not tried without end.
  if (!claimWake(deps.env, sent.recipient_agent_id)) return 'not yet';
  await thread.send(WAKE_TEXT);
  return 'woken';
}

/** Wakes the message's recipient, unless it receives it first or must be left alone. */
export async function wakeRecipient(sent: SentMessage, deps: WakeDeps): Promise<WakeOutcome> {
  // Unreferenced: a server whose session ends must not stay up to wake another.
  const wait = deps.wait ?? ((ms) => delay(ms, undefined, { ref: false }));
  const now = wakeable(deps.env, sent.recipient_agent_id);
  if (typeof now === 'string') return now;

  for (const ms of CHECKS_MS) {
    await wait(ms);
    // Failing to look, or to wake it, may pass; there is nobody to tell of it.
    const outcome = await look(sent, deps).catch(() => 'not yet' as const);
    if (outcome !== 'not yet') return outcome;
  }
  return 'gave up';
}
