import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod';

import { readUserConfig } from '../config/user-config.js';
import { t3Thread, type T3Thread } from './t3-thread.js';
import { readWakeAddress, writeWakeAddress, type WakeAddress } from './wake-address.js';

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
const MIN_GAP_MS = 60_000;
const HOUR_MS = 3_600_000;
/** Two agents answering each other must run out of wakes, not run all night. */
const MAX_PER_HOUR = 6;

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

/** Whether a message is still waiting, from `inspect_work`'s answer about it. */
export function stillWaiting(structuredContent: unknown, messageId: string): boolean {
  const { data } = z
    .object({ thread: z.array(z.object({ messageId: z.string(), status: z.string() })) })
    .safeParse(structuredContent);
  return data?.thread.some((m) => m.messageId === messageId && m.status === 'sent') ?? false;
}

export type WakeOutcome = 'woken' | 'not needed' | 'cannot' | 'off' | 'gave up';

export interface WakeDeps {
  readonly env: NodeJS.ProcessEnv;
  /** Whether the message is still undelivered. */
  readonly waiting: (messageId: string) => Promise<boolean>;
  readonly thread?: (address: WakeAddress) => T3Thread;
  readonly wait?: (ms: number) => Promise<unknown>;
  readonly now?: () => number;
}

function withinLimit(wokenAt: readonly number[], now: number): boolean {
  const last = wokenAt.at(-1);
  return wokenAt.length < MAX_PER_HOUR && (last === undefined || now - last >= MIN_GAP_MS);
}

/** Wakes the message's recipient, unless it receives it first or must be left alone. */
export async function wakeRecipient(sent: SentMessage, deps: WakeDeps): Promise<WakeOutcome> {
  const { env, waiting, now = Date.now } = deps;
  // Unreferenced: a server whose session ends must not stay up to wake another.
  const wait = deps.wait ?? ((ms) => delay(ms, undefined, { ref: false }));
  if (readUserConfig(env).wakeSessions === false) return 'off';
  if (readWakeAddress(env, sent.recipient_agent_id) === undefined) return 'cannot';

  for (const ms of CHECKS_MS) {
    await wait(ms);
    if (!(await waiting(sent.message_id))) return 'not needed';
    // Read again: it may have been reopened, or woken by someone else, since.
    const address = readWakeAddress(env, sent.recipient_agent_id);
    if (address === undefined) return 'cannot';
    const thread = (deps.thread ?? (({ cli, threadId }) => t3Thread(cli, threadId)))(address);
    const state = await thread.state();
    if (state === 'dismissed') return 'cannot';
    if (state === 'busy') continue;
    const wokenAt = address.wokenAt.filter((at) => now() - at < HOUR_MS);
    if (!withinLimit(wokenAt, now())) continue;
    // Before sending, so a wake that fails is not tried without end.
    writeWakeAddress(env, { ...address, wokenAt: [...wokenAt, now()] });
    await thread.send(WAKE_TEXT);
    return 'woken';
  }
  return 'gave up';
}
