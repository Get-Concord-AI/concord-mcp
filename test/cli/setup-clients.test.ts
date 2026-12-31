import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from '@commander-js/extra-typings';
import { describe, expect, it } from 'vitest';

import { registerSetupCommand, runSetup } from '../../src/cli/commands/setup.js';
import { readUserConfig } from '../../src/config/user-config.js';
import { harnessNames } from '../../src/domain/harness-config.js';
import { parseSetupClients, UnknownSetupClientError } from '../../src/domain/setup-clients.js';
import { installGlobalAdapters } from '../../src/install/adapters/index.js';
import { applyGlobalMode } from '../../src/install/global-mode.js';
import { gooseConfigPath } from '../../src/install/goose-config.js';
import { installConcord } from '../../src/install/index.js';
import { installMcpConfigs } from '../../src/install/mcp-config.js';
import { writeFakeCommand, writeFakeVersion } from '../helpers/fake-command.js';

function repoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'concord-clients-'));
  mkdirSync(join(dir, '.git'));
  return dir;
}

function isolated(binNames: readonly string[] = []): NodeJS.ProcessEnv & {
  HOME: string;
  CODEX_HOME: string;
} {
  const home = mkdtempSync(join(tmpdir(), 'concord-clients-home-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  for (const name of binNames) {
    if (name === 'goose') writeFakeVersion(bin, name, '1.52.0');
    else writeFakeCommand(bin, name, '');
  }
  return { HOME: home, PATH: bin, CODEX_HOME: join(home, '.codex') };
}

describe('parseSetupClients', () => {
  it('keeps the full set when the flag is absent', () => {
    const absent = (): string | undefined => undefined;
    const selected = parseSetupClients(absent());
    expect(selected).toBeUndefined();
  });

  it('treats claude as claude-code and drops duplicates', () => {
    const selected = parseSetupClients('claude, claude-code,codex');
    expect(selected).toEqual(new Set(['claude-code', 'codex']));
  });

  it('rejects an unknown id and an empty list', () => {
    expect(() => parseSetupClients('claude-code,nope')).toThrow(UnknownSetupClientError);
    expect(() => parseSetupClients('claude-code,nope')).toThrow(/Unknown client "nope"/u);
    expect(() => parseSetupClients('   ')).toThrow(/at least one client id/u);
    expect(harnessNames).toContain('claude-code');
    expect(harnessNames).not.toContain('claude');
  });
});

describe('client file filter', () => {
  it('writes AGENTS.md with the instruction files those clients read', () => {
    const root = repoDir();
    expect(installConcord(root, parseSetupClients('claude'))).toEqual(['CLAUDE.md', 'AGENTS.md']);

    const codex = repoDir();
    expect(installConcord(codex, parseSetupClients('codex'))).toEqual([
      'AGENTS.md',
      join('.codex', 'concord.md'),
    ]);

    const devin = repoDir();
    expect(installConcord(devin, parseSetupClients('devin'))).toEqual(['AGENTS.md']);
    expect(existsSync(join(devin, 'CLAUDE.md'))).toBe(false);

    const grok = repoDir();
    expect(installConcord(grok, parseSetupClients('grok'))).toEqual(['AGENTS.md']);
    expect(existsSync(join(grok, 'CLAUDE.md'))).toBe(false);
  });

  it('writes only the MCP files those clients read', () => {
    const root = repoDir();
    expect(installMcpConfigs(root, parseSetupClients('cursor'))).toEqual([
      join('.cursor', 'mcp.json'),
    ]);
    expect(existsSync(join(root, '.mcp.json'))).toBe(false);

    const claude = repoDir();
    expect(installMcpConfigs(claude, parseSetupClients('claude-code'))).toEqual(['.mcp.json']);
  });
});

describe('runSetup --clients', () => {
  it('registers the flag without dropping --no-global or --no-adapters', () => {
    const program = new Command();
    registerSetupCommand(program);
    const longs = program.commands[0]?.options.map((option) => option.long);
    expect(longs).toContain('--clients');
    expect(longs).toContain('--no-adapters');
    expect(longs?.some((flag) => flag === '--no-global' || flag === '--global')).toBe(true);
  });

  it('fails an unknown id before writing', async () => {
    const env = isolated();
    const repo = repoDir();
    const marker = join(repo, 'AGENTS.md');
    writeFileSync(marker, 'keep\n');
    const codexConfig = join(env.CODEX_HOME, 'config.toml');
    mkdirSync(env.CODEX_HOME);
    writeFileSync(codexConfig, 'keep-codex\n');

    await expect(runSetup(repo, { env, clients: 'not-a-client', adapters: false })).rejects.toThrow(
      /Unknown client "not-a-client"/u,
    );

    expect(readFileSync(marker, 'utf8')).toBe('keep\n');
    expect(readFileSync(codexConfig, 'utf8')).toBe('keep-codex\n');
    expect(existsSync(join(repo, '.concord'))).toBe(false);
    expect(existsSync(join(repo, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(repo, '.mcp.json'))).toBe(false);
  });

  it('without the flag still writes the current client set', async () => {
    const env = isolated();
    const repo = repoDir();
    await runSetup(repo, { env, adapters: false, global: false });

    for (const relPath of [
      'CLAUDE.md',
      'AGENTS.md',
      '.mcp.json',
      join('.codex', 'concord.md'),
      join('.cursor', 'rules', 'concord.mdc'),
      join('.cursor', 'mcp.json'),
      join('.kiro', 'steering', 'concord.md'),
      join('.cline', 'rules', 'concord.md'),
      join('.qwen', 'settings.json'),
      join('.grok', 'config.toml'),
      join('.devin', 'hooks.v1.json'),
      join('.devin', 'mcp_config.json'),
    ]) {
      expect(existsSync(join(repo, relPath)), relPath).toBe(true);
    }
    expect(existsSync(join(env.CODEX_HOME, 'config.toml'))).toBe(true);
  });

  it('writes the named clients and leaves an omitted config in place', async () => {
    const env = isolated();
    const repo = repoDir();
    const cursorMcp = join(repo, '.cursor', 'mcp.json');
    mkdirSync(join(repo, '.cursor'), { recursive: true });
    writeFileSync(cursorMcp, 'keep-cursor\n');

    await runSetup(repo, { env, adapters: false, global: false, clients: 'claude,codex' });

    expect(existsSync(join(repo, 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(repo, '.mcp.json'))).toBe(true);
    expect(existsSync(join(repo, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(repo, '.codex', 'concord.md'))).toBe(true);
    expect(existsSync(join(env.CODEX_HOME, 'config.toml'))).toBe(true);
    expect(readFileSync(cursorMcp, 'utf8')).toBe('keep-cursor\n');
    expect(existsSync(join(repo, '.kiro', 'steering', 'concord.md'))).toBe(false);
    expect(existsSync(join(repo, '.grok', 'config.toml'))).toBe(false);
  });

  it('writes AGENTS.md for grok and opencode', async () => {
    const env = isolated();
    const grok = repoDir();
    await runSetup(grok, { env, adapters: false, global: false, clients: 'grok' });
    expect(readFileSync(join(grok, 'AGENTS.md'), 'utf8')).toContain('start_work');
    expect(existsSync(join(grok, '.grok', 'config.toml'))).toBe(true);
    expect(existsSync(join(grok, 'CLAUDE.md'))).toBe(false);

    const opencode = repoDir();
    await runSetup(opencode, { env, adapters: false, global: false, clients: 'opencode' });
    expect(readFileSync(join(opencode, 'AGENTS.md'), 'utf8')).toContain('start_work');
    expect(existsSync(join(opencode, 'CLAUDE.md'))).toBe(false);
  });

  it('installs adapters only for the selected clients', () => {
    const env = isolated(['goose']);
    const config = gooseConfigPath(env);
    mkdirSync(join(env.HOME, '.config', 'goose'), { recursive: true });
    writeFileSync(config, 'extensions:\n  other: true\n');
    const before = readFileSync(config, 'utf8');

    installGlobalAdapters(
      import.meta.url,
      env,
      undefined,
      undefined,
      undefined,
      parseSetupClients('claude-code'),
    );
    expect(readFileSync(config, 'utf8')).toBe(before);

    installGlobalAdapters(
      import.meta.url,
      env,
      undefined,
      undefined,
      undefined,
      parseSetupClients('goose'),
    );
    expect(readFileSync(config, 'utf8')).toContain('concord-relay');
  });

  it('applies global mode only to the selected clients when turning it on', () => {
    const env = isolated(['claude', 'gemini']);
    const gemini = join(env.HOME, '.gemini', 'settings.json');
    const claude = join(env.HOME, '.claude', 'CLAUDE.md');

    applyGlobalMode(env, true, { clients: parseSetupClients('gemini') });
    expect(readFileSync(gemini, 'utf8')).toContain('modelSteering');
    expect(readFileSync(gemini, 'utf8')).toContain('concord-mcp');
    expect(existsSync(claude)).toBe(false);

    applyGlobalMode(env, false, {
      clients: parseSetupClients('claude-code'),
      registrations: ['gemini', 'claude'],
    });
    expect(readFileSync(gemini, 'utf8')).not.toContain('concord-mcp');
    expect(existsSync(claude)).toBe(false);
  });

  it('turns global mode off for every owned registration, not only --clients', async () => {
    const env = isolated(['claude', 'gemini']);
    const repo = repoDir();
    const gemini = join(env.HOME, '.gemini', 'settings.json');

    await runSetup(repo, { env, adapters: false, global: true, clients: 'gemini' });
    expect(readFileSync(gemini, 'utf8')).toContain('concord-mcp');
    expect(readUserConfig(env).globalMode).toBe(true);

    await runSetup(repo, { env, adapters: false, global: false, clients: 'claude' });
    expect(readFileSync(gemini, 'utf8')).not.toContain('concord-mcp');
    expect(readUserConfig(env).globalMode).toBe(false);
  });

  it('lets --no-adapters and --no-global choose the layer for the named clients', async () => {
    const env = isolated(['goose', 'gemini']);
    const repo = repoDir();
    const goose = gooseConfigPath(env);
    const geminiUser = join(env.HOME, '.gemini', 'settings.json');

    await runSetup(repo, {
      env,
      adapters: false,
      global: true,
      repoFiles: true,
      clients: 'claude-code',
    });

    expect(existsSync(join(repo, 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(repo, '.mcp.json'))).toBe(true);
    expect(existsSync(join(repo, 'AGENTS.md'))).toBe(true);
    expect(existsSync(goose)).toBe(false);
    expect(existsSync(geminiUser)).toBe(false);
    expect(existsSync(join(repo, '.gemini', 'settings.json'))).toBe(false);

    await runSetup(repo, {
      env,
      adapters: true,
      global: false,
      clients: 'goose',
    });

    expect(existsSync(goose)).toBe(true);
    expect(readFileSync(join(repo, 'CLAUDE.md'), 'utf8')).toContain('start_work');
    expect(existsSync(join(repo, '.gemini', 'settings.json'))).toBe(false);
  });

  it('installs the Claude PreToolUse hook whenever --claude-hooks is set', async () => {
    const env = isolated();
    const cursor = repoDir();
    await runSetup(cursor, {
      env,
      adapters: false,
      global: false,
      clients: 'cursor',
      claudeHooks: true,
    });
    expect(readFileSync(join(cursor, '.claude', 'settings.json'), 'utf8')).toContain(
      'concord hook pre-tool-use',
    );

    const claude = repoDir();
    await runSetup(claude, {
      env,
      adapters: false,
      global: false,
      clients: 'claude-code',
      claudeHooks: true,
    });
    expect(readFileSync(join(claude, '.claude', 'settings.json'), 'utf8')).toContain(
      'concord hook pre-tool-use',
    );
  });
});
