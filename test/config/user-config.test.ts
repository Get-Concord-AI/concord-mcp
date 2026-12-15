import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readUserConfig, writeUserConfig } from '../../src/config/user-config.js';

function home(): NodeJS.ProcessEnv {
  return { HOME: mkdtempSync(join(tmpdir(), 'concord-user-config-')) };
}

function writeConfig(env: NodeJS.ProcessEnv, text: string): void {
  mkdirSync(join(env['HOME'] ?? '', '.concord'), { recursive: true });
  writeFileSync(join(env['HOME'] ?? '', '.concord', 'config.json'), text);
}

describe('a user config saved with a byte order mark', () => {
  it('is read rather than silently ignored', () => {
    const env = home();
    writeConfig(env, `\uFEFF${JSON.stringify({ globalMode: true })}\n`);

    expect(readUserConfig(env).globalMode).toBe(true);
  });

  it('keeps the keys it already held when settings are written', () => {
    const env = home();
    writeConfig(env, `\uFEFF${JSON.stringify({ globalMode: true })}\n`);

    writeUserConfig(env, { autoAdapters: false });

    const saved: unknown = JSON.parse(
      readFileSync(join(env['HOME'] ?? '', '.concord', 'config.json'), 'utf8').replace(
        /^\uFEFF/u,
        '',
      ),
    );
    expect(saved).toMatchObject({ globalMode: true, autoAdapters: false });
  });
});
