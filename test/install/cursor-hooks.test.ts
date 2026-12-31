import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { cursorHookInstalled, installCursorHooks } from '../../src/install/cursor-hooks.js';

describe('cursor hooks saved with a byte order mark', () => {
  it('are read as installed rather than as an unparseable file', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-cursor-hooks-'));
    const env = { HOME: home };
    installCursorHooks(env);
    const path = join(home, '.cursor', 'hooks.json');
    writeFileSync(path, `\uFEFF${readFileSync(path, 'utf8')}`);

    expect(cursorHookInstalled(env)).toBe(true);
  });
});
