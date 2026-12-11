import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { userConcordDir } from '../../config/user-config.js';

/** How long an unanswered listener reminder stays quiet before it is repeated. */
export const LISTENER_NUDGE_COOLDOWN_MS = 10 * 60 * 1000;

/**
 * Whether this agent may be asked to start its listener now, recording the ask.
 * Time-based rather than once only: a listener can start and die between two
 * prompts without any hook seeing it alive. Fails quiet, because an ask that
 * cannot be recorded would be repeated on every prompt.
 */
export function takeListenerNudge(
  agentId: string,
  env: NodeJS.ProcessEnv,
  now: number = Date.now(),
): boolean {
  const dir = join(userConcordDir(env), 'listener-nudges');
  const path = join(dir, createHash('sha256').update(agentId).digest('hex').slice(0, 16));
  try {
    const elapsed = now - Number(readFileSync(path, 'utf8'));
    if (elapsed >= 0 && elapsed < LISTENER_NUDGE_COOLDOWN_MS) return false;
  } catch {
    // Never asked, or the record is unreadable: ask, if it can be recorded.
  }
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, String(now));
    return true;
  } catch {
    return false;
  }
}
