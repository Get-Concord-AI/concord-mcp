import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { userConcordDir } from './user-config.js';

/**
 * What a session's hooks tell its MCP server, which cannot see turns itself:
 * whether the agent is working, one small file per agent. And what the server
 * tells the hooks: a notice for the agent, which only a hook can show mid-turn.
 *
 * Hooks write these after every tool call, so nothing here may ever fail one.
 */

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const turnSchema = z.object({
  /** Where the session's own hooks last placed it. */
  state: z.enum(['working', 'idle', 'ended']),
  /** When that hook ran, in ms since the epoch. */
  at: z.number(),
});
export type RecordedTurn = z.infer<typeof turnSchema>;

function directory(env: NodeJS.ProcessEnv): string {
  return join(userConcordDir(env), 'sessions');
}

/** Agent ids hold `:` and may be chosen by an operator, so the name is a hash. */
function pathFor(agentId: string, kind: 'turn' | 'notice', env: NodeJS.ProcessEnv): string {
  return join(directory(env), `${createHash('sha256').update(agentId).digest('hex')}.${kind}`);
}

/** Whole or not at all: another process may be reading it. */
function replaceFile(path: string, content: string): void {
  const temp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, path);
}

/** Drops the files of sessions too old to still be running. */
function prune(env: NodeJS.ProcessEnv, now: number): void {
  for (const name of readdirSync(directory(env))) {
    const path = join(directory(env), name);
    if (statSync(path).mtimeMs < now - RETENTION_MS) rmSync(path, { force: true });
  }
}

export function recordTurn(
  agentId: string,
  state: RecordedTurn['state'],
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): void {
  try {
    mkdirSync(directory(env), { recursive: true, mode: 0o700 });
    replaceFile(pathFor(agentId, 'turn', env), JSON.stringify({ state, at: now }));
    if (state === 'ended') prune(env, now);
  } catch {
    // Unrecorded, the agent's own Concord calls still say when it was working.
  }
}

/** Undefined for an agent whose harness has no hooks, or none that ran yet. */
export function readTurn(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): RecordedTurn | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(pathFor(agentId, 'turn', env), 'utf8'));
    return turnSchema.safeParse(raw).data;
  } catch {
    return undefined;
  }
}

/** Leaves the agent something to be told by whichever reaches it first, a hook or a tool result. */
export function leaveNotice(
  agentId: string,
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    mkdirSync(directory(env), { recursive: true, mode: 0o700 });
    replaceFile(pathFor(agentId, 'notice', env), text);
  } catch {
    // The edit guard and the next start_work still say who holds the files.
  }
}

/** Takes the agent's notice, once: the rename lets only one of two readers have it. */
export function takeNotice(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const path = pathFor(agentId, 'notice', env);
  const taken = `${path}.${String(process.pid)}.taken`;
  try {
    renameSync(path, taken);
    const text = readFileSync(taken, 'utf8');
    rmSync(taken, { force: true });
    return text;
  } catch {
    return undefined;
  }
}
