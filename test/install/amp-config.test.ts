import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  ampDetected,
  ampSettingsPath,
  hasAmpMcpServer,
  installAmpConfig,
  removeAmpSettings,
  uninstallAmpConfig,
  upsertAmpSettings,
} from '../../src/install/amp-config.js';
import { parseJsoncObject } from '../../src/install/jsonc-edit.js';

const homes: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'concord-amp-'));
  homes.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ENTRY = { command: 'concord-mcp', env: { CONCORD_AGENT_KIND: 'amp' } };

describe('Amp settings', () => {
  it('adds Concord under amp.mcpServers beside other settings and servers, idempotently', () => {
    const source =
      '{\n  // keep me\n  "amp.dangerouslyAllowAll": false,\n  "amp.mcpServers": {\n    "linear": { "url": "https://mcp.linear.app/sse" }\n  }\n}\n';
    const once = upsertAmpSettings(source);

    expect(upsertAmpSettings(once)).toBe(once);
    expect(once).toContain('// keep me');
    expect(parseJsoncObject(once)).toEqual({
      'amp.dangerouslyAllowAll': false,
      'amp.mcpServers': { linear: { url: 'https://mcp.linear.app/sse' }, concord: ENTRY },
    });
    expect(hasAmpMcpServer(once)).toBe(true);
    expect(parseJsoncObject(removeAmpSettings(once))).toEqual(parseJsoncObject(source));
  });

  it('accepts the trailing commas JSONC allows, keeping strings intact', () => {
    const source =
      '{\n  "amp.notifications.enabled": false,\n  "amp.mcpServers": {\n    "x": { "command": "a,}", "args": ["b",], },\n  },\n}\n';
    const once = upsertAmpSettings(source);

    expect(hasAmpMcpServer(once)).toBe(true);
    expect(upsertAmpSettings(once)).toBe(once);
    expect(parseJsoncObject(once)).toEqual({
      'amp.notifications.enabled': false,
      'amp.mcpServers': { x: { command: 'a,}', args: ['b'] }, concord: ENTRY },
    });
    expect(parseJsoncObject(removeAmpSettings(once))).toEqual(parseJsoncObject(source));
    expect(parseJsoncObject(upsertAmpSettings('{ "amp.other": 1, }'))).toEqual({
      'amp.other': 1,
      'amp.mcpServers': { concord: ENTRY },
    });
  });

  it('creates the settings object from nothing', () => {
    expect(parseJsoncObject(upsertAmpSettings(undefined))).toEqual({
      'amp.mcpServers': { concord: ENTRY },
    });
  });

  it('refreshes a stale Concord entry while keeping the user env it carries', () => {
    const stale = JSON.stringify({
      'amp.mcpServers': { concord: { command: 'old', env: { CONCORD_AGENT_ID: 'amp:alpha' } } },
    });
    expect(parseJsoncObject(upsertAmpSettings(stale))).toEqual({
      'amp.mcpServers': {
        concord: {
          command: 'concord-mcp',
          env: { CONCORD_AGENT_ID: 'amp:alpha', CONCORD_AGENT_KIND: 'amp' },
        },
      },
    });
  });

  it('does not mistake a nested or unprefixed mcpServers key for Amp servers', () => {
    const text = '{"mcpServers":{"concord":{}},"amp.other":{"amp.mcpServers":{"concord":{}}}}';
    expect(hasAmpMcpServer(text)).toBe(false);
    expect(removeAmpSettings(text)).toBe(text);
  });

  it('refuses malformed settings instead of rewriting them', () => {
    expect(() => upsertAmpSettings('{ "amp.mcpServers": [] }')).toThrow(
      'amp.mcpServers must be an object',
    );
    expect(() => upsertAmpSettings('{ not json')).toThrow();
    expect(hasAmpMcpServer('{ not json')).toBe(false);
  });
});

describe('Amp settings file', () => {
  it('writes settings.json privately, and removes only Concord on uninstall', () => {
    const env = { HOME: home() };
    const path = installAmpConfig(env);

    expect(path).toBe(join(env.HOME, '.config', 'amp', 'settings.json'));
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(installAmpConfig(env)).toBe(path);
    expect(uninstallAmpConfig(env)).toBe(path);
    expect(hasAmpMcpServer(readFileSync(path, 'utf8'))).toBe(false);
    expect(uninstallAmpConfig(env)).toBeUndefined();
  });

  it('edits an existing settings.jsonc when there is no settings.json', () => {
    const env = { HOME: home() };
    const dir = join(env.HOME, '.config', 'amp');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.jsonc'), '{\n  // comments allowed\n}\n');

    expect(ampSettingsPath(env)).toBe(join(dir, 'settings.jsonc'));
    installAmpConfig(env);
    expect(readFileSync(join(dir, 'settings.jsonc'), 'utf8')).toContain('"concord"');

    writeFileSync(join(dir, 'settings.json'), '{}');
    expect(ampSettingsPath(env)).toBe(join(dir, 'settings.json'));
  });

  it('detects Amp from its CLI or from its config directory', () => {
    const env = { HOME: home() };
    expect(ampDetected(undefined, env)).toBe(false);
    expect(ampDetected('/usr/local/bin/amp', env)).toBe(true);
    mkdirSync(join(env.HOME, '.config', 'amp'), { recursive: true });
    expect(ampDetected(undefined, env)).toBe(true);
  });
});
