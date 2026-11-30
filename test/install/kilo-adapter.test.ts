import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { statusGlobalAdapters } from '../../src/install/adapters/index.js';
import { writeFakeKilo } from '../helpers/fake-kilo.js';

const LASTING = (): boolean => false;

describe('Kilo adapter status', () => {
  it('reports a bare opt-out entry as such instead of pointing at kilo mcp add', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-kilo-optout-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFakeKilo(bin);
    const env = { HOME: home, PATH: bin, FAKE_KILO_VERSION: '7.8.27' };
    const dir = join(home, '.config', 'kilo');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'kilo.jsonc'),
      `${JSON.stringify({ mcp: { concord: { enabled: false } } }, null, 2)}\n`,
    );

    const report = statusGlobalAdapters(env, undefined, undefined, LASTING).find(
      (entry) => entry.harness === 'kilo',
    );

    // Setup rightly refuses to replace the user's bare toggle, so the detail
    // must name the opt-out rather than send the user to `kilo mcp add`.
    expect(report?.status).toBe('action_required');
    expect(report?.detail).toContain('opted out');
    expect(report?.detail).not.toContain('kilo mcp add');
  });
});
