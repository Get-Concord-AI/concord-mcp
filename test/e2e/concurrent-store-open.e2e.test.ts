import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { Sandbox } from './support/sandbox.js';

/**
 * Every agent starts its own short-lived Concord process — hooks, monitors, the
 * MCP server. In a fresh workspace they all find the same pending migrations
 * and each one tries to apply them. None may crash: a hook that dies on startup
 * is a session that starts without Concord, and the error it shows names an
 * internal migration table, not anything the user can act on.
 *
 * Each round wipes the store so the openers really race on an empty database,
 * which is the state after `git clone` and after every upgrade.
 */
const OPENERS = 16;
const ROUNDS = 3;

describe('a fresh store opened by several processes at once', () => {
  let sandbox: Sandbox;

  beforeAll(async () => {
    sandbox = Sandbox.create('concurrent-open', inject('concordPrefix'));
    // Warm the module cache so the openers reach the store together instead of
    // queueing behind cold `import` work.
    const warm = await sandbox.concord(['--version']);
    expect(warm.status).toBe(0);
  });

  afterAll(() => {
    sandbox.dispose();
  });

  it.each(Array.from({ length: ROUNDS }, (_, index) => index + 1))(
    'migrates the store once when %i processes start together',
    async () => {
      rmSync(join(sandbox.repo, '.concord'), { recursive: true, force: true });

      const results = await Promise.all(
        Array.from({ length: OPENERS }, () => sandbox.concord(['status'], { timeoutMs: 60_000 })),
      );

      for (const result of results) {
        expect(result.stderr).not.toMatch(/SQLITE_|database is locked/iu);
        expect(result.status).toBe(0);
      }

      // The winner's schema is the one everybody uses: a later process reads it
      // without replaying anything.
      const after = await sandbox.concord(['status']);
      expect(after.status).toBe(0);
      expect(after.stderr).not.toMatch(/SQLITE_|database is locked/iu);
    },
  );
});
