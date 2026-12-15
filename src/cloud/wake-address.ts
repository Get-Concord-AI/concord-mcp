import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { z } from 'zod';

import { userHome } from '../config/paths.js';
import { userConcordDir } from '../config/user-config.js';
import type { AgentIdentity } from '../domain/identity.js';

/**
 * Where a session on this machine can be woken once the app running it has
 * closed it. A closed session has no process left to hear from, so each says
 * while it runs how to reach it afterwards; one with no address cannot be woken.
 */

const addressSchema = z.object({
  agentId: z.string(),
  app: z.literal('t3-code'),
  threadId: z.string(),
  /** T3's command line, by its absolute path. */
  cli: z.string().refine(isAbsolute),
  /** T3's data folder, when the session was given one: a machine can run several. */
  home: z.string().refine(isAbsolute).optional(),
});
export type WakeAddress = z.infer<typeof addressSchema>;

/** Where what is known about waking an agent is kept, before any extension. */
export function wakePath(env: NodeJS.ProcessEnv, agentId: string): string {
  const name = createHash('sha256').update(agentId).digest('hex').slice(0, 16);
  return join(userConcordDir(env), 'wake', name);
}

function addressPath(env: NodeJS.ProcessEnv, agentId: string): string {
  return `${wakePath(env, agentId)}.json`;
}

export function readWakeAddress(env: NodeJS.ProcessEnv, agentId: string): WakeAddress | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(addressPath(env, agentId), 'utf8'));
    const address = addressSchema.parse(raw);
    return address.agentId === agentId ? address : undefined;
  } catch {
    return undefined;
  }
}

export function writeWakeAddress(env: NodeJS.ProcessEnv, address: WakeAddress): void {
  const path = addressPath(env, address.agentId);
  mkdirSync(join(userConcordDir(env), 'wake'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(address, null, 2)}\n`, { mode: 0o600 });
}

/**
 * The T3 thread this server's session is, or undefined when it is not one.
 *
 * Every process a T3 session starts inherits its thread id, entrypoint and all
 * — including another Claude, which is a session of its own and would be woken
 * in the wrong thread. `CLAUDE_PID` tells them apart: Claude sets it for what
 * it runs, so a server sees it only when its own Claude was run by another.
 */
function t3ThreadId(
  env: NodeJS.ProcessEnv,
  identity: AgentIdentity | undefined,
): string | undefined {
  if (identity?.kind !== 'claude-code' || identity.origin !== 'session') return undefined;
  if (env['CLAUDE_CODE_ENTRYPOINT'] !== 't3-code' || env['CLAUDE_PID'] !== undefined) {
    return undefined;
  }
  const threadId = env['T3CODE_THREAD_ID']?.trim();
  return threadId === '' ? undefined : threadId;
}

/** Records how to wake this session, when its app can. Never fails its server. */
export function recordWakeAddress(
  env: NodeJS.ProcessEnv,
  identity: AgentIdentity | undefined,
): void {
  const threadId = t3ThreadId(env, identity);
  if (identity === undefined || threadId === undefined) return;
  const home = env['T3CODE_HOME']?.trim();
  const command = process.platform === 'win32' ? 't3.cmd' : 't3';
  try {
    writeWakeAddress(env, {
      agentId: identity.agentId,
      app: 't3-code',
      threadId,
      cli: env['T3CODE_CLI_PATH'] ?? join(userHome(env), '.t3', 'bin', command),
      ...(home === undefined || home === '' ? {} : { home: resolve(home) }),
    });
  } catch {
    // Not recorded, so not woken: its messages wait, as they always did.
  }
}
