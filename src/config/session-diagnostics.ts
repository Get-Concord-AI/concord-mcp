import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { userConcordDir } from './user-config.js';
import { VERSION } from '../version.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const VERSION_RETENTION_MS = 30 * DAY_MS;

function directory(env: NodeJS.ProcessEnv): string {
  return join(userConcordDir(env), 'diagnostics');
}

function versionPath(agentId: string, env: NodeJS.ProcessEnv, source: 'server' | 'hook'): string {
  return join(
    directory(env),
    createHash('sha256').update(agentId).digest('hex') +
      (source === 'server' ? '.version' : '.hook-version'),
  );
}

/** Drops the versions of sessions too old to still be running. */
function pruneVersions(env: NodeJS.ProcessEnv): void {
  const cutoff = Date.now() - VERSION_RETENTION_MS;
  for (const name of readdirSync(directory(env))) {
    if (!/\.(?:hook-)?version$/u.test(name)) continue;
    const path = join(directory(env), name);
    if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
  }
}

export function recordSessionVersion(
  agentId: string,
  env = process.env,
  source: 'server' | 'hook' = 'server',
): void {
  try {
    mkdirSync(directory(env), { recursive: true });
    writeFileSync(versionPath(agentId, env, source), VERSION);
    pruneVersions(env);
  } catch {
    // Diagnostics never prevent a session from starting.
  }
}

/** Keeps the version of the one session this server belongs to, for as long as it runs. */
export function keepSessionVersion(agentId: string, env = process.env): void {
  recordSessionVersion(agentId, env);
  setInterval(() => {
    recordSessionVersion(agentId, env);
  }, DAY_MS).unref();
}

const lastRecorded = new Map<string, number>();

/** Records a session's version when it is used, at most daily: a shared server outlives its sessions. */
export function recordActiveSessionVersion(
  agentId: string,
  env = process.env,
  now = Date.now(),
): void {
  if (now - (lastRecorded.get(agentId) ?? -Infinity) < DAY_MS) return;
  lastRecorded.set(agentId, now);
  recordSessionVersion(agentId, env);
}

export function sessionVersion(
  agentId: string,
  env: NodeJS.ProcessEnv,
  source: 'server' | 'hook' = 'server',
): string | undefined {
  try {
    const version = readFileSync(versionPath(agentId, env, source), 'utf8');
    return /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

function failuresPath(env: NodeJS.ProcessEnv, day: number): string {
  return join(directory(env), `hook-failures-${String(day)}.log`);
}

/** Only fixed, actionable error categories are stored, never hook payloads,
 * paths, arbitrary exception text or tokens. */
export function recordHookFailure(error: string, env = process.env, now = Date.now()): void {
  const reason = /schema|version|migration/iu.test(error)
    ? 'Store schema or version mismatch; restart sessions after upgrading'
    : /sqlite|database/iu.test(error)
      ? 'Database error; check the workspace store'
      : /network|fetch|timeout|reach/iu.test(error)
        ? 'Connection failed; check connectivity'
        : 'Hook execution failed; check the harness hook log';
  try {
    mkdirSync(directory(env), { recursive: true });
    const path = failuresPath(env, Math.floor(now / DAY_MS));
    // Separate daily buckets avoid races between concurrent hooks at midnight.
    // Keep the current and previous day; neither is ever truncated by a writer.
    const day = Math.floor(now / DAY_MS);
    for (const file of readdirSync(directory(env))) {
      const match = /^hook-failures-(\d+)\.log$/u.exec(file);
      if (match !== null && Number(match[1]) < day - 1) {
        rmSync(join(directory(env), file), { force: true });
      }
    }
    appendFileSync(path, `${String(now)}\t${reason}\n`);
  } catch {
    // Diagnostics never change a hook's result.
  }
}

export function hookFailureSummary(env: NodeJS.ProcessEnv, now = Date.now()): string {
  const entries = [0, 1].flatMap((offset) => {
    try {
      return readFileSync(failuresPath(env, Math.floor(now / DAY_MS) - offset), 'utf8')
        .split('\n')
        .flatMap((line) => {
          const [time, reason] = line.split('\t');
          const at = Number(time);
          return reason !== undefined && at > now - DAY_MS && at <= now ? [{ at, reason }] : [];
        });
    } catch {
      return [];
    }
  });
  entries.sort((a, b) => b.at - a.at);
  const last = entries[0];
  return `Recent hook failures (24h): ${String(entries.length)}${last === undefined ? '' : `; last error: ${last.reason}`}`;
}
