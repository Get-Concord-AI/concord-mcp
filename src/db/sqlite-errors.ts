import { z } from 'zod';

const sqliteErrorSchema = z.object({ code: z.string() });

/**
 * True for SQLite's busy family, including `SQLITE_BUSY_SNAPSHOT`. Kept out of
 * `connection.ts` so classifying an error never pulls the native SQLite module
 * into a caller that only needs the check — the cloud entrypoints must not load
 * it at all.
 */
export function isSqliteBusy(error: unknown): boolean {
  const parsed = sqliteErrorSchema.safeParse(error);
  return parsed.success && parsed.data.code.startsWith('SQLITE_BUSY');
}
