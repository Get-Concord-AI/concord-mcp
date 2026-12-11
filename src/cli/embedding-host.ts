import { closeSync, globSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

import { codexHome } from '../install/codex-config.js';

/**
 * Apps that run coding agents inside their own UI, detected from the
 * environment they give the agent's processes (hooks included).
 *
 * Conductor (https://www.conductor.build) sets `CONDUCTOR_SESSION_ID` in every
 * agent process it launches, documented at
 * https://www.conductor.build/docs/reference/environment-variables. It drives
 * Codex through its own `codex app-server` over stdio and Claude Code through
 * the Claude Agent SDK, so Concord's terminal adapters must not assume they
 * own the session.
 */
export type EmbeddingHost = 'conductor';

export function embeddingHost(env: NodeJS.ProcessEnv): EmbeddingHost | undefined {
  // Set only in the agent processes Conductor launches, not in its terminals,
  // where a user may run an agent CLI of their own.
  const sessionId = env['CONDUCTOR_SESSION_ID']?.trim();
  return sessionId !== undefined && sessionId !== '' ? 'conductor' : undefined;
}

const TERMINAL_ORIGINATOR = 'codex-tui';
const sessionMetaSchema = z.object({
  type: z.literal('session_meta'),
  payload: z.object({ id: z.string(), originator: z.string() }),
});

/** Read just the first rollout line, never the conversation. */
function terminalRollout(env: NodeJS.ProcessEnv, threadId: string): boolean {
  // Do not interpolate arbitrary hook input into a glob.
  if (!/^[a-zA-Z0-9-]+$/u.test(threadId)) return false;
  try {
    const home = codexHome(env);
    const matches = globSync(`sessions/*/*/*/rollout-*-${threadId}.jsonl`, { cwd: home });
    const path = matches[0];
    if (matches.length !== 1 || path === undefined) return false;
    const fd = openSync(join(home, path), 'r');
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      const length = readSync(fd, buffer, 0, buffer.length, 0);
      const end = buffer.subarray(0, length).indexOf(10);
      if (end === -1) return false;
      const meta = sessionMetaSchema.parse(JSON.parse(buffer.toString('utf8', 0, end)));
      return meta.payload.id === threadId && meta.payload.originator === TERMINAL_ORIGINATOR;
    } finally {
      closeSync(fd);
    }
  } catch {
    // A missing/deferred or unreadable rollout is not evidence of ownership.
    return false;
  }
}

/**
 * Whether a SessionStart hook reports a thread its own process just created,
 * so the rollout's originator names the current owner. `/clear` starts a new
 * thread with a new rollout; a resume reuses one another app may have created.
 */
export function startsCodexThread(
  hook: { hook_event_name?: string | undefined; source?: string | undefined } | undefined,
): boolean {
  return (
    hook?.hook_event_name === 'SessionStart' &&
    (hook.source === 'startup' || hook.source === 'clear')
  );
}

/**
 * Whether Concord's managed Codex app-server may host this Codex thread.
 *
 * The host resumes the thread in Concord's own daemon and starts turns there.
 * When another app's app-server owns the thread, those turns would run in a
 * second process its UI never shows, writing the same rollout. Such sessions
 * get hook delivery (PostToolUse and Stop) instead.
 */
export function codexThreadHostable(
  env: NodeJS.ProcessEnv,
  threadId?: string,
  freshStart = false,
): boolean {
  if (embeddingHost(env) !== undefined) return false;
  // Our explicit launcher gives both the TUI and its dedicated app-server
  // this URL. It connects to that very server, not a competing writer.
  if (env['CONCORD_CODEX_APP_SERVER_URL']?.trim()) return true;
  const override = env['CODEX_INTERNAL_ORIGINATOR_OVERRIDE'];
  if (override !== undefined && override !== TERMINAL_ORIGINATOR) return false;

  // A resume may change owners; the first session_meta still names the creator.
  // Without an explicit managed launch, only consider a fresh SessionStart.
  return freshStart && threadId !== undefined && terminalRollout(env, threadId);
}
