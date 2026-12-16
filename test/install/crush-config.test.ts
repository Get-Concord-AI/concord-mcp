import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  crushConfigInstalled,
  crushConfigPath,
  installCrushConfig,
  removeCrushConfig,
  uninstallCrushConfig,
  upsertCrushConfig,
} from '../../src/install/crush-config.js';
import { parseJsoncObject } from '../../src/install/jsonc-edit.js';

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SERVER = { type: 'stdio', command: 'concord-mcp', env: { CONCORD_AGENT_KIND: 'crush' } };
const HOOKS = {
  SessionStart: [{ command: 'concord hook crush-session-start' }],
  PostToolUse: [{ command: 'concord hook crush-post-tool-use' }],
  PostToolUseFailure: [{ command: 'concord hook crush-post-tool-use-failure' }],
  SessionEnd: [{ command: 'concord hook crush-session-end' }],
};

describe('Crush config', () => {
  it('adds the stdio server and flat hooks beside user content, idempotently and reversibly', () => {
    const source =
      '{\n  // keep me\n  "mcp": {\n    "github": { "type": "http", "url": "https://example.test/mcp" },\n  },\n  "hooks": {\n    "PostToolUse": [{ "matcher": "^bash$", "command": "./log.sh" }]\n  }\n}\n';
    const once = upsertCrushConfig(source);

    expect(upsertCrushConfig(once)).toBe(once);
    expect(once).toContain('// keep me');
    expect(parseJsoncObject(once)).toEqual({
      mcp: { github: { type: 'http', url: 'https://example.test/mcp' }, concord: SERVER },
      hooks: {
        ...HOOKS,
        PostToolUse: [{ matcher: '^bash$', command: './log.sh' }, ...HOOKS.PostToolUse],
      },
    });
    expect(parseJsoncObject(removeCrushConfig(once))).toEqual(parseJsoncObject(source));
  });

  it('replaces a concord entry of another type instead of merging into it', () => {
    const http =
      '{ "mcp": { "concord": { "type": "http", "url": "https://x.test", "args": [] } } }';
    expect(parseJsoncObject(upsertCrushConfig(http))['mcp']).toEqual({ concord: SERVER });
    const untyped = '{ "mcp": { "concord": { "command": "old", "args": ["--x"] } } }';
    expect(parseJsoncObject(upsertCrushConfig(untyped))['mcp']).toEqual({
      concord: { ...SERVER, args: ['--x'] },
    });
  });

  it('leaves a user-written concord server of another type in place on uninstall', () => {
    const source = '{"mcp":{"concord":{"type":"http","url":"https://example.test/mcp"}}}\n';
    expect(removeCrushConfig(source)).toBe(source);
  });

  it('installs privately where Crush looks, reports itself, and uninstalls', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-crush-'));
    homes.push(home);
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') };
    const path = installCrushConfig(env);

    expect(path).toBe(join(home, 'xdg', 'crush', 'crush.json'));
    expect(crushConfigPath({ ...env, CRUSH_GLOBAL_CONFIG: join(home, 'g') })).toBe(
      join(home, 'g', 'crush.json'),
    );
    expect(crushConfigInstalled(env)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(uninstallCrushConfig(env)).toBe(path);
    expect(parseJsoncObject(readFileSync(path, 'utf8'))).toEqual({ mcp: {} });
  });

  it('keeps strict JSON strict, since Crush rejects comments and trailing commas', () => {
    const fresh = upsertCrushConfig(undefined);
    expect(JSON.parse(fresh)).toEqual({ mcp: { concord: SERVER }, hooks: HOOKS });

    const source = `${JSON.stringify(
      {
        options: { debug: true },
        mcp: { github: { type: 'http', url: 'https://example.test/mcp' } },
        hooks: { PostToolUse: [{ matcher: '^bash$', command: './log.sh' }] },
      },
      null,
      2,
    )}\n`;
    const updated = upsertCrushConfig(source);
    expect(JSON.parse(updated)).toEqual({
      options: { debug: true },
      mcp: { github: { type: 'http', url: 'https://example.test/mcp' }, concord: SERVER },
      hooks: {
        ...HOOKS,
        PostToolUse: [{ matcher: '^bash$', command: './log.sh' }, ...HOOKS.PostToolUse],
      },
    });
    expect(JSON.parse(removeCrushConfig(updated))).toEqual(JSON.parse(source));
    expect(JSON.parse(removeCrushConfig(fresh))).toEqual({ mcp: {} });
  });

  it('does not report a broken concord server as installed', () => {
    const home = mkdtempSync(join(tmpdir(), 'concord-crush-'));
    homes.push(home);
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') };
    const path = installCrushConfig(env);
    expect(crushConfigInstalled(env)).toBe(true);

    for (const concord of [{}, { ...SERVER, command: 'other' }, { ...SERVER, type: 'http' }]) {
      writeFileSync(path, JSON.stringify({ mcp: { concord }, hooks: HOOKS }));
      expect(crushConfigInstalled(env)).toBe(false);
    }
    writeFileSync(path, JSON.stringify({ mcp: { concord: SERVER }, hooks: HOOKS }));
    expect(crushConfigInstalled(env)).toBe(true);
    const customized = {
      ...SERVER,
      args: ['--verbose'],
      timeout: 30,
      env: { ...SERVER.env, DEBUG: '1' },
    };
    writeFileSync(path, JSON.stringify({ hooks: HOOKS, mcp: { concord: customized } }, null, 4));
    expect(crushConfigInstalled(env)).toBe(true);
    writeFileSync(path, '{ not json');
    expect(crushConfigInstalled(env)).toBe(false);
  });
});
