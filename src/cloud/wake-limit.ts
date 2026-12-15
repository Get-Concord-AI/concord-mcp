import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { wakePath } from './wake-address.js';

const MIN_GAP_MS = 60_000;
const HOUR_MS = 3_600_000;
/** Two agents answering each other must run out of wakes, not run all night. */
const MAX_PER_HOUR = 6;

/**
 * Takes one of the wakes a session is allowed, or returns false when it has had
 * one within the minute or six within the hour.
 *
 * Every sender on the machine is a process of its own, and several may try at
 * once. So a wake is a numbered file, created only if absent: those that saw
 * the same history go for the same number, and one gets it. Refused too when
 * the file cannot be written, or nothing would be counting.
 */
export function claimWake(env: NodeJS.ProcessEnv, agentId: string): boolean {
  const dir = wakePath(env, agentId);
  const fileOf = (wake: number): string => join(dir, String(wake));
  try {
    mkdirSync(dir, { recursive: true });
    const wakes = readdirSync(dir)
      .map(Number)
      .filter(Number.isSafeInteger)
      .sort((a, b) => a - b)
      .map((wake) => ({ wake, ageMs: Date.now() - statSync(fileOf(wake)).mtimeMs }));
    const last = wakes.at(-1);
    if (last !== undefined && last.ageMs < MIN_GAP_MS) return false;
    if (wakes.filter(({ ageMs }) => ageMs < HOUR_MS).length >= MAX_PER_HOUR) return false;

    writeFileSync(fileOf((last?.wake ?? 0) + 1), '', { flag: 'wx', mode: 0o600 });
    // The new one is now the last, which keeps the numbers climbing.
    for (const { wake, ageMs } of wakes) {
      if (ageMs >= HOUR_MS) rmSync(fileOf(wake), { force: true });
    }
    return true;
  } catch {
    return false;
  }
}
