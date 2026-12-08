import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import Database from 'better-sqlite3';
import { z } from 'zod';

import { migrations } from './schema.js';
import { isSqliteBusy } from './sqlite-errors.js';

/** An open better-sqlite3 database instance. */
export type ConcordDatabase = Database.Database;

const userVersionSchema = z.number().int().nonnegative();
const BUSY_TIMEOUT_MS = 5_000;
const BUSY_RETRY_MS = 10;

/**
 * Open (creating if needed) the Concord SQLite database at `filename`, enable
 * WAL + foreign keys, and apply any outstanding migrations. Pass `':memory:'`
 * for an ephemeral database (used in tests).
 */
export function openDatabase(filename: string): ConcordDatabase {
  if (filename !== ':memory:') {
    mkdirSync(dirname(filename), { recursive: true });
  }
  const db = new Database(filename);
  // Several hooks and monitors open this file at once. Wait for brief writers
  // before any statement that can contend, including the journal-mode switch.
  db.pragma(`busy_timeout = ${String(BUSY_TIMEOUT_MS)}`);
  enableWal(db);
  // Enforcement stays off while migrating: rebuilding a referenced table is
  // only possible without it, and SQLite ignores the pragma inside a transaction.
  db.pragma('foreign_keys = OFF');
  try {
    runMigrations(db);
  } finally {
    // Restore enforcement on every path. A handle that escaped this function
    // with foreign keys off would silently accept orphan rows.
    db.pragma('foreign_keys = ON');
  }
  return db;
}

/**
 * Switch the file to WAL, waiting out a concurrent switch. `PRAGMA
 * journal_mode` needs an exclusive lock and, unlike ordinary statements, does
 * not consult the busy handler: a second opener fails immediately instead of
 * waiting. Retry until the mode is WAL, which the other opener has committed by
 * then.
 */
function enableWal(db: ConcordDatabase): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      if (!isSqliteBusy(error) || Date.now() >= deadline) {
        throw error;
      }
      sleep(BUSY_RETRY_MS);
    }
  }
}

/** Block briefly: bootstrap has no event loop to yield to, and no timer to await. */
function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const foreignKeyViolationsSchema = z.array(z.unknown());

/**
 * Apply each outstanding migration atomically with its version bump, so an
 * interrupted upgrade leaves the previous schema rather than half of the next.
 */
function runMigrations(db: ConcordDatabase): void {
  const applied = readUserVersion(db);
  if (applied > migrations.length) {
    throw newerStoreError(applied);
  }
  for (let index = applied; index < migrations.length; index += 1) {
    const migration = migrations[index];
    if (migration === undefined) {
      continue;
    }
    // `.immediate()` takes the write lock up front, and the version is re-read
    // once we hold it: another process may have applied this migration while we
    // waited for the lock, and replaying its DDL fails with "table ... already
    // exists" or a data copy against an already-migrated table.
    db.transaction(() => {
      const current = readUserVersion(db);
      // A newer Concord may have upgraded this store while we waited for the
      // lock. Refuse it instead of returning a schema this build cannot read.
      if (current > migrations.length) {
        throw newerStoreError(current);
      }
      if (current >= index + 1) {
        return;
      }
      db.exec(migration);
      const violations = foreignKeyViolationsSchema.parse(db.pragma('foreign_key_check'));
      if (violations.length > 0) {
        throw new Error(`Migration ${String(index + 1)} left foreign-key violations.`);
      }
      db.pragma(`user_version = ${String(index + 1)}`);
    }).immediate();
  }
}

function readUserVersion(db: ConcordDatabase): number {
  const raw: unknown = db.pragma('user_version', { simple: true });
  return userVersionSchema.parse(raw);
}

/** A store a newer Concord upgraded: this build would misread its rows. */
function newerStoreError(applied: number): Error {
  return new Error(
    `This Concord database was upgraded by a newer Concord (schema ${String(applied)}; ` +
      `this build knows ${String(migrations.length)}). Upgrade concord, then restart ` +
      'any agent sessions started before the upgrade.',
  );
}
